/**
 * Live integration test against real public cloud MQTT brokers (runs in CI).
 * Registers two users, looks one up by friend code, exchanges encrypted messages
 * and verifies offline history sync on a restored third client.
 */
import assert from 'node:assert/strict';
import * as mqtt from 'mqtt';
import { BROKERS, bytesToHex, createIdentity, formatCode, randomBytes, sha256 } from '../web/src/core.js';
import { createStore } from '../web/src/store.js';
import { createChatEngine } from '../web/src/network.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 20_000, step = 250) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await sleep(step);
  }
  throw new Error('Timed out waiting for condition');
}

async function run() {
  const probeBroker = process.env.TEST_BROKER;
  const brokers = probeBroker ? [probeBroker] : BROKERS;
  console.log('Testing live brokers:', brokers.join(', '));

  const alice = await createIdentity('Алиса CI');
  const bob = await createIdentity('Боб CI');
  const storeA = createStore();
  const storeB = createStore();
  storeA.setAccount(alice);
  storeB.setAccount(bob);

  const callSignalsA = [];
  const engA = createChatEngine({
    store: storeA, mqttLib: mqtt, brokers,
    onEvent: (t, d) => { if (t === 'call-signal') callSignalsA.push(d.signal); },
  });
  const engB = createChatEngine({ store: storeB, mqttLib: mqtt, brokers });

  try {
    await engA.register(alice);
    await engB.register(bob);
    await waitFor(() => engA.status.connected > 0 && engB.status.connected > 0, 25_000);
    console.log('Connected. Alice:', formatCode(alice.code), 'Bob:', formatCode(bob.code));

    // Allow retained profile + subscriptions to settle.
    await sleep(1200);
    const found = await engB.lookupCode(formatCode(alice.code), 15_000);
    assert.ok(found, 'Alice profile must be discoverable by friend code on live broker');
    assert.equal(found.name, 'Алиса CI');
    await engB.addContact(found);

    await waitFor(() => storeA.contacts[bob.code], 15_000);
    console.log('Encrypted inbox invite delivered: Alice sees Bob automatically.');

    const secretText = `Привет с живого сервера! ${Date.now()}`;
    await engB.sendMessage(alice.code, secretText);
    await waitFor(() => storeA.getMessages(bob.code).some((m) => m.text === secretText), 15_000);
    console.log('Live encrypted DM delivered.');

    await engA.sendReadReceipt(bob.code);
    await waitFor(() => (storeB.getReadMarkers(alice.code)[alice.code] || 0) > 0, 15_000);
    console.log('Read receipt delivered.');

    await engA.sendMessage(bob.code, 'Ответ Алисы ✅');
    await waitFor(() => storeB.getMessages(alice.code).some((m) => m.text === 'Ответ Алисы ✅'), 15_000);

    // 1) Live encrypted chunked file transfer (40 KiB -> 2 retained chunks)
    const payload = randomBytes(40 * 1024);
    const expectedHash = bytesToHex(await sha256(payload));
    const { message: sentFile } = await engB.sendAttachment(
      alice.code,
      payload,
      { kind: 'file', name: 'e2e-live.bin', mime: 'application/octet-stream' },
      { caption: 'Файл через облако' },
    );
    await waitFor(() => storeA.getMessages(bob.code).some((m) => m.id === sentFile.id), 20_000);
    const gotFileMsg = storeA.getMessages(bob.code).find((m) => m.id === sentFile.id);
    assert.equal(gotFileMsg.att.name, 'e2e-live.bin');
    const downloaded = await engA.downloadFile(bob.code, gotFileMsg.att, { timeoutMs: 30_000 });
    assert.equal(bytesToHex(await sha256(downloaded)), expectedHash, 'Live file SHA-256 must match');
    console.log('Live encrypted file upload + download verified (SHA-256 OK).');

    // 2) Live WebRTC call signaling over encrypted DM channel
    const callId = `e2e_${Date.now()}`;
    await engB.sendCallSignal(alice.code, { id: callId, op: 'invite', video: true });
    await waitFor(() => callSignalsA.some((s) => s.id === callId && s.op === 'invite' && s.video === true), 15_000);
    await engA.sendCallSignal(bob.code, { id: callId, op: 'reject', reason: 'declined' });
    await engB.sendMessage(alice.code, '', { callLog: { type: 'video', status: 'cancelled', dur: 0 } });
    await waitFor(
      () => storeA.getMessages(bob.code).some((m) => m.callLog?.status === 'cancelled'),
      15_000,
    );
    console.log('Live WebRTC call signaling (invite/reject) + call history entry delivered.');

    // Wait for retained log to flush before testing offline restore.
    await sleep(4000);
    const restoredStore = createStore();
    restoredStore.setAccount(alice);
    const engRestored = createChatEngine({ store: restoredStore, mqttLib: mqtt, brokers });
    try {
      await engRestored.start(alice);
      await waitFor(
        () => restoredStore.getMessages(bob.code).some((m) => m.text === secretText),
        20_000,
      );
      console.log('Offline history synced from retained cloud log to restored device.');
      const restoredFileMsg = restoredStore.getMessages(bob.code).find((m) => m.id === sentFile.id);
      assert.ok(restoredFileMsg?.att, 'Restored device received file metadata offline');
      const restoredBytes = await engRestored.downloadFile(bob.code, restoredFileMsg.att, { timeoutMs: 30_000 });
      assert.equal(bytesToHex(await sha256(restoredBytes)), expectedHash, 'Restored device file download OK');
      console.log('Restored device downloaded & verified file chunks from cloud.');
    } finally {
      engRestored.stop();
    }
    // Clean up retained test file chunks so we don't leave blobs on public brokers
    await engB.clearRemoteFiles(alice.code);
    console.log('✅ Live E2E test passed (chat + files + offline restore + call log)!');
  } finally {
    engA.stop();
    engB.stop();
  }
  setTimeout(() => process.exit(0), 300);
}

run().catch((err) => {
  console.error('❌ Live E2E failed:', err);
  process.exit(1);
});
