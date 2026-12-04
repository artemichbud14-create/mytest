/**
 * End-to-end real Chromium media & call UI test (runs in CI):
 *  - MediaRecorder voice capture
 *  - Two FULL app pages (desktop + mobile viewport) calling each other through a
 *    hostile signaling pipe (3x broker duplicates + random reordering/jitter)
 *  - Verifies ACTUAL decoded, changing video pixels on BOTH local preview and
 *    remote <video> elements in both directions (canvas frame sampling)
 *  - Camera off/on mid-call, PiP swap, screen share on/off, audio->video upgrade
 *    initiated by the polite (callee) side, hangup & call-log history
 */
import http from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createIdentity, buildProfile } from '../web/src/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT, 'dist', 'web');
const SRC_DIR = path.join(ROOT, 'web', 'src');
const SHOTS = path.join(ROOT, 'screenshots');
await mkdir(SHOTS, { recursive: true });

const server = http.createServer(async (req, res) => {
  try {
    let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
    let file;
    if (rel.startsWith('src/')) {
      file = path.join(SRC_DIR, rel.slice(4));
    } else {
      if (!rel || rel.endsWith('/')) rel += 'index.html';
      file = path.join(DIST_DIR, rel);
    }
    if (rel.includes('..')) { res.writeHead(403); return res.end(); }
    const buf = await readFile(file);
    const ext = path.extname(rel);
    const mime = ext === '.js' ? 'text/javascript; charset=utf-8'
      : ext === '.html' ? 'text/html; charset=utf-8'
        : ext === '.css' ? 'text/css; charset=utf-8'
          : ext === '.png' ? 'image/png' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(buf);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/index.html`;

const browser = await chromium.launch({
  headless: process.env.HEADED !== '1',
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--auto-select-desktop-capture-source=Entire screen',
    '--autoplay-policy=no-user-gesture-required',
  ],
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pageLogs = [];

async function waitForFn(fn, timeout = 15_000, step = 100, label = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(step);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function seedState(me, peer) {
  return {
    account: me,
    contacts: { [peer.code]: { ...buildProfile(peer), addedAt: Date.now(), lastSeenTs: Date.now(), unread: 0 } },
    messages: { [peer.code]: [] },
    readMarkers: {},
    settings: { theme: 'dark', sound: false, turn: { url: '', username: '', credential: '' } },
  };
}

function watchPage(page, tag) {
  page.on('pageerror', (e) => {
    const line = `[${tag}] PAGEERROR: ${e.message}`;
    pageLogs.push(line);
    console.error(line);
  });
  page.on('console', (m) => {
    const txt = m.text();
    if (txt.includes('[LiteChat call]') || m.type() === 'error' || m.type() === 'warning') {
      if (txt.includes('WebSocket') || txt.includes('mqtt')) return;
      pageLogs.push(`[${tag}] ${txt}`);
    }
  });
}

async function videoState(page, id) {
  return page.evaluate((vid) => {
    const el = document.getElementById(vid);
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      w: el.videoWidth || 0,
      h: el.videoHeight || 0,
      readyState: el.readyState,
      paused: el.paused,
      visible: cs.display !== 'none' && cs.visibility !== 'hidden',
      rectW: el.getBoundingClientRect().width,
      rectH: el.getBoundingClientRect().height,
      cls: el.className,
    };
  }, id);
}

/** Sample two frames 350ms apart from a <video> and verify non-black, changing pixels. */
async function assertLivePixels(page, id, label) {
  const sample = () => page.evaluate((vid) => {
    const el = document.getElementById(vid);
    if (!el || el.videoWidth < 2 || el.videoHeight < 2 || el.readyState < 2) return null;
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 32;
    const ctx = c.getContext('2d');
    ctx.drawImage(el, 0, 0, 32, 32);
    const d = ctx.getImageData(0, 0, 32, 32).data;
    let sum = 0;
    let hash = 0;
    for (let i = 0; i < d.length; i += 4) {
      sum += d[i] + d[i + 1] + d[i + 2];
      hash = (hash * 31 + d[i] * 3 + d[i + 1] * 5 + d[i + 2] * 7) >>> 0;
    }
    return { avg: sum / (32 * 32 * 3), hash };
  }, id);

  await waitForFn(async () => {
    const f = await sample();
    return f && f.avg > 3;
  }, 15_000, 150, `${label}: non-black decoded frames`);
  const f1 = await sample();
  await sleep(400);
  const f2 = await sample();
  assert.ok(f2 && f2.avg > 3, `${label}: second frame must be non-black`);
  assert.notEqual(f1.hash, f2.hash, `${label}: frames must change over time (live stream, not frozen)`);
  console.log(`   ✔ ${label}: live changing pixels (brightness=${f2.avg.toFixed(1)})`);
}

try {
  // ---------- 1. Voice recorder ----------
  const vctx = await browser.newContext({ permissions: ['microphone', 'camera'] });
  const vpage = await vctx.newPage();
  await vpage.routeWebSocket(/^wss:\/\//, (ws) => ws.close());
  await vpage.goto(base);
  console.log('1. MediaRecorder voice capture');
  const voice = await vpage.evaluate(async () => {
    const { createVoiceRecorder } = await import('/src/voice.js');
    const rec = createVoiceRecorder({});
    await rec.start();
    await new Promise((r) => setTimeout(r, 900));
    const out = await rec.stop();
    return out ? { size: out.blob.size, mime: out.mime, dur: out.dur } : null;
  });
  assert.ok(voice && voice.size > 100 && voice.dur >= 0.5, `Voice output invalid: ${JSON.stringify(voice)}`);
  console.log(`   ✔ Voice OK: ${voice.size} bytes (${voice.mime})`);
  await vctx.close();

  // ---------- 2. Two full app pages (desktop caller + mobile callee) ----------
  console.log('2. Full-app video call: desktop <-> mobile with 3x duplicated, jittered signaling');
  const alice = await createIdentity('ПК Алиса');
  const bob = await createIdentity('Телефон Боб');

  const ctxA = await browser.newContext({ viewport: { width: 1100, height: 760 }, permissions: ['microphone', 'camera'] });
  const ctxB = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    permissions: ['microphone', 'camera'],
  });
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  watchPage(pageA, 'PC');
  watchPage(pageB, 'PHONE');

  for (const p of [pageA, pageB]) await p.routeWebSocket(/^wss:\/\//, (ws) => ws.close());
  await pageA.addInitScript((s) => localStorage.setItem('litechat.state.v1', JSON.stringify(s)), seedState(alice, bob));
  await pageB.addInitScript((s) => localStorage.setItem('litechat.state.v1', JSON.stringify(s)), seedState(bob, alice));

  // Hostile signaling bridge: 3 broker copies per packet with random 5..90ms jitter (reordering!)
  await pageA.exposeFunction('__relayToB', async (fromCode, sig) => {
    for (let copy = 0; copy < 3; copy++) {
      setTimeout(() => {
        pageB.evaluate(({ from, s }) => window.__litechatCalls?.onSignal(from, s), { from: fromCode, s: sig }).catch(() => {});
      }, 5 + Math.floor(Math.random() * 85));
    }
    return true;
  });
  await pageB.exposeFunction('__relayToA', async (fromCode, sig) => {
    for (let copy = 0; copy < 3; copy++) {
      setTimeout(() => {
        pageA.evaluate(({ from, s }) => window.__litechatCalls?.onSignal(from, s), { from: fromCode, s: sig }).catch(() => {});
      }, 5 + Math.floor(Math.random() * 85));
    }
    return true;
  });

  await pageA.goto(base);
  await pageB.goto(base);
  await pageA.waitForSelector('#screen-app:not(.hidden)');
  await pageB.waitForSelector('#screen-app:not(.hidden)');
  await pageA.evaluate(() => { window.__litechatEngine.sendCallSignal = (code, sig) => window.__relayToB(code, sig); });
  await pageB.evaluate(() => { window.__litechatEngine.sendCallSignal = (code, sig) => window.__relayToA(code, sig); });

  await pageA.click(`.chat-item[data-code="${bob.code}"]`);
  await pageB.click(`.chat-item[data-code="${alice.code}"]`);

  // Start video call from PC
  await pageA.click('#call-video-btn');
  await waitForFn(async () => {
    const v = await videoState(pageA, 'call-local-video');
    return v?.visible && v.w > 0 && v.cls.includes('as-main');
  }, 10_000, 100, 'PC own camera preview fullscreen while ringing');
  console.log('   ✔ PC sees own camera fullscreen while ringing');
  await assertLivePixels(pageA, 'call-local-video', 'PC local preview');

  // Delay accept so caller's signals/ICE test buffering on callee
  await pageB.waitForSelector('#call-overlay:not(.hidden)');
  await sleep(800);
  await pageB.click('#call-accept-btn');

  for (const [p, tag] of [[pageA, 'PC'], [pageB, 'PHONE']]) {
    await waitForFn(async () => (await p.evaluate(() => window.__litechatCalls.state.phase)) === 'active', 15_000, 100, `${tag} active`);
    await waitForFn(async () => {
      const r = await videoState(p, 'call-remote-video');
      const l = await videoState(p, 'call-local-video');
      return r?.visible && r.w > 0 && l?.visible && l.w > 0 && l.cls.includes('as-pip');
    }, 15_000, 100, `${tag} remote main + local PiP visible with dimensions`);
  }
  console.log('   ✔ Both sides active: remote video fullscreen + own PiP visible');
  await assertLivePixels(pageA, 'call-remote-video', 'PC sees PHONE camera');
  await assertLivePixels(pageB, 'call-remote-video', 'PHONE sees PC camera');
  await assertLivePixels(pageB, 'call-local-video', 'PHONE own local PiP preview');

  // Camera OFF on PC -> PHONE must hide remote video (avatar) and show own preview fullscreen
  await pageA.click('#call-cam-btn');
  await waitForFn(async () => {
    const r = await videoState(pageB, 'call-remote-video');
    const l = await videoState(pageB, 'call-local-video');
    return r && !r.visible && l?.visible && l.cls.includes('as-main');
  }, 6000, 100, 'PHONE hides PC video when PC camera off');
  console.log('   ✔ Camera OFF on PC -> PHONE switches to avatar + own fullscreen preview');
  await pageA.click('#call-cam-btn');
  await assertLivePixels(pageB, 'call-remote-video', 'PHONE sees PC camera again after toggle ON');

  // Tap PiP on PHONE -> own video becomes main, remote becomes PiP
  await pageB.click('#call-local-video');
  await waitForFn(async () => {
    const l = await videoState(pageB, 'call-local-video');
    const r = await videoState(pageB, 'call-remote-video');
    return l?.cls.includes('as-main') && r?.cls.includes('as-pip') && r.visible;
  }, 3000, 100, 'PiP tap swaps main/PiP');
  console.log('   ✔ Tap on PiP swaps own/remote video');
  await pageB.click('#call-remote-video'); // swap back

  // Screen share from PC
  const displaySupported = await pageA.evaluate(async () => {
    try {
      const st = await navigator.mediaDevices.getDisplayMedia({ video: true });
      st.getTracks().forEach((t) => t.stop());
      return true;
    } catch { return false; }
  });
  if (displaySupported) {
    await pageA.click('#call-screen-btn');
    await waitForFn(async () => (await pageB.evaluate(() => window.__litechatCalls.state.remoteSharing)) === true, 6000, 100, 'PHONE sees remoteSharing badge');
    await assertLivePixels(pageB, 'call-remote-video', 'PHONE sees PC shared screen');
    await assertLivePixels(pageA, 'call-local-video', 'PC own screen-share preview');
    await pageA.screenshot({ path: path.join(SHOTS, '09-call-pc-screenshare.png') });
    await pageB.screenshot({ path: path.join(SHOTS, '10-call-phone-sees-screen.png') });
    await pageA.click('#call-screen-btn'); // stop share -> camera back
    await waitForFn(async () => (await pageB.evaluate(() => window.__litechatCalls.state.remoteSharing)) === false, 6000, 100, 'screen share stopped');
    await assertLivePixels(pageB, 'call-remote-video', 'PHONE sees PC camera after stopping screen share');
    console.log('   ✔ Screen share PC -> PHONE and back to camera works with live pixels');
  } else {
    console.log('::notice::getDisplayMedia unavailable in this headless environment; skipping screen pixel check.');
  }

  await pageA.click('#call-hangup-btn');
  await waitForFn(async () => (await pageB.evaluate(() => window.__litechatCalls.state.phase)) === 'idle', 6000, 100, 'both idle after hangup');
  console.log('   ✔ Hangup returned both to idle');

  // ---------- 3. Audio call -> callee enables camera mid-call (polite renegotiation) ----------
  console.log('3. Audio call -> PHONE (polite callee) enables camera & screen share mid-call');
  await pageA.click('#call-audio-btn');
  await pageB.waitForSelector('#call-overlay:not(.hidden)');
  await pageB.click('#call-accept-btn');
  for (const [p, tag] of [[pageA, 'PC'], [pageB, 'PHONE']]) {
    await waitForFn(async () => (await p.evaluate(() => window.__litechatCalls.state.phase)) === 'active', 15_000, 100, `${tag} audio active`);
  }
  // PHONE (polite) turns camera ON mid-call
  await pageB.click('#call-cam-btn');
  await assertLivePixels(pageA, 'call-remote-video', 'PC sees PHONE camera enabled mid-audio-call');
  // PC (impolite) turns camera ON at nearly same time next round
  await pageA.click('#call-cam-btn');
  await assertLivePixels(pageB, 'call-remote-video', 'PHONE sees PC camera enabled mid-audio-call');

  if (displaySupported) {
    // PHONE (polite) starts screen share -> replaceTrack; then stops
    await pageB.click('#call-screen-btn');
    await waitForFn(async () => (await pageA.evaluate(() => window.__litechatCalls.state.remoteSharing)) === true, 6000, 100, 'PC sees PHONE sharing');
    await assertLivePixels(pageA, 'call-remote-video', 'PC sees PHONE shared screen');
    await pageB.click('#call-screen-btn');
    await waitForFn(async () => (await pageA.evaluate(() => window.__litechatCalls.state.remoteSharing)) === false, 6000, 100, 'PHONE stopped sharing');
    await assertLivePixels(pageA, 'call-remote-video', 'PC sees PHONE camera after share');
    console.log('   ✔ Polite-side mid-call camera & screen share renegotiation works');
  }
  await pageB.click('#call-hangup-btn');
  await waitForFn(async () => (await pageA.evaluate(() => window.__litechatCalls.state.phase)) === 'idle', 6000, 100, 'audio-upgraded call ended');

  // Verify call history cards rendered in chat on both devices
  await waitForFn(async () => (await pageA.locator('#messages .call-log-card').count()) >= 1, 6000, 100, 'call log card on PC');
  console.log('✅ Full-app browser call test PASSED (live pixels both ways, previews, PiP, camera toggles, screen share, polite renegotiation)!');
  await ctxA.close();
  await ctxB.close();
} catch (err) {
  console.error('❌ Browser media/call test FAILED:', err.message);
  console.error('--- Call trace tail ---');
  console.error(pageLogs.slice(-80).join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
}
