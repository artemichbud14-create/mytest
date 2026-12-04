import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  buildProfile,
  bytesToHex,
  createIdentity,
  exportRecoveryKey,
  formatCode,
  importRecoveryKey,
  normalizeCode,
  randomBytes,
  sha256,
  verifyProfile,
} from '../web/src/core.js';
import { createStore } from '../web/src/store.js';
import { createChatEngine } from '../web/src/network.js';
import { createCallManager } from '../web/src/call.js';
import { handleNativeFileMessage, onNativeSaveReady, saveBlobToDevice } from '../web/src/files.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createMockMqtt() {
  const clients = new Set();
  const retained = new Map();
  const wireLog = [];

  function matches(filter, topic) {
    const f = filter.split('/');
    const t = topic.split('/');
    for (let i = 0; i < f.length; i++) {
      if (f[i] === '#') return true;
      if (f[i] === '+') { if (i >= t.length) return false; continue; }
      if (f[i] !== t[i]) return false;
    }
    return f.length === t.length;
  }

  class MockClient extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.subs = new Set();
      this.connected = false;
      clients.add(this);
      setTimeout(() => { this.connected = true; this.emit('connect'); }, 5);
    }
    subscribe(topic, opts, cb) {
      this.subs.add(topic);
      for (const [rt, val] of retained) {
        if (matches(topic, rt)) setTimeout(() => this.emit('message', rt, Buffer.from(val)), 2);
      }
      if (cb) cb(null);
    }
    unsubscribe(topic) { this.subs.delete(topic); }
    publish(topic, payload, opts = {}, cb) {
      const str = String(payload);
      if (typeof opts === 'function') { cb = opts; opts = {}; }
      setTimeout(() => {
        wireLog.push({ topic, payload: str });
        if (opts.retain) {
          if (str === '') retained.delete(topic);
          else retained.set(topic, str);
        }
        for (const c of clients) {
          if (!c.connected) continue;
          for (const sub of c.subs) {
            if (matches(sub, topic)) c.emit('message', topic, Buffer.from(str));
          }
        }
        if (cb) cb(null);
      }, 1);
    }
    publishAsync(topic, payload, opts = {}) {
      return new Promise((resolve, reject) => this.publish(topic, payload, opts, (e) => (e ? reject(e) : resolve())));
    }
    end() { this.connected = false; clients.delete(this); this.emit('close'); }
  }

  return { connect: (url) => new MockClient(url), retained, wireLog };
}

