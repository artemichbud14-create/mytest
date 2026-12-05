/**
 * LiteChat core protocol & cryptography.
 * Environment-agnostic (Browser, WebView2, Android WebView, Node >= 20).
 *
 * - Friend code: 8 Crockford Base32 chars (40 bits) derived from SHA-256 of the
 *   user's P-256 public key. A profile is only accepted if codeFromPub(pub) === code,
 *   so nobody can impersonate another friend code on a public broker.
 * - Direct chats: ECDH(P-256) shared secret -> SHA-256 -> AES-256-GCM pair key.
 *   Topics are derived from the pair secret so outsiders cannot even discover them.
 * - Inbox invites: ECIES (ephemeral P-256 ECDH + AES-256-GCM) to recipient's pubkey.
 */

export const PROTOCOL_NS = 'litechat-v1';
export const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
];

export const CHUNK_SIZE = 32 * 1024; // 32 KiB raw -> ~60 KiB encrypted wire packet (safe on all public brokers)
export const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MiB per file (free tier)
export const PREMIUM_FILE_SIZE = 50 * 1024 * 1024; // 50 MiB per file (Premium / admin)
export const MAX_WIRE_FILE_SIZE = PREMIUM_FILE_SIZE; // receivers accept up to 50 MiB regardless of sender tier
export const MAX_WIRE_CHUNKS = 2048; // 2048 * 32 KiB = 64 MiB headroom
export const MAX_VOICE_SECONDS = 120; // 2 min (free tier)
export const PREMIUM_VOICE_SECONDS = 600; // 10 min (Premium / admin)

export const DEFAULT_ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.relay.metered.ca:80' },
  // Public community TURN relay (helps when direct P2P is blocked by symmetric NAT).
  { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turns:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
];

/** Optional custom TURN from settings: "turn:host:3478|user|pass" */
export function buildIceServers(customTurn) {
  const servers = [...DEFAULT_ICE_SERVERS];
  if (customTurn && typeof customTurn.url === 'string' && customTurn.url.startsWith('turn')) {
    servers.unshift({
      urls: customTurn.url,
      username: customTurn.username || '',
      credential: customTurn.credential || '',
    });
  }
  return servers;
}

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} Б`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(v < 10240 ? 1 : 0).replace('.', ',')} КБ`;
  return `${(v / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
}

export function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

export function sanitizeFilename(name, fallback = 'file') {
  const clean = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return (clean || fallback).slice(0, 120);
}

export function cleanAttachment(att) {
  if (!att || typeof att !== 'object') return null;
  const kinds = ['voice', 'image', 'video', 'audio', 'file'];
  if (!kinds.includes(att.kind)) return null;
  if (typeof att.fileId !== 'string' || !/^[0-9a-f]{12,32}$/.test(att.fileId)) return null;
  const chunks = Math.max(1, Math.min(MAX_WIRE_CHUNKS, Number(att.chunks) || 1));
  const thumb = typeof att.thumb === 'string' && att.thumb.startsWith('data:image/') && att.thumb.length < 24_000
    ? att.thumb
    : undefined;
  return {
    kind: att.kind,
    fileId: att.fileId,
    name: sanitizeFilename(att.name, att.kind === 'voice' ? 'Голосовое.webm' : 'file'),
    mime: String(att.mime || 'application/octet-stream').slice(0, 80),
    size: Math.max(0, Math.min(MAX_WIRE_FILE_SIZE, Number(att.size) || 0)),
    chunks,
    hash: typeof att.hash === 'string' ? att.hash.slice(0, 64) : '',
    dur: Number(att.dur) > 0 ? Math.round(Number(att.dur) * 10) / 10 : undefined,
    w: Number(att.w) > 0 ? Math.min(10000, Number(att.w)) : undefined,
    h: Number(att.h) > 0 ? Math.min(10000, Number(att.h)) : undefined,
    ...(thumb ? { thumb } : {}),
  };
}

export function cleanCallLog(log) {
  if (!log || typeof log !== 'object') return null;
  if (!['audio', 'video'].includes(log.type)) return null;
  if (!['completed', 'missed', 'declined', 'cancelled', 'busy', 'failed'].includes(log.status)) return null;
  return {
    type: log.type,
    status: log.status,
    dur: Math.max(0, Math.min(86400, Number(log.dur) || 0)),
  };
}

const B32_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const enc = new TextEncoder();
const dec = new TextDecoder();

function getCrypto() {
  const c = globalThis.crypto;
  if (!c || !c.subtle) {
    throw new Error('WebCrypto недоступен. Откройте приложение по HTTPS или в установленном клиенте.');
  }
  return c;
}

export function randomBytes(len) {
  const b = new Uint8Array(len);
  const cryptoObj = getCrypto();
  for (let i = 0; i < len; i += 65536) {
    cryptoObj.getRandomValues(b.subarray(i, Math.min(len, i + 65536)));
  }
  return b;
}

export function bytesToB64Url(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  const b64 = typeof btoa === 'function'
    ? btoa(bin)
    : globalThis.Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function b64UrlToBytes(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  if (typeof atob === 'function') {
    const bin = atob(b64 + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(globalThis.Buffer.from(b64 + pad, 'base64'));
}

export function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function toBase32(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export async function sha256(data) {
  const input = typeof data === 'string' ? enc.encode(data) : data;
  return new Uint8Array(await getCrypto().subtle.digest('SHA-256', input));
}

export function concatBytes(...arrays) {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

export function formatCode(raw8) {
  const s = normalizeCode(raw8);
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : s;
}

/** Normalize user input (accepts "a3f9-k2m7", invite text, links, O->0, I/L->1). */
export function normalizeCode(input) {
  if (!input) return '';
  let s = String(input).toUpperCase().trim();
  const m = s.match(/(?:ADD=|CODE[:\s]+|КОД[:\s]+)?([0-9A-Z]{4})-?([0-9A-Z]{4})(?![0-9A-Z])/);
  if (m) s = m[1] + m[2];
  s = s.replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length > 8) return '';
  for (const ch of s) if (!B32_ALPHABET.includes(ch)) return '';
  return s;
}

export function isValidCode(input) {
  return normalizeCode(input).length === 8;
}

export async function codeFromPub(pubB64) {
  const hash = await sha256(b64UrlToBytes(pubB64));
  return toBase32(hash.subarray(0, 5));
}

export function cleanName(name) {
  const s = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return s.slice(0, 32) || 'Друг';
}

/** Create a brand-new identity (registration). */
export async function createIdentity(name) {
  const c = getCrypto();
  const pair = await c.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const rawPub = new Uint8Array(await c.subtle.exportKey('raw', pair.publicKey));
  const pub = bytesToB64Url(rawPub);
  const jwk = await c.subtle.exportKey('jwk', pair.privateKey);
  const code = await codeFromPub(pub);
  return {
    v: 1,
    name: cleanName(name),
    code,
    pub,
    jwk,
    createdAt: Date.now(),
  };
}

async function importPrivateKey(jwk) {
  return getCrypto().subtle.importKey(
    'jwk',
    { ...jwk, key_ops: ['deriveBits'], ext: true },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
}

async function importPublicKey(pubB64) {
  return getCrypto().subtle.importKey(
    'raw',
    b64UrlToBytes(pubB64),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
}

export function cleanBioText(text) {
  return String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
}

/**
 * Validates that profile.pub matches profile.code (anti-spoofing).
 * `prem` / `adm` tokens are carried through UNTRUSTED — network.js verifies their
 * ECDSA signatures against the embedded owner root before showing any badge.
 */
export async function verifyProfile(profile, expectedCode) {
  if (!profile || profile.v !== 1 || typeof profile.pub !== 'string') return null;
  let code;
  try {
    if (b64UrlToBytes(profile.pub).length !== 65) return null;
    code = await codeFromPub(profile.pub);
  } catch {
    return null;
  }
  if (profile.code !== code) return null;
  if (expectedCode && normalizeCode(expectedCode) !== code) return null;
  return {
    v: 1,
    code,
    name: cleanName(profile.name),
    pub: profile.pub,
    updated: Number(profile.updated) || 0,
    cap: Math.min(2, Math.max(1, Number(profile.cap) || 1)),
    bio: cleanBioText(profile.bio),
    prem: typeof profile.prem === 'string' && profile.prem.startsWith('LCP1-') ? profile.prem.slice(0, 3000) : '',
    adm: typeof profile.adm === 'string' && profile.adm.startsWith('LCA1-') ? profile.adm.slice(0, 3000) : '',
  };
}

export function buildProfile(identity, extras = {}) {
  const bio = cleanBioText(extras.bio);
  const prem = typeof extras.prem === 'string' && extras.prem.startsWith('LCP1-') ? extras.prem.slice(0, 3000) : '';
  const adm = typeof extras.adm === 'string' && extras.adm.startsWith('LCA1-') ? extras.adm.slice(0, 3000) : '';
  return {
    v: 1,
    code: identity.code,
    name: cleanName(identity.name),
    pub: identity.pub,
    updated: Date.now(),
    cap: 2,
    ...(bio ? { bio } : {}),
    ...(prem ? { prem } : {}),
    ...(adm ? { adm } : {}),
  };
}

async function deriveEcdhBits(privJwk, pubB64) {
  const [priv, pub] = await Promise.all([importPrivateKey(privJwk), importPublicKey(pubB64)]);
  const bits = await getCrypto().subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256);
  return new Uint8Array(bits);
}

async function importAesKey(rawBytes) {
  return getCrypto().subtle.importKey('raw', rawBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptWithKey(aesKey, obj) {
  const iv = randomBytes(12);
  const plain = enc.encode(JSON.stringify(obj));
  const cipher = new Uint8Array(await getCrypto().subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plain));
  return bytesToB64Url(enc.encode(JSON.stringify({
    v: 1,
    iv: bytesToB64Url(iv),
    d: bytesToB64Url(cipher),
  })));
}

export async function decryptWithKey(aesKey, wireText) {
  try {
    const outer = JSON.parse(dec.decode(b64UrlToBytes(String(wireText))));
    if (outer.v !== 1) return null;
    const iv = b64UrlToBytes(outer.iv);
    const data = b64UrlToBytes(outer.d);
    const plain = await getCrypto().subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, data);
    return JSON.parse(dec.decode(new Uint8Array(plain)));
  } catch {
    return null;
  }
}

/** Derive pairwise key + private MQTT topics between two users. */
export async function derivePair(identity, friendCode, friendPub) {
  const codes = [identity.code, normalizeCode(friendCode)].sort();
  const shared = await deriveEcdhBits(identity.jwk, friendPub);
  const secret = await sha256(concatBytes(enc.encode(`litechat-pair-v1:${codes[0]}:${codes[1]}:`), shared));
  const topicHash = toBase32(await sha256(concatBytes(enc.encode('litechat-topics-v1:'), secret))).slice(0, 20);
  const aesKey = await importAesKey(secret);
  return {
    pairId: `${codes[0]}-${codes[1]}`,
    topicHash,
    aesKey,
    topics: {
      dm: `${PROTOCOL_NS}/dm/${topicHash}`,
      log: `${PROTOCOL_NS}/log/${topicHash}`,
      inboxForFriend: `${PROTOCOL_NS}/inbox/${normalizeCode(friendCode)}/${topicHash}`,
      inboxForMe: `${PROTOCOL_NS}/inbox/${identity.code}/${topicHash}`,
    },
  };
}

/** ECIES contact invite so the friend automatically sees the new chat. */
export async function encryptInvite(identity, friendCode, friendPub) {
  const c = getCrypto();
  const eph = await c.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const ephJwk = await c.subtle.exportKey('jwk', eph.privateKey);
  const ephPub = bytesToB64Url(new Uint8Array(await c.subtle.exportKey('raw', eph.publicKey)));
  const shared = await deriveEcdhBits(ephJwk, friendPub);
  const keyBytes = await sha256(concatBytes(enc.encode(`litechat-inbox-v1:${normalizeCode(friendCode)}:`), shared));
  const aesKey = await importAesKey(keyBytes);
  const inner = {
    v: 1,
    from: identity.code,
    name: cleanName(identity.name),
    pub: identity.pub,
    ts: Date.now(),
  };
  const iv = randomBytes(12);
  const cipher = new Uint8Array(await c.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, enc.encode(JSON.stringify(inner))));
  return bytesToB64Url(enc.encode(JSON.stringify({ v: 1, eph: ephPub, iv: bytesToB64Url(iv), d: bytesToB64Url(cipher) })));
}

export async function decryptInvite(identity, wireText) {
  try {
    const outer = JSON.parse(dec.decode(b64UrlToBytes(String(wireText))));
    if (outer.v !== 1 || typeof outer.eph !== 'string') return null;
    const shared = await deriveEcdhBits(identity.jwk, outer.eph);
    const keyBytes = await sha256(concatBytes(enc.encode(`litechat-inbox-v1:${identity.code}:`), shared));
    const aesKey = await importAesKey(keyBytes);
    const iv = b64UrlToBytes(outer.iv);
    const data = b64UrlToBytes(outer.d);
    const plain = await c_decrypt(aesKey, iv, data);
    if (!plain || plain.v !== 1 || typeof plain.pub !== 'string') return null;
    const code = await codeFromPub(plain.pub);
    if (code !== plain.from || code === identity.code) return null;
    return {
      from: code,
      name: cleanName(plain.name),
      pub: plain.pub,
      ts: Number(plain.ts) || Date.now(),
    };
  } catch {
    return null;
  }
}

async function c_decrypt(aesKey, iv, data) {
  try {
    const plain = await getCrypto().subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, data);
    return JSON.parse(dec.decode(new Uint8Array(plain)));
  } catch {
    return null;
  }
}

/** Export/import recovery key so users can keep their friend code across devices. */
export function exportRecoveryKey(identity) {
  const payload = {
    v: 1,
    name: identity.name,
    code: identity.code,
    pub: identity.pub,
    jwk: identity.jwk,
    createdAt: identity.createdAt || Date.now(),
  };
  return 'LC1-' + bytesToB64Url(enc.encode(JSON.stringify(payload)));
}

export async function importRecoveryKey(text) {
  const trimmed = String(text || '').trim();
  const idx = trimmed.indexOf('LC1-');
  if (idx === -1) throw new Error('Ключ должен начинаться с LC1-');
  const token = trimmed.slice(idx + 4).replace(/[^A-Za-z0-9_-]/g, '');
  let data;
  try {
    data = JSON.parse(dec.decode(b64UrlToBytes(token)));
  } catch {
    throw new Error('Не удалось прочитать ключ восстановления');
  }
  if (data.v !== 1 || !data.jwk || !data.pub) throw new Error('Неверный формат ключа');
  const code = await codeFromPub(data.pub);
  if (code !== data.code) throw new Error('Ключ повреждён: код не совпадает');
  // Verify the private JWK's public coordinates match the stored public key.
  const jwk = data.jwk;
  if (!jwk.x || !jwk.y || jwk.crv !== 'P-256') throw new Error('Неверный ключ восстановления');
  const derivedPub = bytesToB64Url(concatBytes(new Uint8Array([4]), b64UrlToBytes(jwk.x), b64UrlToBytes(jwk.y)));
  if (derivedPub !== data.pub) throw new Error('Ключ восстановления повреждён (несовпадение ключей)');
  await importPrivateKey(jwk);
  return {
    v: 1,
    name: cleanName(data.name),
    code,
    pub: data.pub,
    jwk: data.jwk,
    createdAt: Number(data.createdAt) || Date.now(),
  };
}

/** Deterministic avatar palette from user code. */
export function avatarHue(code) {
  let h = 0;
  for (let i = 0; i < code.length; i++) h = (h * 31 + code.charCodeAt(i)) >>> 0;
  return h % 360;
}

export function initials(name, code = '') {
  const parts = cleanName(name).split(' ').filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  if (parts.length === 1 && parts[0] !== 'Друг') return parts[0].slice(0, 2).toUpperCase();
  return (code || 'LC').slice(0, 2).toUpperCase();
}
