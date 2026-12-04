/**
 * Live integration test against real public cloud MQTT brokers (runs in CI).
 * Registers two users, looks one up by friend code, exchanges encrypted messages
 * and verifies offline history sync on a restored third client.
 */
import assert from 'node:assert/strict';
import * as mqtt from 'mqtt';
import { BROKERS, createIdentity, formatCode } from '../web/src/core.js';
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

  const engA = createChatEngine({ store: storeA, mqttLib: mqtt, brokers });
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
    } finally {
      engRestored.stop();
    }
    console.log('✅ Live E2E test passed!');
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
