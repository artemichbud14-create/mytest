import * as mqtt from 'mqtt';
import {
  avatarHue,
  buildIceServers,
  cleanName,
  createIdentity,
  exportRecoveryKey,
  formatBytes,
  formatCode,
  formatDuration,
  importRecoveryKey,
  initials,
  normalizeCode,
} from './core.js';
import { createStore, messagePreview } from './store.js';
import { createChatEngine } from './network.js';
import { createFileManager, handleNativeFileMessage } from './files.js';
import { createVoicePlayer, createVoiceRecorder } from './voice.js';
import { createCallManager } from './call.js';
import { FREE_LIMITS, PREMIUM_THEMES, createEntitlementManager, parseAdminInvite } from './premium.js';
import { badgeHtml, createPremiumUI } from './premium-ui.js';

const $ = (id) => document.getElementById(id);
const store = createStore();
const entitlements = createEntitlementManager(window.localStorage);
let premiumUI = null;
const isAndroidNative = typeof window.LiteChatAndroid !== 'undefined';
const isWindowsNative = typeof window.chrome !== 'undefined' && !!window.chrome.webview;
const isNative = isAndroidNative || isWindowsNative;
const isTouch = window.matchMedia('(pointer: coarse)').matches;

if (isNative) document.body.classList.add('native-shell');

let engine = null;
let files = null;
let calls = null;
let activeCode = null;
let lookupSeq = 0;
let lastScrolledMsgId = null;
let pendingFiles = [];
let uploadCount = 0;
let lightboxAtt = null;
let dragDepth = 0;
let audioCtx = null;

const presence = new Map(); // code -> { ts, on }
const typingUntil = new Map(); // code -> ts
const blobUrls = new Map(); // fileId -> objectURL
const prefetched = new Set(); // fileId currently/already requested
const fileDlState = new Map(); // fileId -> { state: 'downloading'|'error', progress, error }
const voiceStates = new Map(); // msgId -> { playing, current, duration, speed }

/* ---------------- Entitlements & limits ---------------- */
function myEntitlements() {
  return entitlements.getEntitlementsSync(store.account?.code || '', {
    licenseToken: store.settings.premiumLicense || '',
    adminCert: entitlements.adminSession && entitlements.adminSession.sub === store.account?.code ? entitlements.adminSession.cert : '',
  });
}
function getMyLimits() { return myEntitlements()?.limits || FREE_LIMITS; }
function syncLimitHints() {
  const l = getMyLimits();
  $('message-input').maxLength = l.messageMaxChars;
  $('attach-btn').title = `Прикрепить файл (до ${Math.round(l.maxFileSize / 1048576)} МБ${l.maxFileSize > FREE_LIMITS.maxFileSize ? ' · 👑' : ''})`;
  $('voice-btn').title = `Голосовое сообщение до ${Math.round(l.maxVoiceSeconds / 60)} мин${l.maxVoiceSeconds > FREE_LIMITS.maxVoiceSeconds ? ' · 👑' : ''}`;
}
function getMyProfileExtras() {
  return {
    bio: store.settings.bio || '',
    prem: store.settings.premiumLicense || '',
    adm: entitlements.adminSession && entitlements.adminSession.sub === store.account?.code ? entitlements.adminSession.cert : '',
  };
}
function contactEntitlements(c) {
  if (!c) return null;
  return entitlements.getEntitlementsSync(c.code, { licenseToken: c.prem || '', adminCert: c.adm || '' });
}

/* ---------------- Utilities ---------------- */
function escapeHtml(s) {
  return String(s ?? '')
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
  if (!text) return;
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
  } catch { /* fallback */ }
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

function openExternal(url) {
  if (!url || !/^(https?:\/\/|tg:)/i.test(url)) return;
  if (isAndroidNative && window.LiteChatAndroid?.openExternalUrl) {
    try { if (window.LiteChatAndroid.openExternalUrl(url)) return; } catch { /* fallback */ }
  }
  if (isWindowsNative) {
    window.chrome.webview.postMessage({ type: 'openExternal', url });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
  if (isWindowsNative) {
    window.chrome.webview.postMessage({ type: 'saveBackup', filename, content });
    return;
  }
  if (isAndroidNative && window.LiteChatAndroid.saveTextFile) {
    window.LiteChatAndroid.saveTextFile(filename, content);
    return;
  }
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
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
      gain.gain.exponentialRampToValueAtTime(0.07, now + i * 0.09 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.09 + 0.14);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now + i * 0.09);
      osc.stop(now + i * 0.09 + 0.16);
    });
  } catch { /* optional */ }
}

