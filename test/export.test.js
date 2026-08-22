// 本文件验证 Markdown 导出中的纯数据处理逻辑，不依赖浏览器 DOM 或本地文件权限。

const assert = require('node:assert/strict');
const test = require('node:test');
const { buildExportFilename, buildExportMarkdown, normalizeExportTags } = require('../public/app');

test('导出标签会去空格并按大小写去重', () => {
  assert.deepEqual(normalizeExportTags(' AI, 教程, ai,  ,教程 '), ['AI', '教程']);
});

test('导出文件名会清理非法字符并使用域名兜底', () => {
  assert.equal(buildExportFilename('标题/测试?.md', 'https://example.com/article'), '标题_测试_.md');
  assert.equal(buildExportFilename('', 'https://example.com/article'), 'example.com.md');
});

test('导出 Markdown 包含可安全迁移的 Frontmatter 和完整正文', () => {
  const content = buildExportMarkdown({
    title: '带"引号"的文章',
    url: 'https://example.com/a?x=1&y=2',
    categoryName: '技术',
    tags: ['AI', '教程'],
    fetchedAt: '2026-08-22T00:00:00.000Z',
    markdown: '# 正文\n\n完整内容',
  });
  assert.match(content, /title: "带\\"引号\\"的文章"/);
  assert.match(content, /  - "AI"/);
  assert.match(content, /fetched_at: "2026-08-22T00:00:00.000Z"/);
  assert.match(content, /# 正文\n\n完整内容\n$/);
});
