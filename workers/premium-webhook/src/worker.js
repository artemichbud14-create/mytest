/**
 * LiteChat Premium Payment Webhook & Invoice Worker (Cloudflare Workers, zero npm deps).
 *
 * IMPORTANT SECURITY PROPERTY:
 * This worker NEVER holds the owner's root key. It signs LCP1-… licenses with a scoped
 * "PAYMENTS" issuer key (ISSUER_PRIVATE_JWK) that m0d can revoke/rotate at any time from
 * the in-app Admin Panel. All merchant secrets live in Cloudflare Worker Secrets.
 */
import { importSigningKey, issuePremiumLicense } from '../../../web/src/premium.js';
import {
  PLAN_PRICES,
  buildLiqPayCheckout,
  buildWayForPayCheckout,
  formatFriendCode,
  normalizeFriendCode,
  parseOrderRef,
  makeOrderRef,
  verifyCryptoBotSignature,
  verifyLiqPaySignature,
  verifyStripeSignature,
  verifyWayForPayWebhook,
  wayforpayAck,
} from './paycrypto.mjs';

const PLAN_TITLE = { month: '1 месяц', year: '12 месяцев', forever: 'Навсегда' };

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders() },
  });
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function autoPostForm(title, action, fields) {
  const inputs = Object.entries(fields).flatMap(([name, val]) => {
    const values = Array.isArray(val) ? val : [val];
    const htmlName = Array.isArray(val) ? `${name}[]` : name;
    return values.map((v) => `<input type="hidden" name="${escapeHtml(htmlName)}" value="${escapeHtml(v)}">`);
  }).join('\n');
  return new Response(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#121522;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0}
.card{background:#1b2030;border:1px solid #2e3650;border-radius:18px;padding:28px;max-width:380px;text-align:center}
button{background:#6366f1;color:#fff;border:0;border-radius:12px;padding:12px 22px;font-size:16px;font-weight:600;cursor:pointer;margin-top:14px}</style></head>
<body><div class="card"><h2>Переход к оплате…</h2><p>Если страница оплаты не открылась автоматически, нажмите кнопку ниже.</p>
<form id="pay" method="POST" action="${escapeHtml(action)}" accept-charset="utf-8">${inputs}<button type="submit">Перейти к оплате</button></form></div>
<script>document.getElementById('pay').submit();</script></body></html>`, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders() },
  });
}

function successPage({ code, token, plan }) {
  const safeToken = escapeHtml(token || '');
  const codeFmt = escapeHtml(formatFriendCode(code));
  return new Response(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>LiteChat Premium — оплата принята</title>
<style>body{font:16px/1.55 system-ui,sans-serif;background:#10131d;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box}
.card{background:#191e2e;border:1px solid #2f3752;border-radius:20px;padding:28px;max-width:520px;width:100%;box-sizing:border-box}
h1{font-size:22px;margin:0 0 8px}textarea{width:100%;height:120px;background:#0e111a;color:#c7d2fe;border:1px solid #384262;border-radius:12px;padding:10px;font:12px/1.4 ui-monospace,monospace;box-sizing:border-box;word-break:break-all}
button,.btn{display:inline-block;background:#6366f1;color:#fff;border:0;border-radius:12px;padding:12px 18px;font-size:15px;font-weight:600;cursor:pointer;text-decoration:none;margin:10px 8px 0 0}
.muted{color:#94a3b8;font-size:14px}</style></head>
<body><div class="card">
<h1>👑 Premium активируется!</h1>
${token
    ? `<p>Оплата подтверждена для аккаунта <b>${codeFmt}</b> (${escapeHtml(PLAN_TITLE[plan] || plan)}).</p>
<p class="muted">Вернитесь в LiteChat → <b>Настройки → Premium</b> и нажмите <b>«Проверить оплату»</b> — подписка подтянется автоматически. Либо вставьте этот ключ вручную:</p>
<textarea id="key" readonly>${safeToken}</textarea>
<button onclick="navigator.clipboard.writeText(document.getElementById('key').value).then(()=>this.textContent='Скопировано ✓')">Скопировать ключ</button>`
    : `<p>Спасибо! Платёж обрабатывается. Откройте LiteChat → <b>Настройки → Premium → Проверить оплату</b> через 5–10 секунд${code ? ` (код ${codeFmt})` : ''}.</p>`}
<p class="muted">Ключ привязан только к вашему коду друга и проверяется криптографически внутри LiteChat.</p>
</div></body></html>`, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders() },
  });
}

async function loadIssuer(env) {
  const raw = env.ISSUER_PRIVATE_JWK;
  if (!raw) throw new Error('ISSUER_PRIVATE_JWK is not configured');
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const jwk = parsed.privateJwk || parsed;
  const key = await importSigningKey(jwk);
  return key;
}

/** Idempotently issue + store an LCP1 license for an approved order. */
async function fulfillOrder(env, { orderRef, orderId, plan, code, source }) {
  const parsed = orderRef ? parseOrderRef(orderRef) : null;
  const finalPlan = parsed?.plan || plan;
  const finalCode = parsed?.code || normalizeFriendCode(code);
  if (!finalCode || !PLAN_PRICES[finalPlan]) throw new Error('Missing friend code or plan in order');
  const kv = env.PREMIUM_KV;
  const dedupKey = `order:${source}:${orderId || orderRef}`;
  if (kv) {
    const existing = await kv.get(dedupKey);
    if (existing) {
      const rec = JSON.parse(existing);
      await kv.put(`latest:${rec.code}`, existing, { expirationTtl: 60 * 60 * 24 * 370 * 10 });
      return { ...rec, deduplicated: true };
    }
  }
  const issuerKey = await loadIssuer(env);
  const token = await issuePremiumLicense(issuerKey, {
    targetCode: finalCode,
    plan: finalPlan,
    source,
    order: orderId || orderRef || '',
    issuerId: 'PAYMENTS',
  });
  const rec = { token, code: finalCode, plan: finalPlan, order: orderId || orderRef || '', ts: Date.now() };
  if (kv) {
    const str = JSON.stringify(rec);
    const ttl = finalPlan === 'forever' ? 60 * 60 * 24 * 365 * 10 : 60 * 60 * 24 * 400;
    await kv.put(dedupKey, str, { expirationTtl: ttl });
    // Only advance latest if newer (so a late duplicate webhook for an old month doesn't downgrade).
    const prev = await kv.get(`latest:${finalCode}`);
    if (!prev || (JSON.parse(prev).ts || 0) <= rec.ts) {
      await kv.put(`latest:${finalCode}`, str, { expirationTtl: ttl });
    }
  }
  return rec;
}

async function telegramApi(env, method, body) {
  if (!env.TELEGRAM_BOT_TOKEN) return null;
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });

    try {
      if (path === '/' || path === '/health') {
        return json({ ok: true, service: 'litechat-premium-webhook', issuer: 'PAYMENTS', hasIssuer: !!env.ISSUER_PRIVATE_JWK, hasKv: !!env.PREMIUM_KV });
      }

      /* ---------------- Dynamic checkout links ---------------- */
      if (request.method === 'GET' && path.startsWith('/pay/')) {
        const provider = path.slice(5);
        const plan = url.searchParams.get('plan') || 'month';
        const code = normalizeFriendCode(url.searchParams.get('code'));
        if (!PLAN_PRICES[plan]) return json({ ok: false, error: 'Unknown plan' }, 400);
        if (!code) return json({ ok: false, error: 'Invalid friend code (8 chars)' }, 400);
        const origin = url.origin;
        const successUrl = `${origin}/success?code=${code}&plan=${plan}`;

        if (provider === 'wayforpay') {
          if (!env.WFP_MERCHANT_ACCOUNT || !env.WFP_MERCHANT_SECRET) return json({ ok: false, error: 'WayForPay not configured' }, 503);
          const built = buildWayForPayCheckout({
            merchantAccount: env.WFP_MERCHANT_ACCOUNT,
            merchantSecret: env.WFP_MERCHANT_SECRET,
            merchantDomain: env.WFP_DOMAIN || url.hostname,
            plan, code,
            serverUrl: `${origin}/webhook/wayforpay`,
            returnUrl: successUrl,
          });
          return autoPostForm('WayForPay — LiteChat Premium', built.action, built.fields);
        }

        if (provider === 'liqpay') {
          if (!env.LIQPAY_PUBLIC_KEY || !env.LIQPAY_PRIVATE_KEY) return json({ ok: false, error: 'LiqPay not configured' }, 503);
          const built = await buildLiqPayCheckout({
            publicKey: env.LIQPAY_PUBLIC_KEY,
            privateKey: env.LIQPAY_PRIVATE_KEY,
            plan, code,
            serverUrl: `${origin}/webhook/liqpay`,
            resultUrl: successUrl,
          });
          return autoPostForm('LiqPay — LiteChat Premium', built.action, built.fields);
        }

        if (provider === 'stripe') {
          if (!env.STRIPE_SECRET_KEY) return json({ ok: false, error: 'Stripe not configured' }, 503);
          const price = PLAN_PRICES[plan];
          const orderRef = makeOrderRef(plan, code);
          const isSub = plan !== 'forever';
          const form = new URLSearchParams();
          form.set('mode', isSub ? 'subscription' : 'payment');
          form.set('client_reference_id', code);
          form.set('success_url', successUrl + '&session_id={CHECKOUT_SESSION_ID}');
          form.set('cancel_url', env.APP_PUBLIC_URL || origin);
          form.set('metadata[friend_code]', code);
          form.set('metadata[plan]', plan);
          form.set('metadata[order_ref]', orderRef);
          form.set('line_items[0][quantity]', '1');
          const priceEnvKey = `STRIPE_PRICE_${plan.toUpperCase()}`;
          if (env[priceEnvKey]) {
            form.set('line_items[0][price]', env[priceEnvKey]);
          } else {
            form.set('line_items[0][price_data][currency]', 'usd');
            form.set('line_items[0][price_data][unit_amount]', String(Math.round(Number(price.usd) * 100)));
            form.set('line_items[0][price_data][product_data][name]', `LiteChat Premium — ${PLAN_TITLE[plan]}`);
            if (isSub) form.set('line_items[0][price_data][recurring][interval]', plan === 'year' ? 'year' : 'month');
          }
          if (isSub) {
            form.set('subscription_data[metadata][friend_code]', code);
            form.set('subscription_data[metadata][plan]', plan);
          }
          const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
            method: 'POST',
            headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: form.toString(),
          });
          const data = await res.json();
          if (!res.ok || !data.url) return json({ ok: false, error: data.error?.message || 'Stripe session failed' }, 502);
          return Response.redirect(data.url, 302);
        }

        if (provider === 'cryptobot') {
          if (!env.CRYPTO_PAY_TOKEN) return json({ ok: false, error: 'CryptoBot not configured' }, 503);
          const price = PLAN_PRICES[plan];
          const orderRef = makeOrderRef(plan, code);
          const res = await fetch('https://pay.crypt.bot/api/createInvoice', {
            method: 'POST',
            headers: { 'Crypto-Pay-API-Token': env.CRYPTO_PAY_TOKEN, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              asset: 'USDT',
              amount: price.usdt,
              description: `LiteChat Premium (${PLAN_TITLE[plan]}) — ${formatFriendCode(code)}`,
              payload: orderRef,
              expires_in: 3600,
              allow_comments: false,
              allow_anonymous: true,
            }),
          });
          const data = await res.json();
          const payUrl = data?.result?.bot_invoice_url || data?.result?.pay_url;
          if (!data?.ok || !payUrl) return json({ ok: false, error: data?.error?.name || 'CryptoPay invoice failed' }, 502);
          return Response.redirect(payUrl, 302);
        }

        if (provider === 'stars') {
          if (!env.TELEGRAM_BOT_TOKEN) return json({ ok: false, error: 'Telegram Stars not configured' }, 503);
          const price = PLAN_PRICES[plan];
          const orderRef = makeOrderRef(plan, code);
          const data = await telegramApi(env, 'createInvoiceLink', {
            title: `LiteChat Premium — ${PLAN_TITLE[plan]}`,
            description: `Premium для кода друга ${formatFriendCode(code)}`,
            payload: orderRef,
            currency: 'XTR',
            prices: [{ label: `LiteChat Premium (${PLAN_TITLE[plan]})`, amount: price.stars }],
          });
          if (!data?.ok || !data.result) return json({ ok: false, error: data?.description || 'Telegram invoice failed' }, 502);
          return Response.redirect(data.result, 302);
        }

        return json({ ok: false, error: 'Unknown payment provider' }, 404);
      }

      /* ---------------- Claim & success page ---------------- */
      if (request.method === 'GET' && path === '/v1/claim') {
        const code = normalizeFriendCode(url.searchParams.get('code'));
        const order = (url.searchParams.get('order') || '').trim();
        if (!code) return json({ ok: false, error: 'Укажите код друга' }, 400);
        if (!env.PREMIUM_KV) return json({ ok: false, error: 'KV storage not bound' }, 503);
        let raw = null;
        if (order) {
          for (const src of ['stripe', 'wayforpay', 'liqpay', 'cryptobot', 'stars', 'manual']) {
            raw = await env.PREMIUM_KV.get(`order:${src}:${order}`);
            if (raw) break;
          }
        }
        if (!raw) raw = await env.PREMIUM_KV.get(`latest:${code}`);
        if (!raw) return json({ ok: false, pending: true, error: 'Оплата пока не подтверждена' }, 404);
        const rec = JSON.parse(raw);
        if (rec.code !== code) return json({ ok: false, error: 'Заказ принадлежит другому коду друга' }, 403);
        return json({ ok: true, token: rec.token, plan: rec.plan, order: rec.order, ts: rec.ts });
      }

      if (request.method === 'GET' && path === '/success') {
        const code = normalizeFriendCode(url.searchParams.get('code'));
        const plan = url.searchParams.get('plan') || 'month';
        let token = '';
        if (code && env.PREMIUM_KV) {
          const raw = await env.PREMIUM_KV.get(`latest:${code}`);
          if (raw) token = JSON.parse(raw).token;
        }
        return successPage({ code, token, plan });
      }

      /* ---------------- Provider webhooks ---------------- */
      if (request.method === 'POST' && path === '/webhook/stripe') {
        const raw = await request.text();
        const ok = await verifyStripeSignature(request.headers.get('Stripe-Signature'), raw, env.STRIPE_WEBHOOK_SECRET);
        if (!ok) return json({ ok: false, error: 'Invalid Stripe signature' }, 400);
        const event = JSON.parse(raw);
        const obj = event.data?.object || {};
        if (event.type === 'checkout.session.completed' || event.type === 'invoice.payment_succeeded') {
          const meta = obj.metadata || obj.subscription_details?.metadata || {};
          const code = normalizeFriendCode(obj.client_reference_id || meta.friend_code);
          const plan = meta.plan || 'month';
          const orderRef = meta.order_ref || (code ? makeOrderRef(plan, code, String(obj.id || '').slice(-8)) : '');
          if (code) {
            const rec = await fulfillOrder(env, { orderRef, orderId: obj.id, plan, code, source: 'stripe' });
            return json({ ok: true, fulfilled: rec.code });
          }
        }
        return json({ ok: true, ignored: event.type });
      }

      if (request.method === 'POST' && path === '/webhook/wayforpay') {
        let body;
        try { body = await request.json(); } catch { return json({ ok: false }, 400); }
        if (!verifyWayForPayWebhook(body, env.WFP_MERCHANT_SECRET)) return json({ ok: false, error: 'Invalid signature' }, 400);
        if (body.transactionStatus === 'Approved') {
          const parsed = parseOrderRef(body.orderReference);
          if (!parsed) return json({ ok: false, error: 'Bad orderReference' }, 400);
          await fulfillOrder(env, {
            orderRef: body.orderReference,
            orderId: body.orderReference,
            plan: parsed.plan, code: parsed.code, source: 'wayforpay',
          });
        }
        return json(wayforpayAck(body.orderReference, env.WFP_MERCHANT_SECRET));
      }

      if (request.method === 'POST' && path === '/webhook/liqpay') {
        const form = await request.formData();
        const data = String(form.get('data') || '');
        const sig = String(form.get('signature') || '');
        if (!(await verifyLiqPaySignature(data, sig, env.LIQPAY_PRIVATE_KEY))) return json({ ok: false, error: 'Invalid signature' }, 400);
        const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0))));
        if (payload.status === 'success' || payload.status === 'sandbox') {
          const parsed = parseOrderRef(payload.order_id);
          if (!parsed) return json({ ok: false, error: 'Bad order_id' }, 400);
          await fulfillOrder(env, {
            orderRef: payload.order_id,
            orderId: String(payload.payment_id || payload.order_id),
            plan: parsed.plan, code: parsed.code, source: 'liqpay',
          });
        }
        return json({ ok: true });
      }

      if (request.method === 'POST' && path === '/webhook/cryptobot') {
        const raw = await request.text();
        const sig = request.headers.get('crypto-pay-api-signature') || '';
        if (!(await verifyCryptoBotSignature(raw, sig, env.CRYPTO_PAY_TOKEN))) return json({ ok: false, error: 'Invalid signature' }, 401);
        const body = JSON.parse(raw);
        if (body.update_type === 'invoice_paid' && body.payload) {
          const inv = body.payload;
          const parsed = parseOrderRef(inv.payload);
          if (parsed) {
            await fulfillOrder(env, {
              orderRef: inv.payload, orderId: String(inv.invoice_id),
              plan: parsed.plan, code: parsed.code, source: 'cryptobot',
            });
          }
        }
        return json({ ok: true });
      }

      if (request.method === 'POST' && path === '/webhook/telegram') {
        if (env.TELEGRAM_WEBHOOK_SECRET) {
          const hdr = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
          if (hdr !== env.TELEGRAM_WEBHOOK_SECRET) return json({ ok: false }, 401);
        }
        const update = await request.json();
        if (update.pre_checkout_query) {
          const q = update.pre_checkout_query;
          const parsed = parseOrderRef(q.invoice_payload);
          await telegramApi(env, 'answerPreCheckoutQuery', {
            pre_checkout_query_id: q.id,
            ok: !!parsed && q.currency === 'XTR',
            ...(parsed ? {} : { error_message: 'Некорректный заказ' }),
          });
          return json({ ok: true });
        }
        const sp = update.message?.successful_payment;
        if (sp && sp.currency === 'XTR') {
          const parsed = parseOrderRef(sp.invoice_payload);
          if (parsed) {
            const rec = await fulfillOrder(env, {
              orderRef: sp.invoice_payload,
              orderId: sp.telegram_payment_charge_id,
              plan: parsed.plan, code: parsed.code, source: 'stars',
            });
            const chatId = update.message.chat?.id;
            if (chatId) {
              await telegramApi(env, 'sendMessage', {
                chat_id: chatId,
                text: `👑 Оплата LiteChat Premium получена!\nКод друга: ${formatFriendCode(rec.code)}\n\nВаш ключ активации (вставьте в LiteChat → Настройки → Premium):\n\n${rec.token}`,
              });
            }
          }
        }
        return json({ ok: true });
      }

      return json({ ok: false, error: 'Not found' }, 404);
    } catch (err) {
      return json({ ok: false, error: err?.message || 'Internal error' }, 500);
    }
  },
};
