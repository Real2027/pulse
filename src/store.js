import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function fileFor(kind) {
  return path.join(DATA_DIR, `${kind}.json`);
}

function read(kind, fallback) {
  ensureDir();
  const f = fileFor(kind);
  if (!fs.existsSync(f)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(f, 'utf-8'));
  } catch {
    return fallback;
  }
}

function write(kind, data) {
  ensureDir();
  const f = fileFor(kind);
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, f);
}

export const db = {
  users: () => read('users', {}),
  saveUsers(d) { write('users', d); },

  chats: () => read('chats', {}),
  saveChats(d) { write('chats', d); },

  messages: () => read('messages', {}),
  saveMessages(d) { write('messages', d); },
};