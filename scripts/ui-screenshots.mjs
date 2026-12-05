import http from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createIdentity, buildProfile, formatCode } from '../web/src/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIR = path.join(ROOT, 'dist', 'web');
const SHOTS = path.join(ROOT, 'screenshots');
await mkdir(SHOTS, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

const server = http.createServer(async (req, res) => {
  try {
    let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
    if (!rel || rel.endsWith('/')) rel += 'index.html';
    if (rel.includes('..')) { res.writeHead(403); return res.end(); }
    const buf = await readFile(path.join(WEB_DIR, rel));
    res.writeHead(200, { 'Content-Type': MIME[path.extname(rel)] || 'application/octet-stream' });
    res.end(buf);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/index.html`;

const browser = await chromium.launch();
const errors = [];

function watch(page) {
  page.on('pageerror', (e) => errors.push(e));
  // Close external broker WSS immediately so screenshots are deterministic/offline-fast.
  page.routeWebSocket(/^wss:\/\//, (ws) => ws.close());
}

try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  watch(page);
  await page.goto(base);
  await page.waitForSelector('#screen-onboarding:not(.hidden)');
  await page.screenshot({ path: path.join(SHOTS, '01-onboarding.png') });

  await page.fill('#register-name', 'Артём');
  await page.click('#register-btn');
  await page.waitForSelector('#screen-code-ready:not(.hidden)');
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(SHOTS, '02-code-ready.png') });

  await page.click('#ready-continue');
  await page.waitForSelector('#screen-app:not(.hidden)');
  await page.screenshot({ path: path.join(SHOTS, '03-empty-app.png') });

  // Seed realistic conversation in localStorage, then reload.
  const me = await createIdentity('Артём');
  const maria = await createIdentity('Мария');
  const danya = await createIdentity('Даня');
  const now = Date.now();
  const seeded = {
    account: me,
    contacts: {
      [maria.code]: { ...buildProfile(maria), addedAt: now - 86400000, lastSeenTs: now - 30000, unread: 0 },
      [danya.code]: { ...buildProfile(danya), addedAt: now - 86400000, lastSeenTs: now - 3600000, unread: 2 },
    },
    messages: {
      [maria.code]: [
        { id: 'm1', from: me.code, ts: now - 3600_000, text: 'Привет, Мария! Получилось установить LiteChat?' },
        { id: 'm2', from: maria.code, ts: now - 3500_000, text: 'Привет! Да, скачала apk, регистрация заняла пару секунд 🙌' },
        { id: 'm3', from: me.code, ts: now - 3400_000, text: 'Супер! Кидай свой код Дане, тоже подключим его.' },
        { id: 'm4', from: maria.code, ts: now - 300_000, text: `Уже отправила! Мой код ${formatCode(maria.code)} — очень удобно 😊` },
        {
          id: 'm5', from: me.code, ts: now - 240_000, text: '', att: {
            kind: 'image', fileId: 'aa11bb22cc33dd44', name: 'макет-экрана.png', mime: 'image/png', size: 148_320, chunks: 5,
            hash: '0'.repeat(64), w: 640, h: 400,
            thumb: 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6366f1"/><stop offset="1" stop-color="#22d3ee"/></linearGradient></defs><rect width="640" height="400" rx="24" fill="url(#g)"/><rect x="70" y="80" width="500" height="240" rx="18" fill="rgba(255,255,255,0.22)"/><text x="320" y="210" font-family="sans-serif" font-size="34" font-weight="700" fill="#fff" text-anchor="middle">LiteChat 1.1</text></svg>'),
          },
        },
        { id: 'm6', from: maria.code, ts: now - 200_000, text: '', callLog: { type: 'video', status: 'completed', dur: 754 } },
        {
          id: 'm7', from: maria.code, ts: now - 120_000, text: '', att: {
            kind: 'voice', fileId: 'ee55ff44aa33bb22', name: 'Голосовое.webm', mime: 'audio/webm;codecs=opus',
            size: 21_400, chunks: 1, hash: '0'.repeat(64), dur: 14,
          },
        },
      ],
      [danya.code]: [
        { id: 'd1', from: danya.code, ts: now - 600_000, text: 'Артём, привет! Это работает?' },
        { id: 'd2', from: danya.code, ts: now - 590_000, text: 'Вижу тебя в списке 🎉' },
      ],
    },
    readMarkers: {
      [maria.code]: { [me.code]: now - 120_000, [maria.code]: now - 3000_000 },
    },
    settings: { theme: 'light', sound: true },
  };
  await page.evaluate((s) => localStorage.setItem('litechat.state.v1', JSON.stringify(s)), seeded);
  await page.goto(base);
  await page.waitForSelector('#screen-app:not(.hidden)');
  await page.click('.chat-item[data-code="' + maria.code + '"]');
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(SHOTS, '04-chat-desktop-light.png') });

  await page.click('#quick-theme');
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(SHOTS, '05-chat-desktop-dark.png') });

  // Incoming video call overlay (desktop)
  await page.evaluate((code) => window.__litechatCalls.onSignal(code, { id: 'shot-call-1', op: 'invite', video: true }), maria.code);
  await page.waitForSelector('#call-overlay:not(.hidden)');
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(SHOTS, '08-incoming-video-call.png') });
  await page.click('#call-decline-btn');
  await page.waitForSelector('#call-overlay.hidden');
  await page.click('#quick-theme');

  // v1.1.4: Settings — Premium purchase & Admin login
  await page.click('#settings-btn');
  await page.waitForSelector('#modal-settings:not(.hidden)');
  await page.click('[data-stab="premium"]');
  await page.waitForSelector('#premium-buy-section [data-pay="stars"]');
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(SHOTS, '09-settings-premium.png') });
  await page.click('[data-stab="admin"]');
  await page.waitForSelector('#owner-login-form');
  await page.waitForTimeout(100);
  await page.screenshot({ path: path.join(SHOTS, '10-settings-admin.png') });
  await page.click('[data-close-modal="modal-settings"]');

  // Mobile
  const mctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const mpage = await mctx.newPage();
  watch(mpage);
  await mpage.addInitScript((s) => localStorage.setItem('litechat.state.v1', JSON.stringify(s)), seeded);
  await mpage.goto(base);
  await mpage.waitForSelector('#screen-app:not(.hidden)');
  await mpage.waitForTimeout(150);
  await mpage.screenshot({ path: path.join(SHOTS, '06-mobile-chats.png') });
  await mpage.click('.chat-item[data-code="' + maria.code + '"]');
  await mpage.waitForTimeout(200);
  await mpage.screenshot({ path: path.join(SHOTS, '07-mobile-chat.png') });

  await mpage.evaluate(() => window.litechatHandleBack());
  await mpage.waitForTimeout(100);
  await mpage.click('#sidebar-premium-btn');
  await mpage.waitForSelector('#modal-settings:not(.hidden)');
  await mpage.waitForSelector('#premium-buy-section [data-pay="stars"]');
  await mpage.waitForTimeout(120);
  const mbox = await mpage.locator('.modal-settings-wide').boundingBox();
  if (!mbox || mbox.width > 390 || mbox.height > 844) throw new Error('Settings modal overflows mobile viewport: ' + JSON.stringify(mbox));
  await mpage.screenshot({ path: path.join(SHOTS, '11-mobile-premium.png') });

  if (errors.length) throw new Error('Page errors: ' + errors.map((e) => e.message).join('\n'));
  console.log('✅ UI screenshots captured with zero JS page errors.');
} finally {
  await browser.close();
  server.close();
}
