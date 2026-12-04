import http from 'node:http';
import crypto from 'node:crypto';
import { pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { db } from './store.js';
import { upload, isImage, UPLOAD_DIR } from './upload.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

function uid() { return crypto.randomBytes(8).toString('hex'); }
function tokenFor() { return crypto.randomBytes(24).toString('hex'); }
function now() { return Date.now(); }

function publicUser(u) { return { id: u.id, name: u.name, login: u.login || null, color: u.color, status: u.status || 'offline' }; }

/* ---------- password hashing ---------- */
function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = pbkdf2Sync(String(password), salt, 100000, 64, 'sha256').toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(password, stored) {
  try {
    const [salt, expected] = String(stored).split(':');
    const actual = pbkdf2Sync(String(password), salt, 100000, 64, 'sha256').toString('hex');
    const a = Buffer.from(actual, 'hex');
    const e = Buffer.from(expected, 'hex');
    return a.length === e.length && timingSafeEqual(a, e);
  } catch { return false; }
}

/* ---------- auth ---------- */
function getUserByToken(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return null;
  const users = db.users();
  for (const id of Object.keys(users)) {
    if (users[id].token === token) return users[id];
  }
  return null;
}
function getUserById(id) {
  return db.users()[id] || null;
}
function broadcastChat(chatId, obj) {
  const chats = db.chats();
  const c = chats[chatId];
  if (!c) return;
  (c.members || []).forEach((mid) => {
    const set = sockets.get(mid);
    if (set) set.forEach((ws) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); });
  });
}
function broadcastToUser(userId, obj) {
  const set = sockets.get(userId);
  if (set) set.forEach((ws) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); });
}

