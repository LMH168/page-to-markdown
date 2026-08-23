// 本文件负责创建 SQLite 数据库、初始化表结构和导出默认分类常量。

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const DEFAULT_CATEGORY_NAME = '未分类';
const DEFAULT_CATEGORY_KEY = 'uncategorized';
const BOOKMARK_STATUSES = ['unread', 'reading', 'read', 'archived'];

// 使用 WeakMap 保存每个数据库连接的 FTS5 能力，避免把运行时状态写入业务表。
const FTS_STATE = new WeakMap();

// 预置分类只保存稳定 key，名称允许用户修改，规则分类不会依赖展示文案。
const PRESET_CATEGORIES = [
  { key: 'development', name: '技术开发' },
  { key: 'ai', name: 'AI / 机器学习' },
  { key: 'learning', name: '学习教程' },
  { key: 'product-design', name: '产品设计' },
  { key: 'news', name: '新闻资讯' },
  { key: 'reading', name: '阅读文章' },
  { key: 'tools', name: '工具资源' },
  { key: 'productivity', name: '工作效率' },
  { key: 'business', name: '财经商业' },
  { key: 'life', name: '娱乐生活' },
  { key: DEFAULT_CATEGORY_KEY, name: DEFAULT_CATEGORY_NAME },
];

/**
 * 将数据库文件所在目录创建出来，避免首次启动因目录不存在失败。
 */
function ensureDatabaseDirectory(filename) {
  if (filename === ':memory:') return;
  fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
}

/**
 * 创建业务数据库并初始化表、索引和 SQLite 约束。
 */
function createDatabase(filename, options = {}) {
  ensureDatabaseDirectory(filename);
  const db = new Database(filename);
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL,
      username_key TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      preset_categories_initialized INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      preset_key TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, name)
    );

    CREATE TABLE IF NOT EXISTS bookmarks (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
      url TEXT NOT NULL,
      normalized_url TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      markdown TEXT NOT NULL DEFAULT '',
      fetch_status TEXT NOT NULL DEFAULT 'pending',
      fetch_error TEXT NOT NULL DEFAULT '',
      fetched_at TEXT,
      status TEXT NOT NULL DEFAULT 'unread',
      is_starred INTEGER NOT NULL DEFAULT 0,
      is_pinned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, normalized_url)
    );

    CREATE TABLE IF NOT EXISTS bookmark_tags (
      bookmark_id INTEGER NOT NULL REFERENCES bookmarks(id) ON DELETE CASCADE,
      tag TEXT NOT NULL COLLATE NOCASE,
      PRIMARY KEY(bookmark_id, tag)
    );

    CREATE INDEX IF NOT EXISTS idx_categories_user_id ON categories(user_id);
    CREATE INDEX IF NOT EXISTS idx_bookmarks_user_id ON bookmarks(user_id);
    CREATE INDEX IF NOT EXISTS idx_bookmarks_category_id ON bookmarks(category_id);
    CREATE INDEX IF NOT EXISTS idx_bookmarks_updated_at ON bookmarks(updated_at);
    CREATE INDEX IF NOT EXISTS idx_bookmark_tags_tag ON bookmark_tags(tag);
  `);
  migrateSchema(db);
  initializeBookmarkSearch(db, options);
  return db;
}

/**
 * 创建并重建收藏全文索引；SQLite 未编译 FTS5 时保留 LIKE 回退路径。
 * 索引不是业务数据，初始化失败不会阻塞应用启动，但会记录明确警告便于诊断。
 */
function initializeBookmarkSearch(db, options = {}) {
  const state = { available: false };
  FTS_STATE.set(db, state);
  if (options.disableFts5) return;
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS bookmark_search USING fts5(
        bookmark_id UNINDEXED,
        user_id UNINDEXED,
        title,
        url,
        markdown,
        tags,
        tokenize = 'unicode61 remove_diacritics 0'
      );
    `);
    state.available = true;
    rebuildBookmarkSearchIndex(db);
  } catch (error) {
    state.available = false;
    console.warn(`[search] SQLite FTS5 不可用，将回退 LIKE 搜索：${error.message}`);
  }
}

/** 判断当前数据库连接是否已启用 FTS5。 */
function isFts5Available(db) {
  return Boolean(FTS_STATE.get(db)?.available);
}

/** 将单条收藏和标签写入 FTS 索引，失败时关闭当前连接的 FTS 路径并继续业务操作。 */
function syncBookmarkSearchIndex(db, bookmarkId) {
  if (!isFts5Available(db)) return;
  try {
    const row = db.prepare('SELECT id, user_id, title, url, markdown FROM bookmarks WHERE id = ?').get(bookmarkId);
    db.prepare('DELETE FROM bookmark_search WHERE bookmark_id = ?').run(bookmarkId);
    if (!row) return;
    const tags = db.prepare('SELECT tag FROM bookmark_tags WHERE bookmark_id = ? ORDER BY tag COLLATE NOCASE').all(bookmarkId).map((item) => item.tag).join(' ');
    db.prepare('INSERT INTO bookmark_search (bookmark_id, user_id, title, url, markdown, tags) VALUES (?, ?, ?, ?, ?, ?)').run(row.id, row.user_id, row.title, row.url, row.markdown, tags);
  } catch (error) {
    const state = FTS_STATE.get(db);
    if (state) state.available = false;
    console.warn(`[search] FTS5 索引同步失败，将回退 LIKE 搜索：${error.message}`);
  }
}

