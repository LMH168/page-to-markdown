// 本文件创建 Express 应用，集中实现认证、分类、收藏 API 以及安全的 Markdown 阅读数据。

const path = require('node:path');
const express = require('express');
const session = require('express-session');
const SqliteSessionStore = require('better-sqlite3-session-store')(session);
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const { marked } = require('marked');
const sanitizeHtml = require('sanitize-html');
const {
  createDatabase,
  DEFAULT_CATEGORY_NAME,
  DEFAULT_CATEGORY_KEY,
  ensurePresetCategories,
  ensurePresetCategoriesForAllUsers,
  BOOKMARK_STATUSES,
  isFts5Available,
  syncBookmarkSearchIndex,
  removeBookmarkSearchIndex,
} = require('./db');
const { classifyBookmark } = require('./categorizer');
const { FetchError, fetchAndExtract, normalizeUrl } = require('./fetcher');
const { SearchQueryError, parseSearchQuery, buildFtsQuery } = require('./search');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const MAX_RENDERED_MARKDOWN_CHARS = 120_000;

/**
 * 统一返回 API 错误，确保前端可以按 code 稳定处理失败状态。
 */
function sendError(res, status, code, message, extra = {}) {
  return res.status(status).json({ error: { code, message, ...extra } });
}

/**
 * 规范化用户名并执行字符数和字符集校验。
 */
function normalizeUsername(input) {
  const username = String(input || '').trim().normalize('NFC');
  const characterCount = [...username].length;
  if (characterCount < 3 || characterCount > 32) throw new ValidationError('用户名长度必须为 3-32 个字符', 'INVALID_USERNAME');
  if (!/^[\p{L}\p{N}_]+$/u.test(username)) throw new ValidationError('用户名只能包含中文、英文、数字和下划线', 'INVALID_USERNAME');
  return { display: username, key: username.toLowerCase() };
}

/**
 * 规范化标签数组，去除空值和重复项并限制单次输入规模。
 */
function normalizeTags(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 20) throw new ValidationError('标签必须是最多 20 个字符串', 'INVALID_TAGS');
  const tags = [];
  for (const rawTag of input) {
    const tag = String(rawTag || '').trim().normalize('NFC');
    if (!tag) continue;
    if ([...tag].length > 40) throw new ValidationError('单个标签不能超过 40 个字符', 'INVALID_TAG');
    if (!tags.some((item) => item.toLowerCase() === tag.toLowerCase())) tags.push(tag);
  }
  return tags;
}

/**
 * 校验密码长度，避免过短密码和不受控的大输入。
 */
function validatePassword(input, fieldName = '密码') {
  const password = String(input || '');
  const characterCount = [...password].length;
  if (characterCount < 8 || characterCount > 128) throw new ValidationError(`${fieldName}长度必须为 8-128 个字符`, 'INVALID_PASSWORD');
  return password;
}

/**
 * 校验分类名称，默认分类由系统保护，其他分类由用户管理。
 */
function validateCategoryName(input) {
  const name = String(input || '').trim().normalize('NFC');
  if (!name || [...name].length > 50) throw new ValidationError('分类名称不能为空且不能超过 50 个字符', 'INVALID_CATEGORY');
  return name;
}

/** 校验收藏阅读状态，避免数据库写入未定义枚举值。 */
function validateBookmarkStatus(input) {
  const status = String(input || '').trim();
  if (!BOOKMARK_STATUSES.includes(status)) throw new ValidationError('阅读状态不合法', 'INVALID_BOOKMARK_STATUS');
  return status;
}

/** 校验星标和置顶字段必须是明确布尔值，避免字符串被隐式转换。 */
function validateBookmarkBoolean(input, fieldName) {
  if (typeof input !== 'boolean') throw new ValidationError(`${fieldName}必须是布尔值`, 'INVALID_BOOKMARK_FLAG');
  return input;
}

class ValidationError extends Error {
  constructor(message, code = 'VALIDATION_ERROR') {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
  }
}

/**
 * 读取当前用户的安全摘要，不向客户端暴露密码哈希等敏感字段。
 */
function safeUser(row) {
  return { id: Number(row.id), username: row.username };
}

/**
 * 为当前用户获取分类，统一执行资源归属校验。
 */
function getUserCategory(db, userId, categoryId) {
  const category = db.prepare('SELECT id, user_id, name, preset_key FROM categories WHERE id = ? AND user_id = ?').get(categoryId, userId);
  if (!category) throw new ValidationError('分类不存在或无权访问', 'CATEGORY_NOT_FOUND');
  return category;
}

/**
 * 获取用户的默认“未分类”，所有收藏都必须归属一个分类。
 */
