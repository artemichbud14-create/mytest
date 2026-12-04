import * as mqtt from 'mqtt';
import {
  avatarHue,
  cleanName,
  exportRecoveryKey,
  formatCode,
  importRecoveryKey,
  initials,
  createIdentity,
  normalizeCode,
} from './core.js';
import { createStore } from './store.js';
import { createChatEngine } from './network.js';

const $ = (id) => document.getElementById(id);
const store = createStore();
const isAndroidNative = typeof window.LiteChatAndroid !== 'undefined';
const isWindowsNative = typeof window.chrome !== 'undefined' && !!window.chrome.webview;
const isNative = isAndroidNative || isWindowsNative;
const isTouch = window.matchMedia('(pointer: coarse)').matches;

if (isNative) document.body.classList.add('native-shell');

let engine = null;
let activeCode = null;
let lookupSeq = 0;
let lastScrolledMsgId = null;
const presence = new Map(); // code -> { ts, on }
const typingUntil = new Map(); // code -> ts
let audioCtx = null;

/* ---------------- Utilities ---------------- */
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function linkify(escaped) {
  return escaped.replace(/(https?:\/\/[^\s&lt;&quot;']+)/g, (url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
  }).replace(/\n/g, '<br />');
}

function avatarStyle(code) {
  return `--hue:${avatarHue(code || 'LC')}`;
}

function toast(text, { onClick, duration = 2600 } = {}) {
  const el = document.createElement('div');
  el.className = 'toast' + (onClick ? ' clickable' : '');
  el.textContent = text;
  if (onClick) el.addEventListener('click', () => { onClick(); el.remove(); });
  $('toasts').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .2s';
    setTimeout(() => el.remove(), 220);
  }, duration);
}

async function copyText(text, label = 'Скопировано') {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch { /* fallback below */ }
  if (!ok && isAndroidNative && window.LiteChatAndroid.copyText) {
    try { window.LiteChatAndroid.copyText(text); ok = true; } catch { /* noop */ }
  }
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
  }
  toast(ok ? label : 'Не удалось скопировать — выделите текст вручную');
}

function inviteText() {
  const acc = store.account;
  if (!acc) return '';
  return `Привет! Давай общаться в LiteChat. Мой код друга: ${formatCode(acc.code)}`;
}

async function shareMyCode() {
  const acc = store.account;
  if (!acc) return;
  const text = inviteText();
  if (isAndroidNative && window.LiteChatAndroid.shareText) {
    window.LiteChatAndroid.shareText(text);
    return;
  }
  if (navigator.share) {
    try { await navigator.share({ title: 'LiteChat — мой код', text }); return; } catch { /* cancelled */ }
  }
  await copyText(text, 'Приглашение скопировано — отправьте другу');
}

function downloadBackup() {
  const acc = store.account;
  if (!acc) return;
  const content = `LiteChat — резервный ключ аккаунта\nИмя: ${acc.name}\nКод друга: ${formatCode(acc.code)}\n\nХраните этот ключ в секрете:\n${exportRecoveryKey(acc)}\n`;
  const filename = `litechat-backup-${acc.code}.txt`;
  if (isWindowsNative) {
    window.chrome.webview.postMessage({ type: 'saveBackup', filename, content });
    return;
  }
  if (isAndroidNative && window.LiteChatAndroid.saveTextFile) {
    window.LiteChatAndroid.saveTextFile(filename, content);
    return;
  }
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast('Ключ сохранён в файл');
}

function playPop() {
  if (!store.settings.sound) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const now = audioCtx.currentTime;
    [660, 880].forEach((freq, i) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + i * 0.09);
      gain.gain.exponentialRampToValueAtTime(0.08, now + i * 0.09 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.09 + 0.14);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now + i * 0.09);
      osc.stop(now + i * 0.09 + 0.16);
    });
  } catch { /* audio optional */ }
}