/* ---------- HTTP ---------- */
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  const method = req.method;

  const sendJson = (code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(body);
  };
  const readBody = () => new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 2e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
  });

  // static
  if (method === 'GET' && (p === '/' || p === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(path.join(PUBLIC_DIR, 'index.html')).pipe(res); return;
  }
  if (method === 'GET' && (p === '/app.js' || p === '/styles.css')) {
    const mime = p.endsWith('.js') ? 'application/javascript' : 'text/css';
    res.writeHead(200, { 'Content-Type': mime });
    fs.createReadStream(path.join(PUBLIC_DIR, p.slice(1))).pipe(res); return;
  }

  /* ---- uploaded files ---- */
  if (method === 'GET' && p.startsWith('/uploads/')) {
    const name = path.basename(p);
    const full = path.join(UPLOAD_DIR, name);
    if (!fs.existsSync(full)) { res.writeHead(404); res.end(); return; }
    const ext = path.extname(full).toLowerCase();
    const mime = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    fs.createReadStream(full).pipe(res); return;
  }

  /* ---- API ---- */
  // register (login + password)
  if (method === 'POST' && p === '/api/register') {
    readBody().then((b) => {
      const name = String(b.name || '').trim().slice(0, 40);
      const login = String(b.login || '').trim().toLowerCase().slice(0, 40);
      const password = String(b.password || '');
      if (!name) return sendJson(400, { error: 'Имя не может быть пустым' });
      if (!login || login.length < 3) return sendJson(400, { error: 'Логин должен быть от 3 символов' });
      if (!/^[a-z0-9_.-]+$/.test(login)) return sendJson(400, { error: 'Логин: только латиница, цифры, _, ., -' });
      if (password.length < 4) return sendJson(400, { error: 'Пароль должен быть от 4 символов' });
      const users = db.users();
      for (const id of Object.keys(users)) {
        if ((users[id].login || '').toLowerCase() === login) return sendJson(409, { error: 'Такой логин уже занят' });
      }
      let id = uid(); while (users[id]) id = uid();
      const user = { id, login, passwordHash: hashPassword(password), name, color: pickColor(), status: 'online', token: tokenFor(), createdAt: now() };
      users[id] = user; db.saveUsers(users);
      sendJson(201, { token: user.token, user: publicUser(user) });
    }).catch((e) => sendJson(500, { error: 'Ошибка сервера' }));
    return;
  }

  // login
  if (method === 'POST' && p === '/api/login') {
    readBody().then((b) => {
      const login = String(b.login || '').trim().toLowerCase();
      const password = String(b.password || '');
      const users = db.users();
      for (const id of Object.keys(users)) {
        const u = users[id];
        if ((u.login || '').toLowerCase() !== login) continue;
        if (!verifyPassword(password, u.passwordHash)) return sendJson(401, { error: 'Неверный логин или пароль' });
        u.token = tokenFor();
        u.status = 'online';
        db.saveUsers(users);
        sendJson(200, { token: u.token, user: publicUser(u) });
        return;
      }
      sendJson(401, { error: 'Неверный логин или пароль' });
    }).catch((e) => sendJson(500, { error: 'Ошибка сервера' }));
    return;
  }

  if (method === 'GET' && p === '/api/me') {
    const u = getUserByToken(req);
    if (!u) return sendJson(401, { error: 'Не авторизован' });
    sendJson(200, { user: publicUser(u) }); return;
  }

  // logout: invalidate token
  if (method === 'POST' && p === '/api/logout') {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!token) return sendJson(200, { ok: true });
    const users = db.users();
    let found = null;
    for (const id of Object.keys(users)) {
      if (users[id].token === token) { found = users[id]; break; }
    }
    if (found) {
      found.token = null;
      found.status = 'offline';
      db.saveUsers(users);
    }
    sendJson(200, { ok: true });
    return;
  }

  if (method === 'GET' && p === '/api/users') {
    const me = getUserByToken(req);
    if (!me) return sendJson(401, { error: 'Не авторизован' });
    sendJson(200, { users: Object.values(db.users()).map(publicUser) }); return;
  }

  /* ---- create direct or group chat ---- */
  if (method === 'POST' && p === '/api/chats') {
    readBody().then((b) => {
      const me = getUserByToken(req);
      if (!me) return sendJson(401, { error: 'Не авторизован' });
      const users = db.users();
      const type = b.type === 'group' ? 'group' : 'direct';

      if (type === 'group') {
        const name = String(b.name || '').trim().slice(0, 50);
        const memberIds = Array.isArray(b.members) ? b.members.filter((m) => m !== me.id) : [];
        if (!name) return sendJson(400, { error: 'Назови группу' });
        if (memberIds.length < 2) return sendJson(400, { error: 'В группе нужно минимум 2 участника' });
        const memberList = [me.id, ...memberIds];
        const chatId = uid();
        const chats = db.chats();
        chats[chatId] = { id: chatId, type: 'group', members: memberList, name, admin: me.id, createdAt: now() };
        db.saveChats(chats);
        broadcastChat(chatId, { type: 'chat_updated', chatId });
        sendJson(200, { chat: { id: chatId } }); return;
      }

      // direct
      const otherId = String(b.userId || '');
      if (!users[otherId]) return sendJson(404, { error: 'Пользователь не найден' });
      if (otherId === me.id) return sendJson(400, { error: 'Нельзя с собой' });
      const chats = db.chats();
      let chatId = null;
      for (const id of Object.keys(chats)) {
        const c = chats[id];
        if (c.type !== 'direct') continue;
        const m = c.members || [];
        if (m.length === 2 && m.includes(me.id) && m.includes(otherId)) { chatId = id; break; }
      }
      if (!chatId) {
        chatId = uid();
        chats[chatId] = { id: chatId, type: 'direct', members: [me.id, otherId], createdAt: now() };
        db.saveChats(chats);
      }
      sendJson(200, { chat: { id: chatId } });
    }).catch((e) => sendJson(500, { error: 'Ошибка сервера' }));
    return;
  }

  /* ---- chats list ---- */
  if (method === 'GET' && p === '/api/chats') {
    const me = getUserByToken(req);
    if (!me) return sendJson(401, { error: 'Не авторизован' });
    const chats = db.chats();
    const users = db.users();
    const msgs = db.messages();
    const result = Object.values(chats)
      .filter((c) => (c.members || []).includes(me.id) && !((c.hiddenBy || []).includes(me.id)))
      .map((c) => {
        const list = msgs[c.id] || [];
        const last = list.length ? list[list.length - 1] : null;
        let name = c.name;
        let color = '#8a9dd8';
        let online = false;
        if (c.type === 'direct') {
          const otherId = (c.members || []).find((m) => m !== me.id);
          const other = otherId ? users[otherId] : null;
          if (other) { name = other.name; color = other.color; online = other.status === 'online'; }
        }
        return {
          id: c.id, type: c.type, members: c.members, name, color, online,
          lastMessage: last ? (last.deleted ? 'Сообщение удалено' : (last.text || (last.file ? last.file.name : ''))) : null,
          lastTime: last ? last.createdAt : null,
        };
      })
      .sort((a, b) => (b.lastTime || 0) - (a.lastTime || 0));
    sendJson(200, { chats: result }); return;
  }

  /* ---- messages ---- */
  if (method === 'GET' && p.startsWith('/api/messages/')) {
    const me = getUserByToken(req);
    if (!me) return sendJson(401, { error: 'Не авторизован' });
    const chatId = p.slice('/api/messages/'.length).split('/')[0];
    const c = db.chats()[chatId];
    if (!c || !(c.members || []).includes(me.id)) return sendJson(403, { error: 'Нет доступа' });
    sendJson(200, { messages: db.messages()[chatId] || [], chat: c }); return;
  }

  // send message (text)
  if (method === 'POST' && p.startsWith('/api/messages/') && !p.endsWith('/delete')) {
    readBody().then((b) => {
      const me = getUserByToken(req);
      if (!me) return sendJson(401, { error: 'Не авторизован' });
      const chatId = p.slice('/api/messages/'.length).split('/')[0];
      const c = db.chats()[chatId];
      if (!c || !(c.members || []).includes(me.id)) return sendJson(403, { error: 'Нет доступа' });
      const text = String(b.text || '').trim().slice(0, 4000);
      if (!text) return sendJson(400, { error: 'Пустое сообщение' });
      const msg = createMessage(chatId, me.id, { text, replyTo: b.replyTo || null });
      broadcastChat(chatId, { type: 'message', chatId, message: msg });
      sendJson(201, { message: msg });
    }).catch((e) => sendJson(500, { error: 'Ошибка сервера' }));
    return;
  }

  // send message (file) multipart
  if (method === 'POST' && p.startsWith('/api/upload/')) {
    const me = getUserByToken(req);
    if (!me) return sendJson(401, { error: 'Не авторизован' });
    const chatId = p.slice('/api/upload/'.length).split('/')[0];
    const c = db.chats()[chatId];
    if (!c || !(c.members || []).includes(me.id)) return sendJson(403, { error: 'Нет доступа' });
    upload.single('file')(req, res, (err) => {
      if (err) return sendJson(400, { error: 'Файл слишком большой (макс 15 МБ)' });
      if (!req.file) return sendJson(400, { error: 'Нет файла' });
      const file = {
        name: String(req.file.originalname || 'file').slice(0, 120),
        mime: req.file.mimetype,
        url: '/uploads/' + req.file.filename,
        size: req.file.size,
        isImage: isImage(req.file.mimetype),
      };
      const msg = createMessage(chatId, me.id, { file });
      broadcastChat(chatId, { type: 'message', chatId, message: msg });
      sendJson(201, { message: msg });
    });
    return;
  }

  // typing indicator
  if (method === 'POST' && p.startsWith('/api/typing/')) {
    const me = getUserByToken(req);
    if (!me) return sendJson(401, { error: 'Не авторизован' });
    const chatId = p.slice('/api/typing/'.length).split('/')[0];
    const c = db.chats()[chatId];
    if (!c || !(c.members || []).includes(me.id)) return sendJson(403, { error: 'Нет доступа' });
    broadcastChat(chatId, { type: 'typing', chatId, from: me.id, name: me.name });
    sendJson(200, { ok: true });
    return;
  }

  // edit message
  if (method === 'PATCH' && p.startsWith('/api/messages/')) {
    const rest = p.slice('/api/messages/'.length).split('/');
    const chatId = rest[0]; const msgId = rest[1];
    readBody().then((b) => {
      const me = getUserByToken(req);
      if (!me) return sendJson(401, { error: 'Не авторизован' });
      const c = db.chats()[chatId];
      if (!c || !(c.members || []).includes(me.id)) return sendJson(403, { error: 'Нет доступа' });
      const msgs = db.messages();
      const list = msgs[chatId] || [];
      const m = list.find((x) => x.id === msgId);
      if (!m) return sendJson(404, { error: 'Не найдено' });
      if (m.from !== me.id) return sendJson(403, { error: 'Можно редактировать только свои' });
      const text = String(b.text || '').trim().slice(0, 4000);
      if (!text) return sendJson(400, { error: 'Пустое сообщение' });
      m.text = text; m.edited = now();
      db.saveMessages(msgs);
      broadcastChat(chatId, { type: 'edited', chatId, id: msgId, text, edited: m.edited });
      sendJson(200, { ok: true });
    }).catch((e) => sendJson(500, { error: 'Ошибка сервера' }));
    return;
  }

  // delete message
  if (method === 'DELETE' && p.startsWith('/api/messages/')) {
    const rest = p.slice('/api/messages/'.length).split('/');
    const chatId = rest[0]; const msgId = rest[1];
    const me = getUserByToken(req);
    if (!me) return sendJson(401, { error: 'Не авторизован' });
    const c = db.chats()[chatId];
    if (!c || !(c.members || []).includes(me.id)) return sendJson(403, { error: 'Нет доступа' });
    const msgs = db.messages();
    const list = msgs[chatId] || [];
    const m = list.find((x) => x.id === msgId);
    if (!m) return sendJson(404, { error: 'Не найдено' });
    if (m.from !== me.id) return sendJson(403, { error: 'Можно удалять только свои' });
    m.deleted = true;
    db.saveMessages(msgs);
    broadcastChat(chatId, { type: 'deleted', chatId, id: msgId });
    sendJson(200, { ok: true });
    return;
  }

  // bulk delete messages (by ids)
  if (method === 'POST' && p.startsWith('/api/messages/') && p.endsWith('/delete')) {
    const chatId = p.slice('/api/messages/'.length).replace(/\/delete$/, '').split('/')[0];
    readBody().then((b) => {
      const me = getUserByToken(req);
      if (!me) return sendJson(401, { error: 'Не авторизован' });
      const c = db.chats()[chatId];
      if (!c || !(c.members || []).includes(me.id)) return sendJson(403, { error: 'Нет доступа' });
      const ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
      if (!ids.length) return sendJson(400, { error: 'Нет сообщений' });
      const msgs = db.messages();
      const list = msgs[chatId] || [];
      const sel = list.filter((x) => ids.includes(x.id));
      // only own or group-admin-allowed? keep the single-message rule: only own
      const nonOwn = sel.find((m) => m.from !== me.id);
      if (nonOwn) return sendJson(403, { error: 'Можно удалять только свои сообщения' });
      if (sel.length !== ids.length) return sendJson(404, { error: 'Некоторые сообщения не найдены' });
      sel.forEach((m) => { m.deleted = true; });
      db.saveMessages(msgs);
      broadcastChat(chatId, { type: 'messages_deleted', chatId, ids });
      sendJson(200, { ok: true, count: sel.length });
    }).catch((e) => sendJson(500, { error: 'Ошибка сервера' }));
    return;
  }

  /* ---- delete / leave chat ---- */
  if (method === 'DELETE' && p.startsWith('/api/chats/')) {
    const chatId = p.slice('/api/chats/'.length).split('/')[0];
    const me = getUserByToken(req);
    if (!me) return sendJson(401, { error: 'Не авторизован' });
    const chats = db.chats();
    const c = chats[chatId];
    if (!c || !(c.members || []).includes(me.id)) return sendJson(403, { error: 'Нет доступа' });
    const mode = String(url.searchParams.get('mode') || 'me'); // me | all | leave
    const msgs = db.messages();

    if (c.type === 'group') {
      if (mode === 'leave') {
        // remove self from members; if empty or admin left and nobody else, drop chat
        c.members = c.members.filter((m) => m !== me.id);
        if (c.members.length === 0) {
          delete chats[chatId];
          delete msgs[chatId];
        } else {
          if (c.admin === me.id) c.admin = c.members[0];
        }
        db.saveChats(chats); db.saveMessages(msgs);
        broadcastToUser(me.id, { type: 'chat_removed', chatId });
        sendJson(200, { ok: true }); return;
      }
      // mode all (disband): only admin
      if (c.admin !== me.id) return sendJson(403, { error: 'Только создатель может удалить группу' });
      delete chats[chatId];
      delete msgs[chatId];
      db.saveChats(chats); db.saveMessages(msgs);
      (c.members || []).forEach((mid) => broadcastToUser(mid, { type: 'chat_removed', chatId }));
      sendJson(200, { ok: true }); return;
    }

    // direct chat
    if (mode === 'all') {
      delete chats[chatId];
      delete msgs[chatId];
      db.saveChats(chats); db.saveMessages(msgs);
      (c.members || []).forEach((mid) => broadcastToUser(mid, { type: 'chat_removed', chatId }));
    } else {
      // "me": hide chat for this user. Keep in chats but track hiddenBy.
      c.hiddenBy = c.hiddenBy || [];
      if (!c.hiddenBy.includes(me.id)) c.hiddenBy.push(me.id);
      db.saveChats(chats);
      broadcastToUser(me.id, { type: 'chat_removed', chatId });
    }
    sendJson(200, { ok: true });
    return;
  }

  sendJson(404, { error: 'Не найдено' });
});

