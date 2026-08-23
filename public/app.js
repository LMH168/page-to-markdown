// 本文件负责浏览器端状态管理、API 调用和页面交互，不包含服务端信任逻辑。

const state = { user: null, categories: [], bookmarks: [], tags: [], tagDrafts: { new: [], detail: [] }, selectedId: null, selected: null, selectedBookmarkIds: new Set(), searchTimer: null, exporting: false, bulkBusy: false, bulkTagMode: null, directoryHandle: null, theme: 'light' };
const $ = (selector) => document.querySelector(selector);
const EXPORT_DB_NAME = 'page-to-markdown-export';
const EXPORT_STORE_NAME = 'directories';
const EXPORT_DIRECTORY_KEY_PREFIX = 'user:';
const MAX_EXPORT_FILENAME_LENGTH = 120;
const THEME_STORAGE_KEY = 'page-to-markdown-theme';

/** 应用主题 token 并同步按钮状态，主题偏好只保存在当前浏览器。 */
function applyTheme(theme, persist = false) {
  const nextTheme = theme === 'dark' ? 'dark' : 'light';
  state.theme = nextTheme;
  document.documentElement.dataset.theme = nextTheme;
  if (persist) {
    try { window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme); } catch { /* 隐私模式下仍允许本次切换生效。 */ }
  }
  const toggle = $('#themeToggle');
  if (toggle) {
    const darkMode = nextTheme === 'dark';
    const label = darkMode ? '切换到浅色主题' : '切换到深色主题';
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('title', label);
  }
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.setAttribute('content', nextTheme === 'dark' ? '#111827' : '#f3f6fa');
}

/** 恢复用户上次选择的主题；无记录时明确使用浅色主题。 */
function restoreTheme() {
  let savedTheme = 'light';
  try { savedTheme = window.localStorage.getItem(THEME_STORAGE_KEY) || 'light'; } catch { /* 读取失败时使用默认浅色主题。 */ }
  applyTheme(savedTheme);
}

/**
 * 调用 JSON API，并将统一错误结构转换成可展示的异常。
 */
async function api(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error?.message || '请求失败');
    error.code = payload.error?.code;
    error.status = response.status;
    error.existingId = payload.error?.existingId;
    throw error;
  }
  return payload;
}

/** 显示短暂提示，避免把网络错误静默吞掉。 */
function toast(message, type = 'info') {
  const element = $('#toast');
  element.textContent = message;
  element.dataset.type = type;
  element.classList.add('is-visible');
  window.clearTimeout(toast.timer);
  toast.timer = window.setTimeout(() => element.classList.remove('is-visible'), 3500);
}

/** 统一标签编辑器的输入格式，前端只负责交互，最终校验仍由服务端完成。 */
function normalizeDraftTags(value) {
  const source = Array.isArray(value) ? value : String(value || '').split(',');
  const tags = [];
  for (const raw of source) {
    const tag = String(raw || '').trim().normalize('NFC');
    if (tag && !tags.some((item) => item.toLowerCase() === tag.toLowerCase())) tags.push(tag);
  }
  return tags.slice(0, 20);
}

/** 返回指定标签编辑器当前的标签数组。 */
function getTagValues(kind) {
  return state.tagDrafts[kind] || [];
}

/** 读取输入框中尚未按回车提交的最后一个标签，保证直接点击保存也不会丢失。 */
function readDraftTags(kind) {
  const input = $(`#${kind === 'new' ? 'newTagsInput' : 'detailTags'}`);
  return normalizeDraftTags([...getTagValues(kind), ...(input?.value || '').split(',')]);
}

/** 渲染标签胶囊和可访问的删除按钮，避免使用不可键盘操作的 div。 */
function renderTagEditor(kind) {
  const list = $(`#${kind === 'new' ? 'newTagList' : 'detailTagList'}`);
  if (!list) return;
  list.replaceChildren();
  for (const tag of getTagValues(kind)) {
    const chip = document.createElement('span');
    chip.className = 'tag-chip';
    const label = document.createElement('span');
    label.className = 'tag-chip-label';
    label.textContent = tag;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'tag-chip-remove';
    remove.setAttribute('aria-label', `删除标签：${tag}`);
    remove.title = `删除标签：${tag}`;
    remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>';
    remove.addEventListener('click', () => {
      state.tagDrafts[kind] = getTagValues(kind).filter((item) => item.toLowerCase() !== tag.toLowerCase());
      renderTagEditor(kind);
      renderTagSuggestions(kind);
      if (kind === 'detail') markDetailDirty();
    });
    chip.append(label, remove);
    list.append(chip);
  }
}

/** 将标签加入编辑器，回车、逗号和建议按钮都复用这条路径。 */
function addDraftTags(kind, values) {
  const next = normalizeDraftTags([...getTagValues(kind), ...values]);
  state.tagDrafts[kind] = next;
  renderTagEditor(kind);
  renderTagSuggestions(kind);
  if (kind === 'detail') markDetailDirty();
}

/** 设置编辑器标签，用于加载收藏详情和清空新建表单。 */
function setDraftTags(kind, values) {
  state.tagDrafts[kind] = normalizeDraftTags(values);
  renderTagEditor(kind);
  renderTagSuggestions(kind);
}

/** 根据历史标签、域名和标题生成建议；建议必须点击后才会写入。 */
function getTagSuggestions(kind) {
  const values = getTagValues(kind).map((tag) => tag.toLowerCase());
  const suggestions = [];
  const add = (value) => {
    const tag = String(value || '').trim().normalize('NFC');
    if (tag && !values.includes(tag.toLowerCase()) && !suggestions.some((item) => item.toLowerCase() === tag.toLowerCase())) suggestions.push(tag);
  };
  for (const item of state.tags.slice(0, 8)) add(item.tag);
  const source = kind === 'detail' && state.selected
    ? state.selected
    : kind === 'new'
      ? { url: $('#bookmarkForm input[name="url"]')?.value || '', title: '' }
      : null;
  if (source) {
    try { add(new URL(source.url).hostname.replace(/^www\./i, '')); } catch { /* URL 已在服务端校验，异常时忽略建议。 */ }
    for (const word of String(source.title || '').match(/[\p{L}\p{N}][\p{L}\p{N}_-]{2,}/gu) || []) add(word);
  }
  return suggestions.slice(0, 8);
}

/** 渲染可点击的标签建议按钮，确保触摸和键盘都能完成添加。 */
function renderTagSuggestions(kind) {
  const container = $(`#${kind === 'new' ? 'newTagSuggestions' : 'detailTagSuggestions'}`);
  if (!container) return;
  container.replaceChildren();
  for (const tag of getTagSuggestions(kind)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tag-suggestion';
    button.textContent = `+ ${tag}`;
    button.setAttribute('aria-label', `添加标签：${tag}`);
    button.addEventListener('click', () => addDraftTags(kind, [tag]));
    container.append(button);
  }
}

/** 处理标签输入中的回车、逗号和粘贴文本，减少用户手动整理标签的负担。 */
function handleTagInput(kind, event) {
  const input = event.currentTarget;
  if (event.key === 'Enter' || event.key === ',') {
    event.preventDefault();
    const values = input.value.split(',');
    input.value = '';
    addDraftTags(kind, values);
  }
}