/* ---------------- Theme ---------------- */
function applyTheme() {
  const pref = store.settings.theme || 'system';
  const dark = pref === 'dark' || (pref === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  $('quick-theme').querySelector('use').setAttribute('href', dark ? '#i-sun' : '#i-moon');
  document.querySelectorAll('#theme-seg button').forEach((b) => b.classList.toggle('active', b.dataset.theme === pref));
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#171a24' : '#ffffff');
  if (isAndroidNative && window.LiteChatAndroid.setThemeDark) {
    try { window.LiteChatAndroid.setThemeDark(dark); } catch { /* bridge not ready yet */ }
  }
}
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

/* ---------------- Time formatting ---------------- */
function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}
function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); }
function fmtListTime(ts) {
  if (!ts) return '';
  const diff = startOfDay(Date.now()) - startOfDay(ts);
  if (diff <= 0) return fmtTime(ts);
  if (diff === 86_400_000) return 'вчера';
  return new Date(ts).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}
function fmtDayLabel(ts) {
  const diff = startOfDay(Date.now()) - startOfDay(ts);
  if (diff <= 0) return 'Сегодня';
  if (diff === 86_400_000) return 'Вчера';
  const opts = { day: 'numeric', month: 'long' };
  if (new Date(ts).getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return new Date(ts).toLocaleDateString('ru-RU', opts);
}
function fmtLastSeen(ts) {
  if (!ts) return 'не в сети';
  const diff = startOfDay(Date.now()) - startOfDay(ts);
  if (diff <= 0) return `был(а) сегодня в ${fmtTime(ts)}`;
  if (diff === 86_400_000) return `был(а) вчера в ${fmtTime(ts)}`;
  return `был(а) ${new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })} в ${fmtTime(ts)}`;
}

/* ---------------- Presence ---------------- */
function isOnline(code) {
  const p = presence.get(code);
  return !!(p && p.on && Date.now() - p.ts < 95_000);
}

function peerStatusText(code) {
  if ((typingUntil.get(code) || 0) > Date.now()) return 'печатает…';
  if (isOnline(code)) return 'в сети';
  const c = store.contacts[code];
  const p = presence.get(code);
  const last = Math.max(c?.lastSeenTs || 0, p?.ts || 0);
  return fmtLastSeen(last);
}

/* ---------------- Screens ---------------- */
function showOnlyScreen(id) {
  for (const sid of ['screen-onboarding', 'screen-code-ready', 'screen-app']) {
    $(sid).classList.toggle('hidden', sid !== id);
  }
}

function showOnboarding() {
  showOnlyScreen('screen-onboarding');
  setTimeout(() => $('register-name').focus(), 80);
}

function showCodeReady() {
  const acc = store.account;
  $('welcome-title').textContent = `Готово, ${acc.name}!`;
  $('ready-code').textContent = formatCode(acc.code);
  showOnlyScreen('screen-code-ready');
}

function showApp() {
  showOnlyScreen('screen-app');
  renderMe();
  renderChatList();
  if (activeCode && !store.contacts[activeCode]) activeCode = null;
  if (activeCode) openChat(activeCode, { focus: false });
  else closeChatView();
  handleDeepLink();
}

function renderMe() {
  const acc = store.account;
  if (!acc) return;
  $('me-name').textContent = acc.name;
  const av = $('me-avatar');
  av.textContent = initials(acc.name, acc.code);
  av.setAttribute('style', avatarStyle(acc.code));
  $('my-code-value').textContent = formatCode(acc.code);
  $('settings-name').value = acc.name;
  $('sound-toggle').checked = !!store.settings.sound;
}

function renderConnection(status) {
  if (!status && engine) status = engine.status;
  if (!status) return;
  const online = status.state === 'online';
  $('conn-dot').className = 'dot ' + (online ? 'dot-ok' : 'dot-warn');
  $('conn-label').textContent = online ? 'в сети' : 'подключение…';
  if (engine) {
    $('broker-list').innerHTML = engine.brokers.map((b) => {
      const host = b.url.replace(/^wss:\/\//, '').split('/')[0];
      return `<li><i class="dot ${b.connected ? 'dot-ok' : 'dot-warn'}"></i>${escapeHtml(host)} — ${b.connected ? 'подключён' : 'соединение…'}</li>`;
    }).join('');
  }
}

/* ---------------- Chat list ---------------- */
function getSortedChats() {
  return Object.values(store.contacts)
    .filter((c) => c && c.pub)
    .map((c) => {
      const msgs = store.getMessages(c.code);
      const last = msgs.length ? msgs[msgs.length - 1] : null;
      return { contact: c, last, sortTs: last ? last.ts : (c.lastSeenTs || c.addedAt || 0) };
    })
    .sort((a, b) => b.sortTs - a.sortTs);
}

function updateTitleBadge() {
  const total = Object.values(store.contacts).reduce((n, c) => n + (c.unread || 0), 0);
  document.title = total > 0 ? `(${total}) LiteChat` : 'LiteChat — лёгкий мессенджер';
}

function renderChatList() {
  const items = getSortedChats();
  $('chat-count').textContent = String(items.length);
  const list = $('chat-list');
  if (!items.length) {
    list.innerHTML = `<div class="chat-empty-list">Здесь появятся ваши чаты.<br />Введите код друга выше или поделитесь своим кодом.</div>`;
    updateTitleBadge();
    return;
  }
  list.innerHTML = items.map(({ contact: c, last }) => {
    const preview = last
      ? `${last.from === store.account?.code ? 'Вы: ' : ''}${escapeHtml(last.text)}`
      : 'Напишите первым сообщение';
    const online = isOnline(c.code);
    const unread = c.unread || 0;
    return `<button type="button" class="chat-item ${activeCode === c.code ? 'active' : ''}" data-code="${c.code}">
      <span class="avatar" style="${avatarStyle(c.code)}">${escapeHtml(initials(c.name, c.code))}<i class="presence-ring ${online ? '' : 'hidden'}"></i></span>
      <span class="chat-item-body">
        <span class="chat-item-top">
          <span class="chat-item-name">${escapeHtml(c.name)}</span>
          <span class="chat-item-time">${last ? fmtListTime(last.ts) : ''}</span>
        </span>
        <span class="chat-item-bottom">
          <span class="chat-item-preview">${preview}</span>
          ${unread ? `<span class="unread-badge">${unread > 99 ? '99+' : unread}</span>` : ''}
        </span>
      </span>
    </button>`;
  }).join('');
  list.querySelectorAll('.chat-item').forEach((btn) => {
    btn.addEventListener('click', () => openChat(btn.dataset.code));
  });
  updateTitleBadge();
}

/* ---------------- Active chat ---------------- */
function openChat(code, { focus = true } = {}) {
  const contact = store.contacts[code];
  if (!contact) return;
  activeCode = code;
  lastScrolledMsgId = null;
  $('empty-chat').classList.add('hidden');
  $('active-chat').classList.remove('hidden');
  $('screen-app').classList.add('in-chat');
  hideLookup();
  renderChatHeader();
  renderMessages(true);
  renderChatList();
  if (document.visibilityState === 'visible') engine?.sendReadReceipt(code);
  if (focus && !isTouch) setTimeout(() => $('message-input').focus(), 50);
  if (isAndroidNative && window.LiteChatAndroid.setInChat) {
    try { window.LiteChatAndroid.setInChat(true); } catch { /* noop */ }
  }
}

function closeChatView() {
  activeCode = null;
  $('screen-app').classList.remove('in-chat');
  $('active-chat').classList.add('hidden');
  $('empty-chat').classList.remove('hidden');
  renderChatList();
  if (isAndroidNative && window.LiteChatAndroid.setInChat) {
    try { window.LiteChatAndroid.setInChat(false); } catch { /* noop */ }
  }
}

function renderChatHeader() {
  if (!activeCode) return;
  const c = store.contacts[activeCode];
  if (!c) return;
  $('peer-name').textContent = c.name;
  const av = $('peer-avatar');
  av.innerHTML = `${escapeHtml(initials(c.name, c.code))}<i class="presence-ring ${isOnline(c.code) ? '' : 'hidden'}" id="peer-online-ring"></i>`;
  av.setAttribute('style', avatarStyle(c.code));
  const st = $('peer-status');
  st.textContent = peerStatusText(c.code);
  const busy = (typingUntil.get(c.code) || 0) > Date.now();
  st.classList.toggle('online', isOnline(c.code) || busy);
}

function renderMessages(forceScroll = false) {
  if (!activeCode) return;
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  const msgs = store.getMessages(activeCode);
  const reads = store.getReadMarkers(activeCode);
  const peerReadUpTo = reads[activeCode] || 0;
  const myCode = store.account?.code;
  const contact = store.contacts[activeCode];

  let html = `<div class="chat-intro">
    <svg class="ico"><use href="#i-shield"/></svg>
    <div>Чат с <strong>${escapeHtml(contact?.name || 'другом')}</strong> защищён сквозным шифрованием.<br />Код друга: <b>${formatCode(activeCode)}</b></div>
  </div>`;

  let lastDay = '';
  let prev = null;
  for (const m of msgs) {
    const day = fmtDayLabel(m.ts);
    if (day !== lastDay) {
      html += `<div class="day-sep">${day}</div>`;
      lastDay = day;
      prev = null;
    }
    const out = m.from === myCode;
    const grouped = prev && prev.from === m.from && m.ts - prev.ts < 5 * 60_000;
    const isRead = out && peerReadUpTo >= m.ts;
    const ticks = out ? `<span class="ticks ${isRead ? 'read' : ''}">${isRead ? '✓✓' : '✓'}</span>` : '';
    html += `<div class="msg-row ${out ? 'out' : 'in'} ${grouped ? 'grouped' : ''}" data-id="${m.id}">
      <div class="bubble">${linkify(escapeHtml(m.text))}<span class="msg-meta">${fmtTime(m.ts)}${ticks}</span></div>
    </div>`;
    prev = m;
  }
  box.innerHTML = html;
  const lastId = msgs.length ? msgs[msgs.length - 1].id : null;
  if (forceScroll || nearBottom || lastId !== lastScrolledMsgId) {
    requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
  }
  lastScrolledMsgId = lastId;
}

/* ---------------- Friend lookup ---------------- */
function hideLookup() {
  lookupSeq++;
  $('lookup-result').classList.add('hidden');
  $('lookup-result').innerHTML = '';
}

function formatCodeInput(raw) {
  let s = String(raw).toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  s = s.slice(0, 8);
  return s.length > 4 ? `${s.slice(0, 4)}-${s.slice(4)}` : s;
}

async function runLookup(rawInput) {
  const seq = ++lookupSeq;
  const box = $('lookup-result');
  const code = normalizeCode(rawInput);
  if (code.length !== 8) {
    box.classList.remove('hidden');
    box.innerHTML = `<div class="lookup-error">Введите код из 8 символов, например <b>A3F9-K2M7</b></div>`;
    return;
  }
  if (store.account && code === store.account.code) {
    box.classList.remove('hidden');
    box.innerHTML = `<div class="lookup-muted">Это ваш собственный код 🙂 Отправьте его другу.</div>`;
    return;
  }
  if (store.contacts[code]) {
    $('friend-code-input').value = '';
    openChat(code);
    return;
  }
  if (!engine) return;
  box.classList.remove('hidden');
  box.innerHTML = `<div class="lookup-muted"><span class="spinner"></span> Ищем код <b>${formatCode(code)}</b> на сервере…</div>`;
  try {
    const profile = await engine.lookupCode(code, 7000);
    if (seq !== lookupSeq) return;
    if (!profile) {
      box.innerHTML = `<div class="lookup-error">Пользователь <b>${formatCode(code)}</b> не найден.<br /><span style="color:var(--text-2)">Проверьте код. Если друг только что зарегистрировался — подождите пару секунд и попробуйте снова.</span></div>
        <div class="row-buttons" style="margin-top:8px;justify-content:flex-start"><button type="button" class="btn btn-secondary" id="retry-lookup">Повторить</button></div>`;
      $('retry-lookup').addEventListener('click', () => runLookup(code));
      return;
    }
    box.innerHTML = `<div class="lookup-inner">
      <span class="avatar" style="${avatarStyle(profile.code)}">${escapeHtml(initials(profile.name, profile.code))}</span>
      <div class="grow"><strong>${escapeHtml(profile.name)}</strong><small>${formatCode(profile.code)}</small></div>
      <button type="button" class="btn btn-primary" id="confirm-add-friend">Чат</button>
    </div>`;
    $('confirm-add-friend').addEventListener('click', async () => {
      await engine.addContact(profile);
      $('friend-code-input').value = '';
      toast(`${profile.name} добавлен(а) в чаты`);
      openChat(profile.code);
    });
  } catch (err) {
    if (seq !== lookupSeq) return;
    box.classList.remove('hidden');
    box.innerHTML = `<div class="lookup-error">${escapeHtml(err.message || 'Ошибка поиска')}</div>`;
  }
}

function handleDeepLink() {
  try {
    const raw = location.hash.replace(/^#/, '') || location.search.replace(/^\?/, '');
    const params = new URLSearchParams(raw);
    const add = params.get('add');
    if (add && normalizeCode(add).length === 8) {
      $('friend-code-input').value = formatCode(add);
      runLookup(add);
      history.replaceState(null, '', location.pathname);
    }
  } catch { /* ignore */ }
}

/* ---------------- Confirm dialog ---------------- */
function confirmDialog(title, text, okLabel = 'Подтвердить') {
  return new Promise((resolve) => {
    $('confirm-title').textContent = title;
    $('confirm-text').textContent = text;
    $('confirm-ok').textContent = okLabel;
    $('modal-confirm').classList.remove('hidden');
    const done = (val) => {
      $('modal-confirm').classList.add('hidden');
      $('confirm-ok').onclick = null;
      $('confirm-cancel').onclick = null;
      resolve(val);
    };
    $('confirm-ok').onclick = () => done(true);
    $('confirm-cancel').onclick = () => done(false);
  });
}

/* ---------------- Engine events ---------------- */
function onEngineEvent(type, data) {
  if (type === 'status') {
    renderConnection(data);
  } else if (type === 'incoming') {
    const { friendCode, message } = data;
    const viewingThis = activeCode === friendCode && document.visibilityState === 'visible' && document.hasFocus();
    if (viewingThis) {
      renderMessages();
      engine.sendReadReceipt(friendCode);
      if (!store.settings.sound) { /* no sound while actively reading unless desired */ }
      else playPop();
    } else {
      store.bumpUnread(friendCode);
      playPop();
      const c = store.contacts[friendCode];
      if (document.visibilityState !== 'visible' || activeCode !== friendCode) {
        toast(`${c?.name || 'Друг'}: ${message.text.slice(0, 60)}`, { onClick: () => openChat(friendCode), duration: 3800 });
      }
      if (document.visibilityState !== 'visible' && 'Notification' in window && Notification.permission === 'granted') {
        try {
          const n = new Notification(c?.name || 'LiteChat', { body: message.text.slice(0, 120), tag: friendCode });
          n.onclick = () => { window.focus(); openChat(friendCode); n.close(); };
        } catch { /* noop */ }
      }
    }
    renderChatList();
    if (activeCode === friendCode) renderChatHeader();
  } else if (type === 'history') {
    if (activeCode === data.friendCode) {
      const wasNearBottom = $('messages').scrollHeight - $('messages').scrollTop - $('messages').clientHeight < 80;
      renderMessages(false);
      if (wasNearBottom && document.visibilityState === 'visible') engine?.sendReadReceipt(activeCode);
    }
    renderChatList();
  } else if (type === 'message' || type === 'messages-merged') {
    if (data.friendCode === activeCode) renderMessages();
    renderChatList();
  } else if (type === 'contacts') {
    if (data && data.code === activeCode) renderChatHeader();
    renderChatList();
  } else if (type === 'new-contact') {
    const c = store.contacts[data.code];
    if (c && !store.getMessages(data.code).length) {
      toast(`Новый чат: ${c.name} добавил(а) вас по коду`, { onClick: () => openChat(data.code), duration: 4000 });
    }
    renderChatList();
  } else if (type === 'presence') {
    presence.set(data.code, { ts: data.ts, on: data.on });
    if (activeCode === data.code) renderChatHeader();
    renderChatList();
  } else if (type === 'profile') {
    if (data.known) renderChatList();
    if (activeCode === data.code) renderChatHeader();
  } else if (type === 'typing') {
    typingUntil.set(data.friendCode, Date.now() + 3500);
    if (activeCode === data.friendCode) {
      renderChatHeader();
      setTimeout(() => { if (activeCode === data.friendCode) renderChatHeader(); }, 3600);
    }
  } else if (type === 'read') {
    if (data.friendCode === activeCode) renderMessages(false);
  }
}

async function startEngine(registerMode = false) {
  if (engine) engine.stop();
  engine = createChatEngine({ store, mqttLib: mqtt, onEvent: onEngineEvent });
  window.__litechatEngine = engine;
  window.__litechatFlush = () => engine?.flushAll();
  if (registerMode) {
    engine.register(store.account); // runs in background; UI shows code immediately
  } else {
    engine.start(store.account);
  }
}

/* ---------------- Wire UI events ---------------- */
function bindEvents() {
  $('register-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('onboard-error').classList.add('hidden');
    const name = cleanName($('register-name').value);
    if (!$('register-name').value.trim()) {
      $('onboard-error').textContent = 'Пожалуйста, введите ваше имя';
      $('onboard-error').classList.remove('hidden');
      return;
    }
    const btn = $('register-btn');
    btn.disabled = true;
    btn.textContent = 'Создаём…';
    try {
      const identity = await createIdentity(name);
      store.setAccount(identity);
      activeCode = null;
      await startEngine(true);
      showCodeReady();
    } catch (err) {
      $('onboard-error').textContent = err.message || 'Не удалось создать аккаунт';
      $('onboard-error').classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Создать аккаунт';
    }
  });

  $('toggle-restore').addEventListener('click', () => {
    $('restore-form').classList.toggle('hidden');
    if (!$('restore-form').classList.contains('hidden')) $('restore-key').focus();
  });

  $('restore-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('onboard-error').classList.add('hidden');
    try {
      const identity = await importRecoveryKey($('restore-key').value);
      store.setAccount(identity);
      activeCode = null;
      await startEngine(false);
      showApp();
      toast(`С возвращением, ${identity.name}! Чаты синхронизируются автоматически.`);
    } catch (err) {
      $('onboard-error').textContent = err.message || 'Неверный ключ восстановления';
      $('onboard-error').classList.remove('hidden');
    }
  });

  $('ready-copy').addEventListener('click', () => copyText(formatCode(store.account.code), 'Код скопирован'));
  $('ready-share').addEventListener('click', shareMyCode);
  $('ready-continue').addEventListener('click', showApp);

  $('copy-my-code').addEventListener('click', () => copyText(formatCode(store.account.code), 'Ваш код скопирован'));
  $('my-code-value').addEventListener('click', () => copyText(formatCode(store.account.code), 'Ваш код скопирован'));
  $('empty-copy-code').addEventListener('click', () => copyText(inviteText(), 'Код скопирован — отправьте другу'));
  $('share-my-code').addEventListener('click', shareMyCode);

  $('friend-code-input').addEventListener('input', (e) => {
    const el = e.target;
    const raw = el.value;
    // Allow pasting a whole invite phrase
    if (raw.length > 12 && normalizeCode(raw).length === 8) {
      el.value = formatCode(normalizeCode(raw));
    } else {
      el.value = formatCodeInput(raw);
    }
    if (normalizeCode(el.value).length === 8) {
      const snapshot = el.value;
      setTimeout(() => { if ($('friend-code-input').value === snapshot) runLookup(snapshot); }, 280);
    } else {
      hideLookup();
    }
  });

  $('add-friend-form').addEventListener('submit', (e) => {
    e.preventDefault();
    runLookup($('friend-code-input').value);
  });

  $('back-btn').addEventListener('click', closeChatView);

  $('composer').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('message-input');
    const text = input.value;
    if (!text.trim() || !activeCode || !engine) return;
    try {
      await engine.sendMessage(activeCode, text);
      input.value = '';
      autoGrow();
      renderMessages(true);
      if (document.visibilityState === 'visible') engine.sendReadReceipt(activeCode);
      input.focus();
    } catch (err) {
      toast(err.message || 'Не удалось отправить сообщение');
    }
  });

  $('message-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !isTouch) {
      e.preventDefault();
      $('composer').requestSubmit();
    }
  });
  $('message-input').addEventListener('input', () => {
    autoGrow();
    if (activeCode && engine) engine.sendTyping(activeCode);
  });

  $('copy-peer-code').addEventListener('click', () => {
    if (activeCode) copyText(formatCode(activeCode), 'Код друга скопирован');
  });
  $('peer-info').addEventListener('click', () => {
    if (activeCode) copyText(formatCode(activeCode), 'Код друга скопирован');
  });

  $('delete-chat-btn').addEventListener('click', async () => {
    if (!activeCode) return;
    const c = store.contacts[activeCode];
    const ok = await confirmDialog('Удалить чат?', `Переписка с «${c?.name || 'другом'}» будет удалена на этом устройстве. Вы сможете добавить друга снова по коду.`, 'Удалить');
    if (!ok) return;
    const code = activeCode;
    closeChatView();
    store.removeContact(code);
    renderChatList();
    toast('Чат удалён');
  });

  const openSettings = () => {
    renderMe();
    renderConnection();
    $('backup-output').classList.add('hidden');
    $('modal-settings').classList.remove('hidden');
  };
  $('settings-btn').addEventListener('click', openSettings);
  $('open-settings-btn').addEventListener('click', openSettings);

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => $(btn.dataset.closeModal).classList.add('hidden'));
  });
  $('modal-settings').addEventListener('click', (e) => {
    if (e.target === $('modal-settings')) $('modal-settings').classList.add('hidden');
  });

  $('rename-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = cleanName($('settings-name').value);
    await engine.updateName(name);
    renderMe();
    toast('Имя обновлено');
  });

  document.querySelectorAll('#theme-seg button').forEach((b) => {
    b.addEventListener('click', () => { store.updateSettings({ theme: b.dataset.theme }); applyTheme(); });
  });
  $('quick-theme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    store.updateSettings({ theme: cur === 'dark' ? 'light' : 'dark' });
    applyTheme();
  });
  $('sound-toggle').addEventListener('change', (e) => store.updateSettings({ sound: e.target.checked }));

  $('reveal-backup-btn').addEventListener('click', () => {
    const out = $('backup-output');
    out.value = exportRecoveryKey(store.account);
    out.classList.toggle('hidden');
    $('reveal-backup-btn').textContent = out.classList.contains('hidden') ? 'Показать ключ' : 'Скрыть ключ';
  });
  $('copy-backup-btn').addEventListener('click', () => copyText(exportRecoveryKey(store.account), 'Ключ скопирован — храните его в секрете'));
  $('download-backup-btn').addEventListener('click', downloadBackup);

  $('logout-btn').addEventListener('click', async () => {
    const ok = await confirmDialog(
      'Выйти из аккаунта?',
      'Аккаунт и локальная переписка будут удалены с этого устройства. Без резервного ключа восстановить тот же код будет нельзя.',
      'Выйти и удалить',
    );
    if (!ok) return;
    engine?.stop();
    store.clearAll();
    $('modal-settings').classList.add('hidden');
    activeCode = null;
    $('register-name').value = '';
    showOnboarding();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      engine?.heartbeat();
      if (activeCode) {
        renderChatHeader();
        engine?.sendReadReceipt(activeCode);
      }
      renderChatList();
    } else {
      engine?.flushAll();
    }
  });
  window.addEventListener('focus', () => {
    if (activeCode) engine?.sendReadReceipt(activeCode);
  });
  window.addEventListener('pagehide', () => engine?.flushAll());

  setInterval(() => {
    if (activeCode) renderChatHeader();
  }, 10_000);
}

