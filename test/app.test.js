// 本文件使用 Node.js 内置测试 API 验证认证、数据隔离、收藏管理和正文转换主流程。

const assert = require('node:assert/strict');
const dns = require('node:dns');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const session = require('express-session');
const { createApp } = require('../src/app');
const { createDatabase, isFts5Available, rebuildBookmarkSearchIndex } = require('../src/db');
const { FetchError, assertPublicUrl, extractMarkdown, fetchAndExtract, normalizeUrl } = require('../src/fetcher');
const { classifyBookmark } = require('../src/categorizer');
const { SearchQueryError, parseSearchQuery, buildFtsQuery } = require('../src/search');
const { buildBulkExportFilename, buildBulkExportMarkdown } = require('../public/app');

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
async function startTestServer(options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'page-to-markdown-'));
  const app = createApp({
    dbPath: path.join(directory, 'app.sqlite'),
    sessionDbPath: path.join(directory, 'sessions.sqlite'),
    dbOptions: options.dbOptions,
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

test('阅读状态、星标和置顶支持筛选、权限隔离与持久化', async (t) => {
  const service = await startTestServer();
  let serviceClosed = false;
  t.after(() => (serviceClosed ? undefined : service.close()));
  const userA = createClient(service.baseUrl);
  const userB = createClient(service.baseUrl);

  let result = await userA.request('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: '状态用户一', password: 'password-1', inviteCode: 'test-invite' }) });
  assert.equal(result.response.status, 201);
  const defaultCategory = (await userA.request('/api/categories')).body.categories.find((category) => category.presetKey === 'uncategorized');

  result = await userA.request('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/first', categoryId: defaultCategory.id }) });
  assert.equal(result.response.status, 201);
  const firstId = result.body.bookmark.id;
  assert.equal(result.body.bookmark.status, 'unread');
  assert.equal(result.body.bookmark.isStarred, false);
  assert.equal(result.body.bookmark.isPinned, false);

  result = await userA.request('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/second', categoryId: defaultCategory.id }) });
  assert.equal(result.response.status, 201);
  const secondId = result.body.bookmark.id;

  result = await userA.request(`/api/bookmarks/${firstId}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'read', isStarred: true, isPinned: true }),
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.bookmark.status, 'read');
  assert.equal(result.body.bookmark.isStarred, true);
  assert.equal(result.body.bookmark.isPinned, true);

  result = await userA.request(`/api/bookmarks/${secondId}`, { method: 'PATCH', body: JSON.stringify({ status: 'reading' }) });
  assert.equal(result.response.status, 200);
  result = await userA.request(`/api/bookmarks/${secondId}`, { method: 'PATCH', body: JSON.stringify({ status: 'archived' }) });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.bookmark.status, 'archived');

  result = await userA.request('/api/bookmarks');
  assert.deepEqual(result.body.bookmarks.map((bookmark) => bookmark.id), [firstId, secondId]);
  result = await userA.request('/api/bookmarks?status=read');
  assert.deepEqual(result.body.bookmarks.map((bookmark) => bookmark.id), [firstId]);
  result = await userA.request('/api/bookmarks?status=archived');
  assert.deepEqual(result.body.bookmarks.map((bookmark) => bookmark.id), [secondId]);
  result = await userA.request('/api/bookmarks?starred=true');
  assert.deepEqual(result.body.bookmarks.map((bookmark) => bookmark.id), [firstId]);
  result = await userA.request('/api/bookmarks?pinned=true');
  assert.deepEqual(result.body.bookmarks.map((bookmark) => bookmark.id), [firstId]);

  result = await userA.request('/api/bookmarks?status=invalid');
  assert.equal(result.response.status, 422);
  assert.equal(result.body.error.code, 'INVALID_BOOKMARK_STATUS');
  result = await userA.request(`/api/bookmarks/${firstId}`, { method: 'PATCH', body: JSON.stringify({ isStarred: 'true' }) });
  assert.equal(result.response.status, 422);
  assert.equal(result.body.error.code, 'INVALID_BOOKMARK_FLAG');

  result = await userB.request('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: '状态用户二', password: 'password-2', inviteCode: 'test-invite' }) });
  assert.equal(result.response.status, 201);
  result = await userB.request(`/api/bookmarks/${firstId}`, { method: 'PATCH', body: JSON.stringify({ status: 'archived', isPinned: false }) });
  assert.equal(result.response.status, 404);

  const directory = service.directory;
  await service.close(false);
  serviceClosed = true;
  const reopened = await startTestServerWithDirectory(directory);
  t.after(() => reopened.close());
  const restoredClient = createClient(reopened.baseUrl);
  result = await restoredClient.request('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: '状态用户一', password: 'password-1' }) });
  assert.equal(result.response.status, 200);
  result = await restoredClient.request(`/api/bookmarks/${firstId}`);
  assert.equal(result.body.bookmark.status, 'read');
  assert.equal(result.body.bookmark.isStarred, true);
  assert.equal(result.body.bookmark.isPinned, true);
});

test('旧数据库启动时可以幂等迁移阅读状态字段和索引', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'page-to-markdown-migration-'));
  const filename = path.join(directory, 'old.sqlite');
  const oldDb = new (require('better-sqlite3'))(filename);
  oldDb.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL,
      username_key TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE categories (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, name)
    );
    CREATE TABLE bookmarks (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      category_id INTEGER NOT NULL,
      url TEXT NOT NULL,
      normalized_url TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      markdown TEXT NOT NULL DEFAULT '',
      fetch_status TEXT NOT NULL DEFAULT 'pending',
      fetch_error TEXT NOT NULL DEFAULT '',
      fetched_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, normalized_url)
    );
    CREATE TABLE bookmark_tags (
      bookmark_id INTEGER NOT NULL,
      tag TEXT NOT NULL,
      PRIMARY KEY(bookmark_id, tag)
    );
    INSERT INTO users (id, username, username_key, password_hash, created_at, updated_at) VALUES (1, '旧用户', '旧用户', 'hash', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO categories (id, user_id, name, created_at, updated_at) VALUES (1, 1, '未分类', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO bookmarks (id, user_id, category_id, url, normalized_url, title, markdown, fetch_status, fetch_error, fetched_at, created_at, updated_at) VALUES (1, 1, 1, 'https://example.com', 'https://example.com', '旧收藏', '# 旧正文', 'success', '', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  `);
  oldDb.close();

  const migrated = createDatabase(filename);
  const columns = migrated.prepare('PRAGMA table_info(bookmarks)').all().map((column) => column.name);
  assert.ok(columns.includes('status'));
  assert.ok(columns.includes('is_starred'));
  assert.ok(columns.includes('is_pinned'));
  const bookmark = migrated.prepare('SELECT status, is_starred, is_pinned FROM bookmarks WHERE id = 1').get();
  assert.deepEqual(bookmark, { status: 'unread', is_starred: 0, is_pinned: 0 });
  const indexes = migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_bookmarks_user_status', 'idx_bookmarks_user_pinned', 'idx_bookmarks_user_starred') ORDER BY name").all();
  assert.deepEqual(indexes.map((index) => index.name), ['idx_bookmarks_user_pinned', 'idx_bookmarks_user_starred', 'idx_bookmarks_user_status']);
  if (isFts5Available(migrated)) {
    assert.equal(migrated.prepare('SELECT COUNT(*) AS count FROM bookmark_search WHERE bookmark_id = 1').get().count, 1);
    rebuildBookmarkSearchIndex(migrated);
    assert.equal(migrated.prepare('SELECT COUNT(*) AS count FROM bookmark_search WHERE bookmark_id = 1').get().count, 1);
  }
  migrated.close();
  const reopened = createDatabase(filename);
  if (isFts5Available(reopened)) assert.equal(reopened.prepare('SELECT COUNT(*) AS count FROM bookmark_search WHERE bookmark_id = 1').get().count, 1);
  reopened.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('批量收藏支持事务更新、权限隔离、上限校验和级联删除', async (t) => {
  const service = await startTestServer();
  t.after(() => service.close());
  const userA = createClient(service.baseUrl);
  const userB = createClient(service.baseUrl);
  let result = await userA.request('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: '批量用户一', password: 'password-1', inviteCode: 'test-invite' }) });
  assert.equal(result.response.status, 201);
  result = await userB.request('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: '批量用户二', password: 'password-2', inviteCode: 'test-invite' }) });
  assert.equal(result.response.status, 201);
  const categories = (await userA.request('/api/categories')).body.categories;
  const fallbackCategory = categories.find((category) => category.presetKey === 'uncategorized');
  const targetCategory = categories.find((category) => category.presetKey === 'tools');
  const otherFallbackCategory = (await userB.request('/api/categories')).body.categories.find((category) => category.presetKey === 'uncategorized');

  const createBookmark = async (client, url, tags = [], categoryId = fallbackCategory.id) => {
    const response = await client.request('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url, tags, categoryId }) });
    assert.equal(response.response.status, 201);
    return response.body.bookmark.id;
  };
  const firstId = await createBookmark(userA, 'https://example.com/bulk-first', ['旧标签']);
  const secondId = await createBookmark(userA, 'https://example.com/bulk-second', ['保留']);
  const otherUserId = await createBookmark(userB, 'https://example.com/other-user', [], otherFallbackCategory.id);

  result = await userA.request('/api/bookmarks/bulk', {
    method: 'PATCH',
    body: JSON.stringify({
      ids: [firstId, secondId],
      changes: { status: 'reading', isStarred: true, isPinned: true, categoryId: targetCategory.id, addTags: ['重点', '重点'], removeTags: ['旧标签'] },
    }),
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.updated, 2);
  result = await userA.request(`/api/bookmarks/${firstId}`);
  assert.equal(result.body.bookmark.status, 'reading');
  assert.equal(result.body.bookmark.isStarred, true);
  assert.equal(result.body.bookmark.isPinned, true);
  assert.equal(result.body.bookmark.categoryId, targetCategory.id);
  assert.deepEqual(result.body.bookmark.tags, ['重点']);
  result = await userA.request(`/api/bookmarks/${secondId}`);
  assert.deepEqual(result.body.bookmark.tags.sort(), ['保留', '重点'].sort());

  result = await userA.request('/api/bookmarks/bulk', {
    method: 'PATCH',
    body: JSON.stringify({ ids: [firstId, otherUserId], changes: { status: 'archived' } }),
  });
  assert.equal(result.response.status, 404);
  result = await userA.request(`/api/bookmarks/${firstId}`);
  assert.equal(result.body.bookmark.status, 'reading');
  result = await userB.request(`/api/bookmarks/${otherUserId}`);
  assert.equal(result.body.bookmark.status, 'unread');

  for (const invalidIds of [[], [firstId, firstId], Array.from({ length: 101 }, (_, index) => index + 1)]) {
    result = await userA.request('/api/bookmarks/bulk', { method: 'PATCH', body: JSON.stringify({ ids: invalidIds, changes: { status: 'read' } }) });
    assert.equal(result.response.status, 422);
    assert.equal(result.body.error.code, 'INVALID_BULK_IDS');
  }

  // 直接建立 100 条测试数据，验证接口上限是可用容量而不是只验证拒绝路径。
  const userId = service.app.locals.db.prepare('SELECT id FROM users WHERE username = ?').get('批量用户一').id;
  const now = new Date().toISOString();
  const insert = service.app.locals.db.prepare(`
    INSERT INTO bookmarks (user_id, category_id, url, normalized_url, title, markdown, fetch_status, fetch_error, fetched_at, status, is_starred, is_pinned, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '', 'success', '', ?, 'unread', 0, 0, ?, ?)
  `);
  const hundredIds = [];
  for (let index = 0; index < 100; index += 1) {
    const url = `https://example.com/bulk-limit-${index}`;
    hundredIds.push(Number(insert.run(userId, fallbackCategory.id, url, url, `批量 ${index}`, now, now, now).lastInsertRowid));
  }
  result = await userA.request('/api/bookmarks/bulk', { method: 'PATCH', body: JSON.stringify({ ids: hundredIds, changes: { status: 'read' } }) });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.updated, 100);
  const changedCount = service.app.locals.db.prepare(`SELECT COUNT(*) AS count FROM bookmarks WHERE user_id = ? AND id IN (${hundredIds.map(() => '?').join(',')}) AND status = 'read'`).get(userId, ...hundredIds).count;
  assert.equal(changedCount, 100);

  // 第二条收藏已有 20 个标签；批量更新其中一条失败时，第一条也必须回滚。
  const twentyTagsId = await createBookmark(userA, 'https://example.com/bulk-rollback', Array.from({ length: 20 }, (_, index) => `标签${index}`));
  result = await userA.request('/api/bookmarks/bulk', { method: 'PATCH', body: JSON.stringify({ ids: [firstId, twentyTagsId], changes: { status: 'archived', addTags: ['超限标签'] } }) });
  assert.equal(result.response.status, 422);
  result = await userA.request(`/api/bookmarks/${firstId}`);
  assert.equal(result.body.bookmark.status, 'reading');
  result = await userA.request(`/api/bookmarks/${twentyTagsId}`);
  assert.equal(result.body.bookmark.status, 'unread');
  assert.equal(result.body.bookmark.tags.length, 20);

  result = await userA.request('/api/bookmarks/bulk', { method: 'DELETE', body: JSON.stringify({ ids: [firstId, secondId] }) });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.deleted, 2);
  result = await userA.request(`/api/bookmarks/${firstId}`);
  assert.equal(result.response.status, 404);
  result = await userA.request('/api/tags?q=重点');
  assert.deepEqual(result.body.tags, []);
});

test('批量 Markdown 导出保留每篇 Frontmatter 和稳定文件名', () => {
  const markdown = buildBulkExportMarkdown([
    { title: '第一篇', url: 'https://example.com/one', categoryName: '技术开发', tags: ['AI'], fetchedAt: '2026-08-23T00:00:00.000Z', markdown: '# 正文一' },
    { title: '第二篇', url: 'https://example.com/two', categoryName: '阅读文章', tags: [], fetchedAt: '', markdown: '正文二\n' },
  ]);
  assert.equal((markdown.match(/^---$/gm) || []).length, 5);
  assert.match(markdown, /title: "第一篇"/);
  assert.match(markdown, /url: "https:\/\/example\.com\/two"/);
  assert.match(markdown, /# 正文一/);
  assert.match(markdown, /正文二/);
  assert.equal(buildBulkExportFilename(new Date('2026-08-23T12:00:00.000Z')), 'page-to-markdown-export-2026-08-23.md');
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

test('结构化搜索解析器支持引号值并拒绝非法条件', () => {
  const parsed = parseSearchQuery('tag:AI category:"AI / 机器学习" status:unread is:starred 中文正文');
  assert.deepEqual(parsed.tags, ['AI']);
  assert.deepEqual(parsed.categories, ['AI / 机器学习']);
  assert.deepEqual(parsed.statuses, ['unread']);
  assert.equal(parsed.isStarred, 1);
  assert.deepEqual(parsed.textTokens, ['中文正文']);
  assert.equal(buildFtsQuery(['AI', 'guide']), '"AI" AND "guide"');
  assert.deepEqual(parseSearchQuery('unknown:value').textTokens, ['unknown:value']);
  assert.throws(() => parseSearchQuery('status:invalid'), (error) => error instanceof SearchQueryError && error.code === 'INVALID_SEARCH_STATUS');
  assert.throws(() => parseSearchQuery('is:invalid'), (error) => error instanceof SearchQueryError && error.code === 'INVALID_SEARCH_IS');
  assert.throws(() => parseSearchQuery('category:"未闭合'), (error) => error instanceof SearchQueryError);
});

test('全文索引、结构化搜索和索引同步保持用户隔离', async (t) => {
  const service = await startTestServer();
  let serviceClosed = false;
  t.after(() => (serviceClosed ? undefined : service.close()));
  const userA = createClient(service.baseUrl);
  const userB = createClient(service.baseUrl);
  let result = await userA.request('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: '搜索用户一', password: 'password-1', inviteCode: 'test-invite' }) });
  assert.equal(result.response.status, 201);
  const categories = (await userA.request('/api/categories')).body.categories;
  const fallback = categories.find((category) => category.presetKey === 'uncategorized');
  const aiCategory = categories.find((category) => category.presetKey === 'ai');
  const readingCategory = categories.find((category) => category.presetKey === 'reading');

  result = await userA.request('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/search-one', categoryId: fallback.id, tags: ['AI', 'Node'] }) });
  assert.equal(result.response.status, 201);
  const firstId = result.body.bookmark.id;
  result = await userA.request(`/api/bookmarks/${firstId}`, {
    method: 'PATCH',
    body: JSON.stringify({ title: 'unknown:value 中文索引标题', markdown: '# 中文索引正文\n\nFTS guide content', categoryId: aiCategory.id, status: 'read', isStarred: true, isPinned: true, tags: ['AI', 'Node'] }),
  });
  assert.equal(result.response.status, 200);

  result = await userA.request('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/search-two', categoryId: readingCategory.id, tags: ['教程'] }) });
  assert.equal(result.response.status, 201);
  const secondId = result.body.bookmark.id;
  result = await userA.request(`/api/bookmarks/${secondId}`, { method: 'PATCH', body: JSON.stringify({ title: '另一篇文章', markdown: '普通正文', categoryId: readingCategory.id, status: 'unread', tags: ['教程'] }) });
  assert.equal(result.response.status, 200);

  const search = async (query) => (await userA.request(`/api/bookmarks?q=${encodeURIComponent(query)}`)).body.bookmarks.map((bookmark) => bookmark.id);
  assert.deepEqual(await search('tag:AI'), [firstId]);
  assert.deepEqual(await search('category:"AI / 机器学习"'), [firstId]);
  assert.deepEqual(await search('status:read'), [firstId]);
  assert.deepEqual(await search('is:starred'), [firstId]);
  assert.deepEqual(await search('is:pinned'), [firstId]);
  assert.deepEqual(await search('中文索引'), [firstId]);
  assert.deepEqual(await search('unknown:value'), [firstId]);
  assert.deepEqual(await search('tag:AI is:starred 中文索引'), [firstId]);

  result = await userA.request('/api/bookmarks?q=status:invalid');
  assert.equal(result.response.status, 422);
  assert.equal(result.body.error.code, 'INVALID_SEARCH_STATUS');
  result = await userA.request('/api/bookmarks?q=is:invalid');
  assert.equal(result.response.status, 422);
  assert.equal(result.body.error.code, 'INVALID_SEARCH_IS');
  result = await userA.request('/api/bookmarks?q=category:%22未闭合');
  assert.equal(result.response.status, 422);
  result = await userA.request('/api/bookmarks?category=not-a-number');
  assert.equal(result.response.status, 422);
  result = await userA.request('/api/bookmarks?category=999999');
  assert.equal(result.response.status, 422);
  result = await userA.request('/api/bookmarks?q=category:%22不存在分类%22');
  assert.equal(result.response.status, 422);

  result = await userB.request('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: '搜索用户二', password: 'password-2', inviteCode: 'test-invite' }) });
  assert.equal(result.response.status, 201);
  result = await userB.request('/api/bookmarks?q=中文索引');
  assert.deepEqual(result.body.bookmarks, []);

  const userId = service.app.locals.db.prepare('SELECT id FROM users WHERE username = ?').get('搜索用户一').id;
  const now = new Date().toISOString();
  const insert = service.app.locals.db.prepare(`
    INSERT INTO bookmarks (user_id, category_id, url, normalized_url, title, markdown, fetch_status, fetch_error, fetched_at, status, is_starred, is_pinned, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'success', '', ?, 'unread', 0, 0, ?, ?)
  `);
  for (let index = 0; index < 120; index += 1) {
    const url = `https://example.com/search-limit-${index}`;
    insert.run(userId, fallback.id, url, url, '批量搜索目标', '批量搜索正文', now, now, now);
  }
  rebuildBookmarkSearchIndex(service.app.locals.db);
  result = await userA.request('/api/bookmarks?q=批量搜索目标');
  assert.equal(result.body.bookmarks.length, 100);

  result = await userA.request(`/api/bookmarks/${firstId}`, { method: 'PATCH', body: JSON.stringify({ title: '后续索引标题', markdown: '后续正文', categoryId: aiCategory.id, tags: ['更新'] }) });
  assert.equal(result.response.status, 200);
  assert.deepEqual(await search('后续索引标题'), [firstId]);
  result = await userA.request(`/api/bookmarks/${firstId}`, { method: 'DELETE' });
  assert.equal(result.response.status, 204);
  assert.deepEqual(await search('后续索引标题'), []);

  const indexCount = service.app.locals.db.prepare('SELECT COUNT(*) AS count FROM bookmark_search').get().count;
  if (isFts5Available(service.app.locals.db)) assert.equal(indexCount, 121);
});

test('FTS5 不可用时应用仍可通过 LIKE 搜索', async (t) => {
  const service = await startTestServer({ dbOptions: { disableFts5: true } });
  t.after(() => service.close());
  const client = createClient(service.baseUrl);
  let result = await client.request('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: '回退搜索用户', password: 'password-1', inviteCode: 'test-invite' }) });
  assert.equal(result.response.status, 201);
  const fallback = (await client.request('/api/categories')).body.categories.find((category) => category.presetKey === 'uncategorized');
  result = await client.request('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/like-fallback', categoryId: fallback.id }) });
  const bookmarkId = result.body.bookmark.id;
  result = await client.request(`/api/bookmarks/${bookmarkId}`, { method: 'PATCH', body: JSON.stringify({ title: '中文 LIKE 兜底标题', markdown: '正文', categoryId: fallback.id }) });
  assert.equal(result.response.status, 200);
  assert.equal(isFts5Available(service.app.locals.db), false);
  result = await client.request('/api/bookmarks?q=中文%20LIKE');
  assert.deepEqual(result.body.bookmarks.map((bookmark) => bookmark.id), [bookmarkId]);
});
