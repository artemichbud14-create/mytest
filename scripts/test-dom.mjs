import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Window } from 'happy-dom';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = fn();
    if (v) return v;
    await sleep(25);
  }
  return fn();
}

const html = await readFile(new URL('../dist/web/index.html', import.meta.url), 'utf8');
const bundle = await readFile(new URL('../dist/web/app.bundle.js', import.meta.url), 'utf8');

const window = new Window({ url: 'https://appassets.local/index.html' });
const { document } = window;

// Stub WebSocket so MQTT gracefully stays offline during the DOM test.
window.WebSocket = class {
  constructor() {
    setTimeout(() => this.onerror && this.onerror(new Error('offline test')), 5);
    setTimeout(() => this.onclose && this.onclose(), 8);
  }
  send() {}
  close() {}
};
window.matchMedia = window.matchMedia.bind(window);
window.URL.createObjectURL = () => 'blob:mock-url';
window.URL.revokeObjectURL = () => {};
window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
window.HTMLMediaElement.prototype.pause = function () {};

const errors = [];
window.addEventListener('error', (e) => errors.push(e.error || e.message));

document.write(html.replace(/<script[^>]*><\/script>/g, ''));
// Evaluate app bundle in window context
window.eval(bundle);
await sleep(100);

// 1. Onboarding visible
assert.ok(!document.getElementById('screen-onboarding').classList.contains('hidden'), 'Onboarding shown');
document.getElementById('register-name').value = 'Артём';
document.getElementById('register-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
await sleep(150);

// 2. Code ready screen
assert.ok(!document.getElementById('screen-code-ready').classList.contains('hidden'), 'Code ready screen shown');
const codeText = document.getElementById('ready-code').textContent;
assert.match(codeText, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
assert.equal(document.getElementById('welcome-title').textContent, 'Готово, Артём!');

// 3. Enter main app
document.getElementById('ready-continue').click();
await sleep(50);
assert.ok(!document.getElementById('screen-app').classList.contains('hidden'), 'App shell shown');
assert.equal(document.getElementById('my-code-value').textContent, codeText);
assert.equal(document.getElementById('me-name').textContent, 'Артём');

// 4. Code input auto-formatting
const codeInput = document.getElementById('friend-code-input');
codeInput.value = 'a3f9k2m7';
codeInput.dispatchEvent(new window.Event('input', { bubbles: true }));
assert.equal(codeInput.value, 'A3F9-K2M7');

// 5. Settings modal + theme switch + rename
document.getElementById('settings-btn').click();
assert.ok(!document.getElementById('modal-settings').classList.contains('hidden'));
assert.ok(!document.querySelector('[data-spane="profile"]').classList.contains('hidden'), 'Profile tab active by default');

// 5a. Free-tier paywall: bio save -> redirected to Premium tab, bio unchanged
document.getElementById('settings-bio').value = 'Тестовый статус';
document.getElementById('save-bio-btn').click();
assert.ok(!document.querySelector('[data-spane="premium"]').classList.contains('hidden'), 'Bio save without Premium opens Premium tab');
assert.equal(window.__litechatStore.settings.bio, '');

// 5b. Premium tab: 3 plans, 7 payment rails, invalid key error
assert.equal(document.querySelectorAll('#premium-buy-section .plan-card').length, 3);
assert.equal(document.querySelectorAll('#premium-buy-section [data-pay]').length, 7);
document.querySelector('#premium-buy-section [data-plan="month"]').click();
assert.ok(document.querySelector('#premium-buy-section [data-plan="month"]').classList.contains('active'));
document.querySelector('#premium-buy-section [data-pay="monobank"]').click();
await sleep(30);
document.getElementById('premium-key-input').value = 'LCP1-forged.invalid.sig';
document.getElementById('activate-premium-btn').click();
await waitFor(() => !document.getElementById('premium-key-error').classList.contains('hidden'));
assert.equal(window.__litechatStore.settings.premiumLicense, '');

// 5c. Appearance tab: premium theme locked for free user
document.querySelector('[data-stab="appearance"]').click();
assert.ok(!document.querySelector('[data-spane="appearance"]').classList.contains('hidden'));
document.querySelector('#theme-seg button[data-theme="dark"]').click();
assert.equal(document.documentElement.getAttribute('data-theme'), 'dark');
document.getElementById('settings-name').value = 'Артём Нью';
document.getElementById('rename-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
await sleep(50);
assert.equal(document.getElementById('me-name').textContent, 'Артём Нью');
document.querySelector('[data-stab="appearance"]').click();
document.querySelector('[data-ptheme="amoled"]').click();
assert.ok(!document.querySelector('[data-spane="premium"]').classList.contains('hidden'), 'Locked premium theme redirects to Premium tab');
assert.equal(document.documentElement.getAttribute('data-theme'), 'dark');
assert.equal(window.__litechatStore.settings.theme, 'dark');

// 5d. Admin tab: owner login form for m0d, wrong password rejected
document.querySelector('[data-stab="admin"]').click();
assert.ok(document.getElementById('owner-login-form').textContent.includes('m0d'));
assert.equal(window.__litechatEntitlements.directory.admins.PAYMENTS.role, 'issuer');
document.getElementById('owner-pass-input').value = 'wrong-password';
document.getElementById('owner-login-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
await waitFor(() => !document.getElementById('owner-login-error').classList.contains('hidden'), 6000);
assert.equal(window.__litechatEntitlements.isOwnerUnlocked, false);

if (process.env.LC_OWNER_PASSWORD) {
  document.getElementById('owner-pass-input').value = process.env.LC_OWNER_PASSWORD;
  document.getElementById('owner-login-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => window.__litechatEntitlements.isOwnerUnlocked, 6000);
  await waitFor(() => document.getElementById('grant-premium-form'), 4000);
  const myCode = window.__litechatStore.account.code;
  assert.equal(window.__litechatEntitlements.directory.owners[myCode].nick, 'm0d');
  assert.ok(document.getElementById('me-badges').querySelector('.badge-owner'), 'Owner badge rendered in sidebar');
  document.querySelector('[data-stab="appearance"]').click();
  document.querySelector('[data-ptheme="amoled"]').click();
  assert.equal(document.documentElement.getAttribute('data-theme'), 'amoled');
  document.querySelector('[data-accent="#10b981"]').click();
  assert.equal(window.__litechatStore.settings.accent, '#10b981');
  document.querySelector('[data-stab="admin"]').click();
  document.getElementById('admin-lock-btn').click();
  assert.equal(window.__litechatEntitlements.isOwnerUnlocked, false);
  assert.ok(document.getElementById('me-badges').querySelector('.badge-owner'), 'Owner badge persists from signed directory after lock');
}

document.querySelector('[data-stab="network"]').click();
assert.equal(document.getElementById('turn-url').value, '');
document.getElementById('turn-url').value = 'turn:example.org:3478';
document.getElementById('turn-user').value = 'user1';
document.getElementById('turn-pass').value = 'pass1';
document.getElementById('save-turn-btn').click();
assert.equal(window.__litechatStore.settings.turn.url, 'turn:example.org:3478');
document.getElementById('turn-url').value = '';
document.getElementById('save-turn-btn').click();
assert.equal(window.__litechatStore.settings.turn.url, '');
document.querySelector('[data-close-modal="modal-settings"]').click();

// 6. Inject a friend + send message through engine
const { createIdentity } = await import('../web/src/core.js');
const friend = await createIdentity('Мария');
const { buildProfile } = await import('../web/src/core.js');
await window.__litechatEngine.addContact(buildProfile(friend));
await sleep(60);
document.querySelector('.chat-item').click();
await sleep(30);
assert.ok(!document.getElementById('active-chat').classList.contains('hidden'), 'Active chat opened');
assert.equal(document.getElementById('peer-name').textContent, 'Мария');

document.getElementById('message-input').value = 'Привет, Мария! 👋';
document.getElementById('composer').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
await sleep(80);
assert.ok(document.getElementById('messages').textContent.includes('Привет, Мария! 👋'), 'Message rendered in chat');
assert.equal(document.getElementById('message-input').value, '', 'Composer cleared after send');

// 6b. Send an image file -> thumbnail card + lightbox (local transport shim for offline DOM)
const realSendAttachment = window.__litechatEngine.sendAttachment;
window.__litechatEngine.sendAttachment = async (code, bytes, info, { caption = '', onProgress } = {}) => {
  onProgress?.(1);
  const { bytesToHex: b2h, randomBytes: rb, sha256: sh, cleanAttachment } = await import('../web/src/core.js');
  const att = cleanAttachment({
    ...info, fileId: b2h(rb(8)), size: bytes.length,
    chunks: Math.max(1, Math.ceil(bytes.length / 32768)), hash: b2h(await sh(bytes)),
  });
  const message = await window.__litechatEngine.sendMessage(code, caption, { att });
  return { message, att };
};
const tinyPng = new window.File([
  window.Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0)),
], 'pixel.png', { type: 'image/png' });
Object.defineProperty(document.getElementById('file-input'), 'files', { value: [tinyPng], configurable: true });
document.getElementById('file-input').dispatchEvent(new window.Event('change', { bubbles: true }));
document.getElementById('composer').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
const imgCard = await waitFor(() => document.querySelector('#messages [data-act="open-image"]'));
window.__litechatEngine.sendAttachment = realSendAttachment;
assert.ok(imgCard, 'Image attachment card rendered');
imgCard.click();
assert.ok(!document.getElementById('lightbox').classList.contains('hidden'), 'Lightbox opens on image click');
assert.equal(window.litechatHandleBack(), true, 'Back closes lightbox first');
assert.ok(document.getElementById('lightbox').classList.contains('hidden'));
assert.ok(!document.getElementById('active-chat').classList.contains('hidden'));

// 6c. Stage file via attach button -> upload bar -> cancel
document.getElementById('attach-btn').click();
const picker = document.getElementById('file-input');
Object.defineProperty(picker, 'files', { value: [new window.File(['hello doc'], 'doc.txt', { type: 'text/plain' })], configurable: true });
picker.dispatchEvent(new window.Event('change', { bubbles: true }));
await sleep(30);
assert.ok(!document.getElementById('attach-preview').classList.contains('hidden'), 'Staged file preview shown');
assert.ok(document.getElementById('attach-preview').textContent.includes('doc.txt'));
document.querySelector('#attach-preview [data-remove-file]').click();
assert.ok(document.getElementById('attach-preview').classList.contains('hidden'), 'Remove staged file works');

// 6d. Voice message rendering & playback speed cycling (through bundled files.sendFiles)
window.__litechatEngine.sendAttachment = async (code, bytes, info, { caption = '', onProgress } = {}) => {
  onProgress?.(1);
  const { bytesToHex: b2h, randomBytes: rb, sha256: sh, cleanAttachment } = await import('../web/src/core.js');
  const att = cleanAttachment({
    ...info, fileId: b2h(rb(8)), size: bytes.length,
    chunks: Math.max(1, Math.ceil(bytes.length / 32768)), hash: b2h(await sh(bytes)),
  });
  const message = await window.__litechatEngine.sendMessage(code, caption, { att });
  return { message, att };
};
const vBlob = new window.Blob([[1, 2, 3, 4, 5, 6, 7, 8]], { type: 'audio/webm;codecs=opus' });
await window.__litechatFiles.sendFiles(friend.code, [{
  blob: vBlob, file: Object.assign(vBlob, { name: 'Голосовое.webm' }),
  kind: 'voice', voice: true, name: 'Голосовое.webm', mime: 'audio/webm;codecs=opus', dur: 12.5,
}]);
window.__litechatEngine.sendAttachment = realSendAttachment;
// Re-open chat to re-render newly injected message
window.litechatHandleBack();
await sleep(20);
document.querySelector('.chat-item').click();
await sleep(60);
const speedBtn = document.querySelector('#messages .voice-speed');
assert.ok(speedBtn, 'Voice message speed button rendered');
assert.equal(speedBtn.textContent, '1×');
speedBtn.click();
await waitFor(() => speedBtn.textContent === '1.5×');
assert.equal(speedBtn.textContent, '1.5×');
speedBtn.click();
await waitFor(() => speedBtn.textContent === '2×');
assert.equal(speedBtn.textContent, '2×');

// 6e. Incoming call overlay -> decline -> call log entry in history
await window.__litechatCalls.onSignal(friend.code, { id: 'domcall1', op: 'invite', video: true });
assert.ok(!document.getElementById('call-overlay').classList.contains('hidden'), 'Incoming call overlay shown');
assert.equal(document.getElementById('call-peer-name').textContent, 'Мария');
assert.ok(document.getElementById('call-status').textContent.toLowerCase().includes('видеозвонок'));
document.getElementById('call-decline-btn').click();
await sleep(80);
assert.ok(document.getElementById('call-overlay').classList.contains('hidden'), 'Overlay closed after decline');
assert.ok(document.getElementById('messages').textContent.includes('Отклонён'), 'Declined call logged in chat');

// 7. Hardware back closes chat
assert.equal(window.litechatHandleBack(), true);
assert.ok(document.getElementById('active-chat').classList.contains('hidden'), 'Back returns to chat list');

if (errors.length) {
  console.error('Window errors:', errors);
  process.exit(1);
}
console.log('✅ DOM smoke test passed (registration -> code -> app -> settings -> chat -> send -> back)!');
process.exit(0);
