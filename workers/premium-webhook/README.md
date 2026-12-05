# LiteChat Premium — платёжный воркер (Cloudflare Workers)

Воркер автоматизирует покупку **LiteChat Premium** за настоящие деньги без своего выделенного сервера:
- создаёт счета на оплату с привязкой к коду друга покупателя (`LC-<plan>-<CODE8>-<rand>`);
- проверяет криптографические подписи вебхуков платёжных систем;
- выпускает подписанную лицензию **`LCP1-…`** (только для оплаченного кода друга) и сохраняет её в KV;
- приложение забирает подписку кнопкой **«Проверить оплату»** в *Настройки → Premium*, а покупатель также видит ключ на странице `/success` (и получает его в Telegram при оплате Stars).

> **Безопасность:** в воркере **нет** корневого ключа владельца `m0d`. Он подписывает лицензии отдельным ключом `PAYMENTS`, который владелец может в один клик отозвать/перевыпустить в **Настройки → ⚡ Админ → Ключ оплаты**. Секреты платёжных систем хранятся только в Cloudflare Secrets — никогда не коммитьте их в git и не присылайте в чат.

## Поддерживаемые способы оплаты

| Способ | Ссылка создания счёта | Вебхук | Секреты воркера |
|---|---|---|---|
| **WayForPay** (UA, ₴) | `GET /pay/wayforpay?plan=month&code=XXXXXXXX` | `POST /webhook/wayforpay` (HMAC-MD5, авто-ACK `accept`) | `WFP_MERCHANT_ACCOUNT`, `WFP_MERCHANT_SECRET`, `WFP_DOMAIN` |
| **LiqPay** (UA, ₴) | `GET /pay/liqpay?plan=...&code=...` | `POST /webhook/liqpay` (SHA-1 base64) | `LIQPAY_PUBLIC_KEY`, `LIQPAY_PRIVATE_KEY` |
| **Stripe** (карты/Link, $) | `GET /pay/stripe?plan=...&code=...` | `POST /webhook/stripe` (`Stripe-Signature` HMAC-SHA256) | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (+ опц. `STRIPE_PRICE_MONTH/YEAR/FOREVER`) |
| **CryptoBot** (USDT) | `GET /pay/cryptobot?plan=...&code=...` | `POST /webhook/cryptobot` (`crypto-pay-api-signature`) | `CRYPTO_PAY_TOKEN` |
| **Telegram Stars** ⭐ | `GET /pay/stars?plan=...&code=...` | `POST /webhook/telegram` (`pre_checkout_query` + `successful_payment`, бот присылает ключ в ЛС) | `TELEGRAM_BOT_TOKEN`, опц. `TELEGRAM_WEBHOOK_SECRET` |
| **Paddle / Lemon Squeezy / Monobank** | статическая ссылка в `web/src/payments-config.js` | — (или ручная выдача из админки) | — |

Даже **без развёрнутого воркера** работают статические платёжные ссылки + ручная выдача `LCP1-…` владельцем/админом и активация по ключу офлайн.

## Развёртывание за 5 минут

1. Установите Wrangler и войдите в Cloudflare (бесплатного плана Workers хватает):
   ```bash
   cd workers/premium-webhook
   npx wrangler login
   ```
2. Создайте KV-хранилище и вставьте `id` в `wrangler.toml` (`[[kv_namespaces]]`):
   ```bash
   npx wrangler kv namespace create PREMIUM_KV
   ```
3. Загрузите ключ издателя `PAYMENTS` (из файла `.dev-secrets/issuer-key.json` поле `privateJwk`, или сгенерируйте новый в **Настройки → ⚡ Админ → Скачать новый ключ оплаты**):
   ```bash
   node -e "const k=require('./.dev-secrets/issuer-key.json');process.stdout.write(JSON.stringify(k.privateJwk))" | npx wrangler secret put ISSUER_PRIVATE_JWK
   ```
4. Добавьте секреты нужных платёжных систем (каждая команда спросит значение скрытно):
   ```bash
   npx wrangler secret put WFP_MERCHANT_ACCOUNT
   npx wrangler secret put WFP_MERCHANT_SECRET
   npx wrangler secret put LIQPAY_PUBLIC_KEY
   npx wrangler secret put LIQPAY_PRIVATE_KEY
   npx wrangler secret put STRIPE_SECRET_KEY
   npx wrangler secret put STRIPE_WEBHOOK_SECRET
   npx wrangler secret put CRYPTO_PAY_TOKEN
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   ```
5. Опубликуйте:
   ```bash
   npx wrangler deploy
   ```
6. Вставьте выданный адрес `https://litechat-premium.<ваш-аккаунт>.workers.dev` в `web/src/payments-config.js` → `workerBaseUrl`.
7. В кабинетах платёжных систем укажите URL вебхуков `https://<ваш-воркер>/webhook/<провайдер>` (для Telegram — `setWebhook` на `/webhook/telegram`, в Crypto Pay API — `setWebhook`? Нет: в `@CryptoBot` → *Crypto Pay* → *Webhooks* укажите `.../webhook/cryptobot`).

Тарифы по умолчанию: **1 месяц — 149 ₴ / $3.99 / 250 ⭐**, **12 месяцев — 1190 ₴ / $29.99 / 1990 ⭐**, **Навсегда — 2990 ₴ / $79.99 / 4900 ⭐** (меняются в `web/src/payments-config.js` и `src/paycrypto.mjs`).
