/**
 * LiteChat Premium & Administration — serverless cryptographic entitlements.
 *
 * Trust model:
 * - ADMIN_ROOT.rootPub (ECDSA P-256, embedded public key) is the root of trust.
 * - The owner ("m0d") unlocks the embedded PBKDF2(1M)+AES-256-GCM private key with their
 *   password, in memory only. Nothing secret is ever written to localStorage or MQTT.
 * - Directory (litechat-v1/admin/directory, retained MQTT) is signed by the root key and
 *   monotonically versioned by `seq`. It certifies owner friend codes, delegated admins,
 *   the payment-webhook issuer key, direct premium grants and revoked token IDs.
 * - Offline-capable tokens:
 *     LCP1-<payload>.<sig>[.<chain>]  Premium license bound to a friend code
 *     LCA1-<payload>.<sig>[.<chain>]  Admin certificate (root-signed, or delegated if canAdmins)
 *     LCK2-...                        Admin invite bundle (cert + device signing JWK), sent E2EE
 *     LCK1-...                        Password-encrypted owner keyfile export
 */
import { ADMIN_ROOT } from './admin-root.js';
import { b64UrlToBytes, bytesToB64Url, bytesToHex, cleanName, normalizeCode, randomBytes } from './core.js';

export const ADMIN_TOPIC = 'litechat-v1/admin/directory';
export const DIR_STORAGE_KEY = 'litechat.admin.directory.v1';
export const ADMIN_SESSION_KEY = 'litechat.admin.session.v1';
export const OWNER_NICK = ADMIN_ROOT.ownerNick || 'm0d';

export const FREE_LIMITS = Object.freeze({
  maxFileSize: 10 * 1024 * 1024,
  maxVoiceSeconds: 120,
  maxBatchFiles: 8,
  hdCalls: false,
  premiumThemes: false,
  customAccent: false,
  bio: false,
  messageMaxChars: 4000,
});

export const PREMIUM_LIMITS = Object.freeze({
  maxFileSize: 50 * 1024 * 1024,
  maxVoiceSeconds: 600,
  maxBatchFiles: 16,
  hdCalls: true,
  premiumThemes: true,
  customAccent: true,
  bio: true,
  messageMaxChars: 8000,
});

/** Largest attachment accepted on the wire by 1.1.4+ receivers (free users can receive big files too). */
export const MAX_WIRE_FILE_SIZE = PREMIUM_LIMITS.maxFileSize;
export const MAX_WIRE_CHUNKS = 2048; // 2048 * 32 KiB = 64 MiB headroom

export const PREMIUM_THEMES = Object.freeze([
  { id: 'amoled', label: 'AMOLED', swatch: 'linear-gradient(135deg,#050507 40%,#6366f1)' },
  { id: 'aurora', label: 'Aurora', swatch: 'linear-gradient(135deg,#0b2239,#14b8a6)' },
  { id: 'sunset', label: 'Sunset', swatch: 'linear-gradient(135deg,#2a1030,#fb7185)' },
  { id: 'emerald', label: 'Emerald', swatch: 'linear-gradient(135deg,#06251d,#34d399)' },
]);

export const ACCENT_PRESETS = Object.freeze([
  { id: '', label: 'Стандарт', color: '#6366f1' },
  { id: '#8b5cf6', label: 'Фиолет', color: '#8b5cf6' },
  { id: '#06b6d4', label: 'Бирюза', color: '#06b6d4' },
  { id: '#10b981', label: 'Изумруд', color: '#10b981' },
  { id: '#f59e0b', label: 'Янтарь', color: '#f59e0b' },
  { id: '#f43f5e', label: 'Роза', color: '#f43f5e' },
  { id: '#3b82f6', label: 'Сапфир', color: '#3b82f6' },
]);

export const PLAN_LABELS = Object.freeze({
  month: '1 месяц',
  year: '12 месяцев',
  forever: 'Навсегда',
  gift: 'Подарок',
  admin: 'Администратор',
  owner: 'Владелец',
});

const enc = new TextEncoder();
const dec = new TextDecoder();
const MAX_TOKEN_LEN = 4096;
const MAX_CHAIN_DEPTH = 3;

function getCrypto() {
  const c = globalThis.crypto;
  if (!c?.subtle) throw new Error('WebCrypto недоступен');
  return c;
}

/** Deterministic canonical JSON (sorted object keys recursively). */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(value).sort().filter((k) => value[k] !== undefined)
    .map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function cleanBio(text) {
  return String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
}

function newJti() {
  return bytesToHex(randomBytes(8));
}

function isRootPub(pub) {
  return typeof pub === 'string' && pub === ADMIN_ROOT.rootPub;
}

