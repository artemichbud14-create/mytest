/**
 * LiteChat Premium — plans & payment methods.
 *
 * Two ways to connect real-money checkout (no secrets ever live in this file):
 * 1) Static payment links (Stripe Payment Links, Paddle, Lemon Squeezy, Monobank jar, Fondy):
 *    paste the URLs below. `{code}` and `{plan}` are substituted automatically, and
 *    `?client_reference_id=<FRIEND_CODE>` is appended for Stripe Payment Links.
 * 2) Dynamic invoices via the included Cloudflare Worker (workers/premium-webhook):
 *    set `workerBaseUrl` to your deployed worker (e.g. https://litechat-premium.you.workers.dev).
 *    The worker creates signed WayForPay / LiqPay / CryptoBot / Telegram Stars invoices carrying
 *    `LC-<plan>-<FRIEND_CODE>-<rand>`, verifies provider webhooks and issues signed LCP1-… keys.
 */
export const PAYMENTS_CONFIG = {
  /** Base URL of deployed workers/premium-webhook (leave '' until deployed; static links + LCP1 keys still work). */
  workerBaseUrl: '',
  supportContact: '@m0d',
  plans: [
    {
      id: 'month',
      title: '1 месяц',
      days: 30,
      uah: 149,
      usd: '3.99',
      stars: 250,
      usdt: '4',
      badge: '',
    },
    {
      id: 'year',
      title: '12 месяцев',
      days: 365,
      uah: 1190,
      usd: '29.99',
      stars: 1990,
      usdt: '30',
      badge: '−33% · выгодно',
    },
    {
      id: 'forever',
      title: 'Навсегда',
      days: 0,
      uah: 2990,
      usd: '79.99',
      stars: 4900,
      usdt: '80',
      badge: 'один платёж',
    },
  ],
  methods: [
    {
      id: 'wayforpay',
      group: 'ua',
      title: 'WayForPay',
      subtitle: 'Visa / Mastercard / Apple Pay / Google Pay · ₴',
      workerPath: '/pay/wayforpay',
      links: { month: '', year: '', forever: '' },
    },
    {
      id: 'liqpay',
      group: 'ua',
      title: 'LiqPay (ПриватБанк / monobank)',
      subtitle: 'Карта, Приват24, Apple Pay / Google Pay · ₴',
      workerPath: '/pay/liqpay',
      links: { month: '', year: '', forever: '' },
    },
    {
      id: 'monobank',
      group: 'ua',
      title: 'Monobank / Fondy (ссылка)',
      subtitle: 'Оплата по ссылке — укажите свой код друга в комментарии',
      workerPath: '',
      links: { month: '', year: '', forever: '' },
    },
    {
      id: 'stripe',
      group: 'global',
      title: 'Stripe',
      subtitle: 'Международные карты · USD / EUR',
      workerPath: '/pay/stripe',
      appendClientRef: true,
      links: { month: '', year: '', forever: '' },
    },
    {
      id: 'paddle',
      group: 'global',
      title: 'Paddle / Lemon Squeezy',
      subtitle: 'Карты и PayPal · USD / EUR',
      workerPath: '',
      links: { month: '', year: '', forever: '' },
    },
    {
      id: 'cryptobot',
      group: 'crypto',
      title: 'CryptoBot (USDT / TON)',
      subtitle: '@CryptoBot · @wallet · криптовалюта',
      workerPath: '/pay/cryptobot',
      links: { month: '', year: '', forever: '' },
    },
    {
      id: 'stars',
      group: 'telegram',
      title: 'Telegram Stars ⭐',
      subtitle: 'Оплата звёздами прямо в Telegram',
      workerPath: '/pay/stars',
      links: { month: '', year: '', forever: '' },
    },
  ],
};

export function getPlan(planId) {
  return PAYMENTS_CONFIG.plans.find((p) => p.id === planId) || PAYMENTS_CONFIG.plans[0];
}

export function fillLinkTemplate(template, { code, plan, amount }) {
  return String(template || '')
    .replaceAll('{code}', encodeURIComponent(code))
    .replaceAll('{plan}', encodeURIComponent(plan))
    .replaceAll('{amount}', encodeURIComponent(String(amount ?? '')));
}

/** Build checkout URL (worker dynamic invoice takes precedence when configured, else static payment link). */
export function buildCheckoutRequest(methodId, planId, friendCode) {
  const method = PAYMENTS_CONFIG.methods.find((m) => m.id === methodId);
  const plan = getPlan(planId);
  if (!method) return null;
  const base = PAYMENTS_CONFIG.workerBaseUrl.replace(/\/+$/, '');
  if (base && method.workerPath) {
    const qs = new URLSearchParams({ plan: plan.id, code: friendCode });
    return { mode: 'worker', url: `${base}${method.workerPath}?${qs}`, method, plan };
  }
  const raw = method.links?.[plan.id] || '';
  if (!raw) return { mode: 'unconfigured', url: '', method, plan };
  let url = fillLinkTemplate(raw, { code: friendCode, plan: plan.id, amount: method.group === 'ua' ? plan.uah : plan.usd });
  if (method.appendClientRef && !url.includes('client_reference_id=')) {
    url += (url.includes('?') ? '&' : '?') + 'client_reference_id=' + encodeURIComponent(friendCode);
  }
  return { mode: 'link', url, method, plan };
}