function autoGrow() {
  const el = $('message-input');
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 130) + 'px';
}

/** Called by Android back button / Windows Esc. Returns true if handled inside UI. */
window.litechatHandleBack = function () {
  if (!$('modal-confirm').classList.contains('hidden')) {
    $('confirm-cancel').click();
    return true;
  }
  if (!$('modal-settings').classList.contains('hidden')) {
    $('modal-settings').classList.add('hidden');
    return true;
  }
  if (!$('screen-app').classList.contains('hidden') && activeCode) {
    closeChatView();
    return true;
  }
  return false;
};

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.litechatHandleBack();
});

/* Windows native host messages (e.g. backup saved confirmation) */
if (isWindowsNative) {
  window.chrome.webview.addEventListener('message', (e) => {
    if (e.data?.type === 'toast' && e.data.text) toast(e.data.text);
  });
}

/* ---------------- Boot ---------------- */
store.onChange((type) => {
  if ($('screen-app').classList.contains('hidden')) return;
  if (type === 'contacts' || type === 'message' || type === 'messages-merged' || type === 'unread') {
    renderChatList();
  } else if (type === 'account') {
    renderMe();
    renderChatList();
  } else if (type === 'read' && activeCode) {
    renderMessages(false);
  }
});

applyTheme();
bindEvents();
if (store.account && store.account.jwk && store.account.pub) {
  startEngine(false);
  showApp();
} else {
  showOnboarding();
}

// Optional PWA offline cache on GitHub Pages only (avoids SW issues on CDN mirrors).
if ('serviceWorker' in navigator && location.hostname.endsWith('.github.io')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