/** 统一切换按钮加载态，避免异步操作期间用户重复提交。 */
function setButtonBusy(button, busy, busyLabel = '处理中') {
  if (!button) return;
  const label = button.querySelector('.button-label');
  if (!button.dataset.idleLabel) button.dataset.idleLabel = label?.textContent || button.textContent.trim();
  button.disabled = busy;
  button.setAttribute('aria-busy', String(busy));
  if (label) label.textContent = busy ? busyLabel : button.dataset.idleLabel;
}

/** 切换详情页在移动端展示的编辑器或阅读预览。 */
function setDetailPane(pane) {
  const grid = $('#editorGrid');
  if (!grid) return;
  const preview = pane === 'preview';
  grid.dataset.pane = preview ? 'preview' : 'editor';
  $('#mobileEditorTab')?.classList.toggle('is-active', !preview);
  $('#mobilePreviewTab')?.classList.toggle('is-active', preview);
  $('#mobileEditorTab')?.setAttribute('aria-selected', String(!preview));
  $('#mobilePreviewTab')?.setAttribute('aria-selected', String(preview));
}

/** 标记详情表单已被修改，让保存前的状态在视觉上保持可见。 */
function markDetailDirty() {
  if (!state.selected) return;
  $('#detailStatus').textContent = '有未保存修改';
  $('#detailStatus').dataset.type = 'dirty';
}

/** 返回当前用户的收藏列表，移动端详情页使用单独的返回入口。 */
function showBookmarkList() {
  $('#appView').classList.remove('is-detail-open');
  $('#emptyDetail').hidden = false;
  $('#bookmarkDetail').hidden = true;
}

/** 创建带有稳定错误码的导出异常，供目录权限和取消操作分支判断。 */
function exportError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 判断当前页面是否具备目录选择所需的安全上下文和浏览器能力。 */
function supportsDirectoryExport() {
  return Boolean(window.isSecureContext && typeof window.showDirectoryPicker === 'function');
}

/** 更新导出目录的可见状态，只展示目录名，不暴露用户本地完整路径。 */
function updateExportDirectoryStatus(status = 'unset', handle = state.directoryHandle) {
  const element = $('#exportDirectoryStatus');
  if (!element) return;
  element.dataset.state = status;
  if (status === 'loading') {
    element.textContent = '正在读取默认目录…';
  } else if (status === 'ready' && handle?.name) {
    element.textContent = `当前目录：${handle.name}`;
  } else if (status === 'permission' && handle?.name) {
    element.textContent = `目录授权已失效：${handle.name}`;
  } else if (status === 'unsupported') {
    element.textContent = '当前仅支持普通下载';
  } else {
    element.textContent = '未设置默认目录';
  }
}

/** 登录后恢复当前用户的目录状态，避免不同用户看到上一位用户的目录信息。 */
async function refreshExportDirectoryStatus() {
  if (!state.user) return;
  if (!supportsDirectoryExport()) {
    updateExportDirectoryStatus('unsupported');
    return;
  }
  updateExportDirectoryStatus('loading');
  const handle = await loadStoredDirectoryHandle();
  if (!state.user) return;
  state.directoryHandle = handle;
  if (!handle) {
    updateExportDirectoryStatus('unset');
    return;
  }
  try {
    const permission = typeof handle.queryPermission === 'function'
      ? await handle.queryPermission({ mode: 'readwrite' })
      : 'granted';
    updateExportDirectoryStatus(permission === 'denied' ? 'permission' : 'ready', handle);
  } catch {
    updateExportDirectoryStatus('permission', handle);
  }
}

/** 规范化详情页标签，导出时去空格、去重并保留用户可读写法。 */
function normalizeExportTags(value) {
  const source = Array.isArray(value) ? value : String(value || '').split(',');
  const tags = [];
  for (const item of source) {
    const tag = String(item || '').trim();
    if (tag && !tags.some((existing) => existing.toLowerCase() === tag.toLowerCase())) tags.push(tag);
  }
  return tags;
}

/** 读取详情表单当前值，允许导出未保存的编辑内容。 */
function readExportDraft() {
  const category = $('#detailCategory');
  return {
    title: $('#detailTitle').value.trim(),
    url: state.selected?.url || '',
    categoryId: category.value,
    categoryName: category.selectedOptions[0]?.textContent?.trim() || state.selected?.categoryName || '',
    tags: normalizeExportTags(readDraftTags('detail')),
    markdown: $('#detailMarkdown').value,
    fetchedAt: state.selected?.fetchedAt || '',
  };
}

/** 判断详情页是否存在尚未保存的标题、分类、标签或 Markdown 修改。 */
function hasUnsavedExportChanges(draft) {
  if (!state.selected) return false;
  const savedTags = normalizeExportTags(state.selected.tags).map((tag) => tag.toLowerCase());
  const draftTags = draft.tags.map((tag) => tag.toLowerCase());
  return draft.title !== (state.selected.title || '')
    || draft.categoryId !== String(state.selected.categoryId)
    || JSON.stringify(draftTags) !== JSON.stringify(savedTags)
    || draft.markdown !== (state.selected.markdown || '');
}

/** 对 Frontmatter 字符串统一加 JSON 引号，避免特殊字符破坏 YAML 结构。 */
function quoteFrontmatter(value) {
  return JSON.stringify(String(value ?? ''));
}

/** 将当前收藏组装为可迁移的 Markdown 文件内容。 */
function buildExportMarkdown(draft) {
  const tags = draft.tags.length ? draft.tags.map((tag) => `  - ${quoteFrontmatter(tag)}`).join('\n') : '  []';
  const frontmatter = [
    '---',
    `title: ${quoteFrontmatter(draft.title)}`,
    `url: ${quoteFrontmatter(draft.url)}`,
    `category: ${quoteFrontmatter(draft.categoryName)}`,
    'tags:',
    tags,
    `fetched_at: ${quoteFrontmatter(draft.fetchedAt)}`,
    '---',
  ].join('\n');
  const markdown = String(draft.markdown || '');
  return `${frontmatter}\n\n${markdown}${markdown.endsWith('\n') ? '' : '\n'}`;
}

/** 生成跨平台安全文件名，避免标题中的非法字符和保留名称造成写入失败。 */
function buildExportFilename(title, url) {
  let fallback = 'bookmark';
  try { fallback = new URL(url).hostname || fallback; } catch { /* 使用通用文件名 */ }
  let base = String(title || fallback).trim().replace(/\.md$/i, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .slice(0, MAX_EXPORT_FILENAME_LENGTH)
    .replace(/[. ]+$/g, '')
    .trim() || fallback;
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(base)) base = `_${base}`;
  return `${base}.md`;
}

/** 将多条收藏按明确分隔线合并，保留每篇文章独立 Frontmatter 和完整正文。 */
function buildBulkExportMarkdown(drafts) {
  return drafts.map((draft) => buildExportMarkdown(draft)).join('\n\n---\n\n');
}

/** 生成批量导出的稳定文件名，使用用户本地日期避免文件名随时区漂移。 */
function buildBulkExportFilename(date = new Date()) {
  const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60 * 1000).toISOString().slice(0, 10);
  return `page-to-markdown-export-${localDate}.md`;
}