/** 从 FTS 索引移除已删除收藏；删除失败不影响业务记录删除。 */
function removeBookmarkSearchIndex(db, bookmarkId) {
  if (!isFts5Available(db)) return;
  try {
    db.prepare('DELETE FROM bookmark_search WHERE bookmark_id = ?').run(bookmarkId);
  } catch (error) {
    const state = FTS_STATE.get(db);
    if (state) state.available = false;
    console.warn(`[search] FTS5 索引删除失败，将回退 LIKE 搜索：${error.message}`);
  }
}

/** 幂等重建全部历史收藏索引，供应用启动迁移和测试复用。 */
function rebuildBookmarkSearchIndex(db) {
  if (!isFts5Available(db)) return;
  try {
    db.prepare('DELETE FROM bookmark_search').run();
    const rows = db.prepare('SELECT id FROM bookmarks ORDER BY id').all();
    for (const row of rows) syncBookmarkSearchIndex(db, row.id);
  } catch (error) {
    const state = FTS_STATE.get(db);
    if (state) state.available = false;
    console.warn(`[search] FTS5 历史索引重建失败，将回退 LIKE 搜索：${error.message}`);
  }
}

/**
 * 给旧数据库补充分类稳定 key 和初始化标记；迁移只加字段，不重建表也不动收藏数据。
 */
function migrateSchema(db) {
  const categoryColumns = db.prepare('PRAGMA table_info(categories)').all().map((column) => column.name);
  if (!categoryColumns.includes('preset_key')) db.exec('ALTER TABLE categories ADD COLUMN preset_key TEXT');
  const userColumns = db.prepare('PRAGMA table_info(users)').all().map((column) => column.name);
  if (!userColumns.includes('preset_categories_initialized')) db.exec('ALTER TABLE users ADD COLUMN preset_categories_initialized INTEGER NOT NULL DEFAULT 0');
  const bookmarkColumns = db.prepare('PRAGMA table_info(bookmarks)').all().map((column) => column.name);
  if (!bookmarkColumns.includes('status')) db.exec("ALTER TABLE bookmarks ADD COLUMN status TEXT NOT NULL DEFAULT 'unread'");
  if (!bookmarkColumns.includes('is_starred')) db.exec('ALTER TABLE bookmarks ADD COLUMN is_starred INTEGER NOT NULL DEFAULT 0');
  if (!bookmarkColumns.includes('is_pinned')) db.exec('ALTER TABLE bookmarks ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0');
  db.prepare('UPDATE categories SET preset_key = ? WHERE lower(name) = lower(?) AND (preset_key IS NULL OR preset_key = \'\')').run(DEFAULT_CATEGORY_KEY, DEFAULT_CATEGORY_NAME);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_user_preset_key ON categories(user_id, preset_key) WHERE preset_key IS NOT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_bookmarks_user_status ON bookmarks(user_id, status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_bookmarks_user_pinned ON bookmarks(user_id, is_pinned)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_bookmarks_user_starred ON bookmarks(user_id, is_starred)');
  db.prepare("UPDATE bookmarks SET status = 'unread' WHERE status IS NULL OR status NOT IN ('unread', 'reading', 'read', 'archived')").run();
  db.prepare('UPDATE bookmarks SET is_starred = CASE WHEN is_starred = 1 THEN 1 ELSE 0 END, is_pinned = CASE WHEN is_pinned = 1 THEN 1 ELSE 0 END').run();
}

/**
 * 为单个用户一次性创建缺失的预置分类；完成后不再自动恢复用户主动删除的分类。
 */
function ensurePresetCategories(db, userId, now = new Date().toISOString()) {
  const user = db.prepare('SELECT preset_categories_initialized AS initialized FROM users WHERE id = ?').get(userId);
  if (!user || user.initialized) return;
  const initialize = db.transaction(() => {
    for (const preset of PRESET_CATEGORIES) {
      const byKey = db.prepare('SELECT id FROM categories WHERE user_id = ? AND preset_key = ?').get(userId, preset.key);
      if (byKey) continue;
      const byName = db.prepare('SELECT id FROM categories WHERE user_id = ? AND name = ? COLLATE NOCASE').get(userId, preset.name);
      if (byName) {
        // 除了系统默认分类外，同名自定义分类保持原样，避免迁移悄悄改变用户语义。
        if (preset.key === DEFAULT_CATEGORY_KEY) {
          db.prepare('UPDATE categories SET preset_key = ?, updated_at = ? WHERE id = ? AND (preset_key IS NULL OR preset_key = \'\')').run(preset.key, now, byName.id);
        }
        continue;
      }
      db.prepare('INSERT INTO categories (user_id, name, preset_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(userId, preset.name, preset.key, now, now);
    }
    db.prepare('UPDATE users SET preset_categories_initialized = 1, updated_at = ? WHERE id = ?').run(now, userId);
  });
  initialize();
}

/** 为所有历史用户执行一次预置分类初始化迁移。 */
function ensurePresetCategoriesForAllUsers(db) {
  const users = db.prepare('SELECT id FROM users WHERE preset_categories_initialized = 0').all();
  for (const user of users) ensurePresetCategories(db, user.id);
}

module.exports = {
  createDatabase,
  DEFAULT_CATEGORY_NAME,
  DEFAULT_CATEGORY_KEY,
  PRESET_CATEGORIES,
  BOOKMARK_STATUSES,
  ensurePresetCategories,
  ensurePresetCategoriesForAllUsers,
  isFts5Available,
  syncBookmarkSearchIndex,
  removeBookmarkSearchIndex,
  rebuildBookmarkSearchIndex,
};
