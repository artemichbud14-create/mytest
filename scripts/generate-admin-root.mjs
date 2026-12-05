/**
 * One-time generator for the embedded LiteChat owner root of trust.
 *
 * NEVER pass the password on a command line that gets saved to a file; set LC_OWNER_PASSWORD
 * in the process environment. Nothing written to web/src/admin-root.js contains the password
 * or an unencrypted private key — only the public root key, PBKDF2+AES-GCM encrypted private
 * JWK, and the root-signed initial directory (authorizing the payment worker's issuer key).
 *
 * Usage:
 *   LC_OWNER_PASSWORD=... node scripts/generate-admin-root.mjs [--nick m0d] [--rotate]
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { b64UrlToBytes, bytesToB64Url, randomBytes } from '../web/src/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_JS = path.join(ROOT, 'web', 'src', 'admin-root.js');
const ISSUER_DIR = path.join(ROOT, 'workers', 'premium-webhook', '.dev-secrets');
const ISSUER_OUT = path.join(ISSUER_DIR, 'issuer-key.json');

const args = process.argv.slice(2);
const nickIdx = args.indexOf('--nick');
const ownerNick = nickIdx >= 0 ? String(args[nickIdx + 1] || 'm0d').trim() : 'm0d';
const rotate = args.includes('--rotate');
const password = process.env.LC_OWNER_PASSWORD || '';

if (!rotate && existsSync(OUT_JS)) {
  console.error('Refusing to overwrite existing web/src/admin-root.js (would invalidate issued grants). Pass --rotate only if intentional.');
  process.exit(1);
}
if (password.length < 10) {
  console.error('LC_OWNER_PASSWORD must be at least 10 characters.');
  process.exit(1);
}

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();

function canonical(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return '[' + obj.map(canonical).join(',') + ']';
  return '{' + Object.keys(obj).sort().filter((k) => obj[k] !== undefined)
    .map((k) => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
}

async function genEcdsa() {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const rawPub = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const privJwk = await subtle.exportKey('jwk', pair.privateKey);
  return { pair, pub: bytesToB64Url(rawPub), privJwk };
}

async function sign(privKey, payload) {
  const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privKey, enc.encode(canonical(payload))));
  return bytesToB64Url(sig);
}

async function encryptJwkWithPassword(jwk, pwd, iterations = 1_000_000) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const baseKey = await subtle.importKey('raw', enc.encode(pwd), 'PBKDF2', false, ['deriveKey']);
  const aesKey = await subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const plain = enc.encode(JSON.stringify({ domain: 'litechat-owner-root-v1', jwk }));
  const cipher = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode('litechat-owner-root-v1') }, aesKey, plain));
  return {
    kdf: 'PBKDF2-SHA256',
    iterations,
    salt: bytesToB64Url(salt),
    iv: bytesToB64Url(iv),
    data: bytesToB64Url(cipher),
  };
}

// Sanity check that WebCrypto raw public keys are 65-byte uncompressed P-256 points.
const root = await genEcdsa();
if (b64UrlToBytes(root.pub).length !== 65) throw new Error('Unexpected root pubkey size');

let issuer;
if (!rotate && existsSync(ISSUER_OUT)) {
  issuer = JSON.parse(await import('node:fs').then((m) => m.readFileSync(ISSUER_OUT, 'utf8')));
} else {
  const gen = await genEcdsa();
  issuer = { v: 1, id: 'PAYMENTS', pub: gen.pub, privateJwk: gen.privJwk, createdAt: new Date().toISOString() };
}

const now = Date.now();
const directoryPayload = {
  v: 1,
  t: 'directory',
  seq: 1,
  ts: now,
  owners: {},
  admins: {
    PAYMENTS: {
      role: 'issuer',
      canPremium: true,
      canAdmins: false,
      spk: issuer.pub,
      label: 'LiteChat Payments',
      updated: now,
    },
  },
  premium: {},
  revoked: [],
};
const directorySig = await sign(root.pair.privateKey, directoryPayload);
const encryptedRootKey = await encryptJwkWithPassword(root.privJwk, password, 1_000_000);

// Verify round-trip before writing anything.
{
  const baseKey = await subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  const aesKey = await subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: b64UrlToBytes(encryptedRootKey.salt), iterations: encryptedRootKey.iterations },
    baseKey, { name: 'AES-GCM', length: 256 }, false, ['decrypt'],
  );
  const dec = new Uint8Array(await subtle.decrypt({
    name: 'AES-GCM', iv: b64UrlToBytes(encryptedRootKey.iv), additionalData: enc.encode('litechat-owner-root-v1'),
  }, aesKey, b64UrlToBytes(encryptedRootKey.data)));
  const parsed = JSON.parse(new TextDecoder().decode(dec));
  if (parsed.jwk.d !== root.privJwk.d) throw new Error('Round-trip verification failed');
}

const moduleText = `/**
 * AUTO-GENERATED by scripts/generate-admin-root.mjs — DO NOT EDIT BY HAND.
 * Contains ONLY public verification data + PBKDF2/AES-256-GCM encrypted owner root key.
 * The plaintext password and unencrypted private key are NOT present here.
 */
export const ADMIN_ROOT = ${JSON.stringify({
  v: 1,
  ownerNick,
  createdAt: new Date(now).toISOString(),
  rootPub: root.pub,
  encryptedRootKey,
  initialDirectory: { data: directoryPayload, sig: directorySig },
}, null, 2)};
`;

writeFileSync(OUT_JS, moduleText, 'utf8');
mkdirSync(ISSUER_DIR, { recursive: true });
writeFileSync(ISSUER_OUT, JSON.stringify(issuer, null, 2), { encoding: 'utf8', mode: 0o600 });

// Ensure no plaintext secret leaked into generated module.
if (moduleText.includes(password) || moduleText.includes(root.privJwk.d)) {
  throw new Error('Secret leak detected in generated module');
}
console.log('✅ Generated web/src/admin-root.js (owner="' + ownerNick + '", rootPub=' + root.pub.slice(0, 16) + '…)');
console.log('✅ Payment issuer secret saved (gitignored): ' + path.relative(ROOT, ISSUER_OUT));
