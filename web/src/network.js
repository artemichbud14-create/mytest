import {
  BROKERS,
  CHUNK_SIZE,
  MAX_FILE_SIZE,
  PROTOCOL_NS,
  b64UrlToBytes,
  buildProfile,
  bytesToB64Url,
  bytesToHex,
  cleanAttachment,
  cleanCallLog,
  concatBytes,
  decryptInvite,
  decryptWithKey,
  derivePair,
  encryptInvite,
  encryptWithKey,
  normalizeCode,
  randomBytes,
  sha256,
  verifyProfile,
} from './core.js';
import { getBlob } from './idb.js';
import { ADMIN_TOPIC, decodeToken } from './premium.js';

const PRESENCE_TTL = 95_000;
const HEARTBEAT_MS = 40_000;
const INVITE_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Multi-broker MQTT chat engine: profiles, presence, encrypted DMs, synced history,
 * chunked encrypted file transfer and WebRTC call signaling.
 */
export function createChatEngine({ store, mqttLib, brokers = BROKERS, onEvent = () => {}, entitlements = null, getMyProfileExtras = () => ({}), getLimits = null }) {
  if (!mqttLib) throw new Error('mqtt library is required');

  let identity = null;
  let destroyed = false;
  const nodes = []; // { url, client, connected, everConnected, index }
  const pairsByCode = new Map(); // friendCode -> Promise<pair>
  const pairsByDmTopic = new Map();
  const pairsByLogTopic = new Map();
  const pairsByTopicHash = new Map(); // topicHash -> { code, pair }
  const subscribed = new Set(); // `${nodeIndex}|${topic}`
  const inviteSentAt = new Map(); // friendCode -> ts
  const lookupWaiters = new Map(); // code -> Set<fn>
  const syncTimers = new Map(); // friendCode -> timeout
  const lastLogSig = new Map(); // friendCode -> signature
  const typingSentAt = new Map();
  const fileWatchers = new Map(); // `${friendCode}:${fileId}` -> { prefix, chunks, onChunk, count, total }
  const callSignalChains = new Map(); // friendCode -> Promise (strict signaling order)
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

  /** Publish with QoS 1 acknowledgement & backpressure (used for file chunks). */
  async function publishReliable(topic, payload, { retain = true, qos = 1, timeoutMs = 12_000 } = {}) {
    const str = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const active = nodes.filter((n) => n.connected);
    if (!active.length) return false;
    const results = await Promise.allSettled(active.map((node) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('publish timeout')), timeoutMs);
      const done = (err) => { clearTimeout(t); err ? reject(err) : resolve(); };
      try {
        if (typeof node.client.publishAsync === 'function') {
          node.client.publishAsync(topic, str, { qos, retain }).then(() => done(), done);
        } else {
          node.client.publish(topic, str, { qos, retain }, done);
        }
      } catch (e) { done(e); }
    })));
    return results.some((r) => r.status === 'fulfilled');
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

  function unsubscribe(topic) {
    for (let i = 0; i < nodes.length; i++) {
      const key = `${i}|${topic}`;
      if (!subscribed.has(key)) continue;
      subscribed.delete(key);
      const node = nodes[i];
      if (node.connected) {
        try { node.client.unsubscribe(topic); } catch { /* noop */ }
      }
    }
  }

  function publishPresence(on = true) {
    if (!identity) return;
    publish(`${PROTOCOL_NS}/presence/${identity.code}`, { ts: Date.now(), on }, { retain: true, qos: 1 });
  }

  function publishMyProfile() {
    if (!identity) return;
    publish(`${PROTOCOL_NS}/profile/${identity.code}`, buildProfile(identity, getMyProfileExtras()), { retain: true, qos: 1 });
  }

  function getPair(friendCode) {
    const code = normalizeCode(friendCode);
    if (!identity || !code) return null;
    if (pairsByCode.has(code)) return pairsByCode.get(code);
    const contact = store.contacts[code];
    if (!contact?.pub) return null;
    const p = derivePair(identity, code, contact.pub).then((pair) => {
      const entry = { code, pair };
      pairsByDmTopic.set(pair.topics.dm, entry);
      pairsByLogTopic.set(pair.topics.log, entry);
      pairsByTopicHash.set(pair.topicHash, entry);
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
    if (entitlements) await entitlements.primeProfileBadges(verified);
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
    await sendInvite(invite.from, false);
    scheduleSyncLog(invite.from, 2000);
    emit('new-contact', { code: invite.from, name: invite.name });
  }

  async function handleDm(entry, rawPayload) {
    if (!identity) return;
    const { code: friendCode, pair } = entry;
    const data = await decryptWithKey(pair.aesKey, rawPayload);
    if (!data || typeof data !== 'object') return;
    if (data.k === 'm') {
      if (data.from !== identity.code && data.from !== friendCode) return;
      if (typeof data.text !== 'string') return;
      if (!data.text.trim() && !data.att && !data.callLog) return;
      if (data.name && data.from === friendCode) {
        store.upsertContact({ code: friendCode, pub: store.contacts[friendCode]?.pub, name: data.name, lastSeenTs: data.ts });
      }
      const added = store.addMessage(friendCode, {
        id: data.id,
        from: data.from,
        ts: data.ts,
        text: data.text,
        att: cleanAttachment(data.att),
        callLog: cleanCallLog(data.callLog),
      });
      if (added) {
        if (data.from === friendCode) {
          sendInvite(friendCode, false);
          emit('incoming', { friendCode, message: store.getMessages(friendCode).find((m) => m.id === data.id) || data });
        }
        scheduleSyncLog(friendCode, 1500);
      }
    } else if (data.k === 'r') {
      if (data.from !== friendCode && data.from !== identity.code) return;
      store.mergeReadMarkers(friendCode, { [data.from]: Number(data.upTo) || 0 });
    } else if (data.k === 't') {
      if (data.from !== friendCode) return;
      emit('typing', { friendCode, ts: Number(data.ts) || Date.now() });
    } else if (data.k === 'call') {
      if (data.from !== friendCode || typeof data.id !== 'string' || data.id.length > 40) return;
      emit('call-signal', { friendCode, signal: data });
    } else if (data.k === 'freq') {
      if (data.from !== friendCode || typeof data.fileId !== 'string') return;
      retransmitRequestedFile(friendCode, data.fileId);
    } else if (data.k === 'admin-grant') {
      if (data.from !== friendCode || data.to !== identity.code || typeof data.invite !== 'string') return;
      try {
        // Only accept if the cert targets me and was issued by ROOT or by this sender's admin chain.
        const raw = data.invite;
        const idx = raw.indexOf('LCK2-');
        if (idx < 0) return;
        const parsed = JSON.parse(new TextDecoder().decode(b64UrlToBytes(raw.slice(idx + 5).replace(/[^A-Za-z0-9_-]/g, ''))));
        const certPayload = decodeToken(parsed.cert, 'LCA1').payload;
        if (normalizeCode(certPayload.sub) !== identity.code) return;
        if (certPayload.iss !== 'ROOT' && certPayload.iss !== friendCode) return;
        emit('admin-grant', { friendCode, invite: data.invite });
      } catch { /* ignore malformed grant */ }
    } else if (data.k === 'premium-grant') {
      if (data.from !== friendCode || data.to !== identity.code || typeof data.token !== 'string') return;
      try {
        const p = decodeToken(data.token, 'LCP1').payload;
        if (normalizeCode(p.sub) !== identity.code) return;
        if (p.iss !== 'ROOT' && p.iss !== friendCode && p.iss !== 'PAYMENTS') return;
        emit('premium-grant', { friendCode, token: data.token });
      } catch { /* ignore malformed grant */ }
    }
  }

  async function handleLog(entry, rawPayload) {
    if (!identity) return;
    const { code: friendCode, pair } = entry;
    const log = await decryptWithKey(pair.aesKey, rawPayload);
    if (!log || log.v !== 1 || !Array.isArray(log.msgs)) return;
    const valid = log.msgs.filter(
      (m) => m && typeof m.id === 'string' && (m.from === identity.code || m.from === friendCode),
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
      lastLogSig.delete(friendCode);
      scheduleSyncLog(friendCode, 2000);
    }
  }

  function blobCacheKey(friendCode, fileId) {
    const codes = [identity?.code || '', normalizeCode(friendCode)].sort();
    return `${codes[0]}-${codes[1]}:${fileId}`;
  }

  async function retransmitRequestedFile(friendCode, fileId) {
    try {
      const cached = await getBlob(blobCacheKey(friendCode, fileId));
      if (!cached || !cached.bytes) return;
      const pair = await getPair(friendCode);
      if (!pair) return;
      const bytes = cached.bytes instanceof Uint8Array ? cached.bytes : new Uint8Array(cached.bytes);
      const total = Math.ceil(bytes.length / CHUNK_SIZE);
      const prefix = `${PROTOCOL_NS}/file/${pair.topicHash}/${fileId}`;
      for (let i = 0; i < total; i++) {
        const wire = await encryptWithKey(pair.aesKey, {
          v: 1, i, d: bytesToB64Url(bytes.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE)),
        });
        await publishReliable(`${prefix}/${i}`, wire, { retain: true, qos: 1 });
      }
    } catch (e) {
      console.warn('retransmit failed', e);
    }
  }

  async function handleFileChunk(topic, rawPayload) {
    const parts = topic.split('/');
    // [ns, 'file', topicHash, fileId, index]
    const entry = pairsByTopicHash.get(parts[2]);
    if (!entry || parts.length !== 5) return;
    const fileId = parts[3];
    const watcher = fileWatchers.get(`${entry.code}:${fileId}`);
    if (!watcher) return;
    const idx = Number(parts[4]);
    if (!Number.isInteger(idx) || idx < 0 || idx >= watcher.total) return;
    const data = await decryptWithKey(entry.pair.aesKey, rawPayload);
    if (!data || data.v !== 1 || typeof data.d !== 'string') return;
    const bytes = b64UrlToBytes(data.d);
    if (!watcher.chunks[idx]) {
      watcher.chunks[idx] = bytes;
      watcher.count++;
      watcher.onProgress?.(watcher.count / watcher.total);
      if (watcher.count >= watcher.total) {
        unsubscribe(watcher.prefix + '/+');
        fileWatchers.delete(`${entry.code}:${fileId}`);
        watcher.resolve(concatBytes(...watcher.chunks));
      }
    }
  }

  function onMqttMessage(topic, payload) {
    const raw = payload.toString('utf8');
    if (!raw || !identity) return;
    if (topic === ADMIN_TOPIC) {
      Promise.resolve(entitlements?.applyDirectoryEnvelope(raw)).then((changed) => {
        if (changed) {
          publishMyProfile();
          emit('directory', entitlements.directory);
        }
      }).catch(() => {});
      return;
    }
    const parts = topic.split('/');
    if (parts[0] !== PROTOCOL_NS) return;
    const kind = parts[1];
    if (kind === 'whois' && parts[2] === identity.code) {
      publishMyProfile();
      publishPresence(true);
      return;
    }
    if (kind === 'inbox' && parts[2] === identity.code) return handleInbox(raw);
    if (kind === 'profile' && parts.length === 3) return handleProfile(parts[2], raw);
    if (kind === 'presence' && parts.length === 3) {
      if (parts[2] !== identity.code) handlePresence(parts[2], raw);
      return;
    }
    if (kind === 'dm') {
      const entry = pairsByDmTopic.get(topic);
      if (entry) return handleDm(entry, raw);
    }
    if (kind === 'log') {
      const entry = pairsByLogTopic.get(topic);
      if (entry) return handleLog(entry, raw);
    }
    if (kind === 'file') return handleFileChunk(topic, raw);
  }

  function onNodeOnline(index) {
    if (!identity) return;
    const i = index;
    subscribed.forEach((key) => { if (key.startsWith(`${i}|`)) subscribed.delete(key); });
    subscribe(ADMIN_TOPIC, 1);
    subscribe(`${PROTOCOL_NS}/whois/${identity.code}`, 1);
    subscribe(`${PROTOCOL_NS}/inbox/${identity.code}/+`, 1);
    subscribe(`${PROTOCOL_NS}/presence/${identity.code}`, 1);
    for (const w of fileWatchers.values()) subscribe(w.prefix + '/+', 1);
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
    const node = { url, client: null, connected: false, everConnected: false, index };
    nodes[index] = node;
    const client = mqttLib.connect(url, {
      clientId: `lc_${bytesToHex(randomBytes(8))}`,
      keepalive: 30,
      connectTimeout: 8000,
      reconnectPeriod: 4000,
      clean: true,
      resubscribe: false,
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
    const onDisc = () => {
      if (node.connected) {
        node.connected = false;
        for (const key of [...subscribed]) if (key.startsWith(`${index}|`)) subscribed.delete(key);
        emit('status', getStatus());
      }
    };
    client.on('close', onDisc);
    client.on('offline', onDisc);
    client.on('error', (err) => console.warn(`[LiteChat] broker ${url}:`, err?.message || err));
  }

  async function deliverOutgoing(friendCode, msg) {
    const code = normalizeCode(friendCode);
    const pair = await getPair(code);
    const ok = publish(pair.topics.dm, await encryptWithKey(pair.aesKey, msg), { qos: 1 });
    await sendInvite(code, false);
    scheduleSyncLog(code, 1200);
    return ok;
  }

  return {
    get status() { return getStatus(); },
    get identity() { return identity; },
    get brokers() { return nodes.map((n) => ({ url: n.url, connected: n.connected })); },
    blobCacheKey,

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

    refreshProfile() {
      publishMyProfile();
    },

    publishDirectory(directoryJson) {
      if (!identity || typeof directoryJson !== 'string') return false;
      return publish(ADMIN_TOPIC, directoryJson, { retain: true, qos: 1 });
    },

    async sendAdminInvite(friendCode, invite) {
      if (!identity) return false;
      const code = normalizeCode(friendCode);
      if (!store.contacts[code]?.pub) return false;
      const pair = await getPair(code);
      if (!pair) return false;
      const wire = await encryptWithKey(pair.aesKey, {
        k: 'admin-grant', from: identity.code, to: code, ts: Date.now(), invite: String(invite),
      });
      return publish(pair.topics.dm, wire, { qos: 1 });
    },

    async sendPremiumGrant(friendCode, token) {
      if (!identity) return false;
      const code = normalizeCode(friendCode);
      if (!store.contacts[code]?.pub) return false;
      const pair = await getPair(code);
      if (!pair) return false;
      const wire = await encryptWithKey(pair.aesKey, {
        k: 'premium-grant', from: identity.code, to: code, ts: Date.now(), token: String(token),
      });
      return publish(pair.topics.dm, wire, { qos: 1 });
    },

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
      if (entitlements) await entitlements.primeProfileBadges(verified);
      store.upsertContact(verified);
      await onContactAdded(verified.code, { invite: true });
      return verified;
    },

    async sendMessage(friendCode, text, extra = {}) {
      if (!identity) throw new Error('Нет аккаунта');
      const body = String(text || '').replace(/\r\n/g, '\n');
      const att = cleanAttachment(extra.att);
      const callLog = cleanCallLog(extra.callLog);
      if (!body.trim() && !att && !callLog) return null;
      const maxChars = getLimits?.()?.messageMaxChars || 4000;
      if (body.length > maxChars) throw new Error(`Сообщение слишком длинное (максимум ${maxChars} символов)`);
      const code = normalizeCode(friendCode);
      if (!store.contacts[code]) throw new Error('Сначала добавьте друга');
      const msg = {
        k: 'm',
        id: extra.id || bytesToHex(randomBytes(10)),
        from: identity.code,
        ts: Date.now(),
        name: identity.name,
        text: body.trim() ? body : '',
        ...(att ? { att } : {}),
        ...(callLog ? { callLog } : {}),
      };
      store.addMessage(code, msg);
      const ok = await deliverOutgoing(code, msg);
      return { ...store.getMessages(code).find((m) => m.id === msg.id), deliveredToServer: ok };
    },

    /**
     * Upload encrypted chunks to retained topics, then publish the chat message
     * referencing them so the receiver can download immediately (or later offline).
     */
    async sendAttachment(friendCode, bytes, info, { caption = '', onProgress, signal } = {}) {
      if (!identity) throw new Error('Нет аккаунта');
      const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      if (!buf.length) throw new Error('Файл пустой');
      const maxBytes = getLimits?.().maxFileSize || MAX_FILE_SIZE;
      if (buf.length > maxBytes) {
        const mb = Math.round(maxBytes / (1024 * 1024));
        throw new Error(maxBytes > MAX_FILE_SIZE
          ? `Максимальный размер файла с Premium — ${mb} МБ`
          : `Максимальный размер файла — ${mb} МБ. С LiteChat Premium — до 50 МБ`);
      }
      const code = normalizeCode(friendCode);
      if (!store.contacts[code]) throw new Error('Сначала добавьте друга');
      const pair = await getPair(code);
      const fileId = bytesToHex(randomBytes(8));
      const total = Math.ceil(buf.length / CHUNK_SIZE);
      const prefix = `${PROTOCOL_NS}/file/${pair.topicHash}/${fileId}`;
      const hash = bytesToHex(await sha256(buf));

      let done = 0;
      let cursor = 0;
      const worker = async () => {
        while (cursor < total) {
          if (signal?.aborted) throw new Error('Отправка отменена');
          const i = cursor++;
          const slice = buf.subarray(i * CHUNK_SIZE, Math.min(buf.length, (i + 1) * CHUNK_SIZE));
          const wire = await encryptWithKey(pair.aesKey, { v: 1, i, d: bytesToB64Url(slice) });
          const ok = await publishReliable(`${prefix}/${i}`, wire, { retain: true, qos: 1 });
          if (!ok) throw new Error('Нет соединения с сервером для отправки файла');
          done++;
          onProgress?.(done / total);
        }
      };
      const concurrency = Math.min(total, getStatus().connected > 1 ? 4 : 6);
      await Promise.all(Array.from({ length: concurrency }, worker));

      const att = cleanAttachment({
        kind: info.kind || 'file',
        fileId,
        name: info.name,
        mime: info.mime || 'application/octet-stream',
        size: buf.length,
        chunks: total,
        hash,
        dur: info.dur,
        w: info.w,
        h: info.h,
        thumb: info.thumb,
      });
      const msg = await this.sendMessage(code, caption, { att });
      return { message: msg, att };
    },

    /** Download & verify all encrypted chunks of an attachment. */
    async downloadFile(friendCode, attInput, { onProgress, timeoutMs = 120_000 } = {}) {
      const att = cleanAttachment(attInput);
      if (!att) throw new Error('Некорректное вложение');
      const code = normalizeCode(friendCode);
      const pair = await getPair(code);
      if (!pair) throw new Error('Чат не найден');
      const key = `${code}:${att.fileId}`;
      if (fileWatchers.has(key)) return fileWatchers.get(key).promise;

      const prefix = `${PROTOCOL_NS}/file/${pair.topicHash}/${att.fileId}`;
      let watcher;
      const promise = new Promise((resolve, reject) => {
        watcher = {
          prefix,
          total: att.chunks,
          count: 0,
          chunks: new Array(att.chunks),
          resolve,
          reject,
          onProgress,
        };
      });
      watcher.promise = promise;
      fileWatchers.set(key, watcher);
      subscribe(prefix + '/+', 1);

      // Ask online sender to re-publish if retained chunks already expired on broker.
      const reqTimer = setTimeout(async () => {
        if (watcher.count < watcher.total) {
          const wire = await encryptWithKey(pair.aesKey, { k: 'freq', from: identity.code, fileId: att.fileId });
          publish(pair.topics.dm, wire, { qos: 1 });
        }
      }, 5000);

      const timer = setTimeout(() => {
        if (fileWatchers.get(key) === watcher) {
          clearTimeout(reqTimer);
          unsubscribe(prefix + '/+');
          fileWatchers.delete(key);
          watcher.reject(new Error(`Файл скачан частично (${watcher.count}/${watcher.total}). Попросите друга открыть LiteChat и попробуйте снова.`));
        }
      }, timeoutMs);

      try {
        const bytes = await promise;
        if (att.size && bytes.length !== att.size) throw new Error('Размер файла не совпадает');
        if (att.hash) {
          const h = bytesToHex(await sha256(bytes));
          if (h !== att.hash) throw new Error('Файл повреждён (ошибка контрольной суммы)');
        }
        return bytes;
      } finally {
        clearTimeout(timer);
        clearTimeout(reqTimer);
        if (fileWatchers.get(key) === watcher) {
          unsubscribe(prefix + '/+');
          fileWatchers.delete(key);
        }
      }
    },

    /**
     * Send a WebRTC call signaling message over the encrypted pair channel.
     * Strictly serialized per friend so async WebCrypto encryption can never let a
     * short ICE packet overtake a large SDP packet. Always QoS 1 so ICE isn't lost.
     */
    sendCallSignal(friendCode, signal) {
      const code = normalizeCode(friendCode);
      if (!identity || !code) return Promise.resolve(false);
      const prev = callSignalChains.get(code) || Promise.resolve();
      const run = prev.then(async () => {
        const pair = await getPair(code);
        if (!pair) return false;
        const payload = { k: 'call', from: identity.code, ts: Date.now(), ...signal };
        const wire = await encryptWithKey(pair.aesKey, payload);
        return publish(pair.topics.dm, wire, { qos: 1 });
      }).catch((e) => {
        console.warn('call signal send failed', e);
        return false;
      });
      callSignalChains.set(code, run);
      run.finally(() => { if (callSignalChains.get(code) === run) callSignalChains.delete(code); });
      return run;
    },

    /** Clear retained file chunks of a chat from brokers (called when deleting chat). */
    async clearRemoteFiles(friendCode) {
      const code = normalizeCode(friendCode);
      const pair = await getPair(code);
      if (!pair) return;
      const msgs = store.getMessages(code);
      for (const m of msgs) {
        if (!m.att) continue;
        const prefix = `${PROTOCOL_NS}/file/${pair.topicHash}/${m.att.fileId}`;
        for (let i = 0; i < m.att.chunks; i++) {
          publishReliable(`${prefix}/${i}`, '', { retain: true, qos: 1 });
        }
      }
    },

    async removeChatSubscriptions(friendCode) {
      const code = normalizeCode(friendCode);
      const pairP = pairsByCode.get(code);
      if (pairP) {
        const pair = await pairP;
        unsubscribe(pair.topics.dm);
        unsubscribe(pair.topics.log);
        pairsByDmTopic.delete(pair.topics.dm);
        pairsByLogTopic.delete(pair.topics.log);
        pairsByTopicHash.delete(pair.topicHash);
      }
      unsubscribe(`${PROTOCOL_NS}/profile/${code}`);
      unsubscribe(`${PROTOCOL_NS}/presence/${code}`);
      pairsByCode.delete(code);
      lastLogSig.delete(code);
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
      for (const w of fileWatchers.values()) w.reject(new Error('Соединение закрыто'));
      fileWatchers.clear();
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
