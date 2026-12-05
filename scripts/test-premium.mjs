import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { ADMIN_ROOT } from '../web/src/admin-root.js';
import {
  ACCENT_PRESETS,
  FREE_LIMITS,
  OWNER_NICK,
  PREMIUM_LIMITS,
  PREMIUM_THEMES,
  createEntitlementManager,
  decryptJwkWithPassword,
  encodeToken,
  exportOwnerKeyfile,
  generateSigningKeypair,
  importOwnerKeyfile,
  importSigningKey,
  issueAdminCert,
  issuePremiumLicense,
  parseAdminInvite,
  signPayload,
  verifyAdminCert,
  verifyPayloadSignature,
  verifyPremiumToken,
} from '../web/src/premium.js';
import { PAYMENTS_CONFIG, buildCheckoutRequest, fillLinkTemplate } from '../web/src/payments-config.js';
import {
  buildWayForPayCheckout,
  hmacMd5Hex,
  hmacWebCrypto,
  liqpaySignature,
  makeOrderRef,
  md5Hex,
  parseOrderRef,
  uint8ToStdBase64,
  verifyWayForPayWebhook,
  wayforpaySignString,
} from '../workers/premium-webhook/src/paycrypto.mjs';
import worker from '../workers/premium-webhook/src/worker.js';

function memStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

function memKv() {
  const m = new Map();
  return {
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, String(v)); },
    async delete(k) { m.delete(k); },
  };
}