/** 打开 IndexedDB 并创建目录句柄存储。 */
function openExportDatabase() {
  if (!window.indexedDB) return Promise.reject(exportError('EXPORT_STORAGE_UNAVAILABLE', '浏览器不支持保存导出目录'));
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(EXPORT_DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(EXPORT_STORE_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || exportError('EXPORT_STORAGE_UNAVAILABLE', '无法保存导出目录'));
  });
}

/** 读取当前用户保存的目录句柄；读取失败时退回本次会话内存状态。 */
async function loadStoredDirectoryHandle() {
  if (!state.user) return null;
  try {
    const database = await openExportDatabase();
    const value = await new Promise((resolve, reject) => {
      const request = database.transaction(EXPORT_STORE_NAME, 'readonly').objectStore(EXPORT_STORE_NAME).get(`${EXPORT_DIRECTORY_KEY_PREFIX}${state.user.id}`);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
    database.close();
    return value;
  } catch {
    return null;
  }
}

/** 保存当前用户的目录句柄；浏览器不支持持久化时仍保留内存句柄完成本次导出。 */
async function storeDirectoryHandle(handle) {
  if (!state.user) return;
  try {
    const database = await openExportDatabase();
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(EXPORT_STORE_NAME, 'readwrite');
      transaction.objectStore(EXPORT_STORE_NAME).put(handle, `${EXPORT_DIRECTORY_KEY_PREFIX}${state.user.id}`);
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
    });
    database.close();
  } catch {
    // 目录句柄仍保存在 state 中，本次会话继续可用。
  }
}

/** 通过用户手势选择目录并记录为当前用户的默认目录。 */
async function chooseExportDirectory() {
  if (!supportsDirectoryExport()) throw exportError('EXPORT_UNSUPPORTED', '当前浏览器或页面环境不支持选择本地目录');
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    state.directoryHandle = handle;
    await storeDirectoryHandle(handle);
    updateExportDirectoryStatus('ready', handle);
    return handle;
  } catch (error) {
    if (error.name === 'AbortError') throw exportError('EXPORT_CANCELLED', '已取消选择导出目录');
    throw exportError('EXPORT_DIRECTORY_FAILED', '无法选择导出目录');
  }
}

/** 检查并请求目录写入权限；权限失效交由上层弹窗处理。 */
async function ensureExportDirectory(forceChoose = false) {
  if (!supportsDirectoryExport()) throw exportError('EXPORT_UNSUPPORTED', '当前浏览器或页面环境不支持直接写入目录');
  if (forceChoose) return chooseExportDirectory();
  if (!state.directoryHandle) state.directoryHandle = await loadStoredDirectoryHandle();
  if (!state.directoryHandle) return chooseExportDirectory();
  updateExportDirectoryStatus('ready', state.directoryHandle);
  if (typeof state.directoryHandle.queryPermission !== 'function') return state.directoryHandle;
  let permission = await state.directoryHandle.queryPermission({ mode: 'readwrite' });
  if (permission === 'prompt' && typeof state.directoryHandle.requestPermission === 'function') {
    permission = await state.directoryHandle.requestPermission({ mode: 'readwrite' });
  }
  if (permission !== 'granted') {
    updateExportDirectoryStatus('permission', state.directoryHandle);
    throw exportError('EXPORT_PERMISSION', '导出目录没有写入权限');
  }
  return state.directoryHandle;
}

/** 将交互式 dialog 转换为 Promise，按 data-dialog-value 返回用户选择。 */
function chooseDialog(dialogId) {
  const dialog = $(`#${dialogId}`);
  if (!dialog || typeof dialog.showModal !== 'function') {
    const prompts = {
      unsavedExportDialog: '存在未保存修改：输入 1 保存并导出，2 仅导出当前内容，3 取消',
      fileConflictDialog: '文件已存在：输入 1 覆盖，2 自动重命名，3 取消',
      directoryPermissionDialog: '目录不可写：输入 1 重新选择目录，2 普通下载，3 取消',
    };
    const values = {
      unsavedExportDialog: { 1: 'save', 2: 'current', 3: 'cancel' },
      fileConflictDialog: { 1: 'overwrite', 2: 'rename', 3: 'cancel' },
      directoryPermissionDialog: { 1: 'choose', 2: 'download', 3: 'cancel' },
    };
    const answer = window.prompt(prompts[dialogId], '1');
    return Promise.resolve(values[dialogId]?.[answer] || 'cancel');
  }
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      dialog.removeEventListener('click', onClick);
      dialog.removeEventListener('close', onClose);
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (dialog.open) dialog.close(value);
      resolve(value || 'cancel');
    };
    const onClick = (event) => {
      const button = event.target.closest('[data-dialog-value]');
      if (button) finish(button.dataset.dialogValue);
    };
    const onClose = () => finish(dialog.returnValue || 'cancel');
    dialog.addEventListener('click', onClick);
    dialog.addEventListener('close', onClose);
    dialog.showModal();
  });
}

/** 检查目录中是否已经存在指定文件。 */
async function exportFileExists(directory, filename) {
  try {
    await directory.getFileHandle(filename, { create: false });
    return true;
  } catch (error) {
    if (error.name === 'NotFoundError') return false;
    throw error;
  }
}

/** 为同名文件生成下一个可用的自动重命名文件名。 */
async function findExportFilename(directory, filename) {
  const extension = '.md';
  const base = filename.slice(0, -extension.length);
  for (let index = 1; index <= 1000; index += 1) {
    const candidate = `${base} (${index})${extension}`;
    if (!(await exportFileExists(directory, candidate))) return candidate;
  }
  throw exportError('EXPORT_CONFLICT', '无法生成可用的重命名文件');
}