async function importVerifyKey(pubB64) {
  if (typeof pubB64 !== 'string' || b64UrlToBytes(pubB64).length !== 65) throw new Error('bad pubkey');
  return getCrypto().subtle.importKey('raw', b64UrlToBytes(pubB64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
}

export async function importSigningKey(jwk) {
  if (!jwk || jwk.crv !== 'P-256' || !jwk.d || !jwk.x || !jwk.y) throw new Error('Неверный приватный ключ');
  return getCrypto().subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, ext: false },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
}

export function jwkToRawPub(jwk) {
  return bytesToB64Url(new Uint8Array([4, ...b64UrlToBytes(jwk.x), ...b64UrlToBytes(jwk.y)]));
}

export async function generateSigningKeypair() {
  const pair = await getCrypto().subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privJwk = await getCrypto().subtle.exportKey('jwk', pair.privateKey);
  return { privateKey: pair.privateKey, privJwk, pub: jwkToRawPub(privJwk) };
}

export async function signPayload(privateKey, payload) {
  const sig = new Uint8Array(await getCrypto().subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, privateKey, enc.encode(canonicalJson(payload)),
  ));
  return bytesToB64Url(sig);
}

export async function verifyPayloadSignature(pubB64, payload, sigB64) {
  try {
    const key = await importVerifyKey(pubB64);
    const sig = b64UrlToBytes(String(sigB64 || ''));
    if (sig.length !== 64) return false;
    return await getCrypto().subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' }, key, sig, enc.encode(canonicalJson(payload)),
    );
  } catch {
    return false;
  }
}

export function encodeToken(prefix, payload, sig, chainToken = '') {
  const body = bytesToB64Url(enc.encode(canonicalJson(payload)));
  return `${prefix}-${body}.${sig}` + (chainToken ? '.' + bytesToB64Url(enc.encode(chainToken)) : '');
}

export function decodeToken(token, prefix) {
  const raw = String(token || '').trim();
  if (!raw || raw.length > MAX_TOKEN_LEN * 3) throw new Error('Пустой или слишком длинный ключ');
  const idx = raw.indexOf(prefix + '-');
  if (idx < 0) throw new Error(`Ключ должен начинаться с ${prefix}-`);
  const body = raw.slice(idx + prefix.length + 1).replace(/\s+/g, '');
  const parts = body.split('.');
  if (parts.length < 2 || parts.length > 3) throw new Error('Неверный формат ключа');
  let payload;
  try { payload = JSON.parse(dec.decode(b64UrlToBytes(parts[0]))); }
  catch { throw new Error('Повреждённые данные ключа'); }
  let chain = '';
  if (parts[2]) {
    try { chain = dec.decode(b64UrlToBytes(parts[2])); } catch { throw new Error('Повреждённая цепочка подписи'); }
  }
  return { payload, sig: parts[1], chain };
}

/* ---------------- Password-based key encryption (owner root & .lcadmin export) ---------------- */

export async function encryptJwkWithPassword(jwk, password, { domain = 'litechat-owner-root-v1', iterations = 1_000_000 } = {}) {
  if (String(password).length < 10) throw new Error('Пароль должен быть не короче 10 символов');
  const subtle = getCrypto().subtle;
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const base = await subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveKey']);
  const aes = await subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt'],
  );
  const cipher = new Uint8Array(await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(domain) }, aes, enc.encode(JSON.stringify({ domain, jwk })),
  ));
  return { kdf: 'PBKDF2-SHA256', iterations, salt: bytesToB64Url(salt), iv: bytesToB64Url(iv), data: bytesToB64Url(cipher) };
}

export async function decryptJwkWithPassword(bundle, password, { domain = 'litechat-owner-root-v1' } = {}) {
  const subtle = getCrypto().subtle;
  try {
    const iterations = Math.min(5_000_000, Math.max(10_000, Number(bundle.iterations) || 1_000_000));
    const base = await subtle.importKey('raw', enc.encode(String(password ?? '')), 'PBKDF2', false, ['deriveKey']);
    const aes = await subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt: b64UrlToBytes(bundle.salt), iterations },
      base, { name: 'AES-GCM', length: 256 }, false, ['decrypt'],
    );
    const plain = new Uint8Array(await subtle.decrypt(
      { name: 'AES-GCM', iv: b64UrlToBytes(bundle.iv), additionalData: enc.encode(domain) },
      aes, b64UrlToBytes(bundle.data),
    ));
    const parsed = JSON.parse(dec.decode(plain));
    if (parsed.domain !== domain || !parsed.jwk) throw new Error('domain');
    return parsed.jwk;
  } catch {
    throw new Error('Неверный пароль или повреждённый ключ');
  }
}

export async function exportOwnerKeyfile(jwk, newPassword) {
  const bundle = await encryptJwkWithPassword(jwk, newPassword, { domain: 'litechat-owner-keyfile-v1', iterations: 1_000_000 });
  return 'LCK1-' + bytesToB64Url(enc.encode(JSON.stringify({ v: 1, nick: OWNER_NICK, pub: ADMIN_ROOT.rootPub, bundle })));
}