function createMessage(chatId, fromId, extra) {
  const msgs = db.messages();
  const msg = { id: uid(), chatId, from: fromId, createdAt: now(), deleted: false, edited: null, ...extra };
  (msgs[chatId] = msgs[chatId] || []).push(msg);
  db.saveMessages(msgs);
  return msg;
}

/* ---------- WebSocket + call signaling ---------- */
const wss = new WebSocketServer({ server });
const sockets = new Map(); // userId -> Set<ws>

function registerSocket(userId, ws) {
  if (!sockets.has(userId)) sockets.set(userId, new Set());
  sockets.get(userId).add(ws);
}
function unregisterSocket(userId, ws) {
  const set = sockets.get(userId);
  if (set) {
    set.delete(ws);
    if (set.size === 0) { sockets.delete(userId); markStatus(userId, 'offline'); }
  }
}
function markStatus(userId, status) {
  const users = db.users();
  if (users[userId]) { users[userId].status = status; db.saveUsers(users); }
}

function getUsersFromIds(ids) {
  const users = db.users();
  return ids.map((id) => users[id]).filter(Boolean).map(publicUser);
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const token = url.searchParams.get('token');
  const users = db.users();
  let userId = null;
  for (const id of Object.keys(users)) {
    if (users[id].token === token) { userId = id; break; }
  }
  if (!userId) { ws.close(4001, 'Unauthorized'); return; }
  registerSocket(userId, ws);
  markStatus(userId, 'online');

  ws.on('message', (data) => {
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    const me = users[userId];
    const fromUser = { id: userId, name: me.name, color: me.color };

    if (m.type === 'typing' && m.chatId) {
      broadcastChat(m.chatId, { type: 'typing', chatId: m.chatId, from: userId, name: me.name });
    }

    // ---- call signaling ----
    else if (m.type === 'call' && m.to) {
      // relay to target user only
      broadcastToUser(m.to, { type: 'call', callId: m.callId, from: fromUser, kind: m.kind || 'voice', sdp: m.sdp, ice: m.ice });
    }
  });

  ws.on('close', () => unregisterSocket(userId, ws));
  ws.on('error', () => unregisterSocket(userId, ws));
});

function pickColor() {
  const palette = ['#5b8def', '#e56767', '#37b97e', '#b06fe8', '#f2a33c', '#4ec8d6', '#e86fa0', '#8a9dd8'];
  return palette[Math.floor(Math.random() * palette.length)];
}

server.listen(PORT, HOST, () => {
  console.log(`Pulse слушает http://${HOST}:${PORT}`);
});