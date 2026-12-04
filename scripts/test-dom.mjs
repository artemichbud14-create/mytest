import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Window } from 'happy-dom';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
document.querySelector('#theme-seg button[data-theme="dark"]').click();
assert.equal(document.documentElement.getAttribute('data-theme'), 'dark');
document.getElementById('settings-name').value = 'Артём Нью';
document.getElementById('rename-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
await sleep(50);
assert.equal(document.getElementById('me-name').textContent, 'Артём Нью');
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

// 7. Hardware back closes chat
assert.equal(window.litechatHandleBack(), true);
assert.ok(document.getElementById('active-chat').classList.contains('hidden'), 'Back returns to chat list');

if (errors.length) {
  console.error('Window errors:', errors);
  process.exit(1);
}
console.log('✅ DOM smoke test passed (registration -> code -> app -> settings -> chat -> send -> back)!');
process.exit(0);
