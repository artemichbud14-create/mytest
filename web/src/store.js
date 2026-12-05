import { cleanAttachment, cleanCallLog, formatBytes, formatDuration } from './core.js';

const STORAGE_KEY = 'litechat.state.v1';
const MAX_LOCAL_MSGS_PER_CHAT = 400;
export const MAX_SYNC_MSGS = 120;
const MAX_SYNC_BYTES = 90 * 1024; // keep retained history well below public broker packet limits

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

export function createStore(storage) {
  let backend = storage;
  if (!backend) {
    try {
      const ls = globalThis.localStorage;
      ls.setItem('__lc_test__', '1');
      ls.removeItem('__lc_test__');
      backend = ls;
    } catch {
      backend = createMemoryStorage();
    }
  }

  let state = {
    account: null,
    contacts: {},
    messages: {},
    readMarkers: {},
    settings: { theme: 'system', accent: '', bio: '', sound: true, turn: { url: '', username: '', credential: '' }, premiumLicense: '', lastOrder: '' },
  };

  try {
    const raw = backend.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      state = {
        ...state,
        ...parsed,
        settings: { ...state.settings, ...(parsed.settings || {}) },
        contacts: parsed.contacts || {},
        messages: parsed.messages || {},
        readMarkers: parsed.readMarkers || {},
      };
    }
  } catch {
    // corrupted storage -> start clean
  }

  let saveTimer = null;
  const listeners = new Set();

  function emit(type, payload) {
    for (const fn of listeners) {
      try { fn(type, payload); } catch (e) { console.error(e); }
    }
  }

  function save(immediate = false) {
    if (saveTimer) clearTimeout(saveTimer);
    const write = () => {
      saveTimer = null;
      try {
        backend.setItem(STORAGE_KEY, JSON.stringify(state));
      } catch (e) {
        console.warn('Storage write failed', e);
      }
    };
    if (immediate) write();
    else saveTimer = setTimeout(write, 120);
  }

  function sortMessages(arr) {
    arr.sort((a, b) => (a.ts - b.ts) || a.id.localeCompare(b.id));
    if (arr.length > MAX_LOCAL_MSGS_PER_CHAT) arr.splice(0, arr.length - MAX_LOCAL_MSGS_PER_CHAT);
    return arr;
  }

  function normalizeMessage(msg) {
    if (!msg || typeof msg.id !== 'string') return null;
    const att = cleanAttachment(msg.att);
    const callLog = cleanCallLog(msg.callLog);
    const text = String(msg.text || '').slice(0, 8000); // Premium allows up to 8000 chars
    if (!text.trim() && !att && !callLog) return null;
    return {
      id: msg.id.slice(0, 40),
      from: msg.from,
      ts: Number(msg.ts) || Date.now(),
      text,
      ...(att ? { att } : {}),
      ...(callLog ? { callLog } : {}),
    };
  }

  return {
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    get account() { return state.account; },
    get settings() { return state.settings; },
    get contacts() { return state.contacts; },

    setAccount(identity) {
      state.account = identity;
      save(true);
      emit('account', identity);
    },

    clearAll() {
      state = {
        account: null,
        contacts: {},
        messages: {},
        readMarkers: {},
        settings: state.settings,
      };
      try { backend.removeItem(STORAGE_KEY); } catch { /* noop */ }
      emit('reset');
    },

    updateSettings(patch) {
      state.settings = { ...state.settings, ...patch };
      save(true);
      emit('settings', state.settings);
    },

    upsertContact(contact) {
      if (!contact || !contact.code || !contact.pub) return false;
      if (state.account && contact.code === state.account.code) return false;
      const prev = state.contacts[contact.code];
      const next = {
        code: contact.code,
        name: contact.name || prev?.name || 'Друг',
        pub: contact.pub || prev?.pub,
        addedAt: prev?.addedAt || Date.now(),
        lastSeenTs: Math.max(prev?.lastSeenTs || 0, contact.lastSeenTs || 0),
        unread: prev?.unread || 0,
        bio: contact.bio !== undefined ? String(contact.bio || '').slice(0, 140) : (prev?.bio || ''),
        cap: Math.min(2, Math.max(1, Number(contact.cap ?? prev?.cap ?? 1))),
        prem: contact.prem !== undefined ? String(contact.prem || '').slice(0, 3000) : (prev?.prem || ''),
        adm: contact.adm !== undefined ? String(contact.adm || '').slice(0, 3000) : (prev?.adm || ''),
      };
      const changed = !prev || prev.name !== next.name || prev.pub !== next.pub || prev.lastSeenTs !== next.lastSeenTs
        || prev.bio !== next.bio || prev.cap !== next.cap || prev.prem !== next.prem || prev.adm !== next.adm;
      state.contacts[contact.code] = next;
      if (changed) {
        save();
        emit('contacts', next);
      }
      return changed;
    },

    removeContact(code) {
      if (!state.contacts[code]) return;
      delete state.contacts[code];
      delete state.messages[code];
      delete state.readMarkers[code];
      save(true);
      emit('contacts', null);
    },

    getMessages(code) {
      return state.messages[code] || [];
    },

    addMessage(friendCode, msg) {
      const clean = normalizeMessage(msg);
      if (!clean) return false;
      const list = state.messages[friendCode] || (state.messages[friendCode] = []);
      if (list.some((m) => m.id === clean.id)) return false;
      list.push(clean);
      sortMessages(list);
      save();
      emit('message', { friendCode, message: clean });
      return true;
    },

    mergeMessages(friendCode, incoming) {
      if (!Array.isArray(incoming) || !incoming.length) return 0;
      const list = state.messages[friendCode] || (state.messages[friendCode] = []);
      const ids = new Set(list.map((m) => m.id));
      let added = 0;
      for (const raw of incoming) {
        const m = normalizeMessage(raw);
        if (!m || ids.has(m.id)) continue;
        ids.add(m.id);
        list.push(m);
        added++;
      }
      if (added > 0) {
        sortMessages(list);
        save();
        emit('messages-merged', { friendCode, added });
      }
      return added;
    },

    buildSyncLog(myCode, friendCode) {
      const all = (state.messages[friendCode] || []).filter((m) => m.from === myCode || m.from === friendCode);
      const selected = [];
      let bytes = 2;
      for (let i = all.length - 1; i >= 0 && selected.length < MAX_SYNC_MSGS; i--) {
        const m = all[i];
        const size = JSON.stringify(m).length + 80;
        if (bytes + size > MAX_SYNC_BYTES && selected.length > 0) break;
        bytes += size;
        selected.unshift(m);
      }
      return {
        v: 1,
        updated: Date.now(),
        msgs: selected,
        read: state.readMarkers[friendCode] || {},
      };
    },

    getReadMarkers(friendCode) {
      return state.readMarkers[friendCode] || {};
    },

    mergeReadMarkers(friendCode, markers) {
      if (!markers || typeof markers !== 'object') return false;
      const cur = state.readMarkers[friendCode] || (state.readMarkers[friendCode] = {});
      let changed = false;
      for (const [who, ts] of Object.entries(markers)) {
        const n = Number(ts) || 0;
        if (n > (cur[who] || 0)) {
          cur[who] = n;
          changed = true;
        }
      }
      if (changed) {
        save();
        emit('read', { friendCode });
      }
      return changed;
    },

    markRead(friendCode) {
      const contact = state.contacts[friendCode];
      const msgs = state.messages[friendCode] || [];
      const lastIncoming = [...msgs].reverse().find((m) => m.from === friendCode);
      const upTo = lastIncoming ? lastIncoming.ts : Date.now();
      const cur = state.readMarkers[friendCode] || (state.readMarkers[friendCode] = {});
      const prev = cur[state.account?.code] || 0;
      if (contact) contact.unread = 0;
      if (upTo > prev) {
        cur[state.account.code] = upTo;
        save();
        emit('read', { friendCode });
        return upTo;
      }
      if (contact) save();
      return 0;
    },

    bumpUnread(friendCode) {
      const c = state.contacts[friendCode];
      if (!c) return;
      c.unread = (c.unread || 0) + 1;
      save();
      emit('unread', { friendCode, unread: c.unread });
    },
  };
}

export function messagePreview(m, myCode) {
  if (!m) return '';
  const prefix = m.from === myCode ? 'Вы: ' : '';
  if (m.callLog) {
    const label = m.callLog.type === 'video' ? 'Видеозвонок' : 'Аудиозвонок';
    const st = m.callLog.status === 'completed'
      ? formatDuration(m.callLog.dur)
      : ({ missed: 'пропущенный', declined: 'отклонён', cancelled: 'отменён', busy: 'занято', failed: 'не удался' }[m.callLog.status] || '');
    return `${m.callLog.type === 'video' ? '📹' : '📞'} ${label}${st ? ' · ' + st : ''}`;
  }
  if (m.att) {
    const a = m.att;
    const label = a.kind === 'voice'
      ? `🎙 Голосовое сообщение${a.dur ? ` (${formatDuration(a.dur)})` : ''}`
      : a.kind === 'image'
        ? `📷 Фото${a.name && !/^image/i.test(a.name) ? ': ' + a.name : ''}`
        : a.kind === 'video'
          ? `🎬 Видео: ${a.name}`
          : a.kind === 'audio'
            ? `🎵 Аудио: ${a.name}`
            : `📎 ${a.name} (${formatBytes(a.size)})`;
    return prefix + label + (m.text.trim() ? ` — ${m.text.replace(/\s+/g, ' ')}` : '');
  }
  return prefix + m.text.replace(/\s+/g, ' ');
}
