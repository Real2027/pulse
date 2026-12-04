/* Pulse Messenger — frontend */
const $ = (sel) => document.querySelector(sel);

let state = {
  token: localStorage.getItem('pulse_token') || null,
  me: null,
  users: [],
  chats: [],
  activeChatId: null,
  ws: null,
  messages: {},
  theme: localStorage.getItem('pulse_theme') || 'dark',
  typing: new Map(),
  currentChat: null,
  selectedUsers: new Set(),
  modalMode: 'direct',
  groupCreateName: '',
  modalSearch: '',
  chatSearchQuery: '',
  selectedMessages: new Set(),
};

/* ---------- helpers ---------- */
const COLORS = ['#5b8def', '#e56767', '#37b97e', '#b06fe8', '#f2a33c', '#4ec8d6', '#e86fa0', '#8a9dd8'];
function initials(name) { return name.split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join('').toUpperCase(); }
function avatarEl(name, color) {
  const d = document.createElement('div');
  d.className = 'avatar'; d.style.background = color; d.textContent = initials(name);
  return d;
}
function timeStr(ts) {
  if (!ts) return '';
  const d = new Date(ts); const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0'); const mm = String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return `${hh}:${mm}`;
  return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')} ${hh}:${mm}`;
}
function escapeHtml(s) { return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function fmtSize(b) { if (b < 1024) return b + ' Б'; if (b < 1048576) return (b / 1024).toFixed(0) + ' КБ'; return (b / 1048576).toFixed(1) + ' МБ'; }
function isMobile() { return window.innerWidth <= 720; }
function userById(id) { return state.users.find((u) => u.id === id); }

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
  const res = await fetch('/api' + path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Ошибка запроса');
  return data;
}

/* ---------- theme ---------- */
function applyTheme() { document.documentElement.setAttribute('data-theme', state.theme); localStorage.setItem('pulse_theme', state.theme); }

/* ---------- auth ---------- */
let authMode = 'login';
function showScreen(name) {
  $('#screen-auth').classList.toggle('hidden', name !== 'auth');
  $('#screen-main').classList.toggle('hidden', name !== 'main');
}
function renderMe() {
  const u = state.me;
  $('#me-name').textContent = u.name;
  const av = $('#me-avatar'); av.textContent = initials(u.name); av.style.background = u.color;
}
function setAuthMode(mode) {
  authMode = mode;
  const isReg = mode === 'register';
  $('#tab-login').classList.toggle('active', !isReg);
  $('#tab-register').classList.toggle('active', isReg);
  $('#field-name').classList.toggle('hidden', !isReg);
  $('#auth-btn').textContent = isReg ? 'Зарегистрироваться' : 'Войти';
  $('#auth-password').autocomplete = isReg ? 'new-password' : 'current-password';
}
async function doAuth() {
  const login = $('#auth-login').value.trim();
  const password = $('#auth-password').value;
  if (!login || !password) { alert('Введи логин и пароль'); return; }
  $('#auth-btn').disabled = true;
  try {
    let r;
    if (authMode === 'register') {
      const name = $('#auth-name').value.trim();
      if (!name) { alert('Введи имя'); return; }
      r = await api('/register', { method: 'POST', body: JSON.stringify({ login, password, name }) });
    } else {
      r = await api('/login', { method: 'POST', body: JSON.stringify({ login, password }) });
    }
    state.token = r.token; state.me = r.user;
    localStorage.setItem('pulse_token', state.token);
    await enterApp();
  } catch (e) { alert(e.message); } finally { $('#auth-btn').disabled = false; }
}
async function doLogout() {
  try { await api('/logout', { method: 'POST' }); } catch {}
  if (state.ws) { try { state.ws.close(); } catch {} }
  state.token = null;
  state.me = null;
  state.chats = [];
  state.messages = {};
  state.activeChatId = null;
  state.currentChat = null;
  currentChatEl = null;
  localStorage.removeItem('pulse_token');
  $('#auth-login').value = '';
  $('#auth-password').value = '';
  $('#screen-main').classList.add('hidden');
  showScreen('auth');
  setAuthMode('login');
}
async function enterApp() {
  showScreen('main'); renderMe(); applyTheme(); connectWS();
  try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch {}
  await Promise.all([loadUsers(), loadChats()]);
}
async function loadUsers() { try { const r = await api('/users'); state.users = r.users; renderChatList(); renderModalList(); } catch {} }
async function loadChats() { try { const r = await api('/chats'); state.chats = r.chats; renderChatList(); } catch {} }

/* ---------- chat list ---------- */
const chatListEl = $('#chats-list');
function renderChatList() {
  chatListEl.innerHTML = '';
  const q = state.chatSearchQuery.toLowerCase();
  state.chats.forEach((c) => {
    if (q && !(c.name || '').toLowerCase().includes(q)) return;
    const item = document.createElement('div');
    item.className = 'chat-item' + (c.id === state.activeChatId ? ' active' : '');
    const av = avatarEl(c.name, c.color); av.style.width = '44px'; av.style.height = '44px'; av.style.flexBasis = '44px';
    const isGroup = c.type === 'group';
    const online = c.online ? '<span class="online-dot"></span>' : '';
    const grpBadge = isGroup ? '<span class="group-badge">группа</span>' : '';
    item.innerHTML = `
      <div class="avatar-wrap"></div>
      <div class="chat-item-info">
        <div class="chat-item-name">${escapeHtml(c.name)} ${grpBadge} ${isGroup ? '' : online}</div>
        <div class="chat-item-preview">${escapeHtml(c.lastMessage || 'Нет сообщений')}</div>
      </div>
      <div class="chat-item-right">
        <div class="chat-item-time">${timeStr(c.lastTime)}</div>
        <button class="chat-del-btn" title="Удалить">
          <svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6zM19 4h-3.5l-1-1h-5l-1 1H5v2h14z"/></svg>
        </button>
      </div>`;
    item.querySelector('.avatar-wrap').appendChild(av);
    item.addEventListener('click', () => {
      state.activeChatId = c.id;
      openChat(c.id);
      if (isMobile()) { $('#chats-panel').classList.add('hidden-mobile'); $('#chat-panel').classList.remove('hidden-mobile'); }
    });
    item.querySelector('.chat-del-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      confirmDeleteChat(c);
    });
    chatListEl.appendChild(item);
  });
}

/* ---------- delete chat ---------- */
function confirmDeleteChat(c) {
  let label, options;
  if (c.type === 'group') {
    label = 'Удалить группу «' + c.name + '»?';
    options = [
      { value: 'leave', text: 'Выйти из группы' },
      { value: 'all', text: 'Удалить группу для всех', danger: true },
    ];
  } else {
    label = 'Удалить чат с «' + c.name + '»?';
    options = [
      { value: 'me', text: 'Только у меня' },
      { value: 'all', text: 'Удалить для всех', danger: true },
    ];
  }
  const choice = prompt(label + '\n\nВыбери вариант:\n'
    + options.map((o, i) => (i + 1) + '. ' + o.text).join('\n')
    + '\n\nВведи номер.');
  const idx = parseInt(choice, 10) - 1;
  if (isNaN(idx) || !options[idx]) return;
  deleteChat(c.id, options[idx].value);
}

async function deleteChat(chatId, mode) {
  try {
    await api('/chats/' + chatId + '?mode=' + mode, { method: 'DELETE' });
    delete state.messages[chatId];
    state.chats = state.chats.filter((x) => x.id !== chatId);
    closeOpenChatIfDeleted(chatId);
    renderChatList();
  } catch (e) { alert(e.message); }
}

function closeOpenChatIfDeleted(chatId) {
  if (state.activeChatId !== chatId) return;
  state.activeChatId = null; state.currentChat = null; currentChatEl = null;
  const panel = $('#chat-panel');
  panel.innerHTML = '';
  panel.classList.add('chat-empty');
  const es = document.createElement('div');
  es.className = 'empty-state';
  es.innerHTML = '<div class="empty-logo"><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="46" fill="var(--accent)"/><circle cx="50" cy="50" r="14" fill="#fff"/></svg></div><h2>Выбери чат</h2><p>Общайся, звони, отправляй файлы</p>';
  panel.appendChild(es);
  if (isMobile()) { $('#chats-panel').classList.remove('hidden-mobile'); $('#chat-panel').classList.add('hidden-mobile'); }
}

/* ---------- open chat ---------- */
let currentChatEl = null;
function openChat(chatId) {
  state.activeChatId = chatId;
  const c = state.chats.find((x) => x.id === chatId);
  if (!c) return;
  state.currentChat = c;

  if (!currentChatEl || currentChatEl.dataset.chatId !== chatId) {
    const t = document.getElementById('chat-template');
    currentChatEl = t.content.firstElementChild.cloneNode(true);
    currentChatEl.dataset.chatId = chatId;
    const panel = $('#chat-panel');
    panel.innerHTML = ''; panel.appendChild(currentChatEl);
    panel.classList.remove('chat-empty');

    currentChatEl.querySelector('#back-btn').addEventListener('click', () => {
      if (isMobile()) { $('#chats-panel').classList.remove('hidden-mobile'); $('#chat-panel').classList.add('hidden-mobile'); }
    });
    const input = currentChatEl.querySelector('#msg-input');
    const send = currentChatEl.querySelector('#send-btn');
    currentChatEl.querySelector('#send-btn').addEventListener('click', () => sendMessage(chatId));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(chatId); } });
    input.addEventListener('input', () => {
      input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 120) + 'px';
      throttleTyping(chatId);
    });
    currentChatEl.querySelector('#file-input').addEventListener('change', (e) => { sendFile(chatId, e.target); e.target.value = ''; });
    currentChatEl.querySelector('#call-btn').addEventListener('click', () => startCall(chatId, 'voice'));
    currentChatEl.querySelector('#video-btn').addEventListener('click', () => startCall(chatId, 'video'));
    const selCopy = currentChatEl.querySelector('#sel-copy');
    if (selCopy) selCopy.addEventListener('click', copySelected);
    const selAll = currentChatEl.querySelector('#sel-selectall');
    if (selAll) selAll.addEventListener('click', selectAllVisible);
    const selDel = currentChatEl.querySelector('#sel-delete');
    if (selDel) selDel.addEventListener('click', deleteSelected);
    const selCancel = currentChatEl.querySelector('#sel-cancel');
    if (selCancel) selCancel.addEventListener('click', exitSelectMode);
  }

  const av = currentChatEl.querySelector('#chat-avatar');
  av.textContent = initials(c.name); av.style.background = c.color;
  currentChatEl.querySelector('#chat-name').textContent = c.name;
  const statusEl = currentChatEl.querySelector('#chat-status');
  if (c.type === 'direct') {
    if (c.online) { statusEl.textContent = 'онлайн'; statusEl.className = 'chat-status online'; }
    else { statusEl.textContent = 'не в сети'; statusEl.className = 'chat-status'; }
    currentChatEl.querySelector('#call-btn').style.display = 'flex';
    currentChatEl.querySelector('#video-btn').style.display = 'flex';
  } else {
    statusEl.textContent = (c.members || []).length + ' участников';
    statusEl.className = 'chat-status';
    currentChatEl.querySelector('#call-btn').style.display = 'none';
    currentChatEl.querySelector('#video-btn').style.display = 'none';
  }

  // load messages if not loaded
  if (!state.messages[chatId]) loadMessages(chatId);
  else { renderMessages(chatId); renderTyping(); }
  renderChatList();
}

async function loadMessages(chatId) {
  try {
    const r = await api('/messages/' + chatId);
    state.messages[chatId] = r.messages;
    if (state.activeChatId === chatId) { renderMessages(chatId); renderTyping(); }
  } catch {}
}

function renderMessages(chatId) {
  const list = state.messages[chatId] || [];
  const msgsEl = currentChatEl ? currentChatEl.querySelector('#messages') : null;
  if (!msgsEl || currentChatEl.dataset.chatId !== chatId) return;
  msgsEl.innerHTML = '';
  list.forEach((m) => {
    msgsEl.appendChild(messageNode(chatId, m));
  });
  msgsEl.scrollTop = msgsEl.scrollHeight;
}

function messageNode(chatId, m) {
  const isMe = m.from === state.me.id;
  const sender = userById(m.from) || { name: isMe ? state.me.name : '?', color: '#888' };
  const div = document.createElement('div');
  const isSelected = state.selectedMessages.has(m.id);
  div.className = 'msg ' + (isMe ? 'me' : 'other') + (m.deleted ? ' deleted' : '') + (isSelected ? ' selected' : '');
  div.dataset.id = m.id;

  if (m.deleted) {
    div.innerHTML = `<div class="msg-bubble">Сообщение удалено</div>`;
    return div;
  }

  const check = `<div class="msg-check${isSelected ? ' on' : ''}"><span>✓</span></div>`;

  let content = '';
  if (m.file) {
    if (m.file.isImage) {
      content = `<div class="msg-file msg-file-image"><img src="${m.file.url}" alt="${escapeHtml(m.file.name)}" loading="lazy" /></div>`;
    } else {
      content = `<div class="msg-file msg-file-doc">
        <div class="doc-name">📄 ${escapeHtml(m.file.name)}</div>
        <div class="doc-size">${fmtSize(m.file.size)}</div>
        <a href="${m.file.url}" download="${escapeHtml(m.file.name)}" style="color:var(--accent);font-size:13px">Скачать</a>
      </div>`;
    }
  }
  const text = m.text ? `<div class="msg-text">${escapeHtml(m.text)}</div>` : '';
  const senderName = isMe ? '' : `<div class="msg-sender" style="color:${sender.color}">${escapeHtml(sender.name)}</div>`;
  const edited = m.edited ? `<div class="msg-edited">изменено</div>` : '';
  const actions = isMe ? `<div class="msg-actions">
      <button class="icon-btn" data-act="edit" title="Изменить">✏️</button>
      <button class="icon-btn" data-act="delete" title="Удалить">🗑</button>
    </div>` : '';

  div.innerHTML = `<div class="msg-checkbox">${check}</div><div class="msg-bubble">${senderName}${content}${text}${edited}<div class="msg-time">${timeStr(m.createdAt)}</div>${actions}</div>`;

  div.addEventListener('click', () => {
    toggleMessageSelect(m.id);
  });
  div.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    state.selecting = true;
    if (!state.selectedMessages.has(m.id)) {
      state.selectedMessages.add(m.id);
      syncMsgNode(m.id, true);
      updateSelectionBar();
    }
  });
  div.querySelector('.msg-actions')?.querySelector('[data-act="edit"]')?.addEventListener('click', (e) => { e.stopPropagation(); if (state.selecting) { toggleMessageSelect(m.id); return; } editMessage(chatId, m); });
  div.querySelector('.msg-actions')?.querySelector('[data-act="delete"]')?.addEventListener('click', (e) => { e.stopPropagation(); if (state.selecting) { toggleMessageSelect(m.id); return; } deleteMessage(chatId, m); });
  const img = div.querySelector('.msg-file-image img');
  if (img) img.addEventListener('click', (e) => { e.stopPropagation(); if (state.selecting) { toggleMessageSelect(m.id); return; } window.open(img.src, '_blank'); });
  return div;
}

/* ---------- message multi-select ---------- */
function syncMsgNode(id, selected) {
  const container = currentChatEl ? currentChatEl.querySelector('#messages') : null;
  if (!container) return;
  const node = container.querySelector('.msg[data-id="' + id + '"]');
  if (!node) return;
  node.classList.toggle('selected', selected);
  const checkBox = node.querySelector('.msg-check');
  if (checkBox) checkBox.classList.toggle('on', selected);
}

function toggleMessageSelect(id) {
  if (state.selectedMessages.has(id)) {
    state.selectedMessages.delete(id);
    syncMsgNode(id, false);
    if (state.selectedMessages.size === 0) { exitSelectMode(); return; }
  } else {
    state.selectedMessages.add(id);
    state.selecting = true;
    syncMsgNode(id, true);
  }
  updateSelectionBar();
}

function exitSelectMode() {
  state.selecting = false;
  state.selectedMessages.clear();
  const bar = $('#selection-bar');
  if (bar) bar.classList.add('hidden');
  renderMessages(state.activeChatId);
}

function updateSelectionBar() {
  const bar = $('#selection-bar');
  if (!bar) return;
  const n = state.selectedMessages.size;
  const countEl = $('#selection-count');
  if (countEl) countEl.textContent = n ? String(n) : '';
  if (n === 0) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
}

function selectAllVisible() {
  const list = state.messages[state.activeChatId] || [];
  list.forEach((m) => { if (!m.deleted) state.selectedMessages.add(m.id); });
  state.selecting = true;
  renderMessages(state.activeChatId);
  updateSelectionBar();
}

async function deleteSelected() {
  const ids = [...state.selectedMessages];
  if (!ids.length) return;
  if (!confirm('Удалить ' + ids.length + ' сообщений?')) return;
  try {
    await api('/messages/' + state.activeChatId + '/delete', { method: 'POST', body: JSON.stringify({ ids }) });
    exitSelectMode();
  } catch (e) { alert(e.message); }
}

function copySelected() {
  const list = state.messages[state.activeChatId] || [];
  const texts = list.filter((m) => state.selectedMessages.has(m.id) && m.text).map((m) => m.text);
  if (!texts.length) { exitSelectMode(); return; }
  const txt = texts.join('\n');
  const done = () => setTimeout(() => exitSelectMode(), 50);
  try {
    navigator.clipboard.writeText(txt).then(done, done);
  } catch {
    done();
  }
}

/* ---------- message actions ---------- */
function editMessage(chatId, m) {
  const input = currentChatEl.querySelector('#msg-input');
  input.value = m.text; input.focus();
  state.editing = { chatId, id: m.id };
  input.dataset.editing = m.id;
}
async function deleteMessage(chatId, m) {
  if (!confirm('Удалить сообщение?')) return;
  try { await api(`/messages/${chatId}/${m.id}`, { method: 'DELETE' }); } catch (e) { alert(e.message); }
}

/* ---------- send ---------- */
async function sendMessage(chatId) {
  const input = currentChatEl.querySelector('#msg-input');
  let text = input.value.trim();
  const editId = input.dataset.editing;
  if (editId) {
    if (!text) { input.value = ''; input.dataset.editing = ''; return; }
    try {
      await api(`/messages/${chatId}/${editId}`, { method: 'PATCH', body: JSON.stringify({ text }) });
      input.value = ''; input.dataset.editing = '';
      return;
    } catch (e) { alert(e.message); return; }
  }
  if (!text) return;
  input.value = ''; input.style.height = 'auto';
  try {
    await api('/messages/' + chatId, { method: 'POST', body: JSON.stringify({ text }) });
    input.value = ''; input.style.height = 'auto';
    loadChats();
  } catch (e) { alert(e.message); }
}
async function sendFile(chatId, input) {
  const file = input.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  try {
    const res = await fetch('/api/upload/' + chatId, { method: 'POST', headers: { Authorization: 'Bearer ' + state.token }, body: fd });
    const r = await res.json();
    if (!res.ok) throw new Error(r.error || 'Ошибка');
    loadChats();
  } catch (e) { alert(e.message); }
}

let typingTimer = null;
function throttleTyping(chatId) {
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => { api('/typing/' + chatId, { method: 'POST', body: '{}' }).catch(() => {}); }, 300);
}

/* ---------- modals: direct & group ---------- */
const modal = $('#modal');
$('#new-chat-btn').addEventListener('click', () => openModal('direct'));
$('#new-group-btn').addEventListener('click', () => openModal('group'));
$('#modal-close').addEventListener('click', () => closeModal());
modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });

function closeModal() { modal.classList.add('hidden'); state.selectedUsers.clear(); state.modalSearch = ''; }
function openModal(mode) {
  state.modalMode = mode;
  state.selectedUsers.clear();
  state.modalSearch = '';
  $('#modal-title').textContent = mode === 'group' ? 'Новая группа' : 'Новый чат';
  modal.classList.remove('hidden');
  renderModalList();
}

function renderModalList() {
  const body = $('#modal-body');
  body.innerHTML = '';
  const isGroup = state.modalMode === 'group';

  const searchInput = document.createElement('input');
  searchInput.placeholder = 'Имя пользователя...';
  searchInput.style.marginBottom = '10px';
  searchInput.value = state.modalSearch || '';
  searchInput.addEventListener('input', () => { state.modalSearch = searchInput.value; renderModalUsers(); });
  body.appendChild(searchInput);

  if (isGroup) {
    const nameInput = document.createElement('input');
    nameInput.placeholder = 'Название группы';
    nameInput.value = state.groupCreateName;
    nameInput.style.marginBottom = '8px';
    nameInput.addEventListener('input', () => { state.groupCreateName = nameInput.value; });
    body.appendChild(nameInput);
    const hint = document.createElement('div');
    hint.textContent = 'Выбери участников (от 2):';
    hint.style.cssText = 'font-size:13px;color:var(--text-dim);margin-bottom:8px;';
    body.appendChild(hint);
  }

  const listEl = document.createElement('div');
  listEl.className = 'user-list';
  body.appendChild(listEl);

  function renderModalUsers() {
    listEl.innerHTML = '';
    const q = (state.modalSearch || '').toLowerCase();
    const others = state.users.filter((u) => u.id !== state.me.id && (!q || u.name.toLowerCase().includes(q)));
    others.forEach((u) => {
      const row = document.createElement('div');
      row.className = 'user-row' + (state.selectedUsers.has(u.id) ? ' selected' : '');
      row.dataset.id = u.id;
      const av = avatarEl(u.name, u.color); av.style.width = '38px'; av.style.height = '38px'; av.style.flexBasis = '38px';
      const wrap = document.createElement('div');
      wrap.classList.add('user-name-wrap');
      wrap.innerHTML = `<div class="user-name">${escapeHtml(u.name)}</div><div class="user-status">${u.status === 'online' ? 'онлайн' : 'не в сети'}</div>`;
      row.appendChild(av); row.appendChild(wrap);

      if (isGroup) {
        const check = document.createElement('div');
        check.className = 'user-check';
        check.innerHTML = '✓';
        if (!state.selectedUsers.has(u.id)) check.style.opacity = '0';
        row.appendChild(check);
        row.addEventListener('click', () => {
          if (state.selectedUsers.has(u.id)) state.selectedUsers.delete(u.id); else state.selectedUsers.add(u.id);
          const wasSelected = state.selectedUsers.has(u.id);
          row.classList.toggle('selected', wasSelected);
          check.style.opacity = wasSelected ? '1' : '0';
        });
      } else {
        row.addEventListener('click', () => createChat(u.id));
      }
      listEl.appendChild(row);
    });

    if (others.length === 0) {
      listEl.innerHTML = '<div style="color:var(--text-dim);padding:12px;text-align:center">Никого не найдено</div>';
    }
  }

  if (isGroup) {
    const btn = document.createElement('button');
    btn.className = 'btn-primary';
    btn.style.cssText = 'margin-top:12px;width:100%;';
    btn.textContent = 'Создать группу';
    btn.addEventListener('click', () => createGroup());
    body.appendChild(btn);
  }

  renderModalUsers();
}