function getDefaultCategory(db, userId) {
  const category = db.prepare('SELECT id, user_id, name, preset_key FROM categories WHERE user_id = ? AND (preset_key = ? OR name = ? COLLATE NOCASE) ORDER BY CASE WHEN preset_key = ? THEN 0 ELSE 1 END LIMIT 1').get(userId, DEFAULT_CATEGORY_KEY, DEFAULT_CATEGORY_NAME, DEFAULT_CATEGORY_KEY);
  if (!category) throw new Error('用户缺少默认分类');
  return category;
}

/**
 * 将数据库收藏行转换为 API 返回对象，并附加标签和阅读 HTML。
 */
function serializeBookmark(db, row, includeRendered = false, includeMarkdown = includeRendered) {
  const tags = db.prepare('SELECT tag FROM bookmark_tags WHERE bookmark_id = ? ORDER BY tag COLLATE NOCASE').all(row.id).map((item) => item.tag);
  const result = {
    id: Number(row.id),
    url: row.url,
    title: row.title,
    categoryId: Number(row.category_id),
    categoryName: row.category_name,
    categoryPresetKey: row.category_preset_key || null,
    tags,
    fetchStatus: row.fetch_status,
    fetchError: row.fetch_error,
    fetchedAt: row.fetched_at,
    status: row.status || 'unread',
    isStarred: Boolean(row.is_starred),
    isPinned: Boolean(row.is_pinned),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  // 列表只需要摘要；完整 Markdown 仅在详情接口返回，避免长正文拖慢列表刷新。
  if (includeMarkdown) result.markdown = row.markdown;
  if (includeRendered) {
    const markdown = row.markdown || '';
    const previewMarkdown = markdown.length > MAX_RENDERED_MARKDOWN_CHARS
      ? `${markdown.slice(0, MAX_RENDERED_MARKDOWN_CHARS)}\n\n> 正文较长，阅读预览仅显示前 ${MAX_RENDERED_MARKDOWN_CHARS} 个字符。完整内容仍保存在 Markdown 编辑区。`
      : markdown;
    result.renderedHtml = sanitizeHtml(marked.parse(previewMarkdown), {
      allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img']),
      allowedAttributes: { a: ['href', 'title', 'target', 'rel'], img: ['src', 'alt', 'title', 'width', 'height'] },
      allowedSchemes: ['http', 'https', 'mailto'],
    });
    result.renderedTruncated = markdown.length > MAX_RENDERED_MARKDOWN_CHARS;
    if (result.renderedTruncated) result.renderedPreviewLimit = MAX_RENDERED_MARKDOWN_CHARS;
  }
  return result;
}

/**
 * 通过用户 ID 获取收藏详情；不存在或不属于当前用户时返回 null。
 */
function findBookmark(db, userId, bookmarkId) {
  return db.prepare(`
    SELECT b.*, c.name AS category_name, c.preset_key AS category_preset_key
    FROM bookmarks b
    JOIN categories c ON c.id = b.category_id
    WHERE b.id = ? AND b.user_id = ?
  `).get(bookmarkId, userId);
}

/**
 * 为收藏写入标签，调用方应在事务中先清理旧标签。
 */
function insertTags(db, bookmarkId, tags) {
  const insert = db.prepare('INSERT INTO bookmark_tags (bookmark_id, tag) VALUES (?, ?)');
  for (const tag of tags) insert.run(bookmarkId, tag);
}

/** 校验批量操作 ID，拒绝空数组、重复 ID 和超过列表上限的请求。 */
function normalizeBulkBookmarkIds(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 100) {
    throw new ValidationError('收藏 ID 必须是 1-100 个整数', 'INVALID_BULK_IDS');
  }
  const ids = input.map((value) => {
    if (!Number.isInteger(value) || value < 1) throw new ValidationError('收藏 ID 必须是正整数', 'INVALID_BULK_IDS');
    return value;
  });
  if (new Set(ids).size !== ids.length) throw new ValidationError('收藏 ID 不能重复', 'INVALID_BULK_IDS');
  return ids;
}

/** 为批量 SQL 构造参数绑定占位符，避免把用户输入拼接进 SQL。 */
function buildPlaceholders(values) {
  return values.map(() => '?').join(', ');
}

/** 校验批量 ID 均属于当前用户；数量不一致时统一隐藏资源存在性。 */
function getUserBookmarksByIds(db, userId, ids) {
  const rows = db.prepare(`SELECT * FROM bookmarks WHERE user_id = ? AND id IN (${buildPlaceholders(ids)})`).all(userId, ...ids);
  if (rows.length !== ids.length) throw new ValidationError('收藏不存在或无权访问', 'BOOKMARK_NOT_FOUND');
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  return ids.map((id) => byId.get(id));
}

/** 合并单条收藏的标签增删请求，并保证每条收藏最多 20 个标签。 */
function applyBulkTagChanges(db, bookmarkId, currentTags, addTags, removeTags) {
  const removeKeys = new Set(removeTags.map((tag) => tag.toLowerCase()));
  const nextTags = currentTags.filter((tag) => !removeKeys.has(tag.toLowerCase()));
  for (const tag of addTags) {
    if (!nextTags.some((current) => current.toLowerCase() === tag.toLowerCase())) nextTags.push(tag);
  }
  if (nextTags.length > 20) throw new ValidationError('每条收藏最多保留 20 个标签', 'INVALID_TAGS');
  db.prepare('DELETE FROM bookmark_tags WHERE bookmark_id = ?').run(bookmarkId);
  insertTags(db, bookmarkId, nextTags);
}

