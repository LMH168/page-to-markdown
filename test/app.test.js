// 本文件使用 Node.js 内置测试 API 验证认证、数据隔离、收藏管理和正文转换主流程。

const assert = require('node:assert/strict');
const dns = require('node:dns');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const session = require('express-session');
const { createApp } = require('../src/app');
const { FetchError, assertPublicUrl, extractMarkdown, fetchAndExtract, normalizeUrl } = require('../src/fetcher');
const { classifyBookmark } = require('../src/categorizer');

test('抓取运行时优先使用 IPv4 DNS 结果', () => {
  assert.equal(dns.getDefaultResultOrder(), 'ipv4first');
});

/** 创建一组带 Cookie 保存能力的测试客户端。 */
function createClient(baseUrl) {
  let cookie = '';
  return {
    async request(route, options = {}) {
      const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) };
      if (cookie) headers.cookie = cookie;
      const response = await fetch(new URL(route, baseUrl), { ...options, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      const body = response.status === 204 ? null : await response.json().catch(() => null);
      return { response, body };
    },
    get cookie() { return cookie; },
  };
}

/** 启动临时测试服务，避免测试写入开发数据库。 */
async function startTestServer() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'page-to-markdown-'));
  const app = createApp({
    dbPath: path.join(directory, 'app.sqlite'),
    sessionDbPath: path.join(directory, 'sessions.sqlite'),
    inviteCode: 'test-invite',
    sessionSecret: 'test-session-secret',
    sessionStore: new session.MemoryStore(),
    fetchAndExtract: async (url) => {
      if (url.includes('failed.example')) throw new FetchError('正文提取失败', { code: 'EXTRACTION_FAILED', title: '失败页面' });
      return { title: '示例文章', markdown: '# 示例正文\n\n这是测试内容。', finalUrl: url };
    },
  });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  const address = server.address();
  return {
    app,
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    directory,
    async close(remove = true) {
      await new Promise((resolve) => server.close(resolve));
      app.locals.close();
      if (remove) fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('认证、用户隔离、收藏管理和持久化主流程', async (t) => {
  const service = await startTestServer();
  let serviceClosed = false;
  t.after(() => (serviceClosed ? undefined : service.close()));
  const userA = createClient(service.baseUrl);
  const userB = createClient(service.baseUrl);

  let result = await userA.request('/api/bookmarks');
  assert.equal(result.response.status, 401);

  result = await userA.request('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: '用户一', password: 'password-1', inviteCode: 'test-invite' }) });
  assert.equal(result.response.status, 201);
  assert.equal(result.body.user.username, '用户一');

  result = await userA.request('/api/categories');
  assert.equal(result.response.status, 200);
  assert.equal(result.body.categories[0].name, '未分类');
  const categoryResult = await userA.request('/api/categories', { method: 'POST', body: JSON.stringify({ name: '技术' }) });
  assert.equal(categoryResult.response.status, 201);
  const categoryId = categoryResult.body.category.id;

  result = await userA.request('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/article', categoryId, tags: ['Node', 'Node', '教程'] }) });
  assert.equal(result.response.status, 201);
  assert.equal(result.body.bookmark.fetchStatus, 'success');
  assert.deepEqual(result.body.bookmark.tags.sort(), ['Node', '教程'].sort());
  const bookmarkId = result.body.bookmark.id;

  result = await userA.request('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/article' }) });
  assert.equal(result.response.status, 409);
  assert.equal(result.body.error.code, 'DUPLICATE_URL');

  result = await userA.request(`/api/bookmarks/${bookmarkId}`, { method: 'PATCH', body: JSON.stringify({ title: '修改后的标题', markdown: '# 安全标题\n<script>alert(1)</script>', categoryId, tags: ['安全'] }) });
  assert.equal(result.response.status, 200);
  assert.ok(!result.body.bookmark.renderedHtml.includes('<script>'));

  result = await userA.request('/api/bookmarks?q=修改后的标题');
  assert.equal(result.body.bookmarks.length, 1);
  assert.equal(result.body.bookmarks[0].id, bookmarkId);
  assert.equal(result.body.bookmarks[0].markdown, undefined);

  const longMarkdown = `# 长正文\n\n${'这是一段用于验证长内容预览截断的文本。'.repeat(20000)}`;
  result = await userA.request(`/api/bookmarks/${bookmarkId}`, { method: 'PATCH', body: JSON.stringify({ markdown: longMarkdown, categoryId, tags: ['安全'] }) });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.bookmark.renderedTruncated, true);
  assert.equal(result.body.bookmark.renderedPreviewLimit, 120000);
  assert.ok(result.body.bookmark.renderedHtml.length < 300000);

  result = await userA.request('/api/bookmarks/99999');
  assert.equal(result.response.status, 404);

  result = await userB.request('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: '用户二', password: 'password-2', inviteCode: 'test-invite' }) });
  assert.equal(result.response.status, 201);
  result = await userB.request('/api/bookmarks');
  assert.equal(result.body.bookmarks.length, 0);
  result = await userB.request(`/api/bookmarks/${bookmarkId}`);
  assert.equal(result.response.status, 404);

  result = await userA.request('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: 'https://failed.example/article' }) });
  assert.equal(result.response.status, 201);
  assert.equal(result.body.bookmark.fetchStatus, 'failed');
  assert.equal(result.body.bookmark.title, '失败页面');

  result = await userA.request('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: 'file:///etc/passwd' }) });
  assert.equal(result.response.status, 422);
  assert.equal(result.body.error.code, 'INVALID_PROTOCOL');

  result = await userA.request(`/api/categories/${categoryId}`, { method: 'DELETE' });
  assert.equal(result.response.status, 204);
  result = await userA.request(`/api/bookmarks/${bookmarkId}`);
  assert.equal(result.body.bookmark.categoryName, '未分类');

  const directory = service.directory;
  await service.close(false);
  serviceClosed = true;
  const reopened = await startTestServerWithDirectory(directory);
  t.after(() => reopened.close());
  const restoredClient = createClient(reopened.baseUrl);
  result = await restoredClient.request('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: '用户一', password: 'password-1' }) });
  assert.equal(result.response.status, 200);
  result = await restoredClient.request('/api/bookmarks');
  assert.equal(result.body.bookmarks.length, 2);
});

/** 让持久化断言使用同一临时目录；测试服务关闭后路径仍可复用。 */
async function startTestServerWithDirectory(directory) {
  const app = createApp({
    dbPath: path.join(directory, 'app.sqlite'),
    sessionDbPath: path.join(directory, 'sessions.sqlite'),
    inviteCode: 'test-invite',
    sessionSecret: 'test-session-secret',
    sessionStore: new session.MemoryStore(),
    fetchAndExtract: async (url) => ({ title: '示例文章', markdown: '# 示例正文', finalUrl: url }),
  });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  const address = server.address();
  return {
    app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      app.locals.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('网址规范化、正文提取和内网地址拦截', async () => {
  const normalized = normalizeUrl('HTTPS://Example.COM:443/article#part');
  assert.equal(normalized.url, 'https://example.com/article');
  const extracted = extractMarkdown('<html><head><title>测试标题</title></head><body><article><h1>正文标题</h1><p>正文内容</p></article></body></html>', normalized.url);
  assert.match(extracted.markdown, /正文内容/);
  await assert.rejects(() => assertPublicUrl('http://127.0.0.1/'), (error) => error.code === 'PRIVATE_IP');
});

test('预置分类、规则匹配、标签接口和主动重新分类', async (t) => {
  const service = await startTestServer();
  t.after(() => service.close());
  const userA = createClient(service.baseUrl);
  const userB = createClient(service.baseUrl);
  let result = await userA.request('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: '分类用户', password: 'password-1', inviteCode: 'test-invite' }) });
  assert.equal(result.response.status, 201);
  const categories = (await userA.request('/api/categories')).body.categories;
  assert.deepEqual(categories.map((item) => item.name).sort(), ['AI / 机器学习', '学习教程', '产品设计', '技术开发', '新闻资讯', '未分类', '工具资源', '工作效率', '娱乐生活', '财经商业', '阅读文章'].sort());
  const defaultCategory = categories.find((item) => item.presetKey === 'uncategorized');
  const developmentCategory = categories.find((item) => item.presetKey === 'development');
  assert.ok(defaultCategory && developmentCategory);

  result = await userA.request('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: 'https://github.com/example/repository', categoryId: defaultCategory.id, tags: ['Node', ' node ', '教程'] }) });
  assert.equal(result.response.status, 201);
  assert.equal(result.body.bookmark.categoryId, developmentCategory.id);
  assert.equal(result.body.classification.matched, true);
  assert.deepEqual(result.body.bookmark.tags.sort(), ['Node', '教程'].sort());

  const custom = (await userA.request('/api/categories', { method: 'POST', body: JSON.stringify({ name: '手动收藏' }) })).body.category;
  result = await userA.request('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: 'https://openai.com/research', categoryId: custom.id, tags: ['AI'] }) });
  assert.equal(result.body.bookmark.categoryName, '手动收藏');
  const manuallyCategorizedBookmarkId = result.body.bookmark.id;
  result = await userA.request('/api/tags');
  assert.equal(result.body.tags.find((tag) => tag.tag === 'AI').count, 1);

  result = await userA.request(`/api/bookmarks/${manuallyCategorizedBookmarkId}/recategorize`, { method: 'POST' });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.bookmark.categoryName, 'AI / 机器学习');

  result = await userB.request('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: '分类用户二', password: 'password-2', inviteCode: 'test-invite' }) });
  assert.equal(result.response.status, 201);
  result = await userB.request('/api/tags');
  assert.deepEqual(result.body.tags, []);

  const classifierResult = classifyBookmark({
    url: 'https://example.com/sdk',
    title: 'Node.js 教程',
    markdown: '',
    categories: categories.map((category) => ({ ...category, preset_key: category.presetKey })),
  });
  assert.equal(classifierResult.ruleKey, 'development');
});

test('首屏为空时可抓取同源脚本声明的动态章节', async () => {
  const resources = new Map([
    ['https://example.com/', '<html><head><title>动态教程</title></head><body><main id="contentBody"></main><script src="/main.js"></script></body></html>'],
    ['https://example.com/main.js', "const chapters = [{ file: 'chapters/one.html' }, { file: 'chapters/two.html' }];"],
    ['https://example.com/chapters/one.html', '<h1>第一章</h1><p>第一章正文内容。</p>'],
    ['https://example.com/chapters/two.html', '<h1>第二章</h1><p>第二章正文内容。</p>'],
  ]);
  const mockFetch = async (url) => {
    const body = resources.get(String(url));
    if (!body) return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
    const contentType = String(url).endsWith('.js') ? 'application/javascript' : 'text/html';
    return new Response(body, { status: 200, headers: { 'content-type': contentType } });
  };

  const result = await fetchAndExtract('https://example.com/', mockFetch);
  assert.equal(result.title, '动态教程');
  assert.match(result.markdown, /第一章正文内容/);
  assert.match(result.markdown, /第二章正文内容/);
});
