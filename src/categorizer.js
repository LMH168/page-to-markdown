// 本文件使用轻量、可解释的关键词规则为收藏推荐预置分类，不依赖外部服务。

const { DEFAULT_CATEGORY_KEY } = require('./db');

const RULES = [
  { key: 'development', domain: ['github.com', 'gitlab.com', 'npmjs.com', 'developer', 'api'], path: ['code', 'sdk', 'repository', 'programming'], text: ['javascript', 'typescript', 'node.js', 'python', '开发'] },
  { key: 'ai', domain: ['openai.com', 'huggingface.co', 'anthropic.com', 'ai.', 'llm'], path: ['machine-learning', 'deep-learning', 'generative-ai', 'model'], text: ['artificial intelligence', 'machine learning', 'large language model', '人工智能', '机器学习'] },
  { key: 'learning', domain: ['coursera.org', 'udemy.com', 'khanacademy.org'], path: ['docs', 'document', 'tutorial', 'course', 'learn'], text: ['tutorial', 'course', 'lesson', '教程', '课程', '学习'] },
  { key: 'product-design', domain: ['figma.com', 'behance.net', 'dribbble.com'], path: ['design', 'ux', 'ui'], text: ['product design', 'user experience', '用户体验', '产品设计'] },
  { key: 'news', domain: ['news.', 'nytimes.com', 'reuters.com', 'bbc.com'], path: ['news', 'press', 'breaking'], text: ['breaking news', '新闻', '时事'] },
  { key: 'reading', domain: [], path: ['article', 'essay', 'blog', 'post', 'book'], text: ['article', 'essay', 'reading', '文章', '阅读', '随笔'] },
  { key: 'tools', domain: ['tools.', 'producthunt.com'], path: ['tool', 'tools', 'download', 'resource'], text: ['tool', 'resource', '工具', '资源'] },
  { key: 'productivity', domain: ['notion.so', 'todoist.com'], path: ['productivity', 'workflow', 'todo'], text: ['productivity', 'workflow', '工作效率', '效率'] },
  { key: 'business', domain: ['finance.', 'bloomberg.com', 'wsj.com'], path: ['finance', 'market', 'business', 'stock'], text: ['finance', 'business', 'market', '财经', '商业', '股票'] },
  { key: 'life', domain: ['youtube.com', 'netflix.com', 'spotify.com'], path: ['game', 'movie', 'music', 'travel', 'life'], text: ['game', 'movie', 'music', 'travel', '娱乐', '音乐', '旅行'] },
];

const FIELD_WEIGHTS = { domain: 5, path: 4, title: 3, body: 1 };
const PRIORITY = RULES.map((rule) => rule.key);

/** 将分类输入文本统一成大小写不敏感的可匹配字符串。 */
function normalizeText(value) {
  return String(value || '').normalize('NFC').toLowerCase();
}

/** 判断主机是否命中域名本身或其子域名，避免 examplegithub.com 误命中 github.com。 */
function matchesDomain(host, keyword) {
  return host === keyword || host.endsWith(`.${keyword}`) || host.includes(keyword);
}

/** 根据 URL、标题和正文计算分类分数，并返回命中的字段。 */
function classifyBookmark({ url, title, markdown, categories }) {
  let parsed;
  try { parsed = new URL(url); } catch { return fallbackResult(categories, 'invalid-url'); }
  const host = normalizeText(parsed.hostname);
  const path = normalizeText(parsed.pathname);
  const titleText = normalizeText(title);
  const bodyText = normalizeText(markdown).slice(0, 10000);
  const available = new Map((categories || []).map((category) => [category.preset_key || category.presetKey, category]));
  const candidates = [];
  for (const rule of RULES) {
    if (!available.has(rule.key)) continue;
    const hits = [];
    if (rule.domain.some((keyword) => matchesDomain(host, normalizeText(keyword)))) hits.push('domain');
    if (rule.path.some((keyword) => path.includes(normalizeText(keyword)))) hits.push('path');
    if (rule.text.some((keyword) => titleText.includes(normalizeText(keyword)))) hits.push('title');
    if (rule.text.some((keyword) => bodyText.includes(normalizeText(keyword)))) hits.push('body');
    const score = hits.reduce((sum, field) => sum + FIELD_WEIGHTS[field], 0);
    if (score >= 3) candidates.push({ rule, score, hits });
  }
  candidates.sort((a, b) => b.score - a.score || PRIORITY.indexOf(a.rule.key) - PRIORITY.indexOf(b.rule.key));
  const winner = candidates[0];
  if (!winner) return fallbackResult(categories, 'no-match');
  const category = available.get(winner.rule.key);
  return { category, matched: true, score: winner.score, matchedFields: winner.hits, ruleKey: winner.rule.key };
}

/** 找不到可靠规则或目标分类被删除时，统一回退到未分类。 */
function fallbackResult(categories, reason) {
  const category = (categories || []).find((item) => (item.preset_key || item.presetKey) === DEFAULT_CATEGORY_KEY)
    || (categories || []).find((item) => item.name === '未分类');
  return { category, matched: false, score: 0, matchedFields: [], ruleKey: null, reason };
}

module.exports = { RULES, classifyBookmark, fallbackResult };