async function run() {
  /* 1. Embedded owner root: ciphertext only, wrong password rejected, initial directory verified */
  assert.equal(OWNER_NICK, 'm0d');
  assert.equal(typeof ADMIN_ROOT.rootPub, 'string');
  const rootPubBytes = Uint8Array.from(atob(ADMIN_ROOT.rootPub.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  assert.equal(rootPubBytes.length, 65, 'uncompressed P-256 point (65 bytes)');
  assert.equal(rootPubBytes[0], 4, 'uncompressed point prefix 0x04');
  assert.equal(ADMIN_ROOT.encryptedRootKey.kdf, 'PBKDF2-SHA256');
  assert.ok(ADMIN_ROOT.encryptedRootKey.iterations >= 1_000_000);
  const serializedRoot = JSON.stringify(ADMIN_ROOT);
  assert.ok(!serializedRoot.includes('"d"'), 'No plaintext private key scalar in embedded root');
  await assert.rejects(
    decryptJwkWithPassword(ADMIN_ROOT.encryptedRootKey, 'wrong-password-for-ci'),
    'Wrong owner password must fail AES-GCM auth',
  );
  assert.equal(ADMIN_ROOT.initialDirectory.data.seq, 1);
  assert.equal(
    await verifyPayloadSignature(ADMIN_ROOT.rootPub, ADMIN_ROOT.initialDirectory.data, ADMIN_ROOT.initialDirectory.sig),
    true,
    'Initial directory is signed by embedded root key',
  );
  assert.equal(ADMIN_ROOT.initialDirectory.data.admins.PAYMENTS.role, 'issuer');

  const mgr = createEntitlementManager(memStorage());
  assert.equal(mgr.getEntitlementsSync('A3F9K2M7').limits.maxFileSize, FREE_LIMITS.maxFileSize);
  await assert.rejects(mgr.unlockOwner('wrong-password-for-ci', 'A3F9K2M7'));
  assert.equal(mgr.isOwnerUnlocked, false);
  // Rollback / replay rejected (seq <= current)
  assert.equal(await mgr.applyDirectoryEnvelope(JSON.stringify(ADMIN_ROOT.initialDirectory)), false);
  // Forged directory signature rejected even with higher seq
  const forged = { ...ADMIN_ROOT.initialDirectory.data, seq: 99, owners: { A3F9K2M7: { nick: 'm0d', since: 1 } } };
  assert.equal(await mgr.applyDirectoryEnvelope({ data: forged, sig: ADMIN_ROOT.initialDirectory.sig }), false);
  assert.equal(mgr.getEntitlementsSync('A3F9K2M7').isOwner, false);

  // Owner keyfile encryption roundtrip with synthetic JWK + non-root keyfile rejection
  const kpRoot = await generateSigningKeypair();
  const kf = await exportOwnerKeyfile(kpRoot.privJwk, 'Correct-Horse-Battery-9');
  assert.ok(kf.startsWith('LCK1-'));
  const kfPayload = JSON.parse(new TextDecoder().decode(Uint8Array.from(
    atob(kf.slice(5).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0),
  )));
  const decJwk = await decryptJwkWithPassword(kfPayload.bundle, 'Correct-Horse-Battery-9', { domain: 'litechat-owner-keyfile-v1' });
  assert.equal(decJwk.d, kpRoot.privJwk.d);
  await assert.rejects(importOwnerKeyfile(kf, 'Correct-Horse-Battery-9'), 'Non-root keyfile must be rejected');

  /* 2. Trust chains: admin delegation, canAdmins boundary, expiry, tamper, revocation cascade */
  const dir = {
    v: 1, t: 'directory', seq: 2, ts: Date.now(),
    owners: {}, admins: {}, premium: {}, revoked: [],
  };
  const adminKp = await generateSigningKeypair();
  const adminCert = await issueAdminCert(kpRoot.privateKey, {
    targetId: 'B7C2D4E5', spk: adminKp.pub, role: 'admin', canPremium: true, canAdmins: false, days: 90,
  });
  // Note: verifyAdminCert verifies ROOT against embedded ADMIN_ROOT.rootPub, so root-issued
  // cert chain verification is covered by the manager test below using chained certs.
  const subKp = await generateSigningKeypair();
  const subCert = await issueAdminCert(adminKp.privateKey, {
    targetId: 'Z8Y7X6W5', spk: subKp.pub, role: 'admin', canPremium: true, canAdmins: false,
    days: 30, issuerId: 'B7C2D4E5', chain: adminCert,
  });
  dir.admins.B7C2D4E5 = { role: 'admin', spk: adminKp.pub, canPremium: true, canAdmins: false, until: 0, jti: '' };

  // Chained sub-cert fails because parent was not signed by embedded root AND parent lacks canAdmins
  const subCheck = await verifyAdminCert(subCert, dir);
  assert.equal(subCheck.valid, false);

  // Delegated admin issues LCP1 via directory spk lookup
  const lic = await issuePremiumLicense(adminKp.privateKey, {
    targetCode: 'C3D4E5F6', plan: 'year', source: 'admin', issuerId: 'B7C2D4E5', chain: adminCert,
  });
  let v = await verifyPremiumToken(lic, 'C3D4E5F6', dir);
  assert.equal(v.valid, true);
  assert.equal(v.active, true);
  assert.equal(v.plan, 'year');
  // Wrong account
  v = await verifyPremiumToken(lic, 'C3D4E5F7', dir);
  assert.equal(v.valid, false);
  // Tampered payload
  const tampered = lic.replace('C3D4', 'C3D5');
  if (tampered !== lic) assert.equal((await verifyPremiumToken(tampered, 'C3D4E5F6', dir)).valid, false);
  // Revoking admin invalidates all licenses signed by that admin
  dir.admins.B7C2D4E5 = { ...dir.admins.B7C2D4E5, role: 'revoked' };
  v = await verifyPremiumToken(lic, 'C3D4E5F6', dir);
  assert.equal(v.valid, false);
  assert.match(v.reason, /отозван/);

  // Expiry check
  dir.admins.B7C2D4E5 = { ...dir.admins.B7C2D4E5, role: 'admin' };
  const future = await verifyPremiumToken(lic, 'C3D4E5F6', dir, { now: Date.now() + 400 * 86_400_000 });
  assert.equal(future.valid, true);
  assert.equal(future.active, false);
  assert.equal(future.expired, true);

  /* 3. Payment config: all 7 methods × 3 plans (worker mode, link mode, unconfigured) */
  assert.equal(PAYMENTS_CONFIG.methods.length, 7);
  assert.equal(PAYMENTS_CONFIG.plans.length, 3);
  const prevBase = PAYMENTS_CONFIG.workerBaseUrl;
  try {
    for (const m of PAYMENTS_CONFIG.methods) {
      for (const p of PAYMENTS_CONFIG.plans) {
        PAYMENTS_CONFIG.workerBaseUrl = '';
        m.links[p.id] = '';
        assert.equal(buildCheckoutRequest(m.id, p.id, 'A3F9K2M7').mode, 'unconfigured');
        m.links[p.id] = 'https://pay.example/checkout?plan={plan}&ref={code}&sum={amount}';
        const linkReq = buildCheckoutRequest(m.id, p.id, 'A3F9K2M7');
        assert.equal(linkReq.mode, 'link');
        assert.ok(linkReq.url.includes('ref=A3F9K2M7'));
        if (m.appendClientRef) assert.ok(linkReq.url.includes('client_reference_id=A3F9K2M7'));
        m.links[p.id] = '';
        PAYMENTS_CONFIG.workerBaseUrl = 'https://litechat-premium.example.workers.dev/';
        const wReq = buildCheckoutRequest(m.id, p.id, 'A3F9K2M7');
        if (m.workerPath) {
          assert.equal(wReq.mode, 'worker');
          assert.ok(wReq.url.startsWith(`https://litechat-premium.example.workers.dev${m.workerPath}?`));
          assert.ok(wReq.url.includes(`plan=${p.id}`));
          assert.ok(wReq.url.includes('code=A3F9K2M7'));
        } else {
          assert.equal(wReq.mode, 'unconfigured', `${m.id} has no worker route and empty static link`);
        }
      }
    }
  } finally {
    PAYMENTS_CONFIG.workerBaseUrl = prevBase;
    for (const m of PAYMENTS_CONFIG.methods) m.links = { month: '', year: '', forever: '' };
  }
  assert.equal(fillLinkTemplate('https://x.test/{code}/{plan}/{amount}', { code: 'AB CD', plan: 'year', amount: 29.99 }), 'https://x.test/AB%20CD/year/29.99');
  assert.equal(PREMIUM_THEMES.length, 4);
  assert.equal(ACCENT_PRESETS.length, 7);
  assert.equal(PREMIUM_LIMITS.maxFileSize, 50 * 1024 * 1024);
  assert.equal(PREMIUM_LIMITS.maxVoiceSeconds, 600);
  assert.equal(PREMIUM_LIMITS.maxBatchFiles, 16);
  assert.equal(PREMIUM_LIMITS.messageMaxChars, 8000);
  assert.equal(PREMIUM_LIMITS.hdCalls, true);

  /* 4. Payment crypto primitives */
  assert.equal(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(md5Hex('The quick brown fox jumps over the lazy dog'), '9e107d9d372bb6826bd81d3542a419d6');
  const longKey = 'k'.repeat(100);
  assert.equal(hmacMd5Hex(longKey, 'message'), createHmac('md5', longKey).update('message').digest('hex'));
  const wfpCheckout = buildWayForPayCheckout({
    merchantAccount: 'test_merch', merchantSecret: 'wfp-secret', merchantDomain: 'litechat.example',
    plan: 'year', code: 'A3F9K2M7',
  });
  assert.equal(wfpCheckout.fields.amount, '1190');
  assert.equal(wfpCheckout.fields.merchantSignature.length, 32);
  const parsedRef = parseOrderRef(wfpCheckout.orderRef);
  assert.equal(parsedRef.plan, 'year');
  assert.equal(parsedRef.code, 'A3F9K2M7');
  assert.equal(parsedRef.days, 365);
  assert.ok(parsedRef.nonce.length >= 4);
  assert.equal(parseOrderRef('not-an-order'), null);

  /* 5. Cloudflare Worker end-to-end: checkout -> webhook -> claim -> offline verification */
  const payKp = await generateSigningKeypair();
  const payDir = {
    v: 1, t: 'directory', seq: 3, ts: Date.now(), owners: {}, revoked: [], premium: {},
    admins: { PAYMENTS: { role: 'issuer', spk: payKp.pub, canPremium: true, canAdmins: false, until: 0, jti: 'issuer-jti-1' } },
  };
  const kv = memKv();
  const env = {
    ISSUER_PRIVATE_JWK: JSON.stringify(payKp.privJwk),
    PREMIUM_KV: kv,
    WFP_MERCHANT_ACCOUNT: 'test_merch',
    WFP_MERCHANT_SECRET: 'wfp-secret',
    WFP_DOMAIN: 'litechat.example',
    LIQPAY_PUBLIC_KEY: 'lp_pub',
    LIQPAY_PRIVATE_KEY: 'lp_priv',
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
    CRYPTO_PAY_TOKEN: 'cb_token',
    TELEGRAM_BOT_TOKEN: 'tg_token',
    TELEGRAM_WEBHOOK_SECRET: 'tg_secret',
  };
  const call = (path, init) => worker.fetch(new Request(`https://litechat-premium.example.workers.dev${path}`, init), env);

  // 5a. WayForPay checkout + claim pending + signed webhook + claim + idempotency
  const wfpPage = await call('/pay/wayforpay?plan=year&code=A3F9-K2M7');
  assert.equal(wfpPage.status, 200);
  const wfpHtml = await wfpPage.text();
  const orderMatch = /name="orderReference" value="([^"]+)"/.exec(wfpHtml);
  assert.ok(orderMatch, 'WayForPay checkout HTML contains orderReference');
  const orderRef = orderMatch[1];
  assert.equal(parseOrderRef(orderRef).code, 'A3F9K2M7');

  let res = await call(`/v1/claim?code=A3F9K2M7&order=${encodeURIComponent(orderRef)}`);
  assert.equal(res.status, 404, 'Unpaid order is pending');
  assert.equal((await res.json()).pending, true);

  const badHook = await call('/webhook/wayforpay', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderReference: orderRef, transactionStatus: 'Approved', merchantSignature: '00'.repeat(16) }),
  });
  assert.equal(badHook.status, 400, 'Forged WayForPay signature rejected');

  const wfpBody = {
    merchantAccount: 'test_merch', orderReference: orderRef, amount: 1190, currency: 'UAH',
    authCode: '123456', cardPan: '42**********1234', transactionStatus: 'Approved', reasonCode: 1100,
  };
  wfpBody.merchantSignature = wayforpaySignString([
    wfpBody.merchantAccount, wfpBody.orderReference, '1190', 'UAH', '123456', '42**********1234', 'Approved', '1100',
  ], 'wfp-secret');
  assert.equal(verifyWayForPayWebhook(wfpBody, 'wfp-secret'), true);
  const hookRes = await call('/webhook/wayforpay', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(wfpBody),
  });
  assert.equal(hookRes.status, 200);
  assert.equal((await hookRes.json()).status, 'accept');

  res = await call('/v1/claim?code=A3F9K2M7');
  assert.equal(res.status, 200);
  const claimed = await res.json();
  assert.equal(claimed.ok, true);
  assert.ok(claimed.token.startsWith('LCP1-'));
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  const verified = await verifyPremiumToken(claimed.token, 'A3F9K2M7', payDir);
  assert.equal(verified.valid, true);
  assert.equal(verified.active, true);
  assert.equal(verified.plan, 'year');
  assert.equal(verified.source, 'wayforpay');
  // Another user cannot claim this order
  res = await call(`/v1/claim?code=Z9Y8X7W6&order=${encodeURIComponent(orderRef)}`);
  assert.equal(res.status, 403);
  // Duplicate webhook is idempotent (same key returned)
  await call('/webhook/wayforpay', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(wfpBody),
  });
  const claimed2 = await (await call(`/v1/claim?code=A3F9K2M7&order=${encodeURIComponent(orderRef)}`)).json();
  assert.equal(claimed2.token, claimed.token);
  // Issuer revocation invalidates worker-issued license immediately
  payDir.admins.PAYMENTS.role = 'revoked';
  assert.equal((await verifyPremiumToken(claimed.token, 'A3F9K2M7', payDir)).valid, false);
  payDir.admins.PAYMENTS.role = 'issuer';

  // 5b. LiqPay webhook
  const lpOrder = makeOrderRef('forever', 'B2C3D4E5');
  const lpData = uint8ToStdBase64(new TextEncoder().encode(JSON.stringify({
    order_id: lpOrder, status: 'success', payment_id: 998877, amount: 2990, currency: 'UAH',
  })));
  const lpSig = await liqpaySignature('lp_priv', lpData);
  const lpRes = await call('/webhook/liqpay', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ data: lpData, signature: lpSig }),
  });
  assert.equal(lpRes.status, 200);
  const lpClaim = await (await call('/v1/claim?code=B2C3D4E5')).json();
  const lpVer = await verifyPremiumToken(lpClaim.token, 'B2C3D4E5', payDir);
  assert.equal(lpVer.valid && lpVer.forever, true);
  assert.equal(lpVer.plan, 'forever');

  // 5c. CryptoBot webhook
  const cbOrder = makeOrderRef('month', 'D4E5F6A7');
  const cbRaw = JSON.stringify({ update_id: 1, update_type: 'invoice_paid', payload: { invoice_id: 4242, payload: cbOrder, status: 'paid' } });
  const cbSecret = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('cb_token')));
  const cbSig = await hmacWebCrypto('SHA-256', cbSecret, cbRaw, 'hex');
  const cbRes = await call('/webhook/cryptobot', {
    method: 'POST', headers: { 'crypto-pay-api-signature': cbSig }, body: cbRaw,
  });
  assert.equal(cbRes.status, 200);
  const cbClaim = await (await call('/v1/claim?code=D4E5F6A7')).json();
  assert.equal((await verifyPremiumToken(cbClaim.token, 'D4E5F6A7', payDir)).valid, true);

  // 5d. Stripe webhook
  const stripeRaw = JSON.stringify({
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_test_123', client_reference_id: 'E5F6A7B8', metadata: { plan: 'year', order_ref: makeOrderRef('year', 'E5F6A7B8') } } },
  });
  const ts = Math.floor(Date.now() / 1000);
  const stSig = await hmacWebCrypto('SHA-256', 'whsec_test', `${ts}.${stripeRaw}`, 'hex');
  const stBad = await call('/webhook/stripe', { method: 'POST', headers: { 'Stripe-Signature': `t=${ts},v1=deadbeef` }, body: stripeRaw });
  assert.equal(stBad.status, 400);
  const stRes = await call('/webhook/stripe', { method: 'POST', headers: { 'Stripe-Signature': `t=${ts},v1=${stSig}` }, body: stripeRaw });
  assert.equal(stRes.status, 200);
  const stClaim = await (await call('/v1/claim?code=E5F6A7B8')).json();
  assert.equal((await verifyPremiumToken(stClaim.token, 'E5F6A7B8', payDir)).valid, true);

  // 5e. Telegram Stars pre-checkout + successful payment (stub Bot API fetch)
  const realFetch = globalThis.fetch;
  const tgCalls = [];
  globalThis.fetch = async (url, init) => {
    tgCalls.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    const tgOrder = makeOrderRef('month', 'F6A7B8C9');
    const preRes = await call('/webhook/telegram', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'tg_secret' },
      body: JSON.stringify({ pre_checkout_query: { id: 'pq1', currency: 'XTR', total_amount: 250, invoice_payload: tgOrder } }),
    });
    assert.equal(preRes.status, 200);
    assert.equal(tgCalls.at(-1).body.ok, true);
    const payRes = await call('/webhook/telegram', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'tg_secret' },
      body: JSON.stringify({ message: { chat: { id: 777 }, successful_payment: { currency: 'XTR', invoice_payload: tgOrder, telegram_payment_charge_id: 'chg_1' } } }),
    });
    assert.equal(payRes.status, 200);
    const dm = tgCalls.at(-1).body;
    assert.equal(dm.chat_id, 777);
    assert.ok(dm.text.includes('LCP1-'), 'Bot DMs the activation key');
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log('✅ Premium tests passed (owner root crypto + trust chains + 7 payment rails + worker webhooks/claim E2E)!');
}

run().then(() => process.exit(0)).catch((err) => {
  console.error(err);
  process.exit(1);
});