async function createChat(userId) {
  try {
    const r = await api('/chats', { method: 'POST', body: JSON.stringify({ userId }) });
    closeModal();
    state.activeChatId = r.chat.id;
    state.messages[r.chat.id] = [];
    await loadChats();
    openChat(r.chat.id);
    if (isMobile()) { $('#chats-panel').classList.add('hidden-mobile'); $('#chat-panel').classList.remove('hidden-mobile'); }
  } catch (e) { alert(e.message); }
}
async function createGroup() {
  const name = state.groupCreateName.trim();
  if (!name) { alert('Назови группу'); return; }
  if (state.selectedUsers.size < 2) { alert('Выбери минимум 2 участников'); return; }
  try {
    const r = await api('/chats', { method: 'POST', body: JSON.stringify({ type: 'group', name, members: [...state.selectedUsers] }) });
    closeModal();
    state.activeChatId = r.chat.id;
    state.messages[r.chat.id] = [];
    await loadChats();
    openChat(r.chat.id);
    if (isMobile()) { $('#chats-panel').classList.add('hidden-mobile'); $('#chat-panel').classList.remove('hidden-mobile'); }
  } catch (e) { alert(e.message); }
}

/* ---------- WebSocket ---------- */
function connectWS() {
  if (!state.token) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/?token=${state.token}`);
  state.ws = ws;
  ws.onmessage = (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    handleWS(msg);
  };
  ws.onclose = () => { setTimeout(connectWS, 3000); };
}

function handleWS(msg) {
  if (msg.type === 'message') {
    const chatId = msg.chatId;
    state.messages[chatId] = state.messages[chatId] || [];
    if (!state.messages[chatId].find((m) => m.id === msg.message.id)) state.messages[chatId].push(msg.message);
    if (state.activeChatId === chatId) renderMessages(chatId);
    else if (msg.message.from !== state.me.id) notifyIncoming(msg.message);
    loadChats();
  } else if (msg.type === 'edited') {
    const list = state.messages[msg.chatId] || [];
    const m = list.find((x) => x.id === msg.id);
    if (m) { m.text = msg.text; m.edited = msg.edited; }
    if (state.activeChatId === msg.chatId) renderMessages(msg.chatId);
  } else if (msg.type === 'deleted') {
    const list = state.messages[msg.chatId] || [];
    const m = list.find((x) => x.id === msg.id);
    if (m) m.deleted = true;
    if (state.activeChatId === msg.chatId) renderMessages(msg.chatId);
    loadChats();
  } else if (msg.type === 'messages_deleted') {
    const list = state.messages[msg.chatId] || [];
    (msg.ids || []).forEach((id) => { const m = list.find((x) => x.id === id); if (m) m.deleted = true; });
    if (state.activeChatId === msg.chatId) renderMessages(msg.chatId);
    loadChats();
  } else if (msg.type === 'typing') {
    if (msg.from === state.me.id) return;
    state.typing.set(msg.from, true);
    clearTimeout(msg.__t);
    const t = setTimeout(() => { state.typing.delete(msg.from); if (state.activeChatId === msg.chatId) renderTyping(); }, 2500);
    msg.__t = t;
    if (state.activeChatId === msg.chatId) renderTyping();
  } else if (msg.type === 'chat_removed') {
    delete state.messages[msg.chatId];
    state.chats = state.chats.filter((c) => c.id !== msg.chatId);
    if (state.activeChatId === msg.chatId) {
      state.activeChatId = null;
      state.currentChat = null;
      const panel = $('#chat-panel');
      panel.innerHTML = '';
      panel.classList.add('chat-empty');
      const es = document.createElement('div');
      es.className = 'empty-state';
      es.innerHTML = '<div class="empty-logo"><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="46" fill="var(--accent)"/><circle cx="50" cy="50" r="14" fill="#fff"/></svg></div><h2>Выбери чат</h2><p>Общайся, звони, отправляй файлы</p>';
      panel.appendChild(es);
      currentChatEl = null;
      if (isMobile()) { $('#chats-panel').classList.remove('hidden-mobile'); $('#chat-panel').classList.add('hidden-mobile'); }
    }
    renderChatList();
  } else if (msg.type === 'call') {
    handleCallSignal(msg);
  }
}

function notifyIncoming(message) {
  const sender = userById(message.from);
  const name = sender ? sender.name : 'Собеседник';
  const body = message.file ? (message.file.isImage ? '📷 Фото' : '📄 ' + message.file.name) : (message.text || '');
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      new Notification('Pulse — ' + name, { body: body });
    }
  } catch {}
}

function renderTyping() {
  const el = currentChatEl ? currentChatEl.querySelector('#chat-typing') : null;
  if (!el) return;
  const who = [];
  state.typing.forEach((v, id) => { if (v) { const u = userById(id); if (u) who.push(u.name); } });
  if (who.length) { el.textContent = who.join(', ') + ' печатает...'; el.classList.remove('hidden'); }
  else el.classList.add('hidden');
}

/* ================= Calls (WebRTC) ================= */
const Call = {
  pc: null,
  localStream: null,
  remoteStream: null,
  peerId: null,
  kind: 'voice', // voice | video
  isCaller: false,
  callId: null,
  timerInt: null,
  step: 0,
  muted: false,
  videoOn: true,

  reset() {
    if (this.pc) { try { this.pc.close(); } catch {} }
    if (this.localStream) { this.localStream.getTracks().forEach((t) => t.stop()); }
    if (this.timerInt) clearInterval(this.timerInt);
    this.pc = null; this.localStream = null; this.remoteStream = null;
    this.peerId = null; this.callId = null; this.timerInt = null; this.step = 0;
    this.muted = false; this.videoOn = true;
  },

  hideOverlays() {
    $('#incoming-call').classList.add('hidden');
    $('#active-call').classList.add('hidden');
  },

  async initPeer() {
    if (this.pc) return this.pc;
    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    this.pc = pc;
    pc.onicecandidate = (e) => {
      if (e.candidate) this.send({ type: 'call', to: this.peerId, callId: this.callId, kind: this.kind, ice: e.candidate });
    };
    pc.ontrack = (e) => {
      (this.remoteStream = this.remoteStream || new MediaStream());
      e.streams[0].getTracks().forEach((t) => this.remoteStream.addTrack(t));
      $('#remote-video').srcObject = this.remoteStream;
      if (this.kind === 'video') $('#voice-avatar').style.display = 'none';
    };
    return pc;
  },

  send(obj) {
    if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify(obj));
  },

  /* ---- outbound ---- */
  async start(peerId, chatId, kind) {
    this.reset();
    this.peerId = peerId;
    this.kind = kind;
    this.isCaller = true;
    this.callId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

    hideOverlays();
    const overlay = $('#active-call');
    overlay.classList.remove('hidden');
    $('#voice-avatar').style.display = 'flex';
    $('#active-call-name').textContent = this.peerName();
    $('#call-timer').textContent = 'Звонок...';
    this.bindControlUI();

    await this.initPeer();
    this.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: kind === 'video' });
    this.localStream.getTracks().forEach((t) => this.pc.addTrack(t, this.localStream));
    if (kind === 'video') {
      $('#local-video-wrap').classList.remove('hidden');
      $('#local-video').srcObject = this.localStream;
      $('#voice-avatar').style.display = 'none';
    }
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this.send({ type: 'call', to: peerId, callId: this.callId, kind, sdp: offer });

    // timeout if no answer
    this.step = 0;
    setTimeout(() => { if (this.step === 0 && this.isCaller && this.pc) this.hangup(true); }, 30000);
  },

  peerName() {
    const u = userById(this.peerId);
    return u ? u.name : 'Собеседник';
  },

  /* ---- inbound ---- */
  async onIncoming(sig) {
    if (this.pc && this.step === 0) { /* already in call */ return; }
    this.reset();
    this.peerId = sig.from.id;
    this.kind = sig.kind || 'voice';
    this.isCaller = false;
    this.callId = sig.callId;
    this.sig = sig;

    $('#call-name').textContent = sig.from.name;
    $('#call-kind-label').textContent = sig.kind === 'video' ? 'Входящий видео-звонок' : 'Входящий голосовой звонок';
    const av = $('#call-avatar'); av.textContent = initials(sig.from.name); av.style.background = sig.from.color;
    $('#incoming-call').classList.remove('hidden');

    $('#call-decline').onclick = () => { this.send({ type: 'call', to: this.peerId, callId: this.callId, kind: this.kind, decline: true }); this.reset(); this.hideOverlays(); };
    $('#call-answer').onclick = () => this.answer();
  },

  async answer() {
    $('#incoming-call').classList.add('hidden');
    const overlay = $('#active-call');
    overlay.classList.remove('hidden');
    $('#active-call-name').textContent = this.peerName();
    $('#call-timer').textContent = 'Звонок...';
    $('#voice-avatar').style.display = 'flex';
    this.bindControlUI();

    await this.initPeer();
    this.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: this.kind === 'video' });
    this.localStream.getTracks().forEach((t) => this.pc.addTrack(t, this.localStream));
    if (this.kind === 'video') {
      $('#local-video-wrap').classList.remove('hidden');
      $('#local-video').srcObject = this.localStream;
      $('#voice-avatar').style.display = 'none';
    }
    await this.pc.setRemoteDescription(this.sig.sdp);
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    this.send({ type: 'call', to: this.peerId, callId: this.callId, kind: this.kind, sdp: answer });
    this.step = 1;
    this.startTimer();
  },

  /* ---- signaling receiver ---- */
  async onSignal(sig) {
    // decline
    if (sig.decline) {
      if (this.isCaller && sig.from.id === this.peerId) { this.reset(); this.hideOverlays(); }
      return;
    }
    // answer sdp
    if (sig.sdp && sig.sdp.type === 'answer') {
      if (sig.from.id !== this.peerId) return;
      await this.initPeer();
      await this.pc.setRemoteDescription(sig.sdp);
      this.step = 1;
      this.startTimer();
      return;
    }
    // ice candidate
    if (sig.ice) {
      if (sig.from.id !== this.peerId) return;
      try { await this.pc.addIceCandidate(sig.ice); } catch {}
      return;
    }
  },

  startTimer() {
    const el = $('#call-timer');
    let s = 0;
    el.textContent = '00:00';
    this.timerInt = setInterval(() => {
      s++;
      const mm = String(Math.floor(s / 60)).padStart(2, '0');
      const ss = String(s % 60).padStart(2, '0');
      el.textContent = mm + ':' + ss;
    }, 1000);
  },

  bindControlUI() {
    if (this.bound) return;
    this.bound = true;
    $('#call-mute').onclick = (e) => {
      this.muted = !this.muted;
      e.currentTarget.classList.toggle('muted', this.muted);
      this.localStream?.getAudioTracks().forEach((t) => { t.enabled = !this.muted; });
    };
    $('#call-video-toggle').onclick = (e) => {
      this.videoOn = !this.videoOn;
      e.currentTarget.classList.toggle('video-off', !this.videoOn);
      this.localStream?.getVideoTracks().forEach((t) => { t.enabled = this.videoOn; });
    };
    $('#call-hangup').onclick = () => this.hangup();
  },

  hangup(silent) {
    if (!silent && this.pc) this.send({ type: 'call', to: this.peerId, callId: this.callId, kind: this.kind, hangup: true });
    this.reset(); this.hideOverlays();
  },
};

/* ---- routing ---- */
async function startCall(chatId, kind) {
  const c = state.currentChat;
  if (!c || c.type !== 'direct') return;
  const otherId = c.members.find((m) => m !== state.me.id);
  try { await Call.start(otherId, chatId, kind); }
  catch (e) { alert('Нет доступа к микрофону/камере: ' + e.message); Call.hideOverlays(); Call.reset(); }
}

function handleCallSignal(msg) {
  const sig = msg;
  // hangup
  if (sig.hangup) {
    Call.reset(); Call.hideOverlays(); return;
  }
  // inbound offer
  if (sig.sdp && sig.sdp.type === 'offer' && !Call.pc) {
    Call.onIncoming(sig); return;
  }
  // answer / ice / decline for our call
  Call.onSignal(sig);
}

/* ---------- init ---------- */
applyTheme();
setAuthMode('login');
$('#auth-btn').addEventListener('click', doAuth);
$('#auth-login').addEventListener('keydown', (e) => { if (e.key === 'Enter') doAuth(); });
$('#auth-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') doAuth(); });
$('#auth-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') doAuth(); });
$('#tab-login').addEventListener('click', () => setAuthMode('login'));
$('#tab-register').addEventListener('click', () => setAuthMode('register'));
$('#theme-btn').addEventListener('click', () => { state.theme = state.theme === 'dark' ? 'light' : 'dark'; applyTheme(); });
$('#logout-btn').addEventListener('click', doLogout);
const chatSearchInput = $('#chat-search');
if (chatSearchInput) {
  chatSearchInput.addEventListener('input', () => { state.chatSearchQuery = chatSearchInput.value; renderChatList(); });
}

if (state.token) {
  api('/me').then((r) => { state.me = r.user; enterApp(); })
    .catch(() => { state.token = null; localStorage.removeItem('pulse_token'); showScreen('auth'); });
} else showScreen('auth');