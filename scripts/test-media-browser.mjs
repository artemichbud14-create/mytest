/**
 * Real Chromium media test (runs in CI after Playwright install):
 *  - MediaRecorder voice capture via createVoiceRecorder (fake mic)
 *  - Full P2P WebRTC video call between two real CallManagers (fake cam + mic)
 *  - Mute/unmute, screen share (getDisplayMedia), hangup & call-log deduplication
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIR = path.join(ROOT, 'web');

const server = http.createServer(async (req, res) => {
  try {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
    if (rel.includes('..')) { res.writeHead(403); return res.end(); }
    const buf = await readFile(path.join(WEB_DIR, rel || 'index.html'));
    const ext = path.extname(rel);
    const mime = ext === '.js' ? 'text/javascript; charset=utf-8'
      : ext === '.html' ? 'text/html; charset=utf-8'
        : ext === '.css' ? 'text/css; charset=utf-8' : 'application/octet-stream';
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
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--auto-select-desktop-capture-source=Entire screen',
    '--autoplay-policy=no-user-gesture-required',
  ],
});

try {
  const ctx = await browser.newContext({ permissions: ['microphone', 'camera'] });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.error('Page error:', e.message));
  await page.routeWebSocket(/^wss:\/\//, (ws) => ws.close());
  await page.goto(base);

  console.log('1. MediaRecorder voice capture (real Chromium)');
  const voice = await page.evaluate(async () => {
    const { createVoiceRecorder } = await import('/src/voice.js');
    const rec = createVoiceRecorder({});
    await rec.start();
    await new Promise((r) => setTimeout(r, 1100));
    const out = await rec.stop();
    return out ? { size: out.blob.size, mime: out.mime, dur: out.dur, name: out.name } : null;
  });
  if (!voice || voice.size < 100 || voice.dur < 0.5) {
    throw new Error(`Voice recorder produced invalid output: ${JSON.stringify(voice)}`);
  }
  console.log(`   Voice OK: ${voice.size} bytes, ${voice.mime}, ${voice.dur.toFixed(2)}s`);

  console.log('2. Real P2P WebRTC video call between two CallManagers');
  const result = await page.evaluate(async () => {
    const { createCallManager } = await import('/src/call.js');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    async function waitFor(fn, ms = 15_000) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (fn()) return true;
        await sleep(50);
      }
      return false;
    }

    const logsA = [];
    const logsB = [];
    let cmA;
    let cmB;
    const deliver = (target, from, sig) => setTimeout(() => target?.onSignal(from, JSON.parse(JSON.stringify(sig))), 10);
    const engA = {
      identity: { code: 'ALICE111', name: 'Алиса' },
      sendCallSignal: (to, sig) => { deliver(cmB, 'ALICE111', sig); return true; },
      sendMessage: async (to, text, extra) => {
        if (extra?.callLog) { logsA.push(extra.callLog); logsB.push(extra.callLog); }
        return { id: 'a' + logsA.length };
      },
    };
    const engB = {
      identity: { code: 'BOB22222', name: 'Боб' },
      sendCallSignal: (to, sig) => { deliver(cmA, 'BOB22222', sig); return true; },
      sendMessage: async (to, text, extra) => {
        if (extra?.callLog) { logsA.push(extra.callLog); logsB.push(extra.callLog); }
        return { id: 'b' + logsB.length };
      },
    };
    const statesA = [];
    const statesB = [];
    const errors = [];
    cmA = createCallManager({ engine: engA, getIceServers: () => [], onState: (s) => statesA.push(s.phase), onEvent: (t, d) => { if (t === 'call-error') errors.push(d.error); } });
    cmB = createCallManager({ engine: engB, getIceServers: () => [], onState: (s) => statesB.push(s.phase), onEvent: (t, d) => { if (t === 'call-error') errors.push(d.error); } });

    const started = await cmA.startCall('BOB22222', { video: true });
    if (!started) return { error: 'startCall failed', errors };
    if (!(await waitFor(() => cmB.state.phase === 'incoming', 5000))) return { error: 'B never got incoming', statesA, statesB };
    await cmB.acceptCall({ withVideo: true });
    const connected = await waitFor(() => cmA.state.phase === 'active' && cmB.state.phase === 'active', 15_000);
    if (!connected) return { error: 'Call did not reach active on both sides', a: cmA.state.phase, b: cmB.state.phase, errors };
    const remoteVideo = await waitFor(() => cmA.state.hasRemoteVideo && cmB.state.hasRemoteVideo, 10_000);
    const audioTracksB = cmB.state.remoteStream?.getAudioTracks().length || 0;
    const videoTracksB = cmB.state.remoteStream?.getVideoTracks().length || 0;

    // Mute / unmute
    cmA.toggleMute();
    const mutedOk = cmA.state.muted === true;
    cmA.toggleMute();
    const unmutedOk = cmA.state.muted === false;

    // Screen share (may be unavailable on bare headless Linux without X11)
    let screenNote = 'ok';
    let screenShared = false;
    let screenStopped = false;
    const origGetDisplay = navigator.mediaDevices.getDisplayMedia?.bind(navigator.mediaDevices);
    let displaySupported = true;
    try {
      const probe = await origGetDisplay({ video: true });
      probe.getTracks().forEach((t) => t.stop());
    } catch (e) {
      displaySupported = false;
      screenNote = 'unsupported in headless: ' + (e.name || e.message);
    }
    if (displaySupported) {
      await cmA.toggleScreenShare();
      screenShared = cmA.state.sharing === true && (await waitFor(() => cmB.state.remoteSharing === true, 5000));
      await cmA.stopScreenShare();
      screenStopped = cmA.state.sharing === false && (await waitFor(() => cmB.state.remoteSharing === false, 5000));
      if (!screenShared || !screenStopped) screenNote = `shared=${screenShared} stopped=${screenStopped}`;
    }

    // Wait ~1.1s so duration >= 1s, then hang up
    await sleep(1100);
    await cmA.hangup();
    const bothIdle = await waitFor(() => cmA.state.phase === 'idle' && cmB.state.phase === 'idle', 5000);
    await sleep(100);

    return {
      connected, remoteVideo, audioTracksB, videoTracksB, mutedOk, unmutedOk,
      displaySupported, screenShared, screenStopped, screenNote, bothIdle,
      logsA, logsB, errors,
    };
  });

  console.log('   Call result:', JSON.stringify(result, null, 2));
  if (result.error) throw new Error(result.error);
  if (!result.connected || !result.remoteVideo) throw new Error('Remote video/audio did not connect');
  if (result.audioTracksB < 1 || result.videoTracksB < 1) throw new Error('Missing remote media tracks');
  if (!result.mutedOk || !result.unmutedOk) throw new Error('Mute toggle failed');
  if (result.displaySupported && (!result.screenShared || !result.screenStopped)) {
    throw new Error('Screen share failed: ' + result.screenNote);
  }
  if (!result.bothIdle) throw new Error('Call did not return to idle on both peers');
  if (result.logsA.length !== 1 || result.logsB.length !== 1) {
    throw new Error(`Expected exactly 1 call log per peer, got A=${result.logsA.length} B=${result.logsB.length}`);
  }
  if (result.logsA[0].status !== 'completed' || result.logsB[0].status !== 'completed') {
    throw new Error('Call log status must be completed on both peers');
  }
  console.log('✅ Browser media test passed (voice recorder + WebRTC video call + screen share + call logs)!');
} finally {
  await browser.close();
  server.close();
}