/** 解析列表接口中的布尔筛选参数，非法值统一返回稳定校验错误。 */
function parseBookmarkFilterBoolean(value, fieldName) {
  if (value === undefined || value === null || value === '') return null;
  if (value === 'true') return 1;
  if (value === 'false') return 0;
  throw new ValidationError(`${fieldName}筛选参数不合法`, 'INVALID_BOOKMARK_FLAG');
}

/** 将结构化分类名称解析为当前用户的分类 ID，避免通过分类名跨用户泄露资源。 */
function resolveSearchCategoryIds(db, userId, names) {
  const ids = [];
  for (const name of names) {
    const category = db.prepare('SELECT id FROM categories WHERE user_id = ? AND name = ? COLLATE NOCASE').get(userId, name);
    if (!category) throw new ValidationError('分类不存在或无权访问', 'CATEGORY_NOT_FOUND');
    ids.push(Number(category.id));
  }
  return ids;
}

/**
 * 构造搜索基础条件，并把结构化语法转换成参数绑定 SQL。
 * 普通关键词的 FTS 和 LIKE 查询在此基础条件之上合并，始终保留当前用户隔离。
 */
function buildBookmarkSearchPlan(db, userId, query, queryParams = {}) {
  const parsed = parseSearchQuery(query);
  const conditions = ['b.user_id = ?'];
  const params = [userId];

  if (queryParams.category !== undefined && queryParams.category !== '') {
    if (!/^\d+$/u.test(String(queryParams.category))) throw new ValidationError('分类筛选参数不合法', 'INVALID_CATEGORY');
    const categoryId = Number(queryParams.category);
    if (!Number.isSafeInteger(categoryId) || categoryId < 1) throw new ValidationError('分类筛选参数不合法', 'INVALID_CATEGORY');
    if (!db.prepare('SELECT id FROM categories WHERE id = ? AND user_id = ?').get(categoryId, userId)) throw new ValidationError('分类不存在或无权访问', 'CATEGORY_NOT_FOUND');
    conditions.push('b.category_id = ?');
    params.push(categoryId);
  }

  if (queryParams.tag !== undefined && queryParams.tag !== '') {
    conditions.push('EXISTS (SELECT 1 FROM bookmark_tags filter_tags WHERE filter_tags.bookmark_id = b.id AND lower(filter_tags.tag) = ?)');
    params.push(String(queryParams.tag).trim().normalize('NFC').toLowerCase());
  }

  const status = queryParams.status ? validateBookmarkStatus(queryParams.status) : null;
  if (status) {
    conditions.push('b.status = ?');
    params.push(status);
  }
  const starred = parseBookmarkFilterBoolean(queryParams.starred, '星标');
  const pinned = parseBookmarkFilterBoolean(queryParams.pinned, '置顶');
  if (starred !== null) {
    conditions.push('b.is_starred = ?');
    params.push(starred);
  }
  if (pinned !== null) {
    conditions.push('b.is_pinned = ?');
    params.push(pinned);
  }

  const structuredCategoryIds = resolveSearchCategoryIds(db, userId, parsed.categories);
  if (structuredCategoryIds.length) {
    conditions.push(`b.category_id IN (${structuredCategoryIds.map(() => '?').join(', ')})`);
    params.push(...structuredCategoryIds);
  }
  if (parsed.tags.length) {
    for (const tag of parsed.tags) {
      conditions.push('EXISTS (SELECT 1 FROM bookmark_tags structured_tags WHERE structured_tags.bookmark_id = b.id AND lower(structured_tags.tag) = ?)');
      params.push(tag.toLowerCase());
    }
  }
  if (parsed.statuses.length) {
    conditions.push(`b.status IN (${parsed.statuses.map(() => '?').join(', ')})`);
    params.push(...parsed.statuses);
  }
  if (parsed.isStarred !== null) {
    conditions.push('b.is_starred = ?');
    params.push(parsed.isStarred);
  }
  if (parsed.isPinned !== null) {
    conditions.push('b.is_pinned = ?');
    params.push(parsed.isPinned);
  }

  return { userId, parsed, conditions, params };
}

