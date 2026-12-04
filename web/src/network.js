import {
  BROKERS,
  PROTOCOL_NS,
  buildProfile,
  bytesToHex,
  decryptInvite,
  decryptWithKey,
  derivePair,
  encryptInvite,
  encryptWithKey,
  normalizeCode,
  randomBytes,
  verifyProfile,
} from './core.js';

const PRESENCE_TTL = 95_000;
const HEARTBEAT_MS = 40_000;
const INVITE_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Multi-broker MQTT chat engine.
 * Connects to public cloud MQTT brokers over WSS and mirrors retained profiles,
 * invites, encrypted history logs and DMs across all connected brokers, so two
 * friends still reach each other even if one broker is blocked or down for one of them.
 */
export function createChatEngine({ store, mqttLib, brokers = BROKERS, onEvent = () => {} }) {
  if (!mqttLib) throw new Error('mqtt library is required');

  let identity = null;
  let destroyed = false;
  const nodes = []; // { url, client, connected, everConnected, failCount }
  const pairsByCode = new Map(); // friendCode -> Promise<pair>
  const pairsByDmTopic = new Map();
  const pairsByLogTopic = new Map();
  const subscribed = new Set(); // `${nodeIndex}|${topic}`
  const inviteSentAt = new Map(); // friendCode -> ts
  const lookupWaiters = new Map(); // code -> Set<fn>
  const syncTimers = new Map(); // friendCode -> timeout
  const lastLogSig = new Map(); // friendCode -> last published signature
  const typingSentAt = new Map();
  let heartbeatTimer = null;

  const emit = (type, data) => {
    try { onEvent(type, data); } catch (e) { console.error(e); }
  };

  function getStatus() {
    const connected = nodes.filter((n) => n.connected).length;
    if (!identity) return { state: 'idle', connected: 0, total: nodes.length };
    if (connected > 0) return { state: 'online', connected, total: nodes.length };
    return { state: 'connecting', connected: 0, total: nodes.length };
  }

  function publish(topic, payload, opts = {}) {
    const str = typeof payload === 'string' ? payload : JSON.stringify(payload);
    let sent = 0;
    for (const node of nodes) {
      if (!node.connected) continue;
      if (opts.primaryOnly && sent > 0) break;
      try {
        node.client.publish(topic, str, { qos: opts.qos ?? 1, retain: !!opts.retain });
        sent++;
      } catch (e) {
        console.warn('publish failed', node.url, e);
      }
    }
    return sent > 0;
  }

  function subscribe(topic, qos = 1) {
    for (let i = 0; i < nodes.length; i++) {
      const key = `${i}|${topic}`;
      if (subscribed.has(key)) continue;
      const node = nodes[i];
      if (!node.connected) continue;
      subscribed.add(key);
      node.client.subscribe(topic, { qos }, (err) => {
        if (err) subscribed.delete(key);
      });
    }
  }

  function publishPresence(on = true) {
    if (!identity) return;
    publish(`${PROTOCOL_NS}/presence/${identity.code}`, { ts: Date.now(), on }, { retain: true, qos: 1 });
  }

  function publishMyProfile() {
    if (!identity) return;
    publish(`${PROTOCOL_NS}/profile/${identity.code}`, buildProfile(identity), { retain: true, qos: 1 });
  }

  function getPair(friendCode) {
    const code = normalizeCode(friendCode);
    if (!identity || !code) return null;
    if (pairsByCode.has(code)) return pairsByCode.get(code);
    const contact = store.contacts[code];
    if (!contact?.pub) return null;
    const p = derivePair(identity, code, contact.pub).then((pair) => {
      pairsByDmTopic.set(pair.topics.dm, { code, pair });
      pairsByLogTopic.set(pair.topics.log, { code, pair });
      return pair;
    });
    pairsByCode.set(code, p);
    return p;
  }

  async function watchContact(friendCode) {
    const code = normalizeCode(friendCode);
    if (!code || code === identity?.code) return;
    subscribe(`${PROTOCOL_NS}/profile/${code}`, 1);
    subscribe(`${PROTOCOL_NS}/presence/${code}`, 1);
    const pairP = getPair(code);
    if (!pairP) return;
    const pair = await pairP;
    subscribe(pair.topics.dm, 1);
    subscribe(pair.topics.log, 1);
  }

  async function sendInvite(friendCode, force = false) {
    if (!identity) return;
    const code = normalizeCode(friendCode);
    const contact = store.contacts[code];
    if (!contact?.pub) return;
    const now = Date.now();
    if (!force && now - (inviteSentAt.get(code) || 0) < INVITE_TTL_MS) return;
    inviteSentAt.set(code, now);
    const [pair, wire] = await Promise.all([
      getPair(code),
      encryptInvite(identity, code, contact.pub),
    ]);
    publish(pair.topics.inboxForFriend, wire, { retain: true, qos: 1 });
  }

  function scheduleSyncLog(friendCode, delay = 1500) {
    if (!identity) return;
    const code = normalizeCode(friendCode);
    if (syncTimers.has(code)) return;
    syncTimers.set(code, setTimeout(() => {
      syncTimers.delete(code);
      flushSyncLog(code);
    }, delay));
  }

  function logSignature(friendCode, log) {
    const ids = log.msgs.map((m) => m.id).join(',');
    const reads = Object.entries(log.read || {}).sort().map(([k, v]) => `${k}:${v}`).join(',');
    const lastTs = log.msgs.length ? log.msgs[log.msgs.length - 1].ts : 0;
    return `${ids}|${reads}|${lastTs}`;
  }

  async function flushSyncLog(friendCode) {
    if (!identity) return;
    const code = normalizeCode(friendCode);
    const pairP = getPair(code);
    if (!pairP) return;
    const pair = await pairP;
    const log = store.buildSyncLog(identity.code, code);
    if (!log.msgs.length && !Object.keys(log.read || {}).length) return;
    const sig = logSignature(code, log);
    if (lastLogSig.get(code) === sig) return;
    const wire = await encryptWithKey(pair.aesKey, log);
    if (publish(pair.topics.log, wire, { retain: true, qos: 1 })) {
      lastLogSig.set(code, sig);
    }
  }

  async function onContactAdded(friendCode, { invite = true } = {}) {
    const code = normalizeCode(friendCode);
    await watchContact(code);
    if (invite) await sendInvite(code, true);
    scheduleSyncLog(code, 800);
  }

  async function handleProfile(codeRaw, rawPayload) {
    let parsed;
    try { parsed = JSON.parse(rawPayload); } catch { return; }
    const verified = await verifyProfile(parsed, codeRaw);
    if (!verified) return;
    const existed = !!store.contacts[verified.code];
    const prevPub = store.contacts[verified.code]?.pub;
    if (existed) {
      store.upsertContact(verified);
      if (prevPub && prevPub !== verified.pub) {
        pairsByCode.delete(verified.code);
        await watchContact(verified.code);
      }
    }
    const waiters = lookupWaiters.get(verified.code);
    if (waiters) {
      lookupWaiters.delete(verified.code);
      for (const resolve of waiters) resolve(verified);
    }
    emit('profile', { ...verified, known: existed });
  }

  function handlePresence(code, rawPayload) {
    let p;
    try { p = JSON.parse(rawPayload); } catch { return; }
    const ts = Number(p.ts) || 0;
    const prev = store.contacts[code]?.lastSeenTs || 0;
    if (ts > prev) store.upsertContact({ code, pub: store.contacts[code]?.pub, lastSeenTs: ts });
    emit('presence', { code, ts, on: !!p.on && Date.now() - ts < PRESENCE_TTL });
  }

  async function handleInbox(rawPayload) {
    if (!identity) return;
    const invite = await decryptInvite(identity, rawPayload);
    if (!invite) return;
    store.upsertContact({ code: invite.from, name: invite.name, pub: invite.pub, lastSeenTs: invite.ts });
    await watchContact(invite.from);
    // Send our card back once so the sender also has our latest name.
    await sendInvite(invite.from, false);
    scheduleSyncLog(invite.from, 2000);
    emit('new-contact', { code: invite.from, name: invite.name });
  }

  async function handleDm(entry, rawPayload) {
    if (!identity) return;
    const { code, pair } = entry;
    const data = await decryptWithKey(pair.aesKey, rawPayload);
    if (!data || typeof data !== 'object') return;
    const friendCode = code;
    if (data.k === 'm') {
      if (data.from !== identity.code && data.from !== friendCode) return;
      if (typeof data.text !== 'string' || !data.text.trim()) return;
      if (data.name && data.from === friendCode) {
        store.upsertContact({ code: friendCode, pub: store.contacts[friendCode]?.pub, name: data.name, lastSeenTs: data.ts });
      }
      const added = store.addMessage(friendCode, {
        id: data.id,
        from: data.from,
        ts: data.ts,
        text: data.text,
      });
      if (added) {
        if (data.from === friendCode) {
          sendInvite(friendCode, false);
          emit('incoming', { friendCode, message: data });
        }
        scheduleSyncLog(friendCode, 1500);
      }
    } else if (data.k === 'r') {
      if (data.from !== friendCode && data.from !== identity.code) return;
      store.mergeReadMarkers(friendCode, { [data.from]: Number(data.upTo) || 0 });
    } else if (data.k === 't') {
      if (data.from !== friendCode) return;
      emit('typing', { friendCode, ts: Number(data.ts) || Date.now() });
    }
  }

  async function handleLog(entry, rawPayload) {
    if (!identity) return;
    const { code: friendCode, pair } = entry;
    const log = await decryptWithKey(pair.aesKey, rawPayload);
    if (!log || log.v !== 1 || !Array.isArray(log.msgs)) return;
    const valid = log.msgs.filter(
      (m) => m && typeof m.id === 'string' && typeof m.text === 'string' &&
        (m.from === identity.code || m.from === friendCode),
    );
    const added = store.mergeMessages(friendCode, valid);
    const readsChanged = store.mergeReadMarkers(friendCode, log.read);
    const incomingIds = new Set(valid.map((m) => m.id));
    const ourLog = store.buildSyncLog(identity.code, friendCode);
    const missingFromRemote = ourLog.msgs.some((m) => !incomingIds.has(m.id));
    const myRead = ourLog.read[identity.code] || 0;
    const remoteMyRead = (log.read && log.read[identity.code]) || 0;
    if (added > 0) {
      for (const m of valid) {
        if (m.from === friendCode) {
          const ts = Number(m.ts) || 0;
          if (ts > (store.contacts[friendCode]?.lastSeenTs || 0)) {
            store.upsertContact({ code: friendCode, pub: store.contacts[friendCode]?.pub, lastSeenTs: ts });
          }
        }
      }
      emit('history', { friendCode, added });
    }
    if (missingFromRemote || myRead > remoteMyRead || readsChanged) {
      // Clear cached signature so merged log propagates and converges.
      lastLogSig.delete(friendCode);
      scheduleSyncLog(friendCode, 2000);
    }
  }

  function onMqttMessage(topic, payload) {
    const raw = payload.toString('utf8');
    if (!raw || !identity) return; // cleared retained message
    const parts = topic.split('/');
    if (parts[0] !== PROTOCOL_NS) return;
    const kind = parts[1];
    if (kind === 'whois' && parts[2] === identity.code) {
      publishMyProfile();
      publishPresence(true);
      return;
    }
    if (kind === 'inbox' && parts[2] === identity.code) {
      handleInbox(raw);
      return;
    }
    if (kind === 'profile' && parts.length === 3) {
      handleProfile(parts[2], raw);
      return;
    }
    if (kind === 'presence' && parts.length === 3) {
      if (parts[2] !== identity.code) handlePresence(parts[2], raw);
      return;
    }
    if (kind === 'dm') {
      const entry = pairsByDmTopic.get(topic);
      if (entry) handleDm(entry, raw);
      return;
    }
    if (kind === 'log') {
      const entry = pairsByLogTopic.get(topic);
      if (entry) handleLog(entry, raw);
    }
  }

  function onNodeOnline(index) {
    if (!identity) return;
    const i = index;
    subscribed.forEach((key) => { if (key.startsWith(`${i}|`)) subscribed.delete(key); });
    subscribe(`${PROTOCOL_NS}/whois/${identity.code}`, 1);
    subscribe(`${PROTOCOL_NS}/inbox/${identity.code}/+`, 1);
    subscribe(`${PROTOCOL_NS}/presence/${identity.code}`, 1);
    publishMyProfile();
    publishPresence(true);
    for (const code of Object.keys(store.contacts)) {
      watchContact(code).then(() => {
        sendInvite(code, false);
        lastLogSig.delete(code);
        scheduleSyncLog(code, 2500 + Math.floor(Math.random() * 2000));
      });
    }
  }

  function startBroker(url, index) {
    const willPayload = identity ? JSON.stringify({ ts: Date.now(), on: false }) : '{}';
    const node = {
      url,
      client: null,
      connected: false,
      everConnected: false,
      index,
    };
    nodes[index] = node;
    const client = mqttLib.connect(url, {
      clientId: `lc_${bytesToHex(randomBytes(8))}`,
      keepalive: 30,
      connectTimeout: 8000,
      reconnectPeriod: 4000,
      clean: true,
      resubscribe: false, // we manage subscriptions explicitly across brokers
      will: identity ? {
        topic: `${PROTOCOL_NS}/presence/${identity.code}`,
        payload: willPayload,
        qos: 1,
        retain: true,
      } : undefined,
    });
    node.client = client;
    client.on('connect', () => {
      node.connected = true;
      node.everConnected = true;
      onNodeOnline(index);
      emit('status', getStatus());
    });
    client.on('message', onMqttMessage);
    client.on('close', () => {
      if (node.connected) {
        node.connected = false;
        for (const key of [...subscribed]) if (key.startsWith(`${index}|`)) subscribed.delete(key);
        emit('status', getStatus());
      }
    });
    client.on('offline', () => {
      if (node.connected) {
        node.connected = false;
        emit('status', getStatus());
      }
    });
    client.on('error', (err) => {
      console.warn(`[LiteChat] broker ${url}:`, err?.message || err);
    });
  }

  return {
    get status() { return getStatus(); },
    get brokers() { return nodes.map((n) => ({ url: n.url, connected: n.connected })); },

    async start(account) {
      identity = account;
      destroyed = false;
      store.onChange((type, payload) => {
        if (type === 'contacts' && payload) watchContact(payload.code);
      });
      brokers.forEach((url, i) => startBroker(url, i));
      heartbeatTimer = setInterval(() => {
        if (!destroyed && getStatus().connected > 0) publishPresence(true);
      }, HEARTBEAT_MS);
      emit('status', getStatus());
    },

    async register(account) {
      identity = account;
      await this.start(account);
      // Wait briefly until at least one broker is connected so profile is retained immediately.
      await new Promise((resolve) => {
        if (getStatus().connected > 0) return resolve();
        const t = setTimeout(resolve, 6000);
        const check = setInterval(() => {
          if (getStatus().connected > 0) {
            clearTimeout(t);
            clearInterval(check);
            resolve();
          }
        }, 150);
      });
      publishMyProfile();
      publishPresence(true);
    },

    async updateName(name) {
      if (!identity) return;
      identity = { ...identity, name };
      store.setAccount(identity);
      publishMyProfile();
      for (const code of Object.keys(store.contacts)) sendInvite(code, true);
    },

    /**
     * Look up a friend code: waits for retained profile AND sends a live whois ping
     * in case the friend is online right now (even if retained profile expired).
     */
    async lookupCode(input, timeoutMs = 7000) {
      const code = normalizeCode(input);
      if (code.length !== 8) throw new Error('Код должен состоять из 8 символов (например A3F9-K2M7)');
      if (identity && code === identity.code) throw new Error('Это ваш собственный код');
      subscribe(`${PROTOCOL_NS}/profile/${code}`, 1);
      let waiterFn;
      const promise = new Promise((resolve) => {
        waiterFn = resolve;
        if (!lookupWaiters.has(code)) lookupWaiters.set(code, new Set());
        lookupWaiters.get(code).add(resolve);
      });
      const ping = () => publish(`${PROTOCOL_NS}/whois/${code}`, JSON.stringify({ t: Date.now() }), { qos: 1 });
      // Give subscriptions a moment to take effect before pinging.
      setTimeout(ping, 350);
      const pinger = setInterval(ping, 1800);
      ping();
      const timer = new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs));
      const result = await Promise.race([promise, timer]);
      clearInterval(pinger);
      if (!result) {
        const set = lookupWaiters.get(code);
        if (set) {
          set.delete(waiterFn);
          if (set.size === 0) lookupWaiters.delete(code);
        }
      }
      return result;
    },

    async addContact(profile) {
      const verified = await verifyProfile(profile, profile.code);
      if (!verified) throw new Error('Недействительный профиль пользователя');
      store.upsertContact(verified);
      await onContactAdded(verified.code, { invite: true });
      return verified;
    },

    async sendMessage(friendCode, text) {
      if (!identity) throw new Error('Нет аккаунта');
      const body = String(text || '').replace(/\r\n/g, '\n').trim();
      if (!body) return null;
      if (body.length > 4000) throw new Error('Сообщение слишком длинное (максимум 4000 символов)');
      const code = normalizeCode(friendCode);
      if (!store.contacts[code]) throw new Error('Сначала добавьте друга');
      const pair = await getPair(code);
      const msg = {
        k: 'm',
        id: bytesToHex(randomBytes(10)),
        from: identity.code,
        ts: Date.now(),
        name: identity.name,
        text: body,
      };
      store.addMessage(code, msg);
      const wire = await encryptWithKey(pair.aesKey, msg);
      const ok = publish(pair.topics.dm, wire, { qos: 1 });
      await sendInvite(code, false);
      scheduleSyncLog(code, 1200);
      return { ...msg, deliveredToServer: ok };
    },

    async sendTyping(friendCode) {
      if (!identity) return;
      const code = normalizeCode(friendCode);
      const now = Date.now();
      if (now - (typingSentAt.get(code) || 0) < 2500) return;
      typingSentAt.set(code, now);
      const pair = await getPair(code);
      if (!pair) return;
      const wire = await encryptWithKey(pair.aesKey, { k: 't', from: identity.code, ts: now });
      publish(pair.topics.dm, wire, { qos: 0, primaryOnly: true });
    },

    async sendReadReceipt(friendCode) {
      if (!identity) return;
      const code = normalizeCode(friendCode);
      const upTo = store.markRead(code);
      if (!upTo) return;
      const pair = await getPair(code);
      if (!pair) return;
      const wire = await encryptWithKey(pair.aesKey, { k: 'r', from: identity.code, upTo });
      publish(pair.topics.dm, wire, { qos: 1 });
      lastLogSig.delete(code);
      scheduleSyncLog(code, 2000);
    },

    heartbeat() {
      publishPresence(true);
    },

    async flushAll() {
      for (const t of syncTimers.values()) clearTimeout(t);
      syncTimers.clear();
      for (const code of Object.keys(store.contacts)) {
        await flushSyncLog(code);
      }
    },

    stop() {
      destroyed = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      publishPresence(false);
      for (const t of syncTimers.values()) clearTimeout(t);
      for (const code of Object.keys(store.contacts)) flushSyncLog(code);
      for (const node of nodes) {
        if (node.client) {
          try { node.client.end(true); } catch { /* noop */ }
        }
      }
      nodes.length = 0;
    },
  };
}
