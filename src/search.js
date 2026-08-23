// 本文件负责解析收藏搜索框中的普通关键词和结构化条件，不执行数据库查询。

const STRUCTURED_KEYS = new Set(['tag', 'category', 'status', 'is']);

/** 搜索查询错误使用稳定 code，供 API 统一返回 422。 */
class SearchQueryError extends Error {
  constructor(message, code = 'INVALID_SEARCH_QUERY') {
    super(message);
    this.name = 'SearchQueryError';
    this.code = code;
  }
}

/**
 * 将输入按空格切分，同时保留双引号中的空格；支持反斜杠转义引号。
 * 解析器不支持 AND/OR 等复杂布尔语法，避免把用户输入当作 SQLite 语句。
 */
function tokenizeSearchInput(input) {
  const source = String(input || '').normalize('NFC').trim();
  const tokens = [];
  let buffer = '';
  let quote = false;
  let escaped = false;

  for (const character of source) {
    if (escaped) {
      buffer += character;
      escaped = false;
      continue;
    }
    if (quote && character === '\\') {
      escaped = true;
      continue;
    }
    if (character === '"') {
      quote = !quote;
      continue;
    }
    if (!quote && /\s/u.test(character)) {
      if (buffer) {
        tokens.push(buffer);
        buffer = '';
      }
      continue;
    }
    buffer += character;
  }
  if (escaped) buffer += '\\';
  if (quote) throw new SearchQueryError('搜索条件引号未闭合');
  if (buffer) tokens.push(buffer);
  return tokens;
}

/** 对单个结构化条件做长度和空值校验，避免异常大的搜索请求。 */
function normalizeSearchValue(value, key) {
  const normalized = String(value || '').trim().normalize('NFC');
  if (!normalized) throw new SearchQueryError(`${key}: 后必须填写搜索值`);
  if ([...normalized].length > 100) throw new SearchQueryError('单个搜索条件不能超过 100 个字符');
  return normalized;
}

/**
 * 解析搜索语法：未知 key 保留为普通关键词，已知 key 的非法值返回稳定错误。
 * 返回的 textTokens 会同时用于 FTS 和 LIKE 兜底，结构化条件由调用方组合 SQL。
 */
function parseSearchQuery(input) {
  const result = {
    textTokens: [],
    text: '',
    tags: [],
    categories: [],
    statuses: [],
    isStarred: null,
    isPinned: null,
  };

  for (const token of tokenizeSearchInput(input)) {
    const separator = token.indexOf(':');
    if (separator < 1) {
      result.textTokens.push(token);
      continue;
    }
    const key = token.slice(0, separator).toLowerCase();
    if (!STRUCTURED_KEYS.has(key)) {
      // 未知操作符不报错，按普通文本搜索，行为对旧用户输入保持兼容。
      result.textTokens.push(token);
      continue;
    }
    const value = normalizeSearchValue(token.slice(separator + 1), key);
    if (key === 'tag') result.tags.push(value);
    else if (key === 'category') result.categories.push(value);
    else if (key === 'status') {
      if (!['unread', 'reading', 'read', 'archived'].includes(value)) throw new SearchQueryError('status: 的值不合法', 'INVALID_SEARCH_STATUS');
      result.statuses.push(value);
    } else if (key === 'is') {
      if (value === 'starred') result.isStarred = 1;
      else if (value === 'pinned') result.isPinned = 1;
      else throw new SearchQueryError('is: 只支持 starred 或 pinned', 'INVALID_SEARCH_IS');
    }
  }
  result.text = result.textTokens.join(' ');
  return result;
}

/** 将普通关键词安全转换为 FTS5 MATCH 表达式，不允许用户注入 FTS 运算符。 */
function buildFtsQuery(textTokens) {
  return (Array.isArray(textTokens) ? textTokens : []).map((token) => `"${String(token).replaceAll('"', '""')}"`).join(' AND ');
}

module.exports = { SearchQueryError, tokenizeSearchInput, parseSearchQuery, buildFtsQuery };