/** 组合 FTS 和 LIKE 结果，并在 FTS 查询异常时自动重试纯 LIKE 路径。 */
function loadBookmarkSearchResults(db, plan) {
  const execute = (useFts) => {
    const { userId, parsed, conditions, params } = plan;
    const finalConditions = [...conditions];
    const finalParams = [...params];
    if (parsed.textTokens.length) {
      const likeConditions = [];
      const likeParams = [];
      for (const token of parsed.textTokens) {
        const search = `%${token.toLowerCase()}%`;
        likeConditions.push(`(lower(b.title) LIKE ? OR lower(b.url) LIKE ? OR lower(b.markdown) LIKE ? OR EXISTS (
          SELECT 1 FROM bookmark_tags like_tags WHERE like_tags.bookmark_id = b.id AND lower(like_tags.tag) LIKE ?
        ))`);
        likeParams.push(search, search, search, search);
      }
      const likeSql = `(${likeConditions.join(' AND ')})`;
      if (useFts) {
        finalConditions.push(`(EXISTS (
          SELECT 1 FROM bookmark_search
          WHERE bookmark_id = b.id AND user_id = ? AND bookmark_search MATCH ?
        ) OR ${likeSql})`);
        finalParams.push(userId, buildFtsQuery(parsed.textTokens), ...likeParams);
      } else {
        finalConditions.push(likeSql);
        finalParams.push(...likeParams);
      }
    }
    return db.prepare(`
      SELECT DISTINCT b.*, c.name AS category_name, c.preset_key AS category_preset_key
      FROM bookmarks b
      JOIN categories c ON c.id = b.category_id
      WHERE ${finalConditions.join(' AND ')}
      ORDER BY b.is_pinned DESC, b.updated_at DESC
      LIMIT 100
    `).all(...finalParams).map((row) => serializeBookmark(db, row));
  };

  if (!plan.parsed.textTokens.length || !isFts5Available(db)) return execute(false);
  try {
    return execute(true);
  } catch (error) {
    console.warn(`[search] FTS5 查询失败，将使用 LIKE 搜索：${error.message}`);
    return execute(false);
  }
}

/**
 * 创建应用实例，测试和正式服务都通过此函数注入数据库及抓取依赖。
 */
