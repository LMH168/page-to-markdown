// 本文件负责浏览器端状态管理、API 调用和页面交互，不包含服务端信任逻辑。

const state = { user: null, categories: [], bookmarks: [], selectedId: null, selected: null, searchTimer: null };
const $ = (selector) => document.querySelector(selector);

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

/** 切换登录视图和收藏工作区。 */
function setLoggedIn(loggedIn) {
  $('#authView').hidden = loggedIn;
  $('#appView').hidden = !loggedIn;
  $('#userActions').hidden = !loggedIn;
  if (!loggedIn) $('#currentUser').textContent = '';
}

/** 切换登录和注册表单。 */
function setAuthMode(mode) {
  const isLogin = mode === 'login';
  $('#loginForm').hidden = !isLogin;
  $('#registerForm').hidden = isLogin;
  $('#loginTab').classList.toggle('is-active', isLogin);
  $('#registerTab').classList.toggle('is-active', !isLogin);
}

/** 将分类数据同步到新增、筛选和详情三个选择框。 */
function renderCategoryOptions() {
  const selects = [$('#newBookmarkCategory'), $('#categoryFilter'), $('#detailCategory')];
  for (const select of selects) {
    if (!select) continue;
    const current = select.value;
    const includeAll = select.id === 'categoryFilter';
    select.replaceChildren();
    if (includeAll) select.append(new Option('全部分类', ''));
    for (const category of state.categories) select.append(new Option(category.name, category.id));
    if ([...select.options].some((option) => option.value === current)) select.value = current;
    else if (!includeAll && select.options.length) select.value = select.options[0].value;
  }
  const list = $('#categoryList');
  list.replaceChildren();
  for (const category of state.categories) {
    const row = document.createElement('div');
    row.className = 'category-row';
    const name = document.createElement('span');
    name.textContent = category.name;
    row.append(name);
    if (category.name !== '未分类') {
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

/** 根据搜索和分类筛选条件拉取收藏列表。 */
async function loadBookmarks() {
  const params = new URLSearchParams();
  const q = $('#searchInput').value.trim();
  const category = $('#categoryFilter').value;
  if (q) params.set('q', q);
  if (category) params.set('category', category);
  const payload = await api(`/api/bookmarks?${params.toString()}`);
  state.bookmarks = payload.bookmarks;
  renderBookmarkList();
}

/** 使用 textContent 构造收藏列表，避免把网页标题当作 HTML 执行。 */
function renderBookmarkList() {
  const list = $('#bookmarkList');
  list.replaceChildren();
  $('#bookmarkCount').textContent = `${state.bookmarks.length} 条`;
  if (!state.bookmarks.length) {
    const empty = document.createElement('div');
    empty.className = 'list-empty';
    empty.textContent = '还没有匹配的收藏';
    list.append(empty);
    return;
  }
  for (const bookmark of state.bookmarks) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `bookmark-item${state.selectedId === bookmark.id ? ' is-selected' : ''}`;
    button.addEventListener('click', () => selectBookmark(bookmark.id));
    const title = document.createElement('strong');
    title.textContent = bookmark.title || bookmark.url;
    const meta = document.createElement('span');
    meta.textContent = `${bookmark.categoryName} · ${bookmark.fetchStatus === 'failed' ? '提取失败' : '已保存'}`;
    const url = document.createElement('small');
    url.textContent = bookmark.url;
    button.append(title, meta, url);
    list.append(button);
  }
}

/** 拉取并展示收藏详情，包括服务端已经过滤的阅读 HTML。 */
async function selectBookmark(id) {
  try {
    const payload = await api(`/api/bookmarks/${id}`);
    state.selectedId = id;
    state.selected = payload.bookmark;
    $('#emptyDetail').hidden = true;
    $('#bookmarkDetail').hidden = false;
    $('#detailTitle').value = state.selected.title;
    $('#detailUrl').textContent = state.selected.url;
    $('#detailUrl').href = state.selected.url;
    $('#detailCategory').value = String(state.selected.categoryId);
    $('#detailTags').value = state.selected.tags.join(', ');
    $('#detailMarkdown').value = state.selected.markdown;
    $('#detailReading').innerHTML = state.selected.renderedHtml;
    $('#detailUpdated').textContent = `更新于 ${new Date(state.selected.updatedAt).toLocaleString()}`;
    $('#detailStatus').textContent = state.selected.fetchStatus === 'failed' ? `抓取失败：${state.selected.fetchError}` : '正文已保存';
    $('#detailStatus').dataset.type = state.selected.fetchStatus;
    renderBookmarkList();
  } catch (error) {
    toast(error.message, 'error');
  }
}

/** 重新加载详情阅读预览，确保手动编辑后预览同步。 */
function updateLocalPreview() {
  if (!state.selected) return;
  $('#detailReading').textContent = '保存后生成安全阅读预览';
}

/** 创建收藏，抓取失败时服务端仍会返回可编辑的收藏记录。 */
async function createBookmark(event) {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const tags = String(form.get('tags') || '').split(',').map((tag) => tag.trim()).filter(Boolean);
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const payload = await api('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url: form.get('url'), categoryId: Number(form.get('categoryId')), tags }) });
    event.currentTarget.reset();
    toast(payload.bookmark.fetchStatus === 'failed' ? '已保存网址，但正文提取失败' : '收藏成功', payload.bookmark.fetchStatus === 'failed' ? 'warning' : 'success');
    await loadBookmarks();
    await selectBookmark(payload.bookmark.id);
  } catch (error) {
    if (error.code === 'DUPLICATE_URL' && error.existingId) await selectBookmark(error.existingId);
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

/** 保存标题、Markdown、分类和标签编辑。 */
async function saveBookmark() {
  if (!state.selectedId) return;
  try {
    const payload = await api(`/api/bookmarks/${state.selectedId}`, {
      method: 'PATCH',
      body: JSON.stringify({ title: $('#detailTitle').value, markdown: $('#detailMarkdown').value, categoryId: Number($('#detailCategory').value), tags: $('#detailTags').value.split(',').map((tag) => tag.trim()).filter(Boolean) }),
    });
    state.selected = payload.bookmark;
    $('#detailReading').innerHTML = state.selected.renderedHtml;
    $('#detailUpdated').textContent = `更新于 ${new Date(state.selected.updatedAt).toLocaleString()}`;
    toast('修改已保存', 'success');
    await loadBookmarks();
  } catch (error) {
    toast(error.message, 'error');
  }
}

/** 重新抓取当前收藏，并保留用户已有分类和标签。 */
async function refetchBookmark() {
  if (!state.selectedId) return;
  const button = $('#refetchButton');
  button.disabled = true;
  try {
    const payload = await api(`/api/bookmarks/${state.selectedId}/refetch`, { method: 'POST' });
    state.selected = payload.bookmark;
    await selectBookmark(state.selectedId);
    toast(state.selected.fetchStatus === 'failed' ? `重新抓取失败：${state.selected.fetchError}` : '重新抓取成功', state.selected.fetchStatus === 'failed' ? 'warning' : 'success');
    await loadBookmarks();
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

/** 删除当前收藏并清空详情面板。 */
async function deleteBookmark() {
  if (!state.selectedId || !window.confirm('确定删除这条收藏吗？')) return;
  try {
    await api(`/api/bookmarks/${state.selectedId}`, { method: 'DELETE' });
    state.selectedId = null;
    state.selected = null;
    $('#bookmarkDetail').hidden = true;
    $('#emptyDetail').hidden = false;
    await loadBookmarks();
    toast('收藏已删除', 'success');
  } catch (error) {
    toast(error.message, 'error');
  }
}

/** 新增分类。 */
async function createCategory(event) {
  event.preventDefault();
  const name = new FormData(event.currentTarget).get('name');
  try {
    await api('/api/categories', { method: 'POST', body: JSON.stringify({ name }) });
    event.currentTarget.reset();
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
  const form = new FormData(event.currentTarget);
  try {
    const payload = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: form.get('username'), password: form.get('password') }) });
    await enterApp(payload.user);
  } catch (error) {
    toast(error.message, 'error');
  }
}

/** 注册后直接建立会话，减少用户重复输入。 */
async function register(event) {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  if (form.get('password') !== form.get('confirmPassword')) return toast('两次输入的密码不一致', 'error');
  try {
    const payload = await api('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: form.get('username'), password: form.get('password'), inviteCode: form.get('inviteCode') }) });
    await enterApp(payload.user);
  } catch (error) {
    toast(error.message, 'error');
  }
}

/** 完成登录后的首屏数据加载。 */
async function enterApp(user) {
  state.user = user;
  $('#currentUser').textContent = user.username;
  setLoggedIn(true);
  await loadCategories();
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
    const form = new FormData(event.currentTarget);
    try {
      await api('/api/auth/password', { method: 'PATCH', body: JSON.stringify({ currentPassword: form.get('currentPassword'), newPassword: form.get('newPassword') }) });
      event.currentTarget.reset();
      toast('密码已更新', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  $('#logoutButton').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => null);
    state.user = null;
    setLoggedIn(false);
    setAuthMode('login');
  });
  $('#categoryFilter').addEventListener('change', () => loadBookmarks().catch((error) => toast(error.message, 'error')));
  $('#searchInput').addEventListener('input', () => {
    window.clearTimeout(state.searchTimer);
    state.searchTimer = window.setTimeout(() => loadBookmarks().catch((error) => toast(error.message, 'error')), 250);
  });
  $('#saveButton').addEventListener('click', saveBookmark);
  $('#refetchButton').addEventListener('click', refetchBookmark);
  $('#deleteButton').addEventListener('click', deleteBookmark);
  $('#detailMarkdown').addEventListener('input', updateLocalPreview);
}

document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  bootstrap();
});
