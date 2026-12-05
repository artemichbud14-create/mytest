/**
 * Pure payment-gateway signature & order-reference helpers (Cloudflare Workers + Node >= 20).
 * Zero Node-only APIs — uses WebCrypto (SHA-256 / SHA-1 / HMAC) + a compact MD5 for WayForPay HMAC-MD5.
 */

const enc = new TextEncoder();
const PLANS = new Set(['month', 'year', 'forever']);
const PLAN_DAYS = { month: 30, year: 365, forever: 0 };
export const PLAN_PRICES = {
  month: { uah: 149, usd: '3.99', stars: 250, usdt: '4' },
  year: { uah: 1190, usd: '29.99', stars: 1990, usdt: '30' },
  forever: { uah: 2990, usd: '79.99', stars: 4900, usdt: '80' },
};

export function normalizeFriendCode(input) {
  const s = String(input || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return /^[0-9A-Z]{8}$/.test(s) && !/[U]/.test(s) ? s : '';
}

export function formatFriendCode(code8) {
  return code8.length === 8 ? `${code8.slice(0, 4)}-${code8.slice(4)}` : code8;
}

export function makeOrderRef(plan, code, nonce = '') {
  const p = PLANS.has(plan) ? plan : 'month';
  const c = normalizeFriendCode(code);
  if (!c) throw new Error('Invalid friend code');
  const n = nonce || Math.random().toString(36).slice(2, 8).toUpperCase();
  return `LC-${p}-${c}-${n}`;
}

export function parseOrderRef(ref) {
  const m = String(ref || '').trim().match(/^LC-(month|year|forever)-([0-9A-Z]{8})(?:-([A-Za-z0-9_-]{1,32}))?$/i);
  if (!m) return null;
  const code = normalizeFriendCode(m[2]);
  if (!code) return null;
  return { plan: m[1].toLowerCase(), code, nonce: m[3] || '', days: PLAN_DAYS[m[1].toLowerCase()] };
}

export function bytesToHexLower(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const clean = String(hex || '').trim().toLowerCase();
  if (!/^[0-9a-f]*$/.test(clean) || clean.length % 2) return new Uint8Array();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function timingSafeEqual(a, b) {
  const ba = typeof a === 'string' ? enc.encode(a) : a;
  const bb = typeof b === 'string' ? enc.encode(b) : b;
  if (!ba || !bb || ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function toBytes(v) {
  return typeof v === 'string' ? enc.encode(v) : new Uint8Array(v);
}

export async function hmacWebCrypto(hash, key, message, encoding = 'hex') {
  const algo = hash === 'SHA-1' ? 'SHA-1' : 'SHA-256';
  const k = await globalThis.crypto.subtle.importKey('raw', toBytes(key), { name: 'HMAC', hash: algo }, false, ['sign']);
  const sig = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', k, toBytes(message)));
  if (encoding === 'base64') return uint8ToStdBase64(sig);
  return bytesToHexLower(sig);
}

export function uint8ToStdBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  if (typeof btoa === 'function') return btoa(bin);
  return globalThis.Buffer.from(bytes).toString('base64');
}

export function stdBase64ToBytes(b64) {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(globalThis.Buffer.from(b64, 'base64'));
}

export async function sha1Base64(text) {
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-1', enc.encode(text)));
  return uint8ToStdBase64(d);
}

/* ---------------- Compact MD5 (RFC 1321) + HMAC-MD5 (RFC 2104/2202) for WayForPay ---------------- */

function md5Bytes(inputBytes) {
  const bytes = toBytes(inputBytes);
  const bitLen = bytes.length * 8;
  const paddedLen = (((bytes.length + 8) >>> 6) + 1) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, bitLen >>> 0, true);
  dv.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000), true);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000);
  const M = new Uint32Array(16);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let j = 0; j < 16; j++) M[j] = dv.getUint32(off + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const tmp = D;
      D = C;
      C = B;
      const sum = (A + F + K[i] + M[g]) >>> 0;
      B = (B + ((sum << S[i]) | (sum >>> (32 - S[i])))) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, a0, true);
  odv.setUint32(4, b0, true);
  odv.setUint32(8, c0, true);
  odv.setUint32(12, d0, true);
  return out;
}

export function md5Hex(input) {
  return bytesToHexLower(md5Bytes(input));
}

export function hmacMd5Hex(key, message) {
  let k = toBytes(key);
  if (k.length > 64) k = md5Bytes(k);
  const ipad = new Uint8Array(64).fill(0x36);
  const opad = new Uint8Array(64).fill(0x5c);
  for (let i = 0; i < k.length; i++) { ipad[i] ^= k[i]; opad[i] ^= k[i]; }
  const msg = toBytes(message);
  const inner = new Uint8Array(64 + msg.length);
  inner.set(ipad); inner.set(msg, 64);
  const innerHash = md5Bytes(inner);
  const outer = new Uint8Array(64 + 16);
  outer.set(opad); outer.set(innerHash, 64);
  return bytesToHexLower(md5Bytes(outer));
}