/* ---------------- Theme ---------------- */
function parseHexColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
function mixHex(hex, target, amt) {
  const c = parseHexColor(hex);
  const t = parseHexColor(target);
  if (!c || !t) return hex;
  const ch = (a, b) => Math.round(a + (b - a) * amt);
  return `rgb(${ch(c.r, t.r)}, ${ch(c.g, t.g)}, ${ch(c.b, t.b)})`;
}
function applyTheme() {
  const limits = getMyLimits();
  let pref = store.settings.theme || 'system';
  const isPremTheme = PREMIUM_THEMES.some((t) => t.id === pref);
  if (isPremTheme && !limits.premiumThemes) pref = 'system';
  const dark = pref !== 'light' && (pref !== 'system' || window.matchMedia('(prefers-color-scheme: dark)').matches);
  const resolved = isPremTheme && limits.premiumThemes ? pref : (dark ? 'dark' : 'light');
  const rootStyle = document.documentElement.style;
  document.documentElement.setAttribute('data-theme', resolved);

  const accentHex = limits.customAccent ? (store.settings.accent || '') : '';
  const rgb = parseHexColor(accentHex);
  if (rgb) {
    const endColor = mixHex(accentHex, dark ? '#ffffff' : '#000000', dark ? 0.22 : -0.14);
    const accentText = dark ? mixHex(accentHex, '#ffffff', 0.18) : accentHex;
    rootStyle.setProperty('--accent', accentText);
    rootStyle.setProperty('--accent-grad', `linear-gradient(135deg, ${accentHex} 0%, ${endColor} 100%)`);
    rootStyle.setProperty('--bubble-out', `linear-gradient(135deg, ${accentHex}, ${endColor})`);
    rootStyle.setProperty('--accent-soft', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${dark ? 0.22 : 0.14})`);
    if ($('accent-custom')) $('accent-custom').value = accentHex;
  } else {
    for (const k of ['--accent', '--accent-grad', '--bubble-out', '--accent-soft']) rootStyle.removeProperty(k);
  }

  $('quick-theme').querySelector('use').setAttribute('href', dark ? '#i-sun' : '#i-moon');
  document.querySelectorAll('#theme-seg button').forEach((b) => b.classList.toggle('active', b.dataset.theme === pref));
  const surfaceColor = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim() || (dark ? '#171a24' : '#ffffff');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', surfaceColor);
  if (isAndroidNative) {
    try {
      if (window.LiteChatAndroid.setSystemBarColor) window.LiteChatAndroid.setSystemBarColor(surfaceColor, dark);
      else window.LiteChatAndroid.setThemeDark?.(dark);
    } catch { /* not ready */ }
  }
}
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

/* ---------------- Time & presence ---------------- */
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
function isOnline(code) {
  const p = presence.get(code);
  return !!(p && p.on && Date.now() - p.ts < 95_000);
}
function peerStatusText(code) {
  if (calls?.state.phase !== 'idle' && calls.state.friendCode === code && calls.state.phase === 'active') {
    return `в звонке · ${formatDuration(calls.state.durationSec)}`;
  }
  if ((typingUntil.get(code) || 0) > Date.now()) return 'печатает…';
  if (isOnline(code)) return 'в сети';
  const c = store.contacts[code];
  const p = presence.get(code);
  return fmtLastSeen(Math.max(c?.lastSeenTs || 0, p?.ts || 0));
}

/* ---------------- Voice player ---------------- */
const voicePlayer = createVoicePlayer({
  onUpdate(key, st) {
    voiceStates.set(key, st);
    const root = document.querySelector(`.voice-msg[data-voice-key="${key}"]`);
    if (!root) return;
    const use = root.querySelector('.voice-play use');
    if (use) use.setAttribute('href', st.playing ? '#i-pause' : '#i-play');
    const d = st.duration || 0;
    const pct = d > 0 ? Math.min(1000, Math.round((st.current / d) * 1000)) : 0;
    const slider = root.querySelector('.voice-slider');
    if (slider && document.activeElement !== slider) {
      slider.value = String(pct);
      slider.style.setProperty('--p', `${pct / 10}%`);
    }
    const time = root.querySelector('.voice-time');
    if (time) time.textContent = `${formatDuration(st.playing || st.current > 0 ? st.current : d)}`;
    const spd = root.querySelector('.voice-speed');
    if (spd) spd.textContent = `${st.speed}×`;
  },
});

/* ---------------- Voice recorder ---------------- */
const voiceBars = () => Array.from($('voice-bars').children);
const voiceRecorder = createVoiceRecorder({
  getMaxSeconds: () => getMyLimits().maxVoiceSeconds,
  onTick(sec, level) {
    $('voice-timer').textContent = formatDuration(sec);
    const bars = voiceBars();
    bars.forEach((b, i) => {
      const shape = 0.45 + 0.55 * Math.sin(((i + 1) / (bars.length + 1)) * Math.PI);
      const jitter = 0.65 + 0.35 * Math.sin(sec * 17 + i * 1.7);
      b.style.height = `${Math.max(4, Math.min(30, 4 + level * 28 * shape * jitter))}px`;
    });
  },
  onAutoStop() { finishVoiceAndSend(); },
});

/* ---------------- Screens & profile ---------------- */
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
  applyTheme();
  renderMe();
  premiumUI?.refreshBadges();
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
  premiumUI?.refreshBadges();
  $('sound-toggle').checked = !!store.settings.sound;
  const turn = store.settings.turn || {};
  $('turn-url').value = turn.url || '';
  $('turn-user').value = turn.username || '';
  $('turn-pass').value = turn.credential || '';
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
    const preview = last ? escapeHtml(messagePreview(last, store.account?.code)) : 'Напишите первым сообщение';
    const online = isOnline(c.code);
    const unread = c.unread || 0;
    return `<button type="button" class="chat-item ${activeCode === c.code ? 'active' : ''}" data-code="${c.code}">
      <span class="avatar" style="${avatarStyle(c.code)}">${escapeHtml(initials(c.name, c.code))}<i class="presence-ring ${online ? '' : 'hidden'}"></i></span>
      <span class="chat-item-body">
        <span class="chat-item-top">
          <span class="chat-item-name"><span class="ci-name">${escapeHtml(c.name)}</span>${badgeHtml(contactEntitlements(c))}</span>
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

/* ---------------- Active chat & attachments ---------------- */
function openChat(code, { focus = true } = {}) {
  const contact = store.contacts[code];
  if (!contact) return;
  if (activeCode !== code) voicePlayer.stop();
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
  try { window.LiteChatAndroid?.setInChat?.(true); } catch { /* noop */ }
}

function closeChatView() {
  if (voiceRecorder.recording) voiceRecorder.cancel();
  voicePlayer.stop();
  activeCode = null;
  pendingFiles = [];
  renderAttachPreview();
  $('screen-app').classList.remove('in-chat');
  $('active-chat').classList.add('hidden');
  $('empty-chat').classList.remove('hidden');
  renderChatList();
  try { window.LiteChatAndroid?.setInChat?.(false); } catch { /* noop */ }
}

function renderChatHeader() {
  if (!activeCode) return;
  const c = store.contacts[activeCode];
  if (!c) return;
  $('peer-name').textContent = c.name;
  $('peer-badges').innerHTML = badgeHtml(contactEntitlements(c));
  $('peer-info').title = c.bio ? `${c.bio}\nКод: ${formatCode(c.code)} (нажмите, чтобы скопировать)` : 'Нажмите, чтобы скопировать код друга';
  const av = $('peer-avatar');
  av.innerHTML = `${escapeHtml(initials(c.name, c.code))}<i class="presence-ring ${isOnline(c.code) ? '' : 'hidden'}" id="peer-online-ring"></i>`;
  av.setAttribute('style', avatarStyle(c.code));
  const st = $('peer-status');
  st.textContent = peerStatusText(c.code);
  const busy = (typingUntil.get(c.code) || 0) > Date.now();
  st.classList.toggle('online', isOnline(c.code) || busy);
}

function fileExtBadge(name) {
  const m = /\.([a-z0-9]{1,5})$/i.exec(name || '');
  return m ? m[1].toUpperCase() : 'FILE';
}

function renderCallLog(m) {
  const cl = m.callLog;
  const isVideo = cl.type === 'video';
  const title = isVideo ? 'Видеозвонок' : 'Аудиозвонок';
  const missed = ['missed', 'declined', 'cancelled', 'busy', 'failed'].includes(cl.status);
  const sub = cl.status === 'completed'
    ? `Длительность ${formatDuration(cl.dur)}`
    : ({
        missed: 'Пропущенный · нажмите, чтобы перезвонить',
        declined: 'Отклонён · нажмите, чтобы перезвонить',
        cancelled: 'Отменён · нажмите, чтобы перезвонить',
        busy: 'Абонент был занят',
        failed: 'Не удалось соединиться',
      }[cl.status] || '');
  return `<button type="button" class="call-log-card" data-act="call-again" data-video="${isVideo}" style="background:none;border:none;color:inherit;text-align:left;padding:0;cursor:pointer">
    <span class="call-log-ico ${missed ? 'missed' : ''}"><svg class="ico"><use href="${isVideo ? '#i-video' : '#i-phone'}"/></svg></span>
    <span><span class="call-log-title">${title}</span><br /><span class="call-log-sub">${sub}</span></span>
  </button>`;
}

function renderAttachment(m) {
  const a = m.att;
  const url = blobUrls.get(a.fileId) || '';
  const dl = fileDlState.get(a.fileId);
  const sizeLabel = formatBytes(a.size);

  if (a.kind === 'voice') {
    const st = voiceStates.get(m.id);
    const playing = !!(st?.playing);
    return `<div class="voice-msg" data-voice-key="${m.id}">
      <button type="button" class="voice-play" data-act="voice-play" data-msg="${m.id}" aria-label="${playing ? 'Пауза' : 'Слушать'}">
        ${dl?.state === 'downloading' && !url ? '<span class="spinner"></span>' : `<svg class="ico"><use href="${playing ? '#i-pause' : '#i-play'}"/></svg>`}
      </button>
      <div class="voice-body">
        <input type="range" class="voice-slider" min="0" max="1000" value="0" data-act="voice-seek" data-msg="${m.id}" style="--p:0%" aria-label="Позиция воспроизведения" />
        <div class="voice-sub">
          <span class="voice-time">${formatDuration(a.dur || st?.duration || 0)}</span>
          <button type="button" class="voice-speed" data-act="voice-speed" data-msg="${m.id}">${st?.speed || 1}×</button>
        </div>
      </div>
    </div>`;
  }

  if (a.kind === 'image') {
    const src = url || a.thumb || '';
    const ratio = a.w && a.h ? `aspect-ratio:${a.w}/${a.h}` : 'min-height:120px';
    return `<div>
      <button type="button" class="img-msg" data-act="open-image" data-msg="${m.id}" style="${ratio}">
        ${src ? `<img src="${src}" alt="${escapeHtml(a.name)}" loading="lazy" />` : `<span style="display:flex;align-items:center;justify-content:center;min-height:140px;padding:16px"><svg class="ico"><use href="#i-download"/></svg></span>`}
        <span class="img-size-tag">${dl?.state === 'downloading' ? Math.round(dl.progress * 100) + '%' : (url ? sizeLabel : '↓ ' + sizeLabel)}</span>
      </button>
      ${url ? `<button type="button" class="link-btn" data-act="save-file" data-msg="${m.id}" style="font-size:12px;padding:4px 6px 0">Сохранить на устройство</button>` : ''}
    </div>`;
  }

  if ((a.kind === 'video' || a.kind === 'audio') && url) {
    const player = a.kind === 'video'
      ? `<video class="video-msg-player" src="${url}" controls playsinline></video>`
      : `<div style="padding:4px 6px"><div class="file-name" style="margin-bottom:4px">${escapeHtml(a.name)}</div><audio class="audio-msg-player" src="${url}" controls></audio></div>`;
    return `${player}<div style="padding:2px 4px 0"><button type="button" class="link-btn" data-act="save-file" data-msg="${m.id}" style="font-size:12px">Скачать / сохранить (${sizeLabel})</button></div>`;
  }

  const ext = fileExtBadge(a.name);
  let actionInner = `<span class="file-ext">${escapeHtml(ext)}</span>`;
  let sub = `${sizeLabel}${a.dur ? ' · ' + formatDuration(a.dur) : ''}`;
  let act = 'download-file';
  let progressHtml = '';
  if (dl?.state === 'downloading') {
    actionInner = `<svg class="ico"><use href="#i-download"/></svg>`;
    sub = `Загрузка ${Math.round(dl.progress * 100)}%`;
    progressHtml = `<div class="progress-track"><div class="progress-fill" style="width:${Math.round(dl.progress * 100)}%"></div></div>`;
  } else if (url) {
    actionInner = `<svg class="ico"><use href="#i-download"/></svg>`;
    sub = `${sizeLabel} · сохранить`;
    act = 'save-file';
  } else if (dl?.state === 'error') {
    sub = `${sizeLabel} · повторить`;
  }
  return `<div class="file-msg">
    <button type="button" class="file-action" data-act="${act}" data-msg="${m.id}" aria-label="Скачать файл">${actionInner}</button>
    <button type="button" class="file-info" data-act="${act}" data-msg="${m.id}" style="background:none;border:none;color:inherit;text-align:left;padding:0;cursor:pointer">
      <span class="file-name">${escapeHtml(a.name)}</span>
      <span class="file-sub">${escapeHtml(sub)}</span>
      ${progressHtml}
    </button>
  </div>`;
}

function renderMessages(forceScroll = false) {
  if (!activeCode) return;
  const box = $('messages');
  const distFromBottom = box.scrollHeight - box.scrollTop;
  const nearBottom = distFromBottom - box.clientHeight < 140;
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
    const grouped = prev && prev.from === m.from && m.ts - prev.ts < 5 * 60_000 && !m.att && !prev.att;
    const isRead = out && peerReadUpTo >= m.ts;
    const ticks = out ? `<span class="ticks ${isRead ? 'read' : ''}">${isRead ? '✓✓' : '✓'}</span>` : '';
    let body = '';
    let mediaClass = '';
    if (m.callLog) {
      body = renderCallLog(m);
    } else if (m.att) {
      mediaClass = (m.att.kind === 'image' || (m.att.kind === 'video' && blobUrls.get(m.att.fileId))) && !m.text ? 'has-media' : '';
      body = renderAttachment(m) + (m.text ? `<span class="media-caption">${linkify(escapeHtml(m.text))}</span>` : '');
    } else {
      body = linkify(escapeHtml(m.text));
    }
    html += `<div class="msg-row ${out ? 'out' : 'in'} ${grouped ? 'grouped' : ''}" data-id="${m.id}">
      <div class="bubble ${mediaClass}">${body}<span class="msg-meta">${fmtTime(m.ts)}${ticks}</span></div>
    </div>`;
    prev = m;
    if (m.att) prefetchAttachment(activeCode, m.att);
  }
  box.innerHTML = html;
  for (const [key, st] of voiceStates) {
    if (box.querySelector(`.voice-msg[data-voice-key="${key}"]`)) {
      const d = st.duration || 0;
      const slider = box.querySelector(`.voice-msg[data-voice-key="${key}"] .voice-slider`);
      if (slider && d > 0) {
        const pct = Math.min(1000, Math.round((st.current / d) * 1000));
        slider.value = String(pct);
        slider.style.setProperty('--p', `${pct / 10}%`);
      }
    }
  }
  const lastId = msgs.length ? msgs[msgs.length - 1].id : null;
  requestAnimationFrame(() => {
    if (forceScroll || nearBottom || lastId !== lastScrolledMsgId) box.scrollTop = box.scrollHeight;
    else box.scrollTop = box.scrollHeight - distFromBottom;
  });
  lastScrolledMsgId = lastId;
}

/** Auto-fetch voice notes and images without inline thumbnails so they appear instantly. */
function prefetchAttachment(friendCode, att) {
  if (!files || blobUrls.has(att.fileId) || prefetched.has(att.fileId)) return;
  const auto = att.kind === 'voice' || (att.kind === 'image' && !att.thumb) || (att.kind === 'image' && att.size < 900_000);
  if (!auto) return;
  prefetched.add(att.fileId);
  files.ensure(friendCode, att).then((url) => {
    if (url) blobUrls.set(att.fileId, url);
  }).catch(() => { prefetched.delete(att.fileId); });
}

async function ensureBlobUrl(friendCode, att) {
  if (blobUrls.has(att.fileId)) return blobUrls.get(att.fileId);
  const cached = await files.getCachedUrl(friendCode, att);
  if (cached) { blobUrls.set(att.fileId, cached); return cached; }
  const url = await files.ensure(friendCode, att, { force: true });
  if (url) blobUrls.set(att.fileId, url);
  return url;
}

function findMessage(msgId) {
  return activeCode ? store.getMessages(activeCode).find((m) => m.id === msgId) : null;
}

async function handleDownloadOrSave(msgId) {
  const m = findMessage(msgId);
  if (!m?.att || !files) return;
  try {
    const saved = await files.save(activeCode, m.att);
    if (saved) toast(`Файл «${m.att.name}» сохранён`);
  } catch (e) {
    toast(e.message || 'Не удалось скачать файл', { duration: 4000 });
  }
}

function openLightbox(friendCode, m) {
  const a = m.att;
  const src = blobUrls.get(a.fileId) || a.thumb || '';
  if (!src) {
    handleDownloadOrSave(m.id);
    return;
  }
  lightboxAtt = { friendCode, att: a };
  $('lightbox-img').src = src;
  $('lightbox-caption').textContent = `${a.name} · ${formatBytes(a.size)}`;
  $('lightbox').classList.remove('hidden');
  if (!blobUrls.has(a.fileId)) {
    ensureBlobUrl(friendCode, a).then((full) => {
      if (full && lightboxAtt?.att.fileId === a.fileId && !$('lightbox').classList.contains('hidden')) {
        $('lightbox-img').src = full;
      }
    }).catch(() => {});
  }
}
function closeLightbox() {
  $('lightbox').classList.add('hidden');
  $('lightbox-img').removeAttribute('src');
  lightboxAtt = null;
}

/* ---------------- Composer, staging & voice UI ---------------- */
function updateComposerButtons() {
  const hasContent = !!$('message-input').value.trim() || pendingFiles.length > 0;
  $('send-btn').classList.toggle('hidden', !hasContent);
  $('voice-btn').classList.toggle('hidden', hasContent);
}

function stageFiles(fileList) {
  const arr = Array.from(fileList || []);
  if (!arr.length) return;
  const limits = getMyLimits();
  for (const f of arr) {
    if (pendingFiles.length >= limits.maxBatchFiles) {
      toast(`За один раз можно прикрепить до ${limits.maxBatchFiles} файлов${limits.maxBatchFiles > 8 ? ' (👑 Premium)' : ''}`);
      break;
    }
    if (f.size > limits.maxFileSize) {
      const hint = limits.maxFileSize < 50 * 1024 * 1024 ? ' — до 50 МБ с 👑 Premium' : '';
      toast(`«${f.name}» больше ${formatBytes(limits.maxFileSize)}${hint}`, { duration: 3800 });
      continue;
    }
    pendingFiles.push({ file: f, id: Math.random().toString(36).slice(2) });
  }
  renderAttachPreview();
  updateComposerButtons();
}

function renderAttachPreview() {
  const box = $('attach-preview');
  if (!pendingFiles.length) {
    box.classList.add('hidden');
    box.innerHTML = '';
    updateComposerButtons();
    return;
  }
  box.classList.remove('hidden');
  box.innerHTML = pendingFiles.map((item) => {
    const f = item.file;
    const isImg = (f.type || '').startsWith('image/');
    const thumb = isImg ? URL.createObjectURL(f) : '';
    if (thumb) setTimeout(() => URL.revokeObjectURL(thumb), 30_000);
    return `<div class="attach-chip">
      ${thumb ? `<img src="${thumb}" alt="" />` : '<svg class="ico" style="width:16px;height:16px"><use href="#i-file"/></svg>'}
      <span class="name">${escapeHtml(f.name || 'Изображение')}</span>
      <small>${formatBytes(f.size)}</small>
      <button type="button" class="icon-btn sm" data-remove-file="${item.id}" aria-label="Убрать файл"><svg class="ico"><use href="#i-close"/></svg></button>
    </div>`;
  }).join('');
  box.querySelectorAll('[data-remove-file]').forEach((btn) => {
    btn.addEventListener('click', () => {
      pendingFiles = pendingFiles.filter((p) => p.id !== btn.dataset.removeFile);
      renderAttachPreview();
    });
  });
  updateComposerButtons();
}

function onUploadState(st) {
  if (st.state === 'preparing') {
    $('upload-bar').classList.remove('hidden');
    $('upload-label').textContent = `Подготовка «${st.name || 'файла'}»…`;
    $('upload-fill').style.width = '5%';
  } else if (st.state === 'uploading') {
    $('upload-bar').classList.remove('hidden');
    $('upload-label').textContent = `Отправка «${st.name}» — ${Math.round(st.progress * 100)}%`;
    $('upload-fill').style.width = `${Math.round(st.progress * 100)}%`;
  } else if (st.state === 'done') {
    uploadCount--;
    if (uploadCount <= 0) {
      uploadCount = 0;
      $('upload-fill').style.width = '100%';
      setTimeout(() => { if (uploadCount === 0) $('upload-bar').classList.add('hidden'); }, 500);
    }
    renderMessages(true);
  } else if (st.state === 'error') {
    uploadCount = Math.max(0, uploadCount - 1);
    if (uploadCount === 0) $('upload-bar').classList.add('hidden');
  }
}

async function startVoiceRecording() {
  if (!activeCode) return;
  try {
    await voiceRecorder.start();
    $('composer-row').classList.add('hidden');
    $('attach-preview').classList.add('hidden');
    $('voice-bar').classList.remove('hidden');
    $('voice-timer').textContent = '0:00';
  } catch (e) {
    toast(e.message || 'Разрешите доступ к микрофону для записи голосовых', { duration: 4000 });
  }
}

async function finishVoiceAndSend() {
  const rec = await voiceRecorder.stop();
  $('voice-bar').classList.add('hidden');
  $('composer-row').classList.remove('hidden');
  renderAttachPreview();
  if (!rec) {
    toast('Слишком короткое голосовое сообщение');
    return;
  }
  if (!activeCode || !files) return;
  uploadCount++;
  const code = activeCode;
  await files.sendFiles(code, [{
    blob: rec.blob, file: rec.blob, kind: 'voice', voice: true,
    name: rec.name, mime: rec.mime, dur: rec.dur,
  }], { onItemState: onUploadState });
  if (activeCode === code) renderMessages(true);
}

async function cancelVoiceRecording() {
  await voiceRecorder.cancel();
  $('voice-bar').classList.add('hidden');
  $('composer-row').classList.remove('hidden');
  renderAttachPreview();
}

/* ---------------- Call overlay UI ---------------- */
let lastLocalKey = '';
let lastRemoteKey = '';
let lastAudioStream = null;
let pipSwapped = false; // user tapped PiP to make own video main
let callMediaWired = false;
let callUiTimer = null;

function safePlay(el) {
  if (!el || !el.srcObject) return;
  try {
    const p = el.play?.();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* ignore */ }
}

function videoDiag(el) {
  if (!el) return null;
  return {
    w: el.videoWidth || 0,
    h: el.videoHeight || 0,
    readyState: el.readyState,
    paused: el.paused,
    hidden: el.classList.contains('hidden'),
    hasSrc: !!el.srcObject,
    cls: el.className,
  };
}

function wireCallMedia() {
  if (callMediaWired) return;
  callMediaWired = true;
  const lv = $('call-local-video');
  const rv = $('call-remote-video');
  const ra = $('call-remote-audio');
  lv.muted = true;
  lv.defaultMuted = true;
  lv.playsInline = true;
  rv.muted = true; // remote audio goes through #call-remote-audio only
  rv.playsInline = true;
  ra.playsInline = true;

  const onVideoEvent = () => {
    if (calls && calls.state.phase !== 'idle') syncCallVideos(calls.state);
  };
  for (const ev of ['loadedmetadata', 'loadeddata', 'canplay', 'playing', 'resize', 'timeupdate']) {
    rv.addEventListener(ev, onVideoEvent);
    lv.addEventListener(ev, onVideoEvent);
  }
  const toggleSwap = () => {
    if (!calls || calls.state.phase === 'idle') return;
    pipSwapped = !pipSwapped;
    syncCallVideos(calls.state);
  };
  lv.addEventListener('click', () => { if (!lv.classList.contains('as-main')) toggleSwap(); });
  rv.addEventListener('click', () => { if (rv.classList.contains('as-pip')) toggleSwap(); });
  // Unlock remote audio on any tap inside call overlay (mobile autoplay policies)
  $('call-overlay').addEventListener('pointerdown', () => safePlay(ra));
  callUiTimer = setInterval(() => {
    if (calls && calls.state.phase !== 'idle') syncCallVideos(calls.state);
  }, 700);
}

function syncCallVideos(s) {
  wireCallMedia();
  const overlay = $('call-overlay');
  const rv = $('call-remote-video');
  const ra = $('call-remote-audio');
  const lv = $('call-local-video');

  // --- Remote stream binding (re-bind when track inside same MediaStream changes) ---
  const rTrack = s.remoteStream?.getVideoTracks().find((t) => t.readyState === 'live')
    || s.remoteStream?.getVideoTracks()[0]
    || null;
  const remoteKey = s.remoteStream ? `${s.remoteStream.id}:${rTrack?.id || ''}:${s.remoteRev || 0}` : '';
  if (remoteKey !== lastRemoteKey) {
    const sameStream = !!(s.remoteStream && rv.srcObject === s.remoteStream);
    if (sameStream) rv.srcObject = null; // force WebView to re-read swapped tracks
    lastRemoteKey = remoteKey;
    rv.srcObject = s.remoteStream || null;
    if (s.remoteStream) safePlay(rv);
  }
  if (s.remoteStream !== lastAudioStream) {
    lastAudioStream = s.remoteStream;
    ra.srcObject = s.remoteStream || null;
    if (s.remoteStream) safePlay(ra);
  }

  // --- Local stream binding (screen preview takes priority while sharing) ---
  const localCamLive = !!(s.localStream?.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled) && !s.camOff);
  const pipStream = (s.sharing && s.previewStream) || s.localStream || null;
  const localAvailable = !!(s.sharing || localCamLive);
  const lTrack = s.sharing
    ? s.previewStream?.getVideoTracks()[0]
    : s.localStream?.getVideoTracks().find((t) => t.readyState === 'live');
  const localKey = pipStream && localAvailable
    ? `${pipStream.id}:${lTrack?.id || s.localTrackId || ''}:${s.mediaRev || 0}`
    : '';
  if (localKey !== lastLocalKey) {
    const sameStream = !!(pipStream && lv.srcObject === pipStream);
    if (sameStream) lv.srcObject = null;
    lastLocalKey = localKey;
    lv.muted = true;
    lv.srcObject = localAvailable ? pipStream : null;
    if (localAvailable) safePlay(lv);
  }

  // --- Visibility: trust actual decoded frames as well as track mute state ---
  const wantsRemote = !!(s.remoteSharing || s.remoteCamOn !== false);
  const remoteFrames = rv.readyState >= 2 && rv.videoWidth > 0 && rv.videoHeight > 0;
  const remoteLive = !!s.remoteStream?.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted);
  const remoteAvailable = wantsRemote && (s.hasRemoteVideo || (remoteLive && remoteFrames));
  const localFrames = lv.readyState >= 2 && lv.videoWidth > 0;
  const showLocal = localAvailable;

  // Decide which feed is main (fullscreen) and which is PiP
  const swap = pipSwapped && remoteAvailable && showLocal;
  const remoteMain = swap ? false : remoteAvailable;
  const localMain = swap ? true : (!remoteAvailable && showLocal && s.phase !== 'incoming');

  rv.classList.toggle('hidden', !(remoteMain || (swap && remoteAvailable)));
  rv.classList.toggle('as-pip', !!swap);
  rv.classList.toggle('contain', !!s.remoteSharing && !swap);
  lv.classList.toggle('hidden', !showLocal);
  lv.classList.toggle('as-main', !!localMain);
  lv.classList.toggle('as-pip', !localMain && showLocal);
  lv.classList.toggle('contain', !!s.sharing && localMain);
  lv.classList.toggle('no-mirror', !!s.sharing || s.facingMode === 'environment');

  const anyMain = remoteMain || localMain;
  overlay.classList.toggle('has-video', anyMain);
  overlay.classList.toggle('local-main', !!localMain && !remoteMain);
  if (remoteAvailable) safePlay(rv);
  if (showLocal) safePlay(lv);
  if (s.remoteStream) safePlay(ra);
}

function onCallState(s) {
  wireCallMedia();
  const overlay = $('call-overlay');
  if (s.phase === 'idle') {
    overlay.classList.add('hidden');
    overlay.classList.remove('has-video', 'local-main');
    for (const id of ['call-remote-video', 'call-local-video', 'call-remote-audio']) $(id).srcObject = null;
    lastLocalKey = '';
    lastRemoteKey = '';
    lastAudioStream = null;
    pipSwapped = false;
    if (activeCode) renderChatHeader();
    return;
  }
  overlay.classList.remove('hidden');
  const contact = store.contacts[s.friendCode];
  const name = contact?.name || 'Друг';
  $('call-peer-name').textContent = name;
  $('call-peer-badges').innerHTML = contact ? badgeHtml(contactEntitlements(contact)) : '';
  const av = $('call-avatar');
  av.textContent = initials(name, s.friendCode);
  av.setAttribute('style', avatarStyle(s.friendCode));

  const incoming = s.phase === 'incoming';
  $('call-incoming-controls').classList.toggle('hidden', !incoming);
  $('call-active-controls').classList.toggle('hidden', incoming || s.phase === 'ending');
  if (incoming) {
    $('call-accept-btn').querySelector('use').setAttribute('href', s.incomingVideo ? '#i-video' : '#i-phone');
    $('call-accept-audio-col').classList.toggle('hidden', !s.incomingVideo);
  }

  let status = s.statusText;
  if (s.phase === 'active') {
    status = formatDuration(s.durationSec);
    if (s.statusText) status += ` · ${s.statusText}`;
    if (s.muted) status += ' · микрофон выкл.';
  }
  $('call-status').textContent = status || 'Соединение…';

  const showBadge = s.sharing || s.remoteSharing;
  $('call-sharing-badge').classList.toggle('hidden', !showBadge);
  $('call-sharing-badge').textContent = s.sharing
    ? `🖥 Вы показываете экран${s.hdSharing ? ' · 1080p60 👑' : ''}`
    : `🖥 ${name} показывает экран`;
  $('call-notice').classList.toggle('hidden', !s.notice);
  $('call-notice').textContent = s.notice || '';

  syncCallVideos(s);

  // Buttons
  const localCamLive = !!(s.localStream?.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled) && !s.camOff);
  $('call-mute-btn').classList.toggle('off', s.muted);
  $('call-mute-btn').querySelector('use').setAttribute('href', s.muted ? '#i-mic-off' : '#i-mic');
  $('call-cam-btn').classList.toggle('off', s.camOff && !s.sharing);
  $('call-cam-btn').querySelector('use').setAttribute('href', s.camOff && !s.sharing ? '#i-video-off' : '#i-video');
  $('call-screen-btn').classList.toggle('active', s.sharing);
  $('call-speaker-btn').classList.toggle('active', s.speaker);
  $('call-flip-col').classList.toggle('hidden', !(localCamLive && !s.sharing));

  if (activeCode === s.friendCode) renderChatHeader();
}

/* ---------------- Engine & managers ---------------- */
function onFileEvent(type, data) {
  if (type === 'file-progress') {
    fileDlState.set(data.fileId, { state: 'downloading', progress: data.progress });
    if (activeCode === data.friendCode) updateInlineProgress(data.fileId);
  } else if (type === 'file-ready') {
    fileDlState.delete(data.fileId);
    if (activeCode === data.friendCode) {
      files.getCachedUrl(data.friendCode, findAtt(data.friendCode, data.fileId) || { fileId: data.fileId }).then((url) => {
        if (url) blobUrls.set(data.fileId, url);
        if (activeCode === data.friendCode) renderMessages(false);
      });
    }
  } else if (type === 'file-error') {
    fileDlState.set(data.fileId, { state: 'error', error: data.error });
    if (activeCode === data.friendCode) renderMessages(false);
  } else if (type === 'send-error') {
    toast(data.error, { duration: 4500 });
  }
}

function findAtt(friendCode, fileId) {
  return store.getMessages(friendCode).find((m) => m.att?.fileId === fileId)?.att;
}

function updateInlineProgress(fileId) {
  const st = fileDlState.get(fileId);
  const m = store.getMessages(activeCode).find((x) => x.att?.fileId === fileId);
  if (!m || !st) return;
  const row = document.querySelector(`.msg-row[data-id="${m.id}"]`);
  if (!row) return;
  const pct = Math.round(st.progress * 100);
  const fill = row.querySelector('.progress-fill');
  if (fill) fill.style.width = `${pct}%`;
  const sub = row.querySelector('.file-sub');
  if (sub && sub.textContent.startsWith('Загрузка')) sub.textContent = `Загрузка ${pct}%`;
  const tag = row.querySelector('.img-size-tag');
  if (tag) tag.textContent = `${pct}%`;
}

function onEngineEvent(type, data) {
  if (type === 'status') {
    renderConnection(data);
  } else if (type === 'incoming') {
    const { friendCode, message } = data;
    const viewingThis = activeCode === friendCode && document.visibilityState === 'visible' && document.hasFocus();
    if (viewingThis) {
      renderMessages();
      engine.sendReadReceipt(friendCode);
      playPop();
    } else {
      store.bumpUnread(friendCode);
      playPop();
      const c = store.contacts[friendCode];
      const prevText = messagePreview(message, store.account?.code).slice(0, 70);
      if (document.visibilityState !== 'visible' || activeCode !== friendCode) {
        toast(`${c?.name || 'Друг'}: ${prevText}`, { onClick: () => openChat(friendCode), duration: 3800 });
      }
      if (document.visibilityState !== 'visible' && 'Notification' in window && Notification.permission === 'granted') {
        try {
          const n = new Notification(c?.name || 'LiteChat', { body: prevText, tag: friendCode });
          n.onclick = () => { window.focus(); openChat(friendCode); n.close(); };
        } catch { /* noop */ }
      }
    }
    renderChatList();
    if (activeCode === friendCode) renderChatHeader();
  } else if (type === 'history') {
    if (activeCode === data.friendCode) {
      renderMessages(false);
      if (document.visibilityState === 'visible') engine?.sendReadReceipt(activeCode);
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
  } else if (type === 'call-signal') {
    calls?.onSignal(data.friendCode, data.signal);
  } else if (type === 'directory') {
    onEntitlementsChanged();
    if (!$('modal-settings').classList.contains('hidden') && premiumUI?.activeTab === 'admin') premiumUI.renderAll();
  } else if (type === 'premium-grant') {
    premiumUI?.activateLicenseToken(data.token).then((ok) => {
      if (ok) toast(`👑 ${store.contacts[data.friendCode]?.name || 'Администратор'} выдал(а) вам LiteChat Premium!`, { duration: 4500 });
    }).catch(() => {});
  } else if (type === 'admin-grant') {
    (async () => {
      try {
        const { cert, jwk } = parseAdminInvite(data.invite);
        const info = await entitlements.verifyAdminCert(cert);
        if (!info.valid || info.sub !== store.account?.code) return;
        await entitlements.activateAdminSession(cert, jwk);
        engine?.refreshProfile();
        onEntitlementsChanged();
        premiumUI?.renderAll();
        toast('⚡ Вам выданы права администратора LiteChat! Откройте Настройки → Админ.', { duration: 5000 });
      } catch { /* invalid or revoked invite */ }
    })();
  }
}

let entChangeScheduled = false;
function onEntitlementsChanged() {
  if (entChangeScheduled) return;
  entChangeScheduled = true;
  queueMicrotask(() => {
    entChangeScheduled = false;
    applyTheme();
    syncLimitHints();
    premiumUI?.refreshBadges();
    if (!$('screen-app').classList.contains('hidden')) {
      renderChatList();
      if (activeCode) renderChatHeader();
      if (calls && calls.state.phase !== 'idle') onCallState(calls.state);
    }
    if (!$('modal-settings').classList.contains('hidden') && ['appearance', 'profile'].includes(premiumUI?.activeTab)) {
      premiumUI.renderAll();
    }
  });
}

async function startEngine(registerMode = false) {
  if (calls && calls.state.phase !== 'idle') calls.hangup();
  if (engine) engine.stop();
  engine = createChatEngine({
    store, mqttLib: mqtt, onEvent: onEngineEvent,
    entitlements, getMyProfileExtras, getLimits: getMyLimits,
  });
  files = createFileManager({ engine, onEvent: onFileEvent, getLimits: getMyLimits });
  calls = createCallManager({
    engine,
    getIceServers: () => buildIceServers(store.settings.turn),
    isPremium: () => !!getMyLimits().hdCalls,
    onState: onCallState,
    onEvent: (type, data) => {
      if (type === 'call-ended') {
        toast(data.toastText);
        renderChatList();
        if (activeCode === data.friendCode) renderMessages(false);
      } else if (type === 'call-error') {
        toast(data.error, { duration: 4200 });
      } else if (type === 'incoming-call') {
        if (activeCode === data.friendCode && document.visibilityState === 'visible') engine.sendReadReceipt(data.friendCode);
      }
    },
  });
  window.__litechatEngine = engine;
  window.__litechatStore = store;
  window.__litechatEntitlements = entitlements;
  window.__litechatFiles = files;
  window.__litechatCalls = calls;
  window.__litechatCallDebug = () => ({
    ...(calls?.getDebug?.() || {}),
    dom: {
      remote: videoDiag($('call-remote-video')),
      local: videoDiag($('call-local-video')),
    },
  });
  window.__litechatFlush = () => engine?.flushAll();
  if (registerMode) engine.register(store.account);
  else engine.start(store.account);
}

/* ---------------- Friend lookup & deep links ---------------- */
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
      <div class="grow">
        <div class="name-line"><strong>${escapeHtml(profile.name)}</strong>${badgeHtml(entitlements.getEntitlementsSync(profile.code, { licenseToken: profile.prem || '', adminCert: profile.adm || '' }))}</div>
        <small>${formatCode(profile.code)}</small>
        ${profile.bio ? `<small class="lookup-bio">${escapeHtml(profile.bio)}</small>` : ''}
      </div>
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
    if (!raw) return;
    const params = new URLSearchParams(raw);
    const add = params.get('add');
    const premKey = params.get('premium') || params.get('key');
    const adminInvite = params.get('admin') || params.get('invite');
    if (add && normalizeCode(add).length === 8) {
      $('friend-code-input').value = formatCode(add);
      runLookup(add);
    }
    if (premKey && premKey.includes('LCP1-') && store.account) {
      const token = premKey.slice(premKey.indexOf('LCP1-'));
      openSettings('premium');
      $('premium-key-input').value = token;
      premiumUI?.activateLicenseToken(token);
    } else if (adminInvite && adminInvite.includes('LCK2-') && store.account) {
      openSettings('admin');
      const el = $('admin-invite-input');
      if (el) el.value = adminInvite.slice(adminInvite.indexOf('LCK2-'));
    }
    if (add || premKey || adminInvite) history.replaceState(null, '', location.pathname);
  } catch { /* ignore */ }
}

function openSettings(tab = 'profile') {
  renderMe();
  renderConnection();
  $('backup-output').classList.add('hidden');
  $('modal-settings').classList.remove('hidden');
  premiumUI?.switchTab(typeof tab === 'string' ? tab : 'profile');
  premiumUI?.renderAll();
}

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

/* ---------------- Bind events ---------------- */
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
    el.value = raw.length > 12 && normalizeCode(raw).length === 8
      ? formatCode(normalizeCode(raw))
      : formatCodeInput(raw);
    if (normalizeCode(el.value).length === 8) {
      const snapshot = el.value;
      setTimeout(() => { if ($('friend-code-input').value === snapshot) runLookup(snapshot); }, 280);
    } else hideLookup();
  });
  $('add-friend-form').addEventListener('submit', (e) => {
    e.preventDefault();
    runLookup($('friend-code-input').value);
  });

  $('back-btn').addEventListener('click', closeChatView);

  // Message list delegation (voice / files / lightbox / call-again)
  $('messages').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.dataset.act === 'voice-seek') return;
    const act = btn.dataset.act;
    const m = findMessage(btn.dataset.msg);
    if (act === 'call-again') {
      if (activeCode && calls) calls.startCall(activeCode, { video: btn.dataset.video === 'true' });
      return;
    }
    if (!m?.att) return;
    try {
      if (act === 'voice-play') {
        const url = await ensureBlobUrl(activeCode, m.att);
        if (url) await voicePlayer.toggle(m.id, url, m.att.dur || 0);
      } else if (act === 'voice-speed') {
        if (voicePlayer.currentKey === m.id) voicePlayer.cycleSpeed(m.id);
        else {
          const url = await ensureBlobUrl(activeCode, m.att);
          if (url) {
            await voicePlayer.toggle(m.id, url, m.att.dur || 0);
            voicePlayer.cycleSpeed(m.id);
          }
        }
      } else if (act === 'open-image') {
        openLightbox(activeCode, m);
      } else if (act === 'download-file' || act === 'save-file') {
        await handleDownloadOrSave(m.id);
      }
    } catch (err) {
      toast(err.message || 'Не удалось загрузить вложение', { duration: 4000 });
    }
  });
  $('messages').addEventListener('input', (e) => {
    const el = e.target;
    if (el.dataset?.act === 'voice-seek') {
      const msgId = el.dataset.msg;
      const frac = Number(el.value) / 1000;
      el.style.setProperty('--p', `${frac * 100}%`);
      voicePlayer.seek(msgId, frac);
    }
  });

  // Composer
  $('composer').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!activeCode || !engine || voiceRecorder.recording) return;
    const input = $('message-input');
    const text = input.value;
    if (pendingFiles.length && files) {
      const items = pendingFiles.splice(0);
      const caption = text;
      input.value = '';
      autoGrow();
      renderAttachPreview();
      uploadCount += items.length;
      $('upload-bar').classList.remove('hidden');
      const code = activeCode;
      await files.sendFiles(code, items, { caption, onItemState: onUploadState });
      if (activeCode === code) {
        renderMessages(true);
        engine.sendReadReceipt(code);
      }
      return;
    }
    if (!text.trim()) return;
    try {
      await engine.sendMessage(activeCode, text);
      input.value = '';
      autoGrow();
      updateComposerButtons();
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
    updateComposerButtons();
    if (activeCode && engine) engine.sendTyping(activeCode);
  });
  $('message-input').addEventListener('paste', (e) => {
    if (e.clipboardData?.files?.length) {
      e.preventDefault();
      stageFiles(e.clipboardData.files);
    }
  });

  $('attach-btn').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', (e) => {
    stageFiles(e.target.files);
    e.target.value = '';
  });

  // Drag & drop onto active chat
  const pane = $('chat-pane');
  pane.addEventListener('dragenter', (e) => {
    if (!activeCode || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    $('drop-overlay').classList.remove('hidden');
  });
  pane.addEventListener('dragover', (e) => {
    if (!activeCode || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  pane.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) $('drop-overlay').classList.add('hidden');
  });
  pane.addEventListener('drop', (e) => {
    if (!activeCode) return;
    e.preventDefault();
    dragDepth = 0;
    $('drop-overlay').classList.add('hidden');
    if (e.dataTransfer?.files?.length) stageFiles(e.dataTransfer.files);
  });

  $('voice-btn').addEventListener('click', startVoiceRecording);
  $('voice-send').addEventListener('click', finishVoiceAndSend);
  $('voice-cancel').addEventListener('click', cancelVoiceRecording);

  // Calls
  $('call-audio-btn').addEventListener('click', () => activeCode && calls?.startCall(activeCode, { video: false }));
  $('call-video-btn').addEventListener('click', () => activeCode && calls?.startCall(activeCode, { video: true }));
  $('call-accept-btn').addEventListener('click', () => calls?.acceptCall({ withVideo: true }));
  $('call-accept-audio-btn').addEventListener('click', () => calls?.acceptCall({ withVideo: false }));
  $('call-decline-btn').addEventListener('click', () => calls?.rejectCall());
  $('call-hangup-btn').addEventListener('click', () => calls?.hangup());
  $('call-mute-btn').addEventListener('click', () => calls?.toggleMute());
  $('call-cam-btn').addEventListener('click', () => calls?.toggleCamera());
  $('call-flip-btn').addEventListener('click', () => calls?.flipCamera());
  $('call-screen-btn').addEventListener('click', () => calls?.toggleScreenShare());
  $('call-speaker-btn').addEventListener('click', () => calls?.toggleSpeaker());

  // Lightbox
  $('lightbox-close').addEventListener('click', closeLightbox);
  $('lightbox').addEventListener('click', (e) => { if (e.target === $('lightbox')) closeLightbox(); });
  $('lightbox-save').addEventListener('click', async () => {
    if (!lightboxAtt) return;
    try {
      const saved = await files.save(lightboxAtt.friendCode, lightboxAtt.att);
      if (saved) toast('Фото сохранено');
    } catch (err) { toast(err.message || 'Не удалось сохранить фото'); }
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
    if (calls?.state.friendCode === code && calls.state.phase !== 'idle') await calls.hangup();
    closeChatView();
    engine?.clearRemoteFiles(code);
    engine?.removeChatSubscriptions(code);
    store.removeContact(code);
    renderChatList();
    toast('Чат удалён');
  });

  $('settings-btn').addEventListener('click', () => openSettings('profile'));
  $('open-settings-btn').addEventListener('click', () => openSettings('profile'));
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
    b.addEventListener('click', () => { store.updateSettings({ theme: b.dataset.theme }); applyTheme(); premiumUI?.renderAll(); });
  });
  $('quick-theme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    const darkNow = cur !== 'light';
    store.updateSettings({ theme: darkNow ? 'light' : 'dark' });
    applyTheme();
    premiumUI?.renderAll();
  });
  $('sound-toggle').addEventListener('change', (e) => store.updateSettings({ sound: e.target.checked }));
  $('save-turn-btn').addEventListener('click', () => {
    const url = $('turn-url').value.trim();
    if (url && !url.startsWith('turn:') && !url.startsWith('turns:')) {
      toast('Адрес TURN должен начинаться с turn: или turns:');
      return;
    }
    store.updateSettings({
      turn: { url, username: $('turn-user').value.trim(), credential: $('turn-pass').value },
    });
    toast('Настройки TURN сохранены');
  });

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
    if (calls?.state.phase !== 'idle') calls.hangup();
    engine?.stop();
    entitlements.lock();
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

/** Hardware back / Escape handling. */
window.litechatHandleBack = function () {
  if (!$('lightbox').classList.contains('hidden')) { closeLightbox(); return true; }
  if (!$('modal-confirm').classList.contains('hidden')) { $('confirm-cancel').click(); return true; }
  if (!$('modal-settings').classList.contains('hidden')) { $('modal-settings').classList.add('hidden'); return true; }
  if (voiceRecorder.recording) { cancelVoiceRecording(); return true; }
  if (calls && calls.state.phase !== 'idle') {
    if (calls.state.phase === 'incoming') calls.rejectCall();
    else toast('Для выхода из разговора нажмите «Завершить»');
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

if (isWindowsNative) {
  window.chrome.webview.addEventListener('message', (e) => {
    if (e.data?.type === 'toast' && e.data.text) toast(e.data.text);
    else handleNativeFileMessage(e.data);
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

entitlements.onChange(onEntitlementsChanged);
premiumUI = createPremiumUI({
  store,
  entitlements,
  getEngine: () => engine,
  toast,
  copyText,
  confirmDialog,
  openExternal,
  downloadTextFile,
  onAppearanceChange: applyTheme,
  onEntitlementsChanged,
  openSettings,
  openChat,
});

applyTheme();
syncLimitHints();
bindEvents();
updateComposerButtons();
if (store.account && store.account.jwk && store.account.pub) {
  startEngine(false);
  showApp();
} else {
  showOnboarding();
}

if ('serviceWorker' in navigator && location.hostname.endsWith('.github.io')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