/** 使用 File System Access API 将 Markdown 写入目标目录。 */
async function writeMarkdownFile(directory, filename, content) {
  const fileHandle = await directory.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(content);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

/** 在不支持目录写入时触发普通 Markdown 文件下载。 */
function downloadMarkdownFile(filename, content) {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 处理目录权限失败时的重新选择、普通下载和取消分支。 */
async function recoverExportDirectory(filename, content, error) {
  if (error.code === 'EXPORT_CANCELLED') return false;
  if (error.code === 'EXPORT_UNSUPPORTED') {
    updateExportDirectoryStatus('unsupported');
    downloadMarkdownFile(filename, content);
    toast('当前浏览器不支持目录写入，已下载 Markdown 文件', 'warning');
    return false;
  }
  const action = await chooseDialog('directoryPermissionDialog');
  if (action === 'download') {
    downloadMarkdownFile(filename, content);
    toast('已下载 Markdown 文件', 'success');
    return false;
  }
  if (action !== 'choose') return false;
  return chooseExportDirectory();
}

/** 在指定目录完成一次冲突检查和文件写入，失败由上层决定是否恢复目录。 */
async function writeExportToDirectory(directory, originalFilename, content) {
  let filename = originalFilename;
  if (await exportFileExists(directory, filename)) {
    $('#fileConflictMessage').textContent = `“${filename}”已经存在，请选择覆盖或重命名。`;
    const action = await chooseDialog('fileConflictDialog');
    if (action === 'cancel') return null;
    if (action === 'rename') filename = await findExportFilename(directory, filename);
  }
  await writeMarkdownFile(directory, filename, content);
  return filename;
}

/** 导出当前收藏，串联未保存修改、目录权限、冲突处理和写入反馈。 */
async function exportMarkdown() {
  if (!state.selected || state.exporting) return;
  state.exporting = true;
  const exportButton = $('#exportButton');
  const directoryButton = $('#exportDirectoryButton');
  setButtonBusy(exportButton, true, '正在导出');
  setButtonBusy(directoryButton, true, '处理中');
  try {
    let draft = readExportDraft();
    if (hasUnsavedExportChanges(draft)) {
      const action = await chooseDialog('unsavedExportDialog');
      if (action === 'cancel') return;
      if (action === 'save') {
        const saved = await saveBookmark({ announce: false });
        if (!saved) return;
        draft = readExportDraft();
      }
    }

    const content = buildExportMarkdown(draft);
    const originalFilename = buildExportFilename(draft.title, draft.url);
    if (!supportsDirectoryExport()) {
      updateExportDirectoryStatus('unsupported');
      downloadMarkdownFile(originalFilename, content);
      toast('当前浏览器不支持目录写入，已下载 Markdown 文件', 'warning');
      return;
    }

    let directory;
    try {
      directory = await ensureExportDirectory();
    } catch (error) {
      directory = await recoverExportDirectory(originalFilename, content, error);
      if (!directory) return;
    }

    let filename;
    try {
      filename = await writeExportToDirectory(directory, originalFilename, content);
    } catch (error) {
      // 句柄可能在检查通过后失效，清掉旧句柄并只允许恢复重试一次。
      state.directoryHandle = null;
      updateExportDirectoryStatus('permission');
      directory = await recoverExportDirectory(originalFilename, content, error);
      if (!directory) return;
      filename = await writeExportToDirectory(directory, originalFilename, content);
    }
    if (filename) toast(`已导出：${filename}`, 'success');
  } catch (error) {
    if (error.code !== 'EXPORT_CANCELLED') toast(error.message || '导出失败', 'error');
  } finally {
    state.exporting = false;
    setButtonBusy(exportButton, false);
    setButtonBusy(directoryButton, false);
  }
}

/** 让用户主动选择或更换默认导出目录。 */
async function selectExportDirectory() {
  try {
    await chooseExportDirectory();
    toast('默认导出目录已设置', 'success');
  } catch (error) {
    if (error.code === 'EXPORT_UNSUPPORTED') updateExportDirectoryStatus('unsupported');
    if (error.code !== 'EXPORT_CANCELLED') toast(error.message, 'warning');
  }
}

/** 切换登录视图和收藏工作区。 */
function setLoggedIn(loggedIn) {
  $('#authView').hidden = loggedIn;
  $('#appView').hidden = !loggedIn;
  $('#userActions').hidden = !loggedIn;
  if (!loggedIn) {
    $('#currentUser').textContent = '';
    $('#userAvatar').textContent = '';
    $('#appView').classList.remove('is-detail-open');
    state.directoryHandle = null;
    updateExportDirectoryStatus('unset');
    state.selected = null;
    state.selectedId = null;
    state.selectedBookmarkIds.clear();
    state.bulkBusy = false;
    state.bulkTagMode = null;
    state.tags = [];
    state.tagDrafts = { new: [], detail: [] };
    setDraftTags('new', []);
    setDraftTags('detail', []);
    $('#tagFilter').replaceChildren(new Option('全部标签', ''));
  }
}

/** 切换登录和注册表单。 */
function setAuthMode(mode) {
  const isLogin = mode === 'login';
  $('#loginForm').hidden = !isLogin;
  $('#registerForm').hidden = isLogin;
  $('#loginTab').setAttribute('aria-expanded', String(!isLogin));
  $('#registerTab').setAttribute('aria-expanded', String(isLogin));
  const firstInput = (isLogin ? $('#loginForm') : $('#registerForm')).querySelector('input');
  firstInput?.focus();
}

/** 将分类数据同步到新增、筛选和详情三个选择框。 */
function renderCategoryOptions() {
  const selects = [$('#newBookmarkCategory'), $('#categoryFilter'), $('#detailCategory'), $('#bulkCategory')];
  for (const select of selects) {
    if (!select) continue;
    const current = select.value;
    const includeAll = select.id === 'categoryFilter';
    select.replaceChildren();
    if (includeAll) select.append(new Option('全部分类', ''));
    if (select.id === 'bulkCategory') select.append(new Option('修改分类', ''));
    for (const category of state.categories) select.append(new Option(category.name, category.id));
    if ([...select.options].some((option) => option.value === current)) select.value = current;
    else if (!includeAll && select.id !== 'bulkCategory' && select.options.length) select.value = select.options[0].value;
  }
  const list = $('#categoryList');
  list.replaceChildren();
  for (const category of state.categories) {
    const row = document.createElement('div');
    row.className = 'category-row';
    const name = document.createElement('span');
    name.textContent = category.name;
    row.append(name);
    if (category.presetKey !== 'uncategorized') {
      const rename = document.createElement('button');
      rename.className = 'text-button';
      rename.type = 'button';
      rename.textContent = '重命名';
      rename.addEventListener('click', () => renameCategory(category));
      const remove = document.createElement('button');
      remove.className = 'text-button danger-text';
      remove.type = 'button';
      remove.textContent = '删除';
      remove.addEventListener('click', () => deleteCategory(category));
      row.append(rename, remove);
    }
    list.append(row);
  }
}

/** 拉取当前用户分类并刷新所有分类控件。 */
async function loadCategories() {
  const payload = await api('/api/categories');
  state.categories = payload.categories;
  renderCategoryOptions();
}

/** 拉取当前用户历史标签并刷新筛选和建议。 */
async function loadTags() {
  const payload = await api('/api/tags?limit=50');
  state.tags = payload.tags || [];
  const filter = $('#tagFilter');
  if (filter) {
    const current = filter.value;
    filter.replaceChildren(new Option('全部标签', ''));
    for (const item of state.tags) filter.append(new Option(`${item.tag} (${item.count})`, item.tag));
    if ([...filter.options].some((option) => option.value === current)) filter.value = current;
  }
  renderTagSuggestions('new');
  renderTagSuggestions('detail');
}

/** 根据搜索和分类筛选条件拉取收藏列表。 */
/** 清除当前结果集的批量选择，筛选条件改变时避免隐藏选择造成误操作。 */
function clearBookmarkSelection(render = true) {
  state.selectedBookmarkIds.clear();
  if (render) {
    renderBookmarkList();
    updateBulkToolbar();
  }
}

/** 获取当前筛选结果中的选中 ID，批量操作永远不超出用户看见的列表范围。 */
function getSelectedBookmarkIds() {
  const visibleIds = new Set(state.bookmarks.map((bookmark) => bookmark.id));
  return [...state.selectedBookmarkIds].filter((id) => visibleIds.has(id));
}

/** 同步批量工具栏的数量、全选状态和当前结果集语义。 */
function updateBulkToolbar() {
  const toolbar = $('#bulkToolbar');
  if (!toolbar) return;
  const visibleIds = state.bookmarks.map((bookmark) => bookmark.id);
  const selectedIds = getSelectedBookmarkIds();
  toolbar.hidden = selectedIds.length === 0;
  const count = $('#selectedCount');
  if (count) count.textContent = `${selectedIds.length} 条已选`;
  const selectAll = $('#selectAllBookmarks');
  if (selectAll) {
    selectAll.checked = visibleIds.length > 0 && selectedIds.length === visibleIds.length;
    selectAll.indeterminate = selectedIds.length > 0 && selectedIds.length < visibleIds.length;
    selectAll.disabled = visibleIds.length === 0 || state.bulkBusy;
  }
  // 根据当前选择的共同状态切换“设置/取消”文案，避免批量操作只能单向设置。
  const selectedBookmarks = state.bookmarks.filter((bookmark) => selectedIds.includes(bookmark.id));
  const updateToggleLabel = (id, field, activeLabel, inactiveLabel) => {
    const button = $(`#${id}`);
    if (!button || !selectedBookmarks.length) return;
    const active = selectedBookmarks.every((bookmark) => Boolean(bookmark[field]));
    const label = active ? activeLabel : inactiveLabel;
    button.querySelector('span')?.replaceChildren(label);
    button.setAttribute('aria-label', `批量${label}`);
    button.title = `批量${label}`;
  };
  updateToggleLabel('bulkStarButton', 'isStarred', '取消星标', '标记星标');
  updateToggleLabel('bulkPinButton', 'isPinned', '取消置顶', '设为置顶');
}

/** 切换单条收藏的选择状态，并立即更新批量工具栏。 */
function toggleBookmarkSelection(id, checked) {
  if (checked) state.selectedBookmarkIds.add(id);
  else state.selectedBookmarkIds.delete(id);
  updateBulkToolbar();
}

/** 选择或取消选择当前筛选结果中的全部收藏。 */
function toggleAllVisibleBookmarks(checked) {
  for (const id of state.bookmarks.map((bookmark) => bookmark.id)) {
    if (checked) state.selectedBookmarkIds.add(id);
    else state.selectedBookmarkIds.delete(id);
  }
  renderBookmarkList();
}

/** 在批量请求期间锁定工具栏控件，防止连续点击造成重复事务。 */
function setBulkBusy(busy) {
  state.bulkBusy = busy;
  const toolbar = $('#bulkToolbar');
  if (!toolbar) return;
  toolbar.setAttribute('aria-busy', String(busy));
  toolbar.querySelectorAll('button, select, input').forEach((control) => { control.disabled = busy; });
  if (busy) $('#selectedCount').textContent = '处理中…';
  else updateBulkToolbar();
}

/** 执行批量字段更新并刷新当前用户的分类、标签和收藏列表。 */
async function bulkUpdate(changes, successMessage) {
  const ids = getSelectedBookmarkIds();
  if (!ids.length || state.bulkBusy) return;
  setBulkBusy(true);
  try {
    const payload = await api('/api/bookmarks/bulk', { method: 'PATCH', body: JSON.stringify({ ids, changes }) });
    clearBookmarkSelection();
    await Promise.all([loadCategories(), loadTags(), loadBookmarks()]);
    toast(`${successMessage}（${payload.updated} 条）`, 'success');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    setBulkBusy(false);
  }
}

/** 执行批量删除，二次确认文案明确数量和不可撤销后果。 */
async function bulkDeleteBookmarks() {
  const ids = getSelectedBookmarkIds();
  if (!ids.length || state.bulkBusy) return;
  if (!window.confirm(`确定永久删除选中的 ${ids.length} 条收藏吗？此操作不可撤销。`)) return;
  setBulkBusy(true);
  try {
    const payload = await api('/api/bookmarks/bulk', { method: 'DELETE', body: JSON.stringify({ ids }) });
    clearBookmarkSelection();
    if (state.selectedId && ids.includes(state.selectedId)) showBookmarkList();
    state.selected = ids.includes(state.selectedId) ? null : state.selected;
    state.selectedId = ids.includes(state.selectedId) ? null : state.selectedId;
    await Promise.all([loadTags(), loadBookmarks()]);
    toast(`已删除 ${payload.deleted} 条收藏`, 'success');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    setBulkBusy(false);
  }
}

/** 打开批量标签弹窗；标签增删共用一个可键盘操作的原生 dialog。 */
function openBulkTagDialog(mode) {
  const dialog = $('#bulkTagDialog');
  const input = $('#bulkTagInput');
  if (!dialog || !input) return;
  state.bulkTagMode = mode;
  $('#bulkTagDialogTitle').textContent = mode === 'add' ? '批量添加标签' : '批量移除标签';
  input.value = '';
  if (typeof dialog.showModal !== 'function') {
    const value = window.prompt(mode === 'add' ? '输入要添加的标签（逗号分隔）' : '输入要移除的标签（逗号分隔）', '');
    if (value !== null) void submitBulkTags(value);
    return;
  }
  dialog.showModal();
  input.focus();
}

/** 提交批量标签增删请求，并在空输入时保留弹窗避免静默失败。 */
async function submitBulkTags(value = $('#bulkTagInput')?.value || '') {
  const tags = normalizeDraftTags(value.split(','));
  if (!tags.length) {
    toast('至少输入一个标签', 'warning');
    return;
  }
  const dialog = $('#bulkTagDialog');
  if (dialog?.open) dialog.close();
  const mode = state.bulkTagMode;
  state.bulkTagMode = null;
  await bulkUpdate(mode === 'add' ? { addTags: tags } : { removeTags: tags }, mode === 'add' ? '已添加标签' : '已移除标签');
}

/** 读取选中收藏的完整正文并合并为一次浏览器下载，避免连续触发多个文件。 */
async function exportSelectedMarkdown() {
  const ids = getSelectedBookmarkIds();
  if (!ids.length || state.bulkBusy) return;
  setBulkBusy(true);
  try {
    const details = [];
    for (let index = 0; index < ids.length; index += 6) {
      const batch = await Promise.all(ids.slice(index, index + 6).map(async (id) => (await api(`/api/bookmarks/${id}`)).bookmark));
      details.push(...batch);
    }
    const drafts = details.map((bookmark) => ({
      title: bookmark.title,
      url: bookmark.url,
      categoryName: bookmark.categoryName,
      tags: normalizeExportTags(bookmark.tags),
      markdown: bookmark.markdown || '',
      fetchedAt: bookmark.fetchedAt || '',
    }));
    downloadMarkdownFile(buildBulkExportFilename(), buildBulkExportMarkdown(drafts));
    toast(`已导出 ${drafts.length} 条收藏`, 'success');
  } catch (error) {
    toast(`批量导出失败：${error.message}`, 'error');
  } finally {
    setBulkBusy(false);
  }
}

/** 根据搜索、分类、标签和阅读状态筛选条件拉取收藏列表。 */
async function loadBookmarks({ resetSelection = false } = {}) {
  if (resetSelection) clearBookmarkSelection();
  const params = new URLSearchParams();
  const q = $('#searchInput').value.trim();
  const category = $('#categoryFilter').value;
  const tag = $('#tagFilter').value;
  const status = $('#statusFilter').value;
  const focus = $('#bookmarkFocusFilter').value;
  if (q) params.set('q', q);
  if (category) params.set('category', category);
  if (tag) params.set('tag', tag);
  if (status) params.set('status', status);
  if (focus === 'starred') params.set('starred', 'true');
  if (focus === 'pinned') params.set('pinned', 'true');
  const payload = await api(`/api/bookmarks?${params.toString()}`);
  state.bookmarks = payload.bookmarks;
  const visibleIds = new Set(state.bookmarks.map((bookmark) => bookmark.id));
  state.selectedBookmarkIds = new Set([...state.selectedBookmarkIds].filter((id) => visibleIds.has(id)));
  renderBookmarkList();
}

const BOOKMARK_STATUS_LABELS = { unread: '未读', reading: '阅读中', read: '已读', archived: '已归档' };

/** 将列表中的状态变更提交给服务端，并在失败时恢复列表数据。 */
async function updateBookmarkFlags(bookmark, changes) {
  try {
    await api(`/api/bookmarks/${bookmark.id}`, { method: 'PATCH', body: JSON.stringify(changes) });
    await loadBookmarks();
    if (state.selectedId === bookmark.id) await selectBookmark(bookmark.id);
  } catch (error) {
    toast(error.message, 'error');
    await loadBookmarks().catch(() => {});
  }
}

/** 使用 textContent 构造收藏列表，避免把网页标题当作 HTML 执行。 */
function renderBookmarkList() {
  const list = $('#bookmarkList');
  list.replaceChildren();
  $('#bookmarkCount').textContent = `${state.bookmarks.length} 条`;
  updateBulkToolbar();
  if (!state.bookmarks.length) {
    const empty = document.createElement('div');
    empty.className = 'list-empty';
    empty.textContent = '还没有匹配的收藏';
    list.append(empty);
    return;
  }
  for (const bookmark of state.bookmarks) {
    const row = document.createElement('div');
    row.className = 'bookmark-item-row';
    const selectLabel = document.createElement('label');
    selectLabel.className = 'bookmark-select-control';
    selectLabel.title = `选择收藏：${bookmark.title || bookmark.url}`;
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = state.selectedBookmarkIds.has(bookmark.id);
    checkbox.setAttribute('aria-label', `选择收藏：${bookmark.title || bookmark.url}`);
    checkbox.addEventListener('click', (event) => event.stopPropagation());
    checkbox.addEventListener('change', (event) => toggleBookmarkSelection(bookmark.id, event.target.checked));
    selectLabel.append(checkbox);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `bookmark-item${state.selectedId === bookmark.id ? ' is-selected' : ''}`;
    button.setAttribute('aria-label', `打开收藏：${bookmark.title || bookmark.url}`);
    button.addEventListener('click', () => selectBookmark(bookmark.id));
    const title = document.createElement('strong');
    title.textContent = bookmark.title || bookmark.url;
    const meta = document.createElement('span');
    meta.className = 'bookmark-item-meta';
    const category = document.createElement('span');
    category.className = 'bookmark-category';
    category.textContent = bookmark.categoryName;
    const readingStatus = document.createElement('span');
    readingStatus.className = `bookmark-reading-status is-${bookmark.status || 'unread'}`;
    readingStatus.textContent = BOOKMARK_STATUS_LABELS[bookmark.status] || BOOKMARK_STATUS_LABELS.unread;
    meta.append(category, readingStatus);
    if (bookmark.fetchStatus === 'failed') {
      const fetchStatus = document.createElement('span');
      fetchStatus.className = 'bookmark-status is-failed';
      fetchStatus.textContent = '提取失败';
      meta.append(fetchStatus);
    }
    const url = document.createElement('small');
    url.className = 'bookmark-url';
    try { url.textContent = new URL(bookmark.url).hostname; } catch { url.textContent = bookmark.url; }
    button.append(title, meta, url);
    const actions = document.createElement('div');
    actions.className = 'bookmark-item-actions';
    const statusSelect = document.createElement('select');
    statusSelect.className = 'bookmark-status-select';
    statusSelect.setAttribute('aria-label', `修改阅读状态：${bookmark.title || bookmark.url}`);
    for (const [value, label] of Object.entries(BOOKMARK_STATUS_LABELS)) statusSelect.append(new Option(label, value));
    statusSelect.value = bookmark.status || 'unread';
    statusSelect.addEventListener('click', (event) => event.stopPropagation());
    statusSelect.addEventListener('change', (event) => updateBookmarkFlags(bookmark, { status: event.target.value }));
    const starButton = createFlagButton('star', bookmark.isStarred, `切换星标：${bookmark.title || bookmark.url}`, () => updateBookmarkFlags(bookmark, { isStarred: !bookmark.isStarred }));
    const pinButton = createFlagButton('pin', bookmark.isPinned, `切换置顶：${bookmark.title || bookmark.url}`, () => updateBookmarkFlags(bookmark, { isPinned: !bookmark.isPinned }));
    actions.append(statusSelect, starButton, pinButton);
    row.append(selectLabel, button, actions);
    list.append(row);
  }
}

/** 创建列表和详情共用的星标/置顶图标按钮。 */
function createFlagButton(kind, active, label, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `flag-icon-button flag-icon-${kind}${active ? ' is-active' : ''}`;
  button.setAttribute('aria-label', label);
  button.setAttribute('title', label);
  button.setAttribute('aria-pressed', String(Boolean(active)));
  button.innerHTML = kind === 'star'
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l2.78 5.63 6.22.9-4.5 4.39 1.06 6.2L12 17.2l-5.56 2.92 1.06-6.2L3 9.53l6.22-.9L12 3Z"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 4 6 6-2 2-2-2-3 3 3 3-2 2-3-3-5 5-1-1 5-5-3-3 2-2 3 3 3-3-2-2 2-2Z"/></svg>';
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    onClick();
  });
  return button;
}

/** 同步详情页星标和置顶按钮的视觉、提示和无障碍状态。 */
function updateDetailFlagButtons(bookmark) {
  const star = $('#detailStarButton');
  const pin = $('#detailPinButton');
  const isStarred = Boolean(bookmark?.isStarred);
  const isPinned = Boolean(bookmark?.isPinned);
  star.classList.toggle('is-active', isStarred);
  pin.classList.toggle('is-active', isPinned);
  star.setAttribute('aria-pressed', String(isStarred));
  pin.setAttribute('aria-pressed', String(isPinned));
  star.title = isStarred ? '取消星标' : '标记星标';
  pin.title = isPinned ? '取消置顶' : '标记置顶';
  star.setAttribute('aria-label', star.title);
  pin.setAttribute('aria-label', pin.title);
}

/** 拉取并展示收藏详情，包括服务端已经过滤的阅读 HTML。 */
async function selectBookmark(id) {
  try {
    const payload = await api(`/api/bookmarks/${id}`);
    state.selectedId = id;
    state.selected = payload.bookmark;
    $('#appView').classList.add('is-detail-open');
    $('#emptyDetail').hidden = true;
    $('#bookmarkDetail').hidden = false;
    $('#detailTitle').value = state.selected.title;
    $('#detailUrl').textContent = state.selected.url;
    $('#detailUrl').href = state.selected.url;
    $('#detailReadingStatus').value = state.selected.status || 'unread';
    $('#detailCategory').value = String(state.selected.categoryId);
    updateDetailFlagButtons(state.selected);
    setDraftTags('detail', state.selected.tags);
    $('#detailMarkdown').value = state.selected.markdown;
    $('#detailReading').innerHTML = state.selected.renderedHtml;
    $('#detailUpdated').textContent = `更新于 ${new Date(state.selected.updatedAt).toLocaleString()}`;
    $('#detailStatus').textContent = state.selected.fetchStatus === 'failed'
      ? `抓取失败：${state.selected.fetchError}`
      : state.selected.renderedTruncated
        ? `正文已保存；阅读预览仅显示前 ${state.selected.renderedPreviewLimit.toLocaleString()} 个字符`
        : '正文已保存';
    $('#detailStatus').dataset.type = state.selected.fetchStatus;
    setDetailPane('preview');
    renderBookmarkList();
  } catch (error) {
    toast(error.message, 'error');
  }
}

