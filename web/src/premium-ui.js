/**
 * Settings tabs, Premium purchase/activation UI, Appearance perks and Owner/Admin panel.
 * Keeps app.js focused on chat wiring.
 */
import { formatCode, normalizeCode } from './core.js';
import {
  ACCENT_PRESETS,
  OWNER_NICK,
  PLAN_LABELS,
  PREMIUM_THEMES,
  parseAdminInvite,
} from './premium.js';
import { PAYMENTS_CONFIG, buildCheckoutRequest, getPlan } from './payments-config.js';

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function badgeHtml(ent, { showPremiumText = false } = {}) {
  if (!ent?.badge) return '';
  if (ent.badge === 'owner') {
    return `<span class="role-badge badge-owner" title="Владелец LiteChat — ${esc(OWNER_NICK)}">👑 ${esc(OWNER_NICK)}</span>`;
  }
  if (ent.badge === 'admin') {
    return `<span class="role-badge badge-admin" title="Администратор LiteChat">⚡ Админ</span>`;
  }
  if (ent.badge === 'premium') {
    return `<span class="role-badge badge-premium" title="LiteChat Premium${ent.premium?.forever ? ' — навсегда' : ''}">👑${showPremiumText ? ' Premium' : ''}</span>`;
  }
  return '';
}

function fmtDate(ts) {
  if (!ts) return 'навсегда';
  return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}

const METHOD_ICONS = {
  wayforpay: '💳',
  liqpay: '🏦',
  monobank: '🐈‍⬛',
  stripe: '🌍',
  paddle: '💳',
  cryptobot: '🪙',
  stars: '⭐',
};

const GROUP_TITLES = {
  ua: '💳 Карты — Украина (₴)',
  global: '🌍 Карты — весь мир ($ / €)',
  crypto: '🪙 Криптовалюта',
  telegram: '⭐ Telegram',
};

