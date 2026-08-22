// 本文件负责安全校验网址、抓取 HTML，并将正文转换为 Markdown。

const dns = require('node:dns');
const net = require('node:net');
const { JSDOM } = require('jsdom');
const { Readability } = require('@mozilla/readability');
const TurndownService = require('turndown');

// ECS 可能返回不可达的 IPv6 地址；优先 IPv4 可避免无 IPv6 路由时请求直接失败。
dns.setDefaultResultOrder('ipv4first');

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const MAX_DISCOVERED_DOCUMENTS = 32;
const MAX_DISCOVERED_TOTAL_BYTES = 5 * 1024 * 1024;
const DYNAMIC_CONTENT_MIN_MARKDOWN_LENGTH = 300;

class FetchError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'FetchError';
    this.title = options.title || '';
    this.code = options.code || 'FETCH_FAILED';
  }
}

/**
 * 规范化网址，用于重复判断，同时保留查询参数和路径语义。
 */
function normalizeUrl(input) {
  let parsed;
  try {
    parsed = new URL(String(input || '').trim());
  } catch {
    throw new FetchError('网址格式不正确', { code: 'INVALID_URL' });
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new FetchError('只支持 HTTP 或 HTTPS 网址', { code: 'INVALID_PROTOCOL' });
  }
  parsed.protocol = parsed.protocol.toLowerCase();
  parsed.hostname = parsed.hostname.toLowerCase();
  if ((parsed.protocol === 'http:' && parsed.port === '80') || (parsed.protocol === 'https:' && parsed.port === '443')) {
    parsed.port = '';
  }
  parsed.hash = '';
  return { url: parsed.href, normalizedUrl: parsed.href };
}

/**
 * 判断 IPv4 是否属于本机、内网、链路本地或其他不应被服务端访问的范围。
 */
function isPrivateIpv4(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const value = (((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]);
  const inRange = (start, end) => value >= start && value <= end;
  return inRange(0x00000000, 0x00ffffff)
    || inRange(0x0a000000, 0x0affffff)
    || inRange(0x64400000, 0x647fffff)
    || inRange(0x7f000000, 0x7fffffff)
    || inRange(0xa9fe0000, 0xa9feffff)
    || inRange(0xac100000, 0xac1fffff)
    || inRange(0xc0a80000, 0xc0a8ffff)
    || inRange(0xe0000000, 0xffffffff);
}

/**
 * 判断 IPv6 是否属于回环、唯一本地、链路本地或 IPv4 映射内网范围。
 */
function isPrivateIpv6(address) {
  const value = address.toLowerCase();
  if (value === '::' || value === '::1' || value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe8') || value.startsWith('fe9') || value.startsWith('fea') || value.startsWith('feb')) return true;
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return Boolean(mapped && isPrivateIpv4(mapped[1]));
}

/**
 * 在每次请求和重定向前检查主机，降低 URL 抓取造成 SSRF 的风险。
 */
async function assertPublicUrl(url) {
  const { hostname } = new URL(url);
  const lowerHost = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (lowerHost === 'localhost' || lowerHost.endsWith('.localhost') || lowerHost.endsWith('.local') || lowerHost.endsWith('.internal')) {
    throw new FetchError('不允许访问本机或内网主机', { code: 'PRIVATE_HOST' });
  }
  if (net.isIP(lowerHost) === 4 && isPrivateIpv4(lowerHost)) {
    throw new FetchError('不允许访问内网 IP 地址', { code: 'PRIVATE_IP' });
  }
  if (net.isIP(lowerHost) === 6 && isPrivateIpv6(lowerHost)) {
    throw new FetchError('不允许访问内网 IPv6 地址', { code: 'PRIVATE_IP' });
  }
  let addresses;
  try {
    addresses = net.isIP(lowerHost) ? [lowerHost] : (await dns.promises.lookup(lowerHost, { all: true, verbatim: true })).map((item) => item.address);
  } catch {
    throw new FetchError('无法解析目标主机', { code: 'DNS_FAILED' });
  }
  if (addresses.some((address) => net.isIP(address) === 4 ? isPrivateIpv4(address) : isPrivateIpv6(address))) {
    throw new FetchError('目标主机解析到了内网地址', { code: 'PRIVATE_IP' });
  }
}

/**
 * 读取响应流并限制最大字节数，避免异常网页耗尽服务端内存。
 */
async function readResponseText(response) {
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new FetchError('网页响应超过 5 MiB 限制', { code: 'RESPONSE_TOO_LARGE' });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * 抓取一个文本资源，手动处理重定向以便每一跳都重新执行 SSRF 检查。
 */
async function fetchTextResource(inputUrl, fetchImpl = globalThis.fetch) {
  let currentUrl = normalizeUrl(inputUrl).url;
  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
    await assertPublicUrl(currentUrl);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response;
    try {
      response = await fetchImpl(currentUrl, {
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'user-agent': 'page-to-markdown/0.1 (+https://github.com/LMH168/page-to-markdown)' },
      });
    } catch (error) {
      if (error.name === 'AbortError') throw new FetchError('网页请求超时', { code: 'TIMEOUT' });
      if (error instanceof FetchError) throw error;
      throw new FetchError('网页请求失败', { code: 'NETWORK_FAILED' });
    } finally {
      clearTimeout(timeout);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location || redirectCount === MAX_REDIRECTS) throw new FetchError('网页重定向次数超过限制', { code: 'TOO_MANY_REDIRECTS' });
      currentUrl = normalizeUrl(new URL(location, currentUrl).href).url;
      continue;
    }
    if (!response.ok) throw new FetchError(`网页返回 HTTP ${response.status}`, { code: 'HTTP_ERROR' });
    return {
      text: await readResponseText(response),
      contentType: response.headers.get('content-type') || '',
      finalUrl: currentUrl,
    };
  }
  throw new FetchError('网页重定向失败', { code: 'TOO_MANY_REDIRECTS' });
}

/**
 * 抓取网页 HTML，并拒绝非 HTML 响应。
 */
async function fetchHtml(inputUrl, fetchImpl = globalThis.fetch) {
  const result = await fetchTextResource(inputUrl, fetchImpl);
  if (result.contentType && !/text\/html|application\/xhtml\+xml/i.test(result.contentType)) {
    throw new FetchError('目标内容不是 HTML 网页', { code: 'NOT_HTML' });
  }
  return { html: result.text, finalUrl: result.finalUrl };
}

/**
 * 从脚本中找出同源的 HTML/Markdown 内容文件，兼容常见的静态 SPA 章节目录写法。
 */
function findContentReferences(sources, baseUrl) {
  const references = new Set();
  const pattern = /(?:file|src|url)\s*:\s*['"]([^'"]+\.(?:html?|md)(?:\?[^'"]*)?)['"]|fetch\s*\(\s*['"]([^'"]+\.(?:html?|md)(?:\?[^'"]*)?)['"]/gi;
  for (const source of sources) {
    let match;
    while ((match = pattern.exec(source)) !== null) {
      const candidate = match[1] || match[2];
      try {
        const resolved = new URL(candidate, baseUrl);
        if (resolved.origin === new URL(baseUrl).origin && ['http:', 'https:'].includes(resolved.protocol)) {
          references.add(resolved.href);
        }
      } catch {
        // 忽略脚本中的无效字符串，不能因为一个引用影响整个网页抓取。
      }
    }
  }
  return [...references].slice(0, MAX_DISCOVERED_DOCUMENTS);
}

/**
 * 当首屏正文为空时，读取同源脚本声明的内容文件，解决静态 SPA 的动态正文抓取问题。
 */
async function discoverDynamicHtml(initialHtml, baseUrl, fetchImpl) {
  const dom = new JSDOM(initialHtml, { url: baseUrl });
  const sources = [...dom.window.document.querySelectorAll('script')]
    .map((script) => script.textContent || '')
    .filter(Boolean);
  const scriptUrls = [...dom.window.document.querySelectorAll('script[src]')]
    .map((script) => {
      try {
        const url = new URL(script.getAttribute('src'), baseUrl);
        return url.origin === new URL(baseUrl).origin ? url.href : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  for (const scriptUrl of scriptUrls) {
    try {
      const script = await fetchTextResource(scriptUrl, fetchImpl);
      sources.push(script.text);
    } catch {
      // 外部脚本不是正文，单个脚本失败时继续尝试其他脚本。
    }
  }

  const references = findContentReferences(sources, baseUrl);
  if (!references.length) return null;

  const documents = [];
  let totalBytes = 0;
  for (const reference of references) {
    try {
      const result = await fetchHtml(reference, fetchImpl);
      const bytes = Buffer.byteLength(result.html, 'utf8');
      if (totalBytes + bytes > MAX_DISCOVERED_TOTAL_BYTES) break;
      totalBytes += bytes;
      documents.push(result.html);
    } catch {
      // 某个章节不可用时保留其他章节，避免动态网页整体变成抓取失败。
    }
  }
  if (!documents.length) return null;

  const documentTitle = dom.window.document.querySelector('meta[property="og:title"], meta[name="twitter:title"]')?.getAttribute('content')
    || dom.window.document.querySelector('title')?.textContent
    || new URL(baseUrl).hostname;
  const safeTitle = String(documentTitle).replace(/[<&>]/g, '');
  return `<html><head><title>${safeTitle}</title></head><body><article>${documents.join('</article><article>')}</article></body></html>`;
}

/**
 * 从 HTML 中提取主要正文并转换为 Markdown。
 */
function extractMarkdown(html, url) {
  const dom = new JSDOM(html, { url });
  const document = dom.window.document;
  const metaTitle = document.querySelector('meta[property="og:title"], meta[name="twitter:title"]')?.getAttribute('content');
  const documentTitle = document.querySelector('title')?.textContent;
  const article = new Readability(document).parse();
  const title = String(metaTitle || article?.title || documentTitle || new URL(url).hostname).replace(/\s+/g, ' ').trim();
  if (!article?.content) throw new FetchError('未能提取网页正文', { code: 'EXTRACTION_FAILED', title });
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  const markdown = turndown.turndown(article.content).trim();
  if (!markdown) throw new FetchError('网页正文为空', { code: 'EXTRACTION_FAILED', title });
  return { title: title || new URL(url).hostname, markdown };
}

/**
 * 执行完整的抓取和转换流程，供创建收藏和重新抓取复用。
 */
async function fetchAndExtract(inputUrl, fetchImpl = globalThis.fetch) {
  const { url } = normalizeUrl(inputUrl);
  const result = await fetchHtml(url, fetchImpl);
  let extracted;
  let extractionError;
  try {
    extracted = extractMarkdown(result.html, result.finalUrl);
  } catch (error) {
    extractionError = error;
  }

  // 只有首屏正文很短或提取失败时才探测动态内容，避免普通网页增加额外请求。
  if (!extracted || extracted.markdown.length < DYNAMIC_CONTENT_MIN_MARKDOWN_LENGTH) {
    const dynamicHtml = await discoverDynamicHtml(result.html, result.finalUrl, fetchImpl);
    if (dynamicHtml) {
      try {
        const dynamicExtracted = extractMarkdown(dynamicHtml, result.finalUrl);
        if (!extracted || dynamicExtracted.markdown.length > extracted.markdown.length) extracted = dynamicExtracted;
      } catch {
        // 动态文档拼接失败时保留首屏结果；普通网页不应因回退探测而变成失败。
      }
    }
  }

  if (!extracted) throw extractionError || new FetchError('未能提取网页正文', { code: 'EXTRACTION_FAILED' });
  return { ...extracted, finalUrl: result.finalUrl };
}

module.exports = {
  FetchError,
  normalizeUrl,
  assertPublicUrl,
  fetchHtml,
  fetchTextResource,
  discoverDynamicHtml,
  extractMarkdown,
  fetchAndExtract,
  MAX_RESPONSE_BYTES,
  REQUEST_TIMEOUT_MS,
  MAX_REDIRECTS,
};