/** 重新加载详情阅读预览，确保手动编辑后预览同步。 */
function updateLocalPreview() {
  markDetailDirty();
}

/** 创建收藏，抓取失败时服务端仍会返回可编辑的收藏记录。 */
async function createBookmark(event) {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const tags = readDraftTags('new');
  const button = formElement.querySelector('button[type="submit"]');
  setButtonBusy(button, true, '正在提取');
  try {
    const payload = await api('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: form.get('url'), categoryId: Number(form.get('categoryId')), tags }) });
    formElement.reset();
    setDraftTags('new', []);
    toast(payload.bookmark.fetchStatus === 'failed' ? '已保存网址，但正文提取失败' : '收藏成功', payload.bookmark.fetchStatus === 'failed' ? 'warning' : 'success');
    await loadTags();
    await loadBookmarks();
    await selectBookmark(payload.bookmark.id);
  } catch (error) {
    if (error.code === 'DUPLICATE_URL' && error.existingId) await selectBookmark(error.existingId);
    toast(error.message, 'error');
  } finally {
    setButtonBusy(button, false);
  }
}

/** 保存标题、Markdown、分类和标签编辑。 */
async function saveBookmark(options = {}) {
  if (!state.selectedId) return;
  const button = $('#saveButton');
  setButtonBusy(button, true, '正在保存');
  try {
    const payload = await api(`/api/bookmarks/${state.selectedId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        title: $('#detailTitle').value,
        markdown: $('#detailMarkdown').value,
        categoryId: Number($('#detailCategory').value),
        tags: readDraftTags('detail'),
        status: $('#detailReadingStatus').value,
        isStarred: $('#detailStarButton').getAttribute('aria-pressed') === 'true',
        isPinned: $('#detailPinButton').getAttribute('aria-pressed') === 'true',
      }),
    });
    state.selected = payload.bookmark;
    updateDetailFlagButtons(state.selected);
    $('#detailReading').innerHTML = state.selected.renderedHtml;
    $('#detailUpdated').textContent = `更新于 ${new Date(state.selected.updatedAt).toLocaleString()}`;
    $('#detailStatus').textContent = state.selected.fetchStatus === 'failed'
      ? `抓取失败：${state.selected.fetchError}`
      : state.selected.renderedTruncated
        ? `正文已保存；阅读预览仅显示前 ${state.selected.renderedPreviewLimit.toLocaleString()} 个字符`
        : '正文已保存';
    $('#detailStatus').dataset.type = state.selected.fetchStatus;
    if (options.announce !== false) toast('修改已保存', 'success');
    await loadBookmarks().catch((error) => {
      if (options.announce !== false) toast(`保存成功，但列表刷新失败：${error.message}`, 'warning');
    });
    await loadTags().catch(() => {});
    return state.selected;
  } catch (error) {
    if (options.announce !== false) toast(error.message, 'error');
    return null;
  } finally {
    setButtonBusy(button, false);
  }
}

/** 重新抓取当前收藏，并保留用户已有分类和标签。 */
async function refetchBookmark() {
  if (!state.selectedId) return;
  const button = $('#refetchButton');
  setButtonBusy(button, true, '正在抓取');
  try {
    const payload = await api(`/api/bookmarks/${state.selectedId}/refetch`, { method: 'POST' });
    state.selected = payload.bookmark;
    await selectBookmark(state.selectedId);
    toast(state.selected.fetchStatus === 'failed' ? `重新抓取失败：${state.selected.fetchError}` : '重新抓取成功', state.selected.fetchStatus === 'failed' ? 'warning' : 'success');
    await loadBookmarks();
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    setButtonBusy(button, false);
  }
}

/** 重新匹配当前收藏分类，仅在用户主动点击时覆盖现有分类。 */
async function recategorizeBookmark() {
  if (!state.selectedId) return;
  const button = $('#recategorizeButton');
  setButtonBusy(button, true, '正在匹配');
  try {
    const payload = await api(`/api/bookmarks/${state.selectedId}/recategorize`, { method: 'POST' });
    state.selected = payload.bookmark;
    await selectBookmark(state.selectedId);
    await loadCategories();
    await loadBookmarks();
    toast(payload.classification?.matched ? `已匹配到「${payload.bookmark.categoryName}」` : '未找到可靠匹配，已归入未分类', payload.classification?.matched ? 'success' : 'warning');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    setButtonBusy(button, false);
  }
}

/** 删除当前收藏并清空详情面板。 */
async function deleteBookmark() {
  if (!state.selectedId || !window.confirm('确定删除这条收藏吗？')) return;
  try {
    await api(`/api/bookmarks/${state.selectedId}`, { method: 'DELETE' });
    state.selectedId = null;
    state.selected = null;
    showBookmarkList();
    await loadBookmarks();
    toast('收藏已删除', 'success');
  } catch (error) {
    toast(error.message, 'error');
  }
}

/** 新增分类。 */
async function createCategory(event) {
  event.preventDefault();
  const formElement = event.currentTarget;
  const name = new FormData(formElement).get('name');
  try {
    await api('/api/categories', { method: 'POST', body: JSON.stringify({ name }) });
    formElement.reset();
    await loadCategories();
    toast('分类已创建', 'success');
  } catch (error) {
    toast(error.message, 'error');
  }
}

/** 重命名普通分类。 */
async function renameCategory(category) {
  const name = window.prompt('输入新的分类名称', category.name);
  if (name === null || !name.trim()) return;
  try {
    await api(`/api/categories/${category.id}`, { method: 'PATCH', body: JSON.stringify({ name }) });
    await loadCategories();
    await loadBookmarks();
    if (state.selectedId) await selectBookmark(state.selectedId);
    toast('分类已重命名', 'success');
  } catch (error) {
    toast(error.message, 'error');
  }
}

/** 删除普通分类，服务端会把收藏迁移到“未分类”。 */
async function deleteCategory(category) {
  if (!window.confirm(`删除分类“${category.name}”？其中的收藏会移动到未分类。`)) return;
  try {
    await api(`/api/categories/${category.id}`, { method: 'DELETE' });
    await loadCategories();
    await loadBookmarks();
    if (state.selectedId) await selectBookmark(state.selectedId);
    toast('分类已删除', 'success');
  } catch (error) {
    toast(error.message, 'error');
  }
}

/** 登录并进入收藏工作区。 */
async function login(event) {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  setButtonBusy(button, true, '正在登录');
  const form = new FormData(event.currentTarget);
  try {
    const payload = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: form.get('username'), password: form.get('password') }) });
    await enterApp(payload.user);
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    setButtonBusy(button, false);
  }
}

/** 注册后直接建立会话，减少用户重复输入。 */
async function register(event) {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  if (form.get('password') !== form.get('confirmPassword')) return toast('两次输入的密码不一致', 'error');
  const button = event.currentTarget.querySelector('button[type="submit"]');
  setButtonBusy(button, true, '正在创建');
  try {
    const payload = await api('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: form.get('username'), password: form.get('password'), inviteCode: form.get('inviteCode') }) });
    await enterApp(payload.user);
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    setButtonBusy(button, false);
  }
}

/** 完成登录后的首屏数据加载。 */
async function enterApp(user) {
  state.user = user;
  $('#currentUser').textContent = user.username;
  $('#userAvatar').textContent = String(user.username || '?').trim().slice(0, 1).toUpperCase();
  setLoggedIn(true);
  void refreshExportDirectoryStatus();
  await loadCategories();
  await loadTags();
  await loadBookmarks();
}

/** 登录态初始化；没有会话时保持登录表单。 */
async function bootstrap() {
  try {
    const payload = await api('/api/auth/me');
    await enterApp(payload.user);
  } catch {
    setLoggedIn(false);
  }
}

/** 绑定全部表单、按钮和搜索事件。 */
function bindEvents() {
  $('#loginTab').addEventListener('click', () => setAuthMode('login'));
  $('#registerTab').addEventListener('click', () => setAuthMode('register'));
  $('#loginForm').addEventListener('submit', login);
  $('#registerForm').addEventListener('submit', register);
  $('#bookmarkForm').addEventListener('submit', createBookmark);
  $('#categoryForm').addEventListener('submit', createCategory);
  $('#passwordForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const button = formElement.querySelector('button[type="submit"]');
    setButtonBusy(button, true, '正在更新');
    try {
      await api('/api/auth/password', { method: 'PATCH', body: JSON.stringify({ currentPassword: form.get('currentPassword'), newPassword: form.get('newPassword') }) });
      formElement.reset();
      toast('密码已更新', 'success');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      setButtonBusy(button, false);
    }
  });
  $('#logoutButton').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => null);
    state.user = null;
    setLoggedIn(false);
    setAuthMode('login');
  });
  $('#themeToggle').addEventListener('click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark', true));
  $('#categoryFilter').addEventListener('change', () => loadBookmarks({ resetSelection: true }).catch((error) => toast(error.message, 'error')));
  $('#tagFilter').addEventListener('change', () => loadBookmarks({ resetSelection: true }).catch((error) => toast(error.message, 'error')));
  $('#statusFilter').addEventListener('change', () => loadBookmarks({ resetSelection: true }).catch((error) => toast(error.message, 'error')));
  $('#bookmarkFocusFilter').addEventListener('change', () => loadBookmarks({ resetSelection: true }).catch((error) => toast(error.message, 'error')));
  $('#searchInput').addEventListener('input', () => {
    window.clearTimeout(state.searchTimer);
    clearBookmarkSelection();
    state.searchTimer = window.setTimeout(() => loadBookmarks().catch((error) => toast(error.message, 'error')), 250);
  });
  $('#selectAllBookmarks').addEventListener('change', (event) => toggleAllVisibleBookmarks(event.target.checked));
  $('#clearSelectionButton').addEventListener('click', () => clearBookmarkSelection());
  $('#bulkStatus').addEventListener('change', (event) => {
    const value = event.target.value;
    event.target.value = '';
    if (value) void bulkUpdate({ status: value }, `已更新阅读状态为${BOOKMARK_STATUS_LABELS[value]}`);
  });
  $('#bulkCategory').addEventListener('change', (event) => {
    const value = event.target.value;
    event.target.value = '';
    if (value) void bulkUpdate({ categoryId: Number(value) }, '已更新分类');
  });
  $('#bulkAddTagButton').addEventListener('click', () => openBulkTagDialog('add'));
  $('#bulkRemoveTagButton').addEventListener('click', () => openBulkTagDialog('remove'));
  $('#bulkStarButton').addEventListener('click', () => {
    const ids = getSelectedBookmarkIds();
    const shouldRemove = ids.length > 0 && state.bookmarks.filter((bookmark) => ids.includes(bookmark.id)).every((bookmark) => bookmark.isStarred);
    void bulkUpdate({ isStarred: !shouldRemove }, shouldRemove ? '已取消星标' : '已标记星标');
  });
  $('#bulkPinButton').addEventListener('click', () => {
    const ids = getSelectedBookmarkIds();
    const shouldRemove = ids.length > 0 && state.bookmarks.filter((bookmark) => ids.includes(bookmark.id)).every((bookmark) => bookmark.isPinned);
    void bulkUpdate({ isPinned: !shouldRemove }, shouldRemove ? '已取消置顶' : '已设为置顶');
  });
  $('#bulkExportButton').addEventListener('click', exportSelectedMarkdown);
  $('#bulkDeleteButton').addEventListener('click', bulkDeleteBookmarks);
  $('#bulkTagForm').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitBulkTags();
  });
  $('#bulkTagCancelButton').addEventListener('click', () => $('#bulkTagDialog')?.close());
  $('#saveButton').addEventListener('click', saveBookmark);
  $('#exportButton').addEventListener('click', exportMarkdown);
  $('#exportDirectoryButton').addEventListener('click', selectExportDirectory);
  $('#refetchButton').addEventListener('click', refetchBookmark);
  $('#recategorizeButton').addEventListener('click', recategorizeBookmark);
  $('#deleteButton').addEventListener('click', deleteBookmark);
  $('#backToListButton').addEventListener('click', showBookmarkList);
  $('#mobileEditorTab').addEventListener('click', () => setDetailPane('editor'));
  $('#mobilePreviewTab').addEventListener('click', () => setDetailPane('preview'));
  $('#detailTitle').addEventListener('input', markDetailDirty);
  $('#detailCategory').addEventListener('change', markDetailDirty);
  $('#detailReadingStatus').addEventListener('change', markDetailDirty);
  $('#detailStarButton').addEventListener('click', () => {
    const button = $('#detailStarButton');
    const next = button.getAttribute('aria-pressed') !== 'true';
    button.setAttribute('aria-pressed', String(next));
    button.classList.toggle('is-active', next);
    button.title = next ? '取消星标' : '标记星标';
    button.setAttribute('aria-label', button.title);
    markDetailDirty();
  });
  $('#detailPinButton').addEventListener('click', () => {
    const button = $('#detailPinButton');
    const next = button.getAttribute('aria-pressed') !== 'true';
    button.setAttribute('aria-pressed', String(next));
    button.classList.toggle('is-active', next);
    button.title = next ? '取消置顶' : '标记置顶';
    button.setAttribute('aria-label', button.title);
    markDetailDirty();
  });
  $('#newTagsInput').addEventListener('keydown', (event) => handleTagInput('new', event));
  $('#bookmarkForm input[name="url"]').addEventListener('input', () => renderTagSuggestions('new'));
  $('#detailTags').addEventListener('keydown', (event) => handleTagInput('detail', event));
  $('#detailTags').addEventListener('input', markDetailDirty);
  $('#detailMarkdown').addEventListener('input', updateLocalPreview);
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    restoreTheme();
    bindEvents();
    bootstrap();
  });
}

// 纯函数通过 CommonJS 暴露给 Node 测试，浏览器直接运行时不会产生额外行为。
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { normalizeExportTags, buildExportMarkdown, buildExportFilename, buildBulkExportMarkdown, buildBulkExportFilename };
}