/* ---------------- Stripe ---------------- */

export async function verifyStripeSignature(header, rawBody, secret, { nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300 } = {}) {
  if (!header || !secret) return false;
  const parts = String(header).split(',');
  let timestamp = '';
  const v1s = [];
  for (const part of parts) {
    const [k, ...rest] = part.trim().split('=');
    if (k === 't') timestamp = rest.join('=');
    else if (k === 'v1') v1s.push(rest.join('='));
  }
  const t = Number(timestamp);
  if (!t || Math.abs(nowSec - t) > toleranceSec || !v1s.length) return false;
  const expected = await hmacWebCrypto('SHA-256', secret, `${t}.${rawBody}`, 'hex');
  return v1s.some((v) => timingSafeEqual(v.toLowerCase(), expected));
}

/* ---------------- LiqPay ---------------- */

export function liqpaySignature(privateKey, dataB64) {
  return sha1Base64(`${privateKey}${dataB64}${privateKey}`);
}

export async function verifyLiqPaySignature(dataB64, signatureB64, privateKey) {
  if (!dataB64 || !signatureB64 || !privateKey) return false;
  const expected = await liqpaySignature(privateKey, dataB64);
  return timingSafeEqual(signatureB64, expected);
}

export async function buildLiqPayCheckout({ publicKey, privateKey, plan, code, serverUrl, resultUrl }) {
  const price = PLAN_PRICES[plan];
  if (!price) throw new Error('Unknown plan');
  const orderRef = makeOrderRef(plan, code);
  const params = {
    version: '3',
    action: 'pay',
    public_key: publicKey,
    amount: price.uah,
    currency: 'UAH',
    description: `LiteChat Premium (${plan}) — ${formatFriendCode(code)}`,
    order_id: orderRef,
    ...(serverUrl ? { server_url: serverUrl } : {}),
    ...(resultUrl ? { result_url: resultUrl } : {}),
    language: 'ru',
  };
  const data = uint8ToStdBase64(enc.encode(JSON.stringify(params)));
  const signature = await liqpaySignature(privateKey, data);
  return { orderRef, action: 'https://www.liqpay.ua/api/3/checkout', fields: { data, signature } };
}

/* ---------------- WayForPay ---------------- */

export function wayforpaySignString(parts, secret) {
  return hmacMd5Hex(secret, parts.join(';'));
}

export function buildWayForPayCheckout({ merchantAccount, merchantSecret, merchantDomain, plan, code, serverUrl, returnUrl, nowSec = Math.floor(Date.now() / 1000) }) {
  const price = PLAN_PRICES[plan];
  if (!price) throw new Error('Unknown plan');
  const orderRef = makeOrderRef(plan, code);
  const productName = `LiteChat Premium (${plan})`;
  const fields = {
    merchantAccount,
    merchantDomainName: merchantDomain,
    orderReference: orderRef,
    orderDate: String(nowSec),
    amount: String(price.uah),
    currency: 'UAH',
    productName: [productName],
    productPrice: [String(price.uah)],
    productCount: ['1'],
    ...(returnUrl ? { returnUrl } : {}),
    ...(serverUrl ? { serviceUrl: serverUrl } : {}),
    language: 'RU',
  };
  const signParts = [
    merchantAccount, merchantDomain, orderRef, String(nowSec), String(price.uah), 'UAH',
    productName, '1', String(price.uah),
  ];
  const merchantSignature = wayforpaySignString(signParts, merchantSecret);
  return { orderRef, action: 'https://secure.wayforpay.com/pay', fields: { ...fields, merchantSignature } };
}

export function verifyWayForPayWebhook(body, secret) {
  if (!body || !secret) return false;
  const parts = [
    body.merchantAccount, body.orderReference, String(body.amount), body.currency,
    body.authCode || '', body.cardPan || '', String(body.transactionStatus || ''), String(body.reasonCode ?? ''),
  ];
  const expected = wayforpaySignString(parts, secret);
  return timingSafeEqual(String(body.merchantSignature || '').toLowerCase(), expected);
}

export function wayforpayAck(orderReference, secret, nowSec = Math.floor(Date.now() / 1000)) {
  const status = 'accept';
  return {
    orderReference,
    status,
    time: nowSec,
    signature: wayforpaySignString([orderReference, status, String(nowSec)], secret),
  };
}

/* ---------------- CryptoBot (Crypto Pay API) ---------------- */

export async function verifyCryptoBotSignature(rawBody, signatureHex, token) {
  if (!token || !signatureHex) return false;
  const secretKey = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', enc.encode(token)));
  const expected = await hmacWebCrypto('SHA-256', secretKey, rawBody, 'hex');
  return timingSafeEqual(String(signatureHex).toLowerCase(), expected);
}

export { hexToBytes };