export function createPremiumUI(ctx) {
  const {
    store, entitlements, getEngine, toast, copyText, confirmDialog,
    onAppearanceChange, onEntitlementsChanged, openExternal, downloadTextFile,
  } = ctx;

  let activeTab = 'profile';
  let selectedPlan = 'year';
  let lastResult = null; // { kind: 'premium'|'admin', code, token, sent }

  function myCode() { return store.account?.code || ''; }
  function myEnt() {
    return entitlements.getEntitlementsSync(myCode(), {
      licenseToken: store.settings.premiumLicense || '',
      adminCert: entitlements.adminSession && entitlements.adminSession.sub === myCode() ? entitlements.adminSession.cert : '',
    });
  }

  function switchTab(tab) {
    activeTab = tab;
    document.querySelectorAll('#settings-tabs .stab').forEach((b) => b.classList.toggle('active', b.dataset.stab === tab));
    document.querySelectorAll('.settings-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.spane !== tab));
    if (tab === 'premium') renderPremiumTab();
    else if (tab === 'admin') renderAdminTab();
    else if (tab === 'appearance') renderAppearanceTab();
    else if (tab === 'profile') renderProfileTab();
  }

  /* ---------------- Badges across app ---------------- */
  function refreshBadges() {
    const ent = myEnt();
    const acc = store.account;
    if (acc) {
      $('me-badges').innerHTML = badgeHtml(ent);
      $('settings-my-code').textContent = formatCode(acc.code);
      $('settings-my-badges').innerHTML = badgeHtml(ent, { showPremiumText: true });
    }
    const banner = $('sidebar-premium-btn');
    const active = !!ent.premium?.active;
    banner.classList.toggle('is-active', active);
    if (ent.isOwner) {
      $('sidebar-premium-title').textContent = `👑 ${OWNER_NICK} · Основатель`;
      $('sidebar-premium-sub').textContent = 'Админ-панель и Premium навсегда';
    } else if (ent.isAdmin) {
      $('sidebar-premium-title').textContent = '⚡ Администратор';
      $('sidebar-premium-sub').textContent = 'Все возможности Premium активны';
    } else if (active) {
      $('sidebar-premium-title').textContent = '👑 Premium активен';
      $('sidebar-premium-sub').textContent = ent.premium.forever ? 'Бессрочная подписка' : `До ${fmtDate(ent.premium.exp)}`;
    } else {
      $('sidebar-premium-title').textContent = 'LiteChat Premium';
      $('sidebar-premium-sub').textContent = 'Файлы 50 МБ · темы · HD · 10 мин';
    }
    $('admin-tab-dot').classList.toggle('hidden', !(entitlements.isOwnerUnlocked || entitlements.adminSession));
  }

  /* ---------------- Profile (bio) ---------------- */
  function renderProfileTab() {
    const ent = myEnt();
    const bioEl = $('settings-bio');
    if (document.activeElement !== bioEl) bioEl.value = store.settings.bio || '';
    $('bio-counter').textContent = `${bioEl.value.length} / 140`;
    $('bio-lock-note').textContent = ent.limits.bio
      ? 'До 140 символов — видят друзья в вашем профиле.'
      : '👑 Статус «О себе» доступен с LiteChat Premium.';
  }

  /* ---------------- Appearance ---------------- */
  function renderAppearanceTab() {
    const ent = myEnt();
    const curTheme = store.settings.theme || 'system';
    const grid = $('premium-theme-grid');
    grid.innerHTML = PREMIUM_THEMES.map((t) => `
      <button type="button" class="ptheme-card ${curTheme === t.id ? 'active' : ''} ${ent.limits.premiumThemes ? '' : 'locked'}" data-ptheme="${t.id}">
        <span class="ptheme-swatch" style="background:${t.swatch}"></span>
        <span>${esc(t.label)}</span>
      </button>`).join('');
    grid.querySelectorAll('[data-ptheme]').forEach((b) => {
      b.addEventListener('click', () => {
        if (!myEnt().limits.premiumThemes) {
          toast('👑 Эксклюзивные темы доступны с LiteChat Premium');
          switchTab('premium');
          return;
        }
        store.updateSettings({ theme: b.dataset.ptheme });
        onAppearanceChange();
        renderAppearanceTab();
      });
    });

    const curAccent = store.settings.accent || '';
    const sw = $('accent-swatches');
    sw.innerHTML = ACCENT_PRESETS.map((a) => `
      <button type="button" class="swatch ${curAccent === a.id ? 'active' : ''}" data-accent="${a.id}"
        style="${a.id ? `background:${a.color}` : ''}" title="${esc(a.label)}${a.id && !ent.limits.customAccent ? ' (👑 Premium)' : ''}">${a.id ? '' : 'А'}</button>`).join('');
    sw.querySelectorAll('[data-accent]').forEach((b) => {
      b.addEventListener('click', () => {
        const val = b.dataset.accent;
        if (val && !myEnt().limits.customAccent) {
          toast('👑 Свой цвет акцента доступен с LiteChat Premium');
          switchTab('premium');
          return;
        }
        store.updateSettings({ accent: val });
        onAppearanceChange();
        renderAppearanceTab();
      });
    });
  }

  /* ---------------- Premium tab ---------------- */
  async function activateLicenseToken(rawToken, { silentIfSame = false } = {}) {
    const errEl = $('premium-key-error');
    errEl.classList.add('hidden');
    const token = String(rawToken || '').trim();
    if (!token) throw new Error('Вставьте ключ активации LCP1-…');
    if (silentIfSame && token === store.settings.premiumLicense && myEnt().premium?.active) return true;
    const res = await entitlements.verifyPremiumToken(token, myCode());
    if (!res.valid) {
      errEl.textContent = res.reason || 'Ключ недействителен';
      errEl.classList.remove('hidden');
      return false;
    }
    if (!res.active) {
      errEl.textContent = `Срок этой подписки истёк (${fmtDate(res.exp)}). Продлите Premium ниже.`;
      errEl.classList.remove('hidden');
      return false;
    }
    store.updateSettings({ premiumLicense: token });
    getEngine()?.refreshProfile();
    onEntitlementsChanged();
    renderAll();
    toast(`👑 LiteChat Premium активирован (${PLAN_LABELS[res.plan] || 'подписка'})!`, { duration: 3600 });
    return true;
  }

  function renderPremiumTab() {
    const ent = myEnt();
    const prem = ent.premium || {};
    const active = !!prem.active;
    const plan = getPlan(selectedPlan);
    const statusCard = $('premium-status-card');

    let statusSub = '';
    if (ent.isOwner) statusSub = 'Вы владелец LiteChat — все возможности и админ-панель доступны навсегда.';
    else if (ent.isAdmin) statusSub = 'Права администратора включают все возможности Premium без ограничений.';
    else if (active) {
      statusSub = prem.forever
        ? `Бессрочная подписка${prem.source && prem.source !== 'role' ? ` · источник: ${esc(prem.source)}` : ''}. Спасибо за поддержку LiteChat!`
        : `Подписка (${PLAN_LABELS[prem.plan] || 'Premium'}) действует до <b>${fmtDate(prem.exp)}</b>.`;
    } else if (prem.error) {
      statusSub = `Сохранённый ключ не активен: ${esc(prem.error)}`;
    } else {
      statusSub = 'Откройте расширенные лимиты, эксклюзивное оформление и HD-звонки.';
    }

    statusCard.innerHTML = `
      <div class="premium-hero ${active ? 'active' : ''}">
        <div class="premium-hero-head">
          <h4>${active ? '👑 LiteChat Premium' : 'LiteChat Premium'}</h4>
          ${active ? `<span class="role-badge ${ent.isOwner ? 'badge-owner' : ent.isAdmin ? 'badge-admin' : 'badge-premium'}">${ent.isOwner ? '👑 ' + esc(OWNER_NICK) : ent.isAdmin ? '⚡ Админ' : prem.forever ? 'Навсегда' : 'Активен'}</span>` : '<span class="role-badge badge-premium">Не активен</span>'}
        </div>
        <p>${statusSub}</p>
      </div>
      <div class="perk-grid">
        <div class="perk-item"><b>📎 Файлы до 50 МБ</b><span>вместо 10 МБ, до 16 файлов за раз</span></div>
        <div class="perk-item"><b>🎙 Голосовые до 10 минут</b><span>вместо 2 минут на одно сообщение</span></div>
        <div class="perk-item"><b>🖥 HD показ экрана и камера</b><span>до 1080p 60 fps, битрейт до 6 Мбит/с</span></div>
        <div class="perk-item"><b>🎨 Темы, акцент и статус</b><span>AMOLED, Aurora, Sunset, Emerald + «О себе»</span></div>
        <div class="perk-item"><b>👑 Значок Premium</b><span>проверенная корона рядом с вашим именем</span></div>
        <div class="perk-item"><b>✍️ Длинные сообщения</b><span>до 8000 символов вместо 4000</span></div>
      </div>`;

    const groups = ['ua', 'global', 'crypto', 'telegram'];
    $('premium-buy-section').innerHTML = `
      <div class="stack" style="margin-top:14px">
        <label>${active && !ent.isOwner && !ent.isAdmin ? 'Продлить или обновить подписку' : 'Выберите тариф'}</label>
        <div class="plan-grid">
          ${PAYMENTS_CONFIG.plans.map((p) => `
            <button type="button" class="plan-card ${p.id === plan.id ? 'active' : ''}" data-plan="${p.id}">
              ${p.badge ? `<span class="plan-tag">${esc(p.badge)}</span>` : ''}
              <span class="plan-name">${esc(p.title)}</span>
              <span class="plan-price">${p.uah} ₴</span>
              <span class="plan-alt">$${p.usd} · ${p.stars} ⭐ · ${p.usdt} USDT</span>
            </button>`).join('')}
        </div>
        <p class="hint">Подписка привязывается к вашему коду друга <b>${esc(formatCode(myCode()))}</b> — он передаётся в платёжную ссылку автоматически.</p>
        <div>
          ${groups.map((g) => `
            <div class="pay-group-label">${GROUP_TITLES[g]}</div>
            <div class="pay-list">
              ${PAYMENTS_CONFIG.methods.filter((m) => m.group === g).map((m) => `
                <button type="button" class="pay-btn" data-pay="${m.id}">
                  <span class="pay-btn-ico">${METHOD_ICONS[m.id] || '💳'}</span>
                  <span class="pay-btn-body"><b>${esc(m.title)}</b><small>${esc(m.subtitle)}</small></span>
                </button>`).join('')}
            </div>`).join('')}
        </div>
        <p class="hint">Оплата откроется в браузере. После оплаты вернитесь сюда и нажмите <b>«Проверить оплату»</b> ниже (или вставьте ключ <code>LCP1-…</code> со страницы успеха / из Telegram).</p>
      </div>`;

    $('premium-buy-section').querySelectorAll('[data-plan]').forEach((b) => {
      b.addEventListener('click', () => { selectedPlan = b.dataset.plan; renderPremiumTab(); });
    });
    $('premium-buy-section').querySelectorAll('[data-pay]').forEach((b) => {
      b.addEventListener('click', async () => {
        const req = buildCheckoutRequest(b.dataset.pay, selectedPlan, myCode());
        if (!req) return;
        if (req.mode === 'unconfigured' || !req.url) {
          toast(`Ссылка «${req.method.title}» подключается владельцем. Можно получить ключ у @m0d — ваш код скопирован.`, { duration: 4200 });
          await copyText(formatCode(myCode()), 'Ваш код друга скопирован — отправьте его для выдачи Premium');
          return;
        }
        openExternal(req.url);
        toast('Страница оплаты открыта. После оплаты нажмите «Проверить оплату».', { duration: 3800 });
      });
    });
  }

  async function claimPayment() {
    const base = PAYMENTS_CONFIG.workerBaseUrl.replace(/\/+$/, '');
    if (!base) {
      toast('Автопроверка оплаты подключится после публикации платёжного воркера. Вставьте полученный ключ LCP1-… выше.', { duration: 4200 });
      $('premium-key-input').focus();
      return;
    }
    const btn = $('claim-premium-btn');
    const order = $('premium-order-input').value.trim();
    btn.disabled = true;
    btn.textContent = 'Проверяем…';
    try {
      const qs = new URLSearchParams({ code: myCode() });
      if (order) qs.set('order', order);
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 12000);
      const res = await fetch(`${base}/v1/claim?${qs}`, { signal: ctl.signal });
      clearTimeout(timer);
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok && data.token) {
        $('premium-key-input').value = data.token;
        await activateLicenseToken(data.token);
      } else if (res.status === 404 || data.pending) {
        toast('Оплата пока не подтверждена. Подождите 10–30 секунд после оплаты и повторите.', { duration: 3800 });
      } else {
        toast(data.error || 'Не удалось проверить оплату', { duration: 3600 });
      }
    } catch (e) {
      toast(e.name === 'AbortError' ? 'Сервер оплаты не ответил — попробуйте ещё раз' : 'Нет соединения с сервером оплаты');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Проверить оплату';
    }
  }

  /* ---------------- Admin tab ---------------- */
  function resultBoxHtml() {
    if (!lastResult) return '';
    const label = lastResult.kind === 'admin' ? 'Приглашение администратора (LCK2-…)' : 'Ключ Premium (LCP1-…)';
    return `
      <div class="admin-card">
        <h4>Готово для <span class="mono-code">${esc(formatCode(lastResult.code))}</span></h4>
        <p>${lastResult.sent
          ? '✅ Автоматически отправлено другу в зашифрованный чат LiteChat — у него активируется само.'
          : 'Этого пользователя нет в ваших чатах (или он офлайн): скопируйте код ниже и передайте ему лично.'}</p>
        <label class="hint">${label}</label>
        <textarea class="mono-area" rows="2" readonly id="admin-last-token">${esc(lastResult.token)}</textarea>
        <div class="row-buttons wrap">
          <button type="button" class="btn btn-secondary btn-sm" data-copy-last>Скопировать</button>
          ${lastResult.sent ? `<button type="button" class="btn btn-secondary btn-sm" data-open-chat="${esc(lastResult.code)}">Открыть чат</button>` : ''}
        </div>
      </div>`;
  }

  function renderAdminTab() {
    const root = $('admin-panel-root');
    const dir = entitlements.directory;
    const acc = store.account;
    if (!acc) { root.innerHTML = ''; return; }
    const ent = myEnt();
    const sessionAdmin = entitlements.adminSession;
    const isOwnerSession = entitlements.isOwnerUnlocked;
    const isCertifiedOwner = !!dir.owners[acc.code];
    const delegatedActive = !!sessionAdmin && sessionAdmin.sub === acc.code && !isOwnerSession;

    if (!isOwnerSession && !delegatedActive) {
      root.innerHTML = `
        ${isCertifiedOwner ? `
          <div class="admin-card owner-card">
            <h4>👑 Аккаунт владельца <span class="role-badge badge-owner">👑 ${esc(OWNER_NICK)}</span></h4>
            <p>Этот аккаунт сертифицирован как владелец. Чтобы выдавать админки и Premium с этого устройства, войдите паролем владельца ниже (приватный ключ хранится только в памяти текущей сессии).</p>
          </div>` : ''}
        ${ent.isAdmin && !delegatedActive ? `
          <div class="admin-card">
            <h4>⚡ Вы администратор</h4>
            <p>Значок и Premium активны. Чтобы выдавать ключи с этого устройства, вставьте приглашение администратора <code>LCK2-…</code> ниже.</p>
          </div>` : ''}
        <form class="admin-card owner-card" id="owner-login-form">
          <h4><svg class="ico"><use href="#i-crown"/></svg> Вход владельца (${esc(OWNER_NICK)})</h4>
          <p>Встроенный корневой ключ зашифрован паролем (PBKDF2 1 000 000 + AES-256-GCM). Пароль никуда не отправляется — расшифровка выполняется локально.</p>
          <input type="password" id="owner-pass-input" placeholder="Пароль владельца" autocomplete="current-password" required />
          <div class="row-buttons wrap">
            <button type="submit" class="btn btn-primary" id="owner-login-btn">Войти как ${esc(OWNER_NICK)}</button>
          </div>
          <p class="form-error hidden" id="owner-login-error"></p>
        </form>
        <form class="admin-card" id="owner-keyfile-form">
          <h4>Войти файлом ключа владельца (.lcadmin / LCK1-…)</h4>
          <p>Если вы меняли пароль владельца — выберите сохранённый файл <code>m0d-owner.lcadmin</code> или вставьте строку <code>LCK1-…</code>.</p>
          <input type="file" id="owner-keyfile-file" accept=".lcadmin,.txt,text/plain" />
          <textarea id="owner-keyfile-text" class="mono-area" rows="2" placeholder="или вставьте LCK1-…"></textarea>
          <input type="password" id="owner-keyfile-pass" placeholder="Пароль от файла ключа" autocomplete="off" required />
          <div class="row-buttons">
            <button type="submit" class="btn btn-secondary" id="owner-keyfile-btn">Разблокировать файл ключа</button>
          </div>
          <p class="form-error hidden" id="owner-keyfile-error"></p>
        </form>
        <form class="admin-card" id="admin-invite-form">
          <h4>У меня есть приглашение администратора</h4>
          <p>Вставьте <code>LCK2-…</code>, выданное владельцем для вашего кода <b>${esc(formatCode(acc.code))}</b>.</p>
          <textarea id="admin-invite-input" class="mono-area" rows="2" placeholder="LCK2-…"></textarea>
          <div class="row-buttons">
            <button type="submit" class="btn btn-secondary">Активировать права админа</button>
          </div>
          <p class="form-error hidden" id="admin-invite-error"></p>
        </form>
        <p class="hint">Директория прав: версия #${dir.seq} · подпись корня проверена ✓</p>`;
      bindLockedAdminForms();
      return;
    }

    const canPrem = isOwnerSession || !!sessionAdmin?.canPremium;
    const canAdm = isOwnerSession || !!sessionAdmin?.canAdmins;
    const humanAdmins = Object.entries(dir.admins).filter(([id]) => id !== 'PAYMENTS');
    const premEntries = Object.entries(dir.premium).filter(([code]) => !dir.owners[code]);
    const payIssuer = dir.admins.PAYMENTS;

    root.innerHTML = `
      <div class="admin-card owner-card">
        <h4>${isOwnerSession ? `👑 ${esc(OWNER_NICK)} · Владелец` : '⚡ Администратор'}</h4>
        <p>${isOwnerSession
          ? `Корневой ключ разблокирован локально на этом устройстве для аккаунта <b class="mono-code">${esc(formatCode(entitlements.unlockedAccountCode || acc.code))}</b>. Вас нельзя снять — вы главный админ с самого начала.`
          : `Делегированные права для <b class="mono-code">${esc(formatCode(acc.code))}</b>${sessionAdmin.exp ? ` до ${fmtDate(sessionAdmin.exp)}` : ' (бессрочно)'}.`}</p>
        <div class="row-buttons wrap">
          ${isOwnerSession && acc.code !== entitlements.unlockedAccountCode ? `<button type="button" class="btn btn-secondary btn-sm" id="rebind-owner-btn">Перепривязать вход к текущему аккаунту</button>` : ''}
          <button type="button" class="btn btn-secondary btn-sm" id="admin-lock-btn">Выйти из админки (заблокировать ключ)</button>
        </div>
      </div>

      ${resultBoxHtml()}

      ${canPrem ? `
      <form class="admin-card" id="grant-premium-form">
        <h4>👑 Выдать Premium по коду друга</h4>
        <div class="admin-row-grid">
          <input type="text" id="gp-code" placeholder="Код друга: A3F9-K2M7" autocapitalize="characters" required />
          <select id="gp-plan">
            <option value="month">1 месяц</option>
            <option value="year">12 месяцев</option>
            <option value="forever">Навсегда</option>
          </select>
        </div>
        <div class="row-buttons wrap">
          <button type="submit" class="btn btn-primary btn-sm">Выдать Premium</button>
          ${['month', 'year', 'forever'].map((id) => {
            const c = acc.code;
            return `<button type="button" class="btn btn-secondary btn-sm" data-gp-self="${id}" title="Выдать себе (${esc(formatCode(c))})">Себе: ${PLAN_LABELS[id]}</button>`;
          }).join('')}
        </div>
        <p class="form-error hidden" id="gp-error"></p>
      </form>` : ''}

      ${canAdm ? `
      <form class="admin-card" id="grant-admin-form">
        <h4>⚡ Выдать админку</h4>
        <div class="admin-row-grid">
          <input type="text" id="ga-code" placeholder="Код друга: A3F9-K2M7" autocapitalize="characters" required />
          <select id="ga-days">
            <option value="365">На 1 год</option>
            <option value="90">На 90 дней</option>
            <option value="30">На 30 дней</option>
            <option value="0">Бессрочно</option>
          </select>
        </div>
        <label class="check-line"><input type="checkbox" id="ga-prem" checked /> Может выдавать Premium</label>
        ${isOwnerSession ? `<label class="check-line"><input type="checkbox" id="ga-admins" /> Может выдавать админки другим (доверять только своим)</label>` : ''}
        <div class="row-buttons">
          <button type="submit" class="btn btn-primary btn-sm">Назначить администратором</button>
        </div>
        <p class="form-error hidden" id="ga-error"></p>
      </form>` : ''}

      ${isOwnerSession ? `
      <div class="admin-card">
        <h4>Администраторы (${humanAdmins.filter(([, a]) => a.role === 'admin').length})</h4>
        ${humanAdmins.length ? `<div class="admin-list">${humanAdmins.map(([code, a]) => `
          <div class="admin-row">
            <div class="meta">
              <b class="mono-code">${esc(formatCode(code))}</b>
              <small>${a.role === 'revoked' ? 'снят' : [a.canPremium ? 'Premium' : '', a.canAdmins ? '+админки' : ''].filter(Boolean).join(' · ') || 'без прав'} · ${a.until ? 'до ' + fmtDate(a.until) : 'бессрочно'}</small>
            </div>
            ${a.role !== 'revoked' ? `<button type="button" class="btn btn-danger btn-sm" data-revoke-admin="${code}">Снять</button>` : '<span class="hint">отозван</span>'}
          </div>`).join('')}</div>` : '<p>Пока нет делегированных администраторов.</p>'}
      </div>
      <div class="admin-card">
        <h4>Прямые выдачи Premium (${premEntries.length})</h4>
        ${premEntries.length ? `<div class="admin-list">${premEntries.slice().reverse().slice(0, 30).map(([code, p]) => `
          <div class="admin-row">
            <div class="meta">
              <b class="mono-code">${esc(formatCode(code))}</b>
              <small>${p.until === 0 ? 'навсегда' : 'до ' + fmtDate(p.until)} · ${esc(p.src)}</small>
            </div>
            <button type="button" class="btn btn-danger btn-sm" data-revoke-prem="${code}">Снять</button>
          </div>`).join('')}</div>` : '<p>Нет ручных выдач (покупки через сайт проверяются ключами LCP1-…).</p>'}
      </div>
      <div class="admin-card">
        <h4>💳 Ключ платёжного сервера</h4>
        <p>Статус: <b>${payIssuer?.role === 'issuer' ? 'активен' : 'отключён'}</b>${payIssuer?.spk ? ` · <code>${esc(payIssuer.spk.slice(0, 18))}…</code>` : ''}. При перевыпуске загрузите новый <code>privateJwk</code> в секрет <code>ISSUER_PRIVATE_JWK</code> вашего Cloudflare Worker — старый ключ перестанет приниматься.</p>
        <div class="row-buttons wrap">
          <button type="button" class="btn btn-secondary btn-sm" id="rotate-issuer-btn">Перевыпустить и скачать issuer-key.json</button>
          ${payIssuer?.role === 'issuer' ? '<button type="button" class="btn btn-danger btn-sm" id="revoke-issuer-btn">Отключить автовыдачу</button>' : ''}
        </div>
      </div>
      <form class="admin-card" id="owner-passchange-form">
        <h4>🔐 Сменить пароль владельца</h4>
        <p>Создаст новый файл ключа <code>m0d-owner.lcadmin</code> (<code>LCK1-…</code>), зашифрованный новым паролем. Сохраните файл в надёжном месте и входите через него на вкладке «Админ».</p>
        <input type="password" id="op-current" placeholder="Текущий пароль" autocomplete="current-password" required />
        <div class="admin-row-grid">
          <input type="password" id="op-new" placeholder="Новый пароль (мин. 10 симв.)" autocomplete="new-password" required />
          <input type="password" id="op-confirm" placeholder="Повторите новый пароль" autocomplete="new-password" required />
        </div>
        <div class="row-buttons">
          <button type="submit" class="btn btn-secondary btn-sm">Сменить пароль и скачать .lcadmin</button>
        </div>
        <p class="form-error hidden" id="op-error"></p>
      </form>
      <div class="admin-card">
        <h4>Директория прав</h4>
        <p>Версия <b>#${dir.seq}</b> · владельцев: ${Object.keys(dir.owners).length} · отозвано сертификатов: ${dir.revoked.length}. Директория публикуется как retained-сообщение с подписью корня.</p>
        <div class="row-buttons">
          <button type="button" class="btn btn-secondary btn-sm" id="republish-dir-btn">Опубликовать текущую директорию</button>
        </div>
      </div>` : ''}
    `;
    bindUnlockedAdminForms();
  }

  function showErr(id, msg) {
    const el = $(id);
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('hidden', !msg);
  }

  function afterDirectoryChange(directoryJson) {
    if (directoryJson) getEngine()?.publishDirectory(directoryJson);
    getEngine()?.refreshProfile();
    onEntitlementsChanged();
    renderAll();
  }

  function bindLockedAdminForms() {
    $('owner-login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showErr('owner-login-error', '');
      const btn = $('owner-login-btn');
      const pwd = $('owner-pass-input').value;
      btn.disabled = true;
      btn.textContent = 'Расшифровка ключа…';
      try {
        const { directoryJson } = await entitlements.unlockOwner(pwd, myCode());
        $('owner-pass-input').value = '';
        afterDirectoryChange(directoryJson);
        toast(`👑 Вы вошли как владелец ${OWNER_NICK}`, { duration: 3200 });
      } catch (err) {
        btn.disabled = false;
        btn.textContent = `Войти как ${OWNER_NICK}`;
        showErr('owner-login-error', err.message || 'Не удалось войти');
      }
    });

    let keyfileTextCache = '';
    $('owner-keyfile-file').addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      keyfileTextCache = await f.text();
      $('owner-keyfile-text').value = keyfileTextCache.trim().startsWith('LCK1-') ? keyfileTextCache.trim() : '';
    });
    $('owner-keyfile-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showErr('owner-keyfile-error', '');
      const text = $('owner-keyfile-text').value.trim() || keyfileTextCache;
      const pwd = $('owner-keyfile-pass').value;
      const btn = $('owner-keyfile-btn');
      btn.disabled = true;
      try {
        const { directoryJson } = await entitlements.unlockOwnerKeyfile(text, pwd, myCode());
        $('owner-keyfile-pass').value = '';
        $('owner-keyfile-text').value = '';
        afterDirectoryChange(directoryJson);
        toast(`👑 Файл ключа принят — вы вошли как ${OWNER_NICK}`);
      } catch (err) {
        showErr('owner-keyfile-error', err.message || 'Не удалось открыть файл ключа');
      } finally {
        btn.disabled = false;
      }
    });

    $('admin-invite-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showErr('admin-invite-error', '');
      try {
        const { cert, jwk } = parseAdminInvite($('admin-invite-input').value);
        const info = await entitlements.verifyAdminCert(cert);
        if (!info.valid) throw new Error(info.reason || 'Сертификат недействителен');
        if (info.sub !== myCode()) throw new Error(`Приглашение выдано другому коду (${formatCode(info.sub)})`);
        await entitlements.activateAdminSession(cert, jwk);
        $('admin-invite-input').value = '';
        afterDirectoryChange(null);
        toast('⚡ Права администратора активированы!');
      } catch (err) {
        showErr('admin-invite-error', err.message || 'Неверное приглашение');
      }
    });
  }

  function bindUnlockedAdminForms() {
    $('admin-lock-btn')?.addEventListener('click', () => {
      entitlements.lock();
      onEntitlementsChanged();
      renderAll();
      toast('Ключ администратора заблокирован в памяти');
    });
    $('rebind-owner-btn')?.addEventListener('click', () => {
      toast(`Выйдите из админки и войдите снова паролем — текущий аккаунт ${formatCode(myCode())} станет владельцем навсегда.`, { duration: 4200 });
    });
    document.querySelector('[data-copy-last]')?.addEventListener('click', () => {
      if (lastResult) copyText(lastResult.token, lastResult.kind === 'admin' ? 'Приглашение скопировано — передавайте только лично' : 'Ключ Premium скопирован');
    });
    document.querySelector('[data-open-chat]')?.addEventListener('click', (e) => {
      const code = e.currentTarget.dataset.openChat;
      $('modal-settings').classList.add('hidden');
      ctx.openChat?.(code);
    });

    const runGrantPremium = async (codeRaw, plan) => {
      showErr('gp-error', '');
      const code = normalizeCode(codeRaw);
      if (code.length !== 8) { showErr('gp-error', 'Введите корректный код друга (8 символов)'); return; }
      try {
        const { token, directoryJson } = await entitlements.issuePremiumFor(code, { plan, source: 'admin' });
        let sent = false;
        if (store.contacts[code]?.pub && getEngine()) {
          sent = await getEngine().sendPremiumGrant(code, token);
        }
        lastResult = { kind: 'premium', code, token, sent };
        afterDirectoryChange(directoryJson);
        toast(`👑 Premium выдан для ${formatCode(code)}${sent ? ' и отправлен в чат' : ''}`);
      } catch (err) {
        showErr('gp-error', err.message || 'Не удалось выдать Premium');
      }
    };
    $('grant-premium-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      runGrantPremium($('gp-code').value, $('gp-plan').value);
    });
    document.querySelectorAll('[data-gp-self]').forEach((b) => {
      b.addEventListener('click', () => runGrantPremium(myCode(), b.dataset.gpSelf));
    });

    $('grant-admin-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      showErr('ga-error', '');
      const code = normalizeCode($('ga-code').value);
      if (code.length !== 8) { showErr('ga-error', 'Введите корректный код друга (8 символов)'); return; }
      if (code === myCode()) { showErr('ga-error', 'Вы уже управляете этим аккаунтом — укажите код другого человека'); return; }
      try {
        const { invite, directoryJson } = await entitlements.grantAdmin(code, {
          canPremium: $('ga-prem').checked,
          canAdmins: $('ga-admins')?.checked || false,
          days: Number($('ga-days').value),
        });
        let sent = false;
        if (store.contacts[code]?.pub && getEngine()) {
          sent = await getEngine().sendAdminInvite(code, invite);
        }
        lastResult = { kind: 'admin', code, token: invite, sent };
        afterDirectoryChange(directoryJson);
        toast(`⚡ Админка выдана для ${formatCode(code)}${sent ? ' и отправлена в чат' : ''}`);
      } catch (err) {
        showErr('ga-error', err.message || 'Не удалось выдать админку');
      }
    });

    document.querySelectorAll('[data-revoke-admin]').forEach((b) => {
      b.addEventListener('click', async () => {
        const code = b.dataset.revokeAdmin;
        if (!(await confirmDialog('Снять администратора?', `Права админа и выданные им ключи для ${formatCode(code)} будут отозваны у всех клиентов.`, 'Снять права'))) return;
        const { directoryJson } = await entitlements.revokeAdmin(code);
        afterDirectoryChange(directoryJson);
        toast('Администратор отозван');
      });
    });
    document.querySelectorAll('[data-revoke-prem]').forEach((b) => {
      b.addEventListener('click', async () => {
        const code = b.dataset.revokePrem;
        if (!(await confirmDialog('Снять Premium?', `Прямая выдача Premium для ${formatCode(code)} будет удалена из директории.`, 'Снять'))) return;
        const { directoryJson } = await entitlements.revokePremium(code);
        afterDirectoryChange(directoryJson);
        toast('Premium снят');
      });
    });

    $('rotate-issuer-btn')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Перевыпустить ключ оплаты?', 'Старый ключ платёжного воркера будет отозван. Скачается новый issuer-key.json — загрузите его privateJwk в секрет ISSUER_PRIVATE_JWK воркера.', 'Перевыпустить'))) return;
      const { secretFile, directoryJson } = await entitlements.rotatePaymentIssuer();
      downloadTextFile('issuer-key.json', secretFile, 'application/json');
      afterDirectoryChange(directoryJson);
      toast('Новый ключ оплаты скачан и опубликован');
    });
    $('revoke-issuer-btn')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Отключить автовыдачу оплаты?', 'Лицензии, подписанные платёжным воркером после этого, перестанут приниматься. Уже активированные сохранённые ключи без отзыва jti останутся до конца срока.', 'Отключить'))) return;
      const { directoryJson } = await entitlements.revokeAdmin('PAYMENTS');
      afterDirectoryChange(directoryJson);
      toast('Ключ платёжного воркера отозван');
    });

    $('owner-passchange-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      showErr('op-error', '');
      const cur = $('op-current').value;
      const next = $('op-new').value;
      if (next !== $('op-confirm').value) { showErr('op-error', 'Новые пароли не совпадают'); return; }
      try {
        const keyfile = await entitlements.changeOwnerPassword(cur, next);
        downloadTextFile('m0d-owner.lcadmin', keyfile, 'text/plain');
        $('op-current').value = '';
        $('op-new').value = '';
        $('op-confirm').value = '';
        toast('Пароль изменён — файл m0d-owner.lcadmin сохранён. Храните его в секрете!', { duration: 4500 });
      } catch (err) {
        showErr('op-error', err.message || 'Не удалось сменить пароль');
      }
    });

    $('republish-dir-btn')?.addEventListener('click', () => {
      const ok = getEngine()?.publishDirectory(JSON.stringify(entitlements.directoryEnvelope));
      toast(ok ? 'Директория опубликована на брокерах' : 'Нет соединения с брокерами — попробуйте позже');
    });
  }

  /* ---------------- Static bindings ---------------- */
  document.querySelectorAll('#settings-tabs .stab').forEach((b) => {
    b.addEventListener('click', () => switchTab(b.dataset.stab));
  });
  $('sidebar-premium-btn').addEventListener('click', () => {
    ctx.openSettings?.('premium');
  });
  $('settings-bio').addEventListener('input', (e) => {
    $('bio-counter').textContent = `${e.target.value.length} / 140`;
  });
  $('save-bio-btn').addEventListener('click', () => {
    if (!myEnt().limits.bio) {
      toast('👑 Статус «О себе» доступен с LiteChat Premium');
      switchTab('premium');
      return;
    }
    store.updateSettings({ bio: $('settings-bio').value.trim().slice(0, 140) });
    getEngine()?.refreshProfile();
    toast('Статус профиля сохранён');
  });
  $('accent-custom').addEventListener('change', (e) => {
    if (!myEnt().limits.customAccent) {
      toast('👑 Свой цвет акцента доступен с LiteChat Premium');
      switchTab('premium');
      return;
    }
    store.updateSettings({ accent: e.target.value });
    onAppearanceChange();
    renderAppearanceTab();
  });
  $('accent-reset-btn').addEventListener('click', () => {
    store.updateSettings({ accent: '' });
    onAppearanceChange();
    renderAppearanceTab();
  });
  $('activate-premium-btn').addEventListener('click', async () => {
    try { await activateLicenseToken($('premium-key-input').value); }
    catch (e) { showErr('premium-key-error', e.message); }
  });
  $('paste-clipboard-premium-btn').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) $('premium-key-input').value = text.trim();
      else toast('Буфер обмена пуст');
    } catch { toast('Разрешите доступ к буферу обмена или вставьте вручную (Ctrl+V)'); }
  });
  $('claim-premium-btn').addEventListener('click', claimPayment);
  $('copy-my-premium-key-btn').addEventListener('click', () => {
    const key = store.settings.premiumLicense;
    if (!key) { toast('На этом устройстве нет ключа LCP1-… (статус может идти из роли админа/владельца)'); return; }
    copyText(key, 'Ключ Premium скопирован');
  });

  function renderAll() {
    refreshBadges();
    if ($('modal-settings').classList.contains('hidden')) return;
    if (activeTab === 'premium') renderPremiumTab();
    else if (activeTab === 'admin') renderAdminTab();
    else if (activeTab === 'appearance') renderAppearanceTab();
    else if (activeTab === 'profile') renderProfileTab();
  }

  return {
    switchTab,
    refreshBadges,
    renderAll,
    activateLicenseToken,
    get activeTab() { return activeTab; },
  };
}