async function run() {
  console.log('1. Identity & recovery key');
  const alice = await createIdentity('Алиса Тест');
  const bob = await createIdentity('Боб');
  assert.equal(alice.code.length, 8);
  assert.match(formatCode(alice.code), /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.equal(normalizeCode(`Привет! Мой код: ${formatCode(alice.code)}`), alice.code);
  const backup = exportRecoveryKey(alice);
  const restored = await importRecoveryKey(backup);
  assert.equal(restored.code, alice.code);

  console.log('2. Profile anti-spoofing');
  assert.ok(await verifyProfile(buildProfile(alice), alice.code));
  const forged = { ...buildProfile(bob), code: alice.code, name: 'Fake Alice' };
  assert.equal(await verifyProfile(forged, alice.code), null);

  console.log('3. Chat, files & call signaling over mock brokers');
  const mqttLib = createMockMqtt();
  const storeA = createStore();
  const storeB = createStore();
  storeA.setAccount(alice);
  storeB.setAccount(bob);

  const eventsA = [];
  const eventsB = [];
  const engA = createChatEngine({ store: storeA, mqttLib, brokers: ['wss://mock/mqtt'], onEvent: (t, d) => eventsA.push([t, d]) });
  const engB = createChatEngine({ store: storeB, mqttLib, brokers: ['wss://mock/mqtt'], onEvent: (t, d) => eventsB.push([t, d]) });
  await engA.register(alice);
  await engB.register(bob);
  await sleep(30);

  await engB.addContact(await engB.lookupCode(formatCode(alice.code)));
  await sleep(60);
  assert.ok(storeA.contacts[bob.code]);

  // Text message
  await engB.sendMessage(alice.code, 'Привет, Алиса! Как дела?');
  await sleep(40);
  assert.equal(storeA.getMessages(bob.code)[0].text, 'Привет, Алиса! Как дела?');

  // File transfer: 100 KB -> 4 chunks
  console.log('4. Encrypted chunked file transfer (100 KiB)');
  const fileBytes = randomBytes(100 * 1024);
  const expectedHash = bytesToHex(await sha256(fileBytes));
  let uploadProgress = 0;
  const { message: fileMsg, att } = await engB.sendAttachment(
    alice.code,
    fileBytes,
    { kind: 'file', name: 'архив_тест.zip', mime: 'application/zip' },
    { caption: 'Держи файл!', onProgress: (p) => { uploadProgress = p; } },
  );
  assert.equal(uploadProgress, 1);
  assert.equal(att.chunks, 4);
  await sleep(60);
  const fileMsgAtA = storeA.getMessages(bob.code).find((m) => m.id === fileMsg.id);
  assert.ok(fileMsgAtA?.att, 'Attachment metadata delivered');
  assert.equal(fileMsgAtA.att.name, 'архив_тест.zip');
  assert.equal(fileMsgAtA.text, 'Держи файл!');

  let downloadProgress = 0;
  const downloaded = await engA.downloadFile(bob.code, fileMsgAtA.att, { onProgress: (p) => { downloadProgress = p; } });
  assert.equal(downloadProgress, 1);
  assert.equal(bytesToHex(await sha256(downloaded)), expectedHash);
  assert.deepEqual(Buffer.from(downloaded), Buffer.from(fileBytes));

  // Publish one real 1-chunk file and verify corrupted hash is caught immediately
  const small = await engB.sendAttachment(alice.code, randomBytes(200), { kind: 'file', name: 'x.bin', mime: 'application/octet-stream' });
  await assert.rejects(
    engA.downloadFile(bob.code, { ...small.att, hash: '0'.repeat(64) }),
    /контрольной суммы/,
    'Corrupted checksum must be rejected',
  );

  // Voice attachment metadata
  console.log('5. Voice message metadata');
  const voiceBytes = randomBytes(18_000);
  const { message: voiceMsg } = await engB.sendAttachment(
    alice.code,
    voiceBytes,
    { kind: 'voice', name: 'Голосовое.webm', mime: 'audio/webm;codecs=opus', dur: 6.2 },
  );
  await sleep(40);
  const voiceAtA = storeA.getMessages(bob.code).find((m) => m.id === voiceMsg.id);
  assert.equal(voiceAtA.att.kind, 'voice');
  assert.equal(voiceAtA.att.dur, 6.2);
  const voiceDl = await engA.downloadFile(bob.code, voiceAtA.att);
  assert.equal(voiceDl.length, voiceBytes.length);

  // Call signaling + call log deduplication
  console.log('6. Call signaling & call history');
  await engB.sendCallSignal(alice.code, { id: 'call123', op: 'invite', video: true });
  await sleep(30);
  assert.ok(eventsA.some(([t, d]) => t === 'call-signal' && d.signal.id === 'call123' && d.signal.op === 'invite'));
  // Callee rejects -> callee writes 'declined' callLog exactly once on both sides
  await engA.sendMessage(bob.code, '', { callLog: { type: 'video', status: 'declined', dur: 0 } });
  await sleep(40);
  const logsA = storeA.getMessages(bob.code).filter((m) => m.callLog);
  const logsB = storeB.getMessages(alice.code).filter((m) => m.callLog);
  assert.equal(logsA.length, 1);
  assert.equal(logsB.length, 1);
  assert.equal(logsB[0].callLog.status, 'declined');

  // Ensure no plaintext file or message content ever touches broker
  for (const entry of mqttLib.wireLog) {
    assert.ok(!entry.payload.includes('Привет'), 'No plaintext chat on wire');
    assert.ok(!entry.payload.includes('архив_тест'), 'No plaintext filename on wire');
  }

  // Offline sync log flush & restored device chunk retrieval
  console.log('7. Offline sync of history & retained file chunks on restored device');
  await sleep(1700);
  const storeA2 = createStore();
  storeA2.setAccount(restored);
  const engA2 = createChatEngine({ store: storeA2, mqttLib, brokers: ['wss://mock/mqtt'] });
  await engA2.start(restored);
  await sleep(200);
  const restoredFileMsg = storeA2.getMessages(bob.code).find((m) => m.id === fileMsg.id);
  assert.ok(restoredFileMsg?.att, 'Attachment metadata synced offline');
  const restoredBytes = await engA2.downloadFile(bob.code, restoredFileMsg.att);
  assert.equal(bytesToHex(await sha256(restoredBytes)), expectedHash, 'File chunks downloadable offline from retained topics');

  // Clear remote files on chat delete
  await engB.clearRemoteFiles(alice.code);
  await sleep(80);
  const remainingFileTopics = [...mqttLib.retained.keys()].filter((k) => k.includes('/file/'));
  assert.equal(remainingFileTopics.length, 0, 'clearRemoteFiles deletes retained chunks from broker');

  engA.stop();
  engB.stop();
  engA2.stop();

  console.log('8. Native file-save bridge contract (Windows WebView2 & Android)');
  const savedData = randomBytes(900 * 1024); // 3 chunks of 384 KiB
  {
    const written = [];
    let currentReq = null;
    globalThis.window = {
      chrome: {
        webview: {
          postMessage(msg) {
            if (msg.type === 'saveFileBegin') {
              if (currentReq) { handleNativeFileMessage({ type: 'saveFileReady', reqId: msg.reqId, ok: false }); return; }
              currentReq = msg.reqId;
              setTimeout(() => handleNativeFileMessage({ type: 'saveFileReady', reqId: msg.reqId, ok: true }), 1);
            } else if (msg.type === 'saveFileChunk') {
              assert.equal(msg.reqId, currentReq);
              written.push(Buffer.from(msg.d, 'base64'));
            } else if (msg.type === 'saveFileEnd') {
              currentReq = null;
              setTimeout(() => handleNativeFileMessage({ type: 'fileSaved', reqId: msg.reqId, ok: true }), 1);
            }
          },
        },
      },
    };
    const ok = await saveBlobToDevice(savedData, 'video.mp4', 'video/mp4');
    assert.equal(ok, true);
    assert.deepEqual(Buffer.concat(written), Buffer.from(savedData), 'Windows chunked base64 stream reassembles exactly');
    // Cancelled dialog resolves false
    globalThis.window.chrome.webview.postMessage = (msg) => {
      if (msg.type === 'saveFileBegin') handleNativeFileMessage({ type: 'saveFileReady', reqId: msg.reqId, ok: false });
    };
    assert.equal(await saveBlobToDevice(savedData, 'x.bin'), false);
  }
  {
    const written = [];
    const streams = new Map();
    globalThis.window = {
      LiteChatAndroid: {
        beginSaveFile(reqId) { setTimeout(() => globalThis.window.__litechatOnSaveReady(reqId, true), 1); },
        writeFileChunk(reqId, b64) { const arr = streams.get(reqId) || []; arr.push(Buffer.from(b64, 'base64')); streams.set(reqId, arr); return true; },
        finishSaveFile(reqId) { written.push(...(streams.get(reqId) || [])); return true; },
        cancelSaveFile() {},
      },
      __litechatOnSaveReady: onNativeSaveReady,
    };
    const ok = await saveBlobToDevice(savedData, 'архив.zip', 'application/zip');
    assert.equal(ok, true);
    assert.deepEqual(Buffer.concat(written), Buffer.from(savedData), 'Android chunked stream reassembles exactly');
  }
  delete globalThis.window;
  console.log('✅ All unit tests passed (chat + files + voice + call signaling + offline sync + native save bridges)!');
  process.exit(0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