function createApp(options = {}) {
  const db = options.db || createDatabase(options.dbPath || process.env.DB_PATH || './data/app.sqlite', options.dbOptions || {});
  // 服务启动时只为尚未初始化的历史用户补齐分类，避免恢复用户主动删除的预置分类。
  ensurePresetCategoriesForAllUsers(db);
  const sessionPath = options.sessionDbPath || process.env.SESSION_DB_PATH || './data/sessions.sqlite';
  const sessionDb = options.sessionDb || new Database(sessionPath);
  const inviteCode = options.inviteCode ?? process.env.APP_INVITE_CODE;
  const sessionSecret = options.sessionSecret ?? process.env.SESSION_SECRET;
  if (!inviteCode) throw new Error('缺少 APP_INVITE_CODE');
  if (!sessionSecret) throw new Error('缺少 SESSION_SECRET');
  const fetchPage = options.fetchAndExtract || fetchAndExtract;
  const app = express();
  const store = options.sessionStore || new SqliteSessionStore({
    client: sessionDb,
    expired: { clear: true, intervalMs: 15 * 60 * 1000 },
  });

  app.locals.db = db;
  app.locals.sessionDb = sessionDb;
  app.locals.close = () => {
    if (!options.db) db.close();
    if (!options.sessionDb) sessionDb.close();
  };

  // Markdown 编辑允许到 2 MiB，JSON 请求上限略高于此值以容纳字段和标签。
  app.use(express.json({ limit: '3mb' }));
  app.use(session({
    store,
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: SESSION_MAX_AGE,
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
    },
  }));

  /** 统一认证中间件，所有私有资源必须经过当前用户检查。 */
  function requireAuth(req, res, next) {
    if (!req.session.userId) return sendError(res, 401, 'UNAUTHORIZED', '请先登录');
    return next();
  }

  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

  app.post('/api/auth/register', (req, res, next) => {
    try {
      const username = normalizeUsername(req.body?.username);
      const password = validatePassword(req.body?.password);
      if (req.body?.inviteCode !== inviteCode) return sendError(res, 403, 'INVALID_INVITE_CODE', '邀请码不正确');
      const now = new Date().toISOString();
      const passwordHash = bcrypt.hashSync(password, 12);
      const createUser = db.transaction(() => {
        const result = db.prepare('INSERT INTO users (username, username_key, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(username.display, username.key, passwordHash, now, now);
        const userId = Number(result.lastInsertRowid);
        return db.prepare('SELECT id, username FROM users WHERE id = ?').get(userId);
      });
      const user = createUser();
      ensurePresetCategories(db, user.id, now);
      req.session.userId = user.id;
      return res.status(201).json({ user: safeUser(user) });
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return sendError(res, 409, 'USERNAME_TAKEN', '用户名已存在');
      return next(error);
    }
  });

  app.post('/api/auth/login', (req, res, next) => {
    try {
      const username = normalizeUsername(req.body?.username);
      const password = String(req.body?.password || '');
      const user = db.prepare('SELECT id, username, password_hash FROM users WHERE username_key = ?').get(username.key);
      if (!user || !bcrypt.compareSync(password, user.password_hash)) return sendError(res, 401, 'INVALID_CREDENTIALS', '用户名或密码不正确');
      req.session.userId = user.id;
      return res.json({ user: safeUser(user) });
    } catch (error) {
      if (error instanceof ValidationError) return sendError(res, 422, error.code, error.message);
      return next(error);
    }
  });

  app.post('/api/auth/logout', (req, res, next) => {
    req.session.destroy((error) => {
      if (error) return next(error);
      res.clearCookie('connect.sid');
      return res.status(204).end();
    });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    const user = db.prepare('SELECT id, username FROM users WHERE id = ?').get(req.session.userId);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', '登录状态已失效');
    return res.json({ user: safeUser(user) });
  });

  app.patch('/api/auth/password', requireAuth, (req, res, next) => {
    try {
      const currentPassword = String(req.body?.currentPassword || '');
      const newPassword = validatePassword(req.body?.newPassword, '新密码');
      const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.session.userId);
      if (!user || !bcrypt.compareSync(currentPassword, user.password_hash)) return sendError(res, 403, 'INVALID_PASSWORD', '当前密码不正确');
      db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(bcrypt.hashSync(newPassword, 12), new Date().toISOString(), req.session.userId);
      return res.status(204).end();
    } catch (error) {
      if (error instanceof ValidationError) return sendError(res, 422, error.code, error.message);
      return next(error);
    }
  });

  app.get('/api/categories', requireAuth, (req, res) => {
    const categories = db.prepare('SELECT id, name, preset_key AS presetKey, created_at AS createdAt, updated_at AS updatedAt FROM categories WHERE user_id = ? ORDER BY CASE WHEN preset_key = ? THEN 0 ELSE 1 END, name COLLATE NOCASE').all(req.session.userId, DEFAULT_CATEGORY_KEY);
    return res.json({ categories: categories.map((category) => ({ ...category, id: Number(category.id) })) });
  });

  /** 返回当前用户已有标签及使用次数，供标签联想使用。 */
  app.get('/api/tags', requireAuth, (req, res) => {
    const query = String(req.query.q || '').trim().normalize('NFC').toLowerCase();
    const requestedLimit = Number(req.query.limit || 30);
    const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 50) : 30;
    const search = `%${query}%`;
    const tags = db.prepare(`
      SELECT bt.tag, COUNT(*) AS count
      FROM bookmark_tags bt
      JOIN bookmarks b ON b.id = bt.bookmark_id
      WHERE b.user_id = ? AND (? = '' OR lower(bt.tag) LIKE ?)
      GROUP BY lower(bt.tag)
      ORDER BY count DESC, bt.tag COLLATE NOCASE
      LIMIT ?
    `).all(req.session.userId, query, search, limit);
    return res.json({ tags: tags.map((tag) => ({ tag: tag.tag, count: Number(tag.count) })) });
  });

  app.post('/api/categories', requireAuth, (req, res, next) => {
    try {
      const name = validateCategoryName(req.body?.name);
      if (name.toLowerCase() === DEFAULT_CATEGORY_NAME.toLowerCase()) return sendError(res, 409, 'CATEGORY_EXISTS', '默认分类已存在');
      const now = new Date().toISOString();
      const result = db.prepare('INSERT INTO categories (user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(req.session.userId, name, now, now);
      return res.status(201).json({ category: { id: Number(result.lastInsertRowid), name, presetKey: null } });
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return sendError(res, 409, 'CATEGORY_EXISTS', '分类已存在');
      if (error instanceof ValidationError) return sendError(res, 422, error.code, error.message);
      return next(error);
    }
  });

  app.patch('/api/categories/:id', requireAuth, (req, res, next) => {
    try {
      const category = getUserCategory(db, req.session.userId, Number(req.params.id));
      if (category.preset_key === DEFAULT_CATEGORY_KEY) return sendError(res, 409, 'DEFAULT_CATEGORY_PROTECTED', '默认分类不能重命名');
      const name = validateCategoryName(req.body?.name);
      const now = new Date().toISOString();
      db.prepare('UPDATE categories SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(name, now, category.id, req.session.userId);
      return res.json({ category: { id: Number(category.id), name } });
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return sendError(res, 409, 'CATEGORY_EXISTS', '分类已存在');
      if (error instanceof ValidationError) return sendError(res, error.code === 'CATEGORY_NOT_FOUND' ? 404 : 422, error.code, error.message);
      return next(error);
    }
  });

  app.delete('/api/categories/:id', requireAuth, (req, res, next) => {
    try {
      const category = getUserCategory(db, req.session.userId, Number(req.params.id));
      if (category.preset_key === DEFAULT_CATEGORY_KEY) return sendError(res, 409, 'DEFAULT_CATEGORY_PROTECTED', '默认分类不能删除');
      const fallback = getDefaultCategory(db, req.session.userId);
      const remove = db.transaction(() => {
        db.prepare('UPDATE bookmarks SET category_id = ?, updated_at = ? WHERE category_id = ? AND user_id = ?').run(fallback.id, new Date().toISOString(), category.id, req.session.userId);
        db.prepare('DELETE FROM categories WHERE id = ? AND user_id = ?').run(category.id, req.session.userId);
      });
      remove();
      return res.status(204).end();
    } catch (error) {
      if (error instanceof ValidationError) return sendError(res, 404, error.code, error.message);
      return next(error);
    }
  });

  app.get('/api/bookmarks', requireAuth, (req, res, next) => {
    try {
      const plan = buildBookmarkSearchPlan(db, req.session.userId, req.query.q || '', req.query);
      return res.json({ bookmarks: loadBookmarkSearchResults(db, plan) });
    } catch (error) {
      if (error instanceof SearchQueryError || error instanceof ValidationError) {
        return sendError(res, 422, error.code, error.message);
      }
      return next(error);
    }
  });

  app.post('/api/bookmarks', requireAuth, async (req, res, next) => {
    try {
      const { url, normalizedUrl } = normalizeUrl(req.body?.url);
      const duplicate = db.prepare('SELECT id FROM bookmarks WHERE user_id = ? AND normalized_url = ?').get(req.session.userId, normalizedUrl);
      if (duplicate) return sendError(res, 409, 'DUPLICATE_URL', '该网址已经收藏', { existingId: Number(duplicate.id) });
      const requestedCategory = req.body?.categoryId ? getUserCategory(db, req.session.userId, Number(req.body.categoryId)) : getDefaultCategory(db, req.session.userId);
      const tags = normalizeTags(req.body?.tags);
      const manualMarkdown = String(req.body?.markdown || '').trim();
      let title = '';
      let markdown = manualMarkdown;
      let fetchStatus = 'pending';
      let fetchError = '';
      let fetchedAt = null;
      try {
        const result = await fetchPage(url);
        title = result.title;
        markdown = result.markdown;
        fetchStatus = 'success';
        fetchedAt = new Date().toISOString();
      } catch (error) {
        if (error instanceof FetchError && ['INVALID_URL', 'INVALID_PROTOCOL', 'PRIVATE_HOST', 'PRIVATE_IP', 'DNS_FAILED'].includes(error.code)) {
          return sendError(res, 422, error.code, error.message);
        }
        title = error.title || new URL(url).hostname;
        fetchStatus = 'failed';
        fetchError = error.message || '网页抓取失败';
      }
      let category = requestedCategory;
      let classification = { matched: false, score: 0, matchedFields: [], ruleKey: null, reason: 'manual-category' };
      if (requestedCategory.preset_key === DEFAULT_CATEGORY_KEY) {
        const categories = db.prepare('SELECT id, user_id, name, preset_key FROM categories WHERE user_id = ?').all(req.session.userId);
        classification = classifyBookmark({ url, title, markdown, categories });
        if (classification.category) category = classification.category;
      }
      const now = new Date().toISOString();
      const create = db.transaction(() => {
        const result = db.prepare(`
          INSERT INTO bookmarks (user_id, category_id, url, normalized_url, title, markdown, fetch_status, fetch_error, fetched_at, status, is_starred, is_pinned, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread', 0, 0, ?, ?)
        `).run(req.session.userId, category.id, url, normalizedUrl, title, markdown, fetchStatus, fetchError, fetchedAt, now, now);
        const bookmarkId = Number(result.lastInsertRowid);
        insertTags(db, bookmarkId, tags);
        syncBookmarkSearchIndex(db, bookmarkId);
        return findBookmark(db, req.session.userId, bookmarkId);
      });
      const created = create();
      return res.status(201).json({
        bookmark: serializeBookmark(db, created, true),
        classification: {
          matched: Boolean(classification.matched),
          score: classification.score || 0,
          matchedFields: classification.matchedFields || [],
          ruleKey: classification.ruleKey || null,
        },
      });
    } catch (error) {
      if (error instanceof ValidationError || error instanceof FetchError) return sendError(res, 422, error.code, error.message);
      return next(error);
    }
  });

  /** 在单个 SQLite 事务中批量更新收藏，保证用户归属和字段变更原子完成。 */
  app.patch('/api/bookmarks/bulk', requireAuth, (req, res, next) => {
    try {
      const ids = normalizeBulkBookmarkIds(req.body?.ids);
      const changes = req.body?.changes;
      if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new ValidationError('批量变更必须是对象', 'INVALID_BULK_CHANGES');
      const allowedKeys = new Set(['status', 'isStarred', 'isPinned', 'categoryId', 'addTags', 'removeTags']);
      const changeKeys = Object.keys(changes);
      if (!changeKeys.length || changeKeys.some((key) => !allowedKeys.has(key))) throw new ValidationError('包含不支持的批量变更字段', 'INVALID_BULK_CHANGES');
      const status = changes.status === undefined ? undefined : validateBookmarkStatus(changes.status);
      const isStarred = changes.isStarred === undefined ? undefined : validateBookmarkBoolean(changes.isStarred, '星标');
      const isPinned = changes.isPinned === undefined ? undefined : validateBookmarkBoolean(changes.isPinned, '置顶');
      const category = changes.categoryId === undefined ? undefined : getUserCategory(db, req.session.userId, Number(changes.categoryId));
      const addTags = changes.addTags === undefined ? [] : normalizeTags(changes.addTags);
      const removeTags = changes.removeTags === undefined ? [] : normalizeTags(changes.removeTags);
      const update = db.transaction(() => {
        const rows = getUserBookmarksByIds(db, req.session.userId, ids);
        const updateBookmark = db.prepare('UPDATE bookmarks SET category_id = ?, status = ?, is_starred = ?, is_pinned = ?, updated_at = ? WHERE id = ? AND user_id = ?');
        const readTags = db.prepare('SELECT tag FROM bookmark_tags WHERE bookmark_id = ? ORDER BY tag COLLATE NOCASE');
        const now = new Date().toISOString();
        for (const row of rows) {
          updateBookmark.run(
            category?.id ?? row.category_id,
            status ?? row.status,
            isStarred === undefined ? row.is_starred : (isStarred ? 1 : 0),
            isPinned === undefined ? row.is_pinned : (isPinned ? 1 : 0),
            now,
            row.id,
            req.session.userId,
          );
          if (changes.addTags !== undefined || changes.removeTags !== undefined) {
            applyBulkTagChanges(db, row.id, readTags.all(row.id).map((tag) => tag.tag), addTags, removeTags);
          }
          syncBookmarkSearchIndex(db, row.id);
        }
        return rows.length;
      });
      return res.json({ updated: update() });
    } catch (error) {
      if (error instanceof ValidationError) return sendError(res, error.code === 'BOOKMARK_NOT_FOUND' ? 404 : 422, error.code, error.message);
      return next(error);
    }
  });

  /** 在单个 SQLite 事务中批量删除当前用户的收藏，避免跨用户或部分删除。 */
  app.delete('/api/bookmarks/bulk', requireAuth, (req, res, next) => {
    try {
      const ids = normalizeBulkBookmarkIds(req.body?.ids);
      const remove = db.transaction(() => {
        const rows = getUserBookmarksByIds(db, req.session.userId, ids);
        for (const row of rows) removeBookmarkSearchIndex(db, row.id);
        return db.prepare(`DELETE FROM bookmarks WHERE user_id = ? AND id IN (${buildPlaceholders(ids)})`).run(req.session.userId, ...ids).changes;
      });
      return res.json({ deleted: remove() });
    } catch (error) {
      if (error instanceof ValidationError) return sendError(res, error.code === 'BOOKMARK_NOT_FOUND' ? 404 : 422, error.code, error.message);
      return next(error);
    }
  });

  app.get('/api/bookmarks/:id', requireAuth, (req, res) => {
    const row = findBookmark(db, req.session.userId, Number(req.params.id));
    if (!row) return sendError(res, 404, 'BOOKMARK_NOT_FOUND', '收藏不存在或无权访问');
    return res.json({ bookmark: serializeBookmark(db, row, true) });
  });

  app.patch('/api/bookmarks/:id', requireAuth, (req, res, next) => {
    try {
      const bookmarkId = Number(req.params.id);
      const current = findBookmark(db, req.session.userId, bookmarkId);
      if (!current) return sendError(res, 404, 'BOOKMARK_NOT_FOUND', '收藏不存在或无权访问');
      const title = req.body?.title === undefined ? current.title : String(req.body.title).trim();
      const markdown = req.body?.markdown === undefined ? current.markdown : String(req.body.markdown);
      const category = req.body?.categoryId === undefined ? { id: current.category_id } : getUserCategory(db, req.session.userId, Number(req.body.categoryId));
      const tags = req.body?.tags === undefined ? db.prepare('SELECT tag FROM bookmark_tags WHERE bookmark_id = ?').all(bookmarkId).map((item) => item.tag) : normalizeTags(req.body.tags);
      const status = req.body?.status === undefined ? current.status : validateBookmarkStatus(req.body.status);
      const isStarred = req.body?.isStarred === undefined ? Boolean(current.is_starred) : validateBookmarkBoolean(req.body.isStarred, '星标');
      const isPinned = req.body?.isPinned === undefined ? Boolean(current.is_pinned) : validateBookmarkBoolean(req.body.isPinned, '置顶');
      if (title.length > 300) throw new ValidationError('标题不能超过 300 个字符', 'INVALID_TITLE');
      if (markdown.length > 2 * 1024 * 1024) throw new ValidationError('Markdown 不能超过 2 MiB', 'MARKDOWN_TOO_LARGE');
      const update = db.transaction(() => {
        db.prepare('UPDATE bookmarks SET title = ?, markdown = ?, category_id = ?, status = ?, is_starred = ?, is_pinned = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(title, markdown, category.id, status, isStarred ? 1 : 0, isPinned ? 1 : 0, new Date().toISOString(), bookmarkId, req.session.userId);
        db.prepare('DELETE FROM bookmark_tags WHERE bookmark_id = ?').run(bookmarkId);
        insertTags(db, bookmarkId, tags);
        syncBookmarkSearchIndex(db, bookmarkId);
        return findBookmark(db, req.session.userId, bookmarkId);
      });
      return res.json({ bookmark: serializeBookmark(db, update(), true) });
    } catch (error) {
      if (error instanceof ValidationError) return sendError(res, error.code === 'BOOKMARK_NOT_FOUND' ? 404 : 422, error.code, error.message);
      return next(error);
    }
  });

  /** 按用户明确操作重新匹配当前收藏分类，允许覆盖之前的手动分类。 */
  app.post('/api/bookmarks/:id/recategorize', requireAuth, (req, res, next) => {
    try {
      const bookmarkId = Number(req.params.id);
      const current = findBookmark(db, req.session.userId, bookmarkId);
      if (!current) return sendError(res, 404, 'BOOKMARK_NOT_FOUND', '收藏不存在或无权访问');
      const categories = db.prepare('SELECT id, user_id, name, preset_key FROM categories WHERE user_id = ?').all(req.session.userId);
      const classification = classifyBookmark({ url: current.url, title: current.title, markdown: current.markdown, categories });
      const fallback = getDefaultCategory(db, req.session.userId);
      const target = classification.category || fallback;
      db.prepare('UPDATE bookmarks SET category_id = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(target.id, new Date().toISOString(), bookmarkId, req.session.userId);
      const updated = findBookmark(db, req.session.userId, bookmarkId);
      return res.json({
        bookmark: serializeBookmark(db, updated, true),
        classification: {
          matched: Boolean(classification.matched),
          score: classification.score || 0,
          matchedFields: classification.matchedFields || [],
          ruleKey: classification.ruleKey || null,
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  app.delete('/api/bookmarks/:id', requireAuth, (req, res) => {
    const bookmarkId = Number(req.params.id);
    const current = findBookmark(db, req.session.userId, bookmarkId);
    if (!current) return sendError(res, 404, 'BOOKMARK_NOT_FOUND', '收藏不存在或无权访问');
    removeBookmarkSearchIndex(db, bookmarkId);
    const result = db.prepare('DELETE FROM bookmarks WHERE id = ? AND user_id = ?').run(bookmarkId, req.session.userId);
    if (!result.changes) return sendError(res, 404, 'BOOKMARK_NOT_FOUND', '收藏不存在或无权访问');
    return res.status(204).end();
  });

  app.post('/api/bookmarks/:id/refetch', requireAuth, async (req, res, next) => {
    try {
      const bookmarkId = Number(req.params.id);
      const current = findBookmark(db, req.session.userId, bookmarkId);
      if (!current) return sendError(res, 404, 'BOOKMARK_NOT_FOUND', '收藏不存在或无权访问');
      try {
        const result = await fetchPage(current.url);
        db.prepare('UPDATE bookmarks SET title = ?, markdown = ?, fetch_status = ?, fetch_error = ?, fetched_at = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(result.title, result.markdown, 'success', '', new Date().toISOString(), new Date().toISOString(), bookmarkId, req.session.userId);
        syncBookmarkSearchIndex(db, bookmarkId);
      } catch (error) {
        const status = error instanceof FetchError && ['INVALID_URL', 'INVALID_PROTOCOL', 'PRIVATE_HOST', 'PRIVATE_IP', 'DNS_FAILED'].includes(error.code) ? 422 : 200;
        db.prepare('UPDATE bookmarks SET fetch_status = ?, fetch_error = ?, updated_at = ? WHERE id = ? AND user_id = ?').run('failed', error.message || '网页抓取失败', new Date().toISOString(), bookmarkId, req.session.userId);
        if (status === 422) return sendError(res, status, error.code, error.message);
      }
      const refreshed = findBookmark(db, req.session.userId, bookmarkId);
      return res.json({ bookmark: serializeBookmark(db, refreshed, true) });
    } catch (error) {
      return next(error);
    }
  });

  app.use(express.static(PUBLIC_DIR));

  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) return sendError(res, 404, 'NOT_FOUND', '接口不存在');
    return next();
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof ValidationError) return sendError(res, 422, error.code, error.message);
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return sendError(res, 409, 'DUPLICATE_RESOURCE', '资源已存在');
    console.error(error);
    return sendError(res, 500, 'INTERNAL_ERROR', '服务器内部错误');
  });

  return app;
}

module.exports = { createApp, ValidationError, normalizeUsername, normalizeTags, validateBookmarkStatus, validateBookmarkBoolean, SESSION_MAX_AGE };