export async function importOwnerKeyfile(text, password) {
  const raw = String(text || '');
  const idx = raw.indexOf('LCK1-');
  if (idx < 0) throw new Error('Файл ключа должен начинаться с LCK1-');
  let parsed;
  try { parsed = JSON.parse(dec.decode(b64UrlToBytes(raw.slice(idx + 5).replace(/[^A-Za-z0-9_-]/g, '')))); }
  catch { throw new Error('Не удалось прочитать файл ключа владельца'); }
  if (parsed.v !== 1 || !parsed.bundle || !isRootPub(parsed.pub)) throw new Error('Этот файл ключа не относится к текущему корню LiteChat');
  const jwk = await decryptJwkWithPassword(parsed.bundle, password, { domain: 'litechat-owner-keyfile-v1' });
  if (!isRootPub(jwkToRawPub(jwk))) throw new Error('Ключ владельца не совпадает с корневым ключом');
  return jwk;
}

/* ---------------- Token issuance ---------------- */

export async function issueAdminCert(signingKey, {
  targetId, spk, role = 'admin', canPremium = true, canAdmins = false, days = 365, chain = '', issuerId = 'ROOT',
}) {
  const isIssuer = role === 'issuer';
  const sub = isIssuer ? String(targetId || '').slice(0, 24) : normalizeCode(targetId);
  if (!sub || (!isIssuer && sub.length !== 8)) throw new Error('Укажите корректный код друга');
  if (!spk) throw new Error('Нужен публичный ключ подписи администратора');
  const now = Date.now();
  const payload = {
    v: 1,
    t: 'admin',
    sub,
    role: isIssuer ? 'issuer' : 'admin',
    spk,
    canPremium: !!canPremium,
    canAdmins: !isIssuer && !!canAdmins,
    iat: now,
    exp: days > 0 ? now + Math.min(days, 3650) * 86_400_000 : 0,
    jti: newJti(),
    iss: issuerId,
  };
  const sig = await signPayload(signingKey, payload);
  return encodeToken('LCA1', payload, sig, chain);
}

export async function issuePremiumLicense(signingKey, {
  targetCode, plan = 'month', days, source = 'manual', order = '', issuerId = 'ROOT', chain = '',
}) {
  const sub = normalizeCode(targetCode);
  if (sub.length !== 8) throw new Error('Укажите корректный код друга (8 символов)');
  const now = Date.now();
  const durDays = days !== undefined ? Number(days) : ({ month: 30, year: 365, forever: 0, gift: 30 }[plan] ?? 30);
  const payload = {
    v: 1,
    t: 'premium',
    sub,
    plan: ['month', 'year', 'forever', 'gift'].includes(plan) ? plan : 'gift',
    iat: now,
    exp: durDays > 0 ? now + Math.min(durDays, 3650) * 86_400_000 : 0,
    jti: newJti(),
    iss: String(issuerId || 'ROOT').slice(0, 24),
    src: String(source || 'manual').slice(0, 16),
    ...(order ? { order: String(order).slice(0, 96) } : {}),
  };
  const sig = await signPayload(signingKey, payload);
  return encodeToken('LCP1', payload, sig, chain);
}

export function createAdminInvite(certToken, privJwk) {
  return 'LCK2-' + bytesToB64Url(enc.encode(JSON.stringify({ v: 1, cert: certToken, jwk: privJwk })));
}

export function parseAdminInvite(text) {
  const raw = String(text || '');
  const idx = raw.indexOf('LCK2-');
  if (idx < 0) throw new Error('Приглашение должно начинаться с LCK2-');
  try {
    const data = JSON.parse(dec.decode(b64UrlToBytes(raw.slice(idx + 5).replace(/[^A-Za-z0-9_-]/g, ''))));
    if (data.v !== 1 || typeof data.cert !== 'string' || !data.jwk) throw new Error('shape');
    return { cert: data.cert, jwk: data.jwk };
  } catch {
    throw new Error('Повреждённое приглашение администратора');
  }
}

/* ---------------- Token verification ---------------- */

function emptyDirectory() {
  return { v: 1, t: 'directory', seq: 0, ts: 0, owners: {}, admins: {}, premium: {}, revoked: [] };
}

function sanitizeDirectory(data) {
  const out = {
    v: 1,
    t: 'directory',
    seq: Math.max(0, Math.floor(Number(data.seq) || 0)),
    ts: Number(data.ts) || 0,
    owners: {},
    admins: {},
    premium: {},
    revoked: Array.isArray(data.revoked) ? data.revoked.filter((x) => typeof x === 'string').slice(-5000) : [],
  };
  for (const [k, v] of Object.entries(data.owners || {})) {
    const code = normalizeCode(k);
    if (code.length === 8) out.owners[code] = { nick: cleanName(v?.nick || OWNER_NICK), since: Number(v?.since) || 0 };
  }
  for (const [k, v] of Object.entries(data.admins || {})) {
    if (!v || typeof v !== 'object') continue;
    const id = k === 'PAYMENTS' ? 'PAYMENTS' : normalizeCode(k);
    if (!id || (id !== 'PAYMENTS' && id.length !== 8)) continue;
    const role = ['admin', 'issuer', 'revoked'].includes(v.role) ? v.role : 'revoked';
    out.admins[id] = {
      role,
      spk: typeof v.spk === 'string' ? v.spk : '',
      canPremium: !!v.canPremium,
      canAdmins: !!v.canAdmins,
      until: Math.max(0, Number(v.until) || 0),
      jti: typeof v.jti === 'string' ? v.jti : '',
      label: cleanName(v.label || ''),
      updated: Number(v.updated) || 0,
    };
  }
  for (const [k, v] of Object.entries(data.premium || {})) {
    const code = normalizeCode(k);
    if (code.length !== 8 || !v || typeof v !== 'object') continue;
    out.premium[code] = {
      until: Math.max(0, Number(v.until) || 0),
      plan: ['month', 'year', 'forever', 'gift', 'owner', 'admin'].includes(v.plan) ? v.plan : 'gift',
      src: String(v.src || 'admin').slice(0, 16),
      updated: Number(v.updated) || 0,
    };
  }
  return out;
}

function isRevoked(directory, jti) {
  return !!(jti && Array.isArray(directory?.revoked) && directory.revoked.includes(jti));
}

export async function verifyAdminCert(token, directory = emptyDirectory(), { now = Date.now(), depth = 0 } = {}) {
  try {
    if (depth > MAX_CHAIN_DEPTH) return { valid: false, reason: 'Слишком длинная цепочка доверия' };
    const { payload: p, sig, chain } = decodeToken(token, 'LCA1');
    if (p.v !== 1 || p.t !== 'admin' || !['admin', 'issuer'].includes(p.role)) return { valid: false, reason: 'Неверный тип сертификата' };
    if (p.sub !== 'PAYMENTS' && normalizeCode(p.sub).length !== 8) return { valid: false, reason: 'Неверный код администратора' };
    if (Number(p.iat) > now + 5 * 60_000) return { valid: false, reason: 'Сертификат выпущен в будущем' };
    if (isRevoked(directory, p.jti)) return { valid: false, reason: 'Сертификат отозван владельцем', jti: p.jti };
    const dirAdmin = directory?.admins?.[p.sub];
    if (dirAdmin && dirAdmin.role === 'revoked' && dirAdmin.jti === p.jti) {
      return { valid: false, reason: 'Права администратора сняты владельцем', jti: p.jti };
    }
    if (dirAdmin && dirAdmin.role === 'revoked' && !p.jti) return { valid: false, reason: 'Права администратора сняты' };
    let issuerOk = false;
    if (p.iss === 'ROOT' && !chain) {
      issuerOk = await verifyPayloadSignature(ADMIN_ROOT.rootPub, p, sig);
    } else if (chain) {
      const parent = await verifyAdminCert(chain, directory, { now, depth: depth + 1 });
      issuerOk = !!(parent.valid && parent.canAdmins && parent.sub === p.iss && await verifyPayloadSignature(parent.spk, p, sig));
    }
    if (!issuerOk) return { valid: false, reason: 'Подпись сертификата недействительна' };
    const expired = !!(p.exp && p.exp <= now);
    return {
      valid: !expired,
      expired,
      reason: expired ? 'Срок прав администратора истёк' : '',
      sub: p.sub === 'PAYMENTS' ? 'PAYMENTS' : normalizeCode(p.sub),
      role: p.role,
      spk: p.spk,
      canPremium: !!p.canPremium,
      canAdmins: !!p.canAdmins && p.role === 'admin',
      jti: p.jti,
      exp: Number(p.exp) || 0,
      token: String(token).trim(),
    };
  } catch (e) {
    return { valid: false, reason: e.message || 'Недействительный сертификат' };
  }
}

