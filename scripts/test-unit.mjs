import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  createIdentity,
  exportRecoveryKey,
  importRecoveryKey,
  normalizeCode,
  verifyProfile,
  buildProfile,
  formatCode,
} from '../web/src/core.js';
import { createStore } from '../web/src/store.js';
import { createChatEngine } from '../web/src/network.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** In-memory MQTT bus that mimics retained messages, wildcards and subscriptions. */
function createMockMqtt() {
  const clients = new Set();
  const retained = new Map();

  function matches(filter, topic) {
    const f = filter.split('/');
    const t = topic.split('/');
    for (let i = 0; i < f.length; i++) {
      if (f[i] === '#') return true;
      if (f[i] === '+') continue;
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
      setTimeout(() => {
        this.connected = true;
        this.emit('connect');
      }, 5);
    }
    subscribe(topic, opts, cb) {
      this.subs.add(topic);
      for (const [rt, val] of retained) {
        if (matches(topic, rt)) setTimeout(() => this.emit('message', rt, Buffer.from(val)), 2);
      }
      if (cb) cb(null);
    }
    publish(topic, payload, opts = {}) {
      const str = String(payload);
      setTimeout(() => {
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
      }, 2);
    }
    end() {
      this.connected = false;
      clients.delete(this);
      this.emit('close');
    }
  }

  return {
    connect: (url) => new MockClient(url),
    retained,
  };
}

async function run() {
  console.log('1. Identity & recovery key');
  const alice = await createIdentity('Алиса Тест');
  const bob = await createIdentity('Боб');
  assert.equal(alice.code.length, 8);
  assert.match(formatCode(alice.code), /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.equal(normalizeCode(alice.code.toLowerCase()), alice.code);
  assert.equal(normalizeCode(`Привет! Мой код: ${formatCode(alice.code)}`), alice.code);

  const backup = exportRecoveryKey(alice);
  const restored = await importRecoveryKey(backup);
  assert.equal(restored.code, alice.code);
  assert.equal(restored.name, 'Алиса Тест');

  console.log('2. Profile anti-spoofing');
  const aliceProfile = buildProfile(alice);
  assert.ok(await verifyProfile(aliceProfile, alice.code));
  const forged = { ...buildProfile(bob), code: alice.code, name: 'Fake Alice' };
  assert.equal(await verifyProfile(forged, alice.code), null);

  console.log('3. End-to-end chat over mock brokers');
  const mqttLib = createMockMqtt();
  const storeA = createStore();
  const storeB = createStore();
  storeA.setAccount(alice);
  storeB.setAccount(bob);

  const eventsA = [];
  const eventsB = [];
  const engA = createChatEngine({ store: storeA, mqttLib, brokers: ['wss://mock-a/mqtt'], onEvent: (t, d) => eventsA.push([t, d]) });
  const engB = createChatEngine({ store: storeB, mqttLib, brokers: ['wss://mock-a/mqtt'], onEvent: (t, d) => eventsB.push([t, d]) });

  await engA.register(alice);
  await engB.register(bob);
  await sleep(30);

  // Bob looks up Alice by code and adds her
  const found = await engB.lookupCode(formatCode(alice.code));
  assert.ok(found, 'Alice must be found by code');
  assert.equal(found.name, 'Алиса Тест');
  await engB.addContact(found);

  // Alice should automatically discover Bob via encrypted inbox invite
  await sleep(60);
  assert.ok(storeA.contacts[bob.code], 'Alice sees Bob automatically in contacts');

  // Bob sends a message to Alice
  await engB.sendMessage(alice.code, 'Привет, Алиса! Как дела?');
  await sleep(60);
  const msgsAtAlice = storeA.getMessages(bob.code);
  assert.equal(msgsAtAlice.length, 1);
  assert.equal(msgsAtAlice[0].text, 'Привет, Алиса! Как дела?');
  assert.equal(msgsAtAlice[0].from, bob.code);

  // Typing indicator
  let typingSeen = false;
  const engA2Handler = setInterval(() => {
    if (eventsA.some(([t, d]) => t === 'typing' && d.friendCode === bob.code)) typingSeen = true;
  }, 10);
  await engB.sendTyping(alice.code);
  await sleep(30);
  clearInterval(engA2Handler);
  assert.ok(typingSeen, 'Typing indicator delivered');

  // Read receipt from Alice -> Bob
  await engA.sendReadReceipt(bob.code);
  await sleep(50);
  const readsAtBob = storeB.getReadMarkers(alice.code);
  assert.ok(readsAtBob[alice.code] >= msgsAtAlice[0].ts, 'Bob received read receipt');

  // Alice replies
  await engA.sendMessage(bob.code, 'Привет! Всё отлично 🚀');
  await sleep(80);
  assert.equal(storeB.getMessages(alice.code).length, 2);
  assert.equal(storeB.getMessages(alice.code)[1].text, 'Привет! Всё отлично 🚀');

  // Wait for retained sync log flush
  await sleep(1800);

  console.log('4. Offline history sync on a fresh/restored device');
  const storeA2 = createStore();
  storeA2.setAccount(restored);
  const engA2 = createChatEngine({ store: storeA2, mqttLib, brokers: ['wss://mock-a/mqtt'] });
  await engA2.start(restored);
  await sleep(150); // receives Bob's retained invite + retained log
  assert.ok(storeA2.contacts[bob.code], 'Restored device rediscovers Bob via retained invite');
  const restoredMsgs = storeA2.getMessages(bob.code);
  assert.equal(restoredMsgs.length, 2, 'Restored device syncs full history from cloud log');
  assert.equal(restoredMsgs[0].text, 'Привет, Алиса! Как дела?');
  assert.equal(restoredMsgs[1].text, 'Привет! Всё отлично 🚀');

  // Ensure no plaintext leaks onto the wire
  for (const val of mqttLib.retained.values()) {
    assert.ok(!val.includes('Привет'), 'No plaintext message on broker');
    assert.ok(!val.includes('отлично'), 'No plaintext message on broker');
  }

  engA.stop();
  engB.stop();
  engA2.stop();
  console.log('✅ All unit tests passed!');
  process.exit(0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