export async function verifyPremiumToken(token, expectedCode, directory = emptyDirectory(), { now = Date.now() } = {}) {
  try {
    const { payload: p, sig, chain } = decodeToken(token, 'LCP1');
    if (p.v !== 1 || p.t !== 'premium') return { valid: false, active: false, reason: 'Неверный тип ключа Premium' };
    const sub = normalizeCode(p.sub);
    if (sub.length !== 8) return { valid: false, active: false, reason: 'Неверный код владельца лицензии' };
    if (expectedCode && sub !== normalizeCode(expectedCode)) {
      return { valid: false, active: false, code: sub, reason: `Ключ выдан другому аккаунту (${sub.slice(0, 4)}-${sub.slice(4)})` };
    }
    if (Number(p.iat) > now + 5 * 60_000) return { valid: false, active: false, code: sub, reason: 'Некорректная дата выдачи' };
    if (isRevoked(directory, p.jti)) return { valid: false, active: false, code: sub, reason: 'Лицензия отозвана' };
    let issuerOk = false;
    let issuerLabel = p.iss === 'ROOT' ? OWNER_NICK : p.iss;
    if (p.iss === 'ROOT' && !chain) {
      issuerOk = await verifyPayloadSignature(ADMIN_ROOT.rootPub, p, sig);
    } else {
      const dirAdmin = directory?.admins?.[p.iss];
      if (dirAdmin && dirAdmin.role === 'revoked') {
        return { valid: false, active: false, code: sub, reason: 'Выдавший администратор отозван' };
      }
      if (dirAdmin && ['admin', 'issuer'].includes(dirAdmin.role) && dirAdmin.canPremium && dirAdmin.spk &&
          (!dirAdmin.until || dirAdmin.until > now) && !isRevoked(directory, dirAdmin.jti)) {
        issuerOk = await verifyPayloadSignature(dirAdmin.spk, p, sig);
        issuerLabel = dirAdmin.label || issuerLabel;
      }
      if (!issuerOk && chain) {
        const cert = await verifyAdminCert(chain, directory, { now });
        if (!cert.valid) return { valid: false, active: false, code: sub, reason: cert.reason || 'Цепочка администратора недействительна' };
        if (cert.sub === p.iss && cert.canPremium) {
          issuerOk = await verifyPayloadSignature(cert.spk, p, sig);
        }
      }
    }
    if (!issuerOk) return { valid: false, active: false, code: sub, reason: 'Подделанная или повреждённая подпись лицензии' };
    const exp = Number(p.exp) || 0;
    const expired = !!(exp && exp <= now);
    return {
      valid: true,
      active: !expired,
      expired,
      code: sub,
      plan: p.plan || 'month',
      iat: Number(p.iat) || 0,
      exp,
      forever: exp === 0,
      issuer: issuerLabel,
      source: p.src || 'manual',
      order: p.order || '',
      jti: p.jti,
      reason: expired ? 'Срок подписки истёк' : '',
    };
  } catch (e) {
    return { valid: false, active: false, reason: e.message || 'Неверный ключ активации' };
  }
}

/* ---------------- Entitlement manager (directory cache + sessions + badge cache) ---------------- */

export function createEntitlementManager(storage) {
  let backend = storage;
  if (!backend) {
    try { backend = globalThis.localStorage; } catch { backend = null; }
  }
  const listeners = new Set();
  const tokenCache = new Map(); // cacheKey -> Promise<result>
  const settledPrem = new Map(); // cacheKey -> verified premium result
  const settledAdmin = new Map(); // cacheKey -> verified admin cert result
  let signedData = ADMIN_ROOT.initialDirectory.data;
  let directory = sanitizeDirectory(signedData);
  let directorySig = ADMIN_ROOT.initialDirectory.sig;
  let rootSession = null; // { privateKey, jwk, accountCode, bundle, domain } — memory only!
  let adminSession = null; // { cert, privateKey, privJwk, info } — delegated admin on this device

  // Load cached signed directory if valid and newer than embedded snapshot.
  (async () => {
    try {
      const raw = backend?.getItem?.(DIR_STORAGE_KEY);
      if (raw) await applyDirectoryEnvelope(raw, { silent: true });
    } catch { /* ignore corrupt cache */ }
  })();

  // Restore delegated admin session on this device (never owner root key!).
  (async () => {
    try {
      const raw = backend?.getItem?.(ADMIN_SESSION_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved?.cert && saved?.jwk) await activateAdminSession(saved.cert, saved.jwk, { silent: true });
    } catch { /* ignore */ }
  })();

  function notify() {
    for (const fn of listeners) { try { fn(directory); } catch (e) { console.error(e); } }
  }

  function cachedVerify(key, fn) {
    if (tokenCache.has(key)) return tokenCache.get(key);
    const p = Promise.resolve().then(fn);
    tokenCache.set(key, p);
    if (tokenCache.size > 600) tokenCache.delete(tokenCache.keys().next().value);
    return p;
  }

  async function applyDirectoryEnvelope(input, { silent = false } = {}) {
    let env = input;
    if (typeof input === 'string') {
      try { env = JSON.parse(input); } catch { return false; }
    }
    if (!env || !env.data || typeof env.sig !== 'string') return false;
    if (env.data.v !== 1 || env.data.t !== 'directory') return false;
    const seq = Math.floor(Number(env.data.seq) || 0);
    if (seq <= directory.seq) return false;
    const ok = await verifyPayloadSignature(ADMIN_ROOT.rootPub, env.data, env.sig);
    if (!ok) return false;
    signedData = env.data;
    directory = sanitizeDirectory(env.data);
    directorySig = env.sig;
    try { backend?.setItem?.(DIR_STORAGE_KEY, JSON.stringify({ data: env.data, sig: env.sig })); } catch { /* full */ }
    if (adminSession) {
      const recheck = await verifyAdminCert(adminSession.cert, directory);
      if (!recheck.valid) adminSession = null;
    }
    if (!silent) notify();
    return true;
  }

  function premKey(token, code) { return `p|${directory.seq}|${normalizeCode(code)}|${token}`; }
  function admKey(token) { return `a|${directory.seq}|${token}`; }

  function verifyPremCached(token, code) {
    if (!token) return Promise.resolve(null);
    const key = premKey(token, code);
    if (settledPrem.has(key)) return Promise.resolve(settledPrem.get(key));
    return cachedVerify(key, () => verifyPremiumToken(token, code, directory).then((res) => {
      settledPrem.set(key, res);
      if (settledPrem.size > 600) settledPrem.delete(settledPrem.keys().next().value);
      notify();
      return res;
    }));
  }

  function verifyAdminCached(token) {
    if (!token) return Promise.resolve(null);
    const key = admKey(token);
    if (settledAdmin.has(key)) return Promise.resolve(settledAdmin.get(key));
    return cachedVerify(key, () => verifyAdminCert(token, directory).then((res) => {
      settledAdmin.set(key, res);
      if (settledAdmin.size > 600) settledAdmin.delete(settledAdmin.keys().next().value);
      notify();
      return res;
    }));
  }

  /** Fast synchronous status used by list/header renderers; tokens verified async then cached. */
  function getEntitlementsSync(code, { licenseToken = '', adminCert = '' } = {}) {
    const c = normalizeCode(code);
    const now = Date.now();
    const unlockedHere = !!(rootSession && rootSession.accountCode === c);
    const isOwner = !!(c && (unlockedHere || directory.owners[c]));
    const dirAdmin = c ? directory.admins[c] : null;
    const dirAdminActive = !!(dirAdmin && dirAdmin.role === 'admin' && (!dirAdmin.until || dirAdmin.until > now) && !isRevoked(directory, dirAdmin.jti));
    const certResolved = adminCert ? settledAdmin.get(admKey(adminCert)) : null;
    if (adminCert && !certResolved) verifyAdminCached(adminCert);
    const isAdmin = !isOwner && (dirAdminActive || !!(certResolved && certResolved.valid && certResolved.sub === c));

    let prem = null;
    if (isOwner) prem = { active: true, plan: 'owner', exp: 0, forever: true, source: 'role' };
    else if (isAdmin) prem = { active: true, plan: 'admin', exp: 0, forever: true, source: 'role' };
    else {
      const dp = c ? directory.premium[c] : null;
      if (dp && (dp.until === 0 || dp.until > now)) {
        prem = { active: true, plan: dp.until === 0 ? 'forever' : dp.plan, exp: dp.until, forever: dp.until === 0, source: dp.src || 'admin' };
      } else if (licenseToken) {
        const settled = settledPrem.get(premKey(licenseToken, c));
        if (settled) prem = settled.valid ? settled : { active: false, error: settled.reason };
        else verifyPremCached(licenseToken, c);
      }
    }
    const hasPremium = !!(prem && prem.active);
    const badge = isOwner ? 'owner' : isAdmin ? 'admin' : hasPremium ? 'premium' : null;
    return {
      code: c,
      isOwner,
      unlockedHere,
      isAdmin,
      canPremium: isOwner || (isAdmin && (dirAdminActive ? dirAdmin.canPremium : certResolved?.canPremium !== false)),
      canAdmins: isOwner || (isAdmin && !!(dirAdminActive ? dirAdmin.canAdmins : certResolved?.canAdmins)),
      premium: prem || { active: false },
      badge,
      limits: hasPremium ? PREMIUM_LIMITS : FREE_LIMITS,
    };
  }

  async function getEntitlements(code, opts = {}) {
    // Ensure async token results are settled into cache first.
    if (opts.licenseToken) await verifyPremCached(opts.licenseToken, code);
    if (opts.adminCert) await verifyAdminCached(opts.adminCert);
    return getEntitlementsSync(code, opts);
  }

  async function signAndApplyDirectory(mutator) {
    if (!rootSession) throw new Error('Войдите в аккаунт владельца паролем');
    const draft = JSON.parse(JSON.stringify(directory));
    draft.seq = directory.seq + 1;
    draft.ts = Date.now();
    mutator(draft);
    const sig = await signPayload(rootSession.privateKey, draft);
    const envelope = { data: draft, sig };
    await applyDirectoryEnvelope(envelope);
    return JSON.stringify(envelope);
  }

  async function unlockOwnerWithJwk(jwk, accountCode, bundle = ADMIN_ROOT.encryptedRootKey, domain = 'litechat-owner-root-v1') {
    if (!isRootPub(jwkToRawPub(jwk))) throw new Error('Ключ не соответствует корневому ключу владельца');
    const privateKey = await importSigningKey(jwk);
    const code = normalizeCode(accountCode);
    rootSession = { privateKey, jwk, accountCode: code, bundle, domain };
    adminSession = null;
    let directoryJson = null;
    if (code.length === 8) {
      const existing = directory.owners[code];
      if (!existing) {
        directoryJson = await signAndApplyDirectory((d) => {
          d.owners[code] = { nick: OWNER_NICK, since: Date.now() };
          d.premium[code] = { until: 0, plan: 'forever', src: 'owner', updated: Date.now() };
        });
      }
    }
    notify();
    return { nick: OWNER_NICK, directoryJson };
  }

  async function activateAdminSession(cert, jwk, { silent = false } = {}) {
    const info = await verifyAdminCert(cert, directory);
    if (!info.valid) throw new Error(info.reason || 'Приглашение администратора недействительно');
    if (jwkToRawPub(jwk) !== info.spk) throw new Error('Приватный ключ не совпадает с сертификатом администратора');
    const privateKey = await importSigningKey(jwk);
    adminSession = { cert: info.token, privateKey, privJwk: jwk, info };
    rootSession = null;
    try { backend?.setItem?.(ADMIN_SESSION_KEY, JSON.stringify({ cert: info.token, jwk, code: info.sub })); } catch { /* full */ }
    if (!silent) notify();
    return info;
  }

  return {
    get directory() { return directory; },
    get directoryEnvelope() { return { data: signedData, sig: directorySig }; },
    get isOwnerUnlocked() { return !!rootSession; },
    get unlockedAccountCode() { return rootSession?.accountCode || ''; },
    get adminSession() {
      if (!adminSession) return null;
      return { sub: adminSession.info.sub, canPremium: adminSession.info.canPremium, canAdmins: adminSession.info.canAdmins, exp: adminSession.info.exp, cert: adminSession.cert };
    },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    applyDirectoryEnvelope,
    verifyPremiumToken: (token, code) => verifyPremiumToken(token, code, directory),
    verifyAdminCert: (token) => verifyAdminCert(token, directory),
    getEntitlements,
    getEntitlementsSync,
    primeProfileBadges(profile) {
      if (!profile?.code) return Promise.resolve(null);
      const jobs = [];
      if (profile.prem) jobs.push(verifyPremCached(profile.prem, profile.code));
      if (profile.adm) jobs.push(verifyAdminCached(profile.adm));
      return Promise.all(jobs);
    },

    async unlockOwner(password, accountCode) {
      const jwk = await decryptJwkWithPassword(ADMIN_ROOT.encryptedRootKey, password);
      return unlockOwnerWithJwk(jwk, accountCode);
    },
    async unlockOwnerKeyfile(keyfileText, password, accountCode) {
      const raw = String(keyfileText || '');
      const idx = raw.indexOf('LCK1-');
      const parsed = JSON.parse(dec.decode(b64UrlToBytes(raw.slice(idx + 5).replace(/[^A-Za-z0-9_-]/g, ''))));
      const jwk = await importOwnerKeyfile(raw, password);
      return unlockOwnerWithJwk(jwk, accountCode, parsed.bundle, 'litechat-owner-keyfile-v1');
    },
    lock() {
      rootSession = null;
      adminSession = null;
      try { backend?.removeItem?.(ADMIN_SESSION_KEY); } catch { /* noop */ }
      notify();
    },
    activateAdminSession,

    /** Returns { directoryJson } signed directory update to publish on ADMIN_TOPIC. */
    signAndApplyDirectory,

    getActiveSigner() {
      if (rootSession) return { key: rootSession.privateKey, issuerId: 'ROOT', chain: '', isOwner: true };
      if (adminSession && adminSession.info.canPremium) {
        return { key: adminSession.privateKey, issuerId: adminSession.info.sub, chain: adminSession.cert, isOwner: false };
      }
      throw new Error('Нет прав на подпись — войдите как владелец или администратор');
    },

    async issuePremiumFor(targetCode, { plan = 'month', days, source = 'admin', order = '' } = {}) {
      const signer = this.getActiveSigner();
      if (!signer.isOwner && !signer.chain) throw new Error('Недостаточно прав');
      const token = await issuePremiumLicense(signer.key, {
        targetCode, plan, days, source, order, issuerId: signer.issuerId, chain: signer.chain,
      });
      let directoryJson = null;
      if (signer.isOwner) {
        const durDays = days !== undefined ? Number(days) : ({ month: 30, year: 365, forever: 0, gift: 30 }[plan] ?? 30);
        const until = durDays > 0 ? Date.now() + Math.min(durDays, 3650) * 86_400_000 : 0;
        const c = normalizeCode(targetCode);
        directoryJson = await signAndApplyDirectory((d) => {
          d.premium[c] = { until, plan: durDays > 0 ? plan : 'forever', src: source, updated: Date.now() };
        });
      }
      return { token, directoryJson };
    },

    /** Owner (or delegated admin with canAdmins) creates a device signing key + LCA1 cert + LCK2 invite. */
    async grantAdmin(targetCode, { canPremium = true, canAdmins = false, days = 365 } = {}) {
      const byRoot = !!rootSession;
      const byDelegate = !byRoot && !!adminSession?.info.canAdmins;
      if (!byRoot && !byDelegate) throw new Error('У вас нет права назначать администраторов');
      const c = normalizeCode(targetCode);
      if (c.length !== 8) throw new Error('Введите код друга из 8 символов');
      if (directory.owners[c]) throw new Error('Этот аккаунт уже является владельцем');
      const kp = await generateSigningKeypair();
      const signingKey = byRoot ? rootSession.privateKey : adminSession.privateKey;
      const cert = await issueAdminCert(signingKey, {
        targetId: c, spk: kp.pub, role: 'admin', canPremium, canAdmins, days,
        issuerId: byRoot ? 'ROOT' : adminSession.info.sub,
        chain: byRoot ? '' : adminSession.cert,
      });
      const parsed = decodeToken(cert, 'LCA1').payload;
      const until = parsed.exp || 0;
      let directoryJson = null;
      if (byRoot) {
        directoryJson = await signAndApplyDirectory((d) => {
          d.admins[c] = {
            role: 'admin', spk: kp.pub, canPremium: !!canPremium, canAdmins: !!canAdmins,
            until, jti: parsed.jti, label: '', updated: Date.now(),
          };
        });
      }
      return { cert, invite: createAdminInvite(cert, kp.privJwk), jti: parsed.jti, until, directoryJson };
    },

    async revokeAdmin(targetCode) {
      if (!rootSession) throw new Error('Только владелец может снимать администраторов');
      const c = targetCode === 'PAYMENTS' ? 'PAYMENTS' : normalizeCode(targetCode);
      const cur = directory.admins[c];
      const directoryJson = await signAndApplyDirectory((d) => {
        const prevJti = cur?.jti;
        if (prevJti && !d.revoked.includes(prevJti)) d.revoked.push(prevJti);
        d.admins[c] = {
          role: 'revoked', spk: '', canPremium: false, canAdmins: false,
          until: 0, jti: prevJti || '', label: cur?.label || '', updated: Date.now(),
        };
      });
      return { directoryJson };
    },

    async revokePremium(targetCode) {
      if (!rootSession) throw new Error('Только владелец может снимать прямой Premium');
      const c = normalizeCode(targetCode);
      if (directory.owners[c]) throw new Error('Нельзя снять Premium владельца');
      const directoryJson = await signAndApplyDirectory((d) => { delete d.premium[c]; });
      return { directoryJson };
    },

    async changeOwnerPassword(currentPassword, newPassword) {
      if (!rootSession) throw new Error('Сначала войдите в аккаунт владельца');
      const check = await decryptJwkWithPassword(rootSession.bundle, currentPassword, { domain: rootSession.domain });
      if (check.d !== rootSession.jwk.d) throw new Error('Неверный текущий пароль');
      const keyfile = await exportOwnerKeyfile(rootSession.jwk, newPassword);
      // New keyfile becomes the active session bundle for subsequent password changes in this session.
      const idx = keyfile.indexOf('LCK1-');
      const parsed = JSON.parse(dec.decode(b64UrlToBytes(keyfile.slice(idx + 5))));
      rootSession.bundle = parsed.bundle;
      rootSession.domain = 'litechat-owner-keyfile-v1';
      return keyfile;
    },

    /** Rotate the payment worker issuer keypair; returns { secretFile, directoryJson }. */
    async rotatePaymentIssuer() {
      if (!rootSession) throw new Error('Только владелец может менять ключ оплаты');
      const kp = await generateSigningKeypair();
      const prev = directory.admins.PAYMENTS;
      const directoryJson = await signAndApplyDirectory((d) => {
        if (prev?.jti && !d.revoked.includes(prev.jti)) d.revoked.push(prev.jti);
        d.admins.PAYMENTS = {
          role: 'issuer', spk: kp.pub, canPremium: true, canAdmins: false,
          until: 0, jti: newJti(), label: 'LiteChat Payments', updated: Date.now(),
        };
      });
      const secretFile = JSON.stringify({ v: 1, id: 'PAYMENTS', pub: kp.pub, privateJwk: kp.privJwk, createdAt: new Date().toISOString() }, null, 2);
      return { secretFile, directoryJson };
    },
  };
}
