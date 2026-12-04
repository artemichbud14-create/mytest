/** Non-blocking probe of public zero-config GitHub HTML mirrors in real Chromium. */
import { chromium } from 'playwright';

const repo = process.env.GITHUB_REPOSITORY || 'artemichbud14-create/mytest';
const ref = process.env.PROBE_REF || process.env.GITHUB_SHA || 'main';
const candidates = [
  `https://htmlpreview.github.io/?https://github.com/${repo}/blob/${ref}/index.html`,
  `https://raw.githack.com/${repo}/${ref}/index.html`,
];

const browser = await chromium.launch();
try {
  for (const url of candidates) {
    const page = await browser.newPage();
    let ok = false;
    let detail = '';
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      // On raw.githack interstitial, click "Open the page" if present.
      const openLink = page.locator('a:has-text("Open the page")');
      if (await openLink.count()) {
        await openLink.first().click();
        await page.waitForLoadState('domcontentloaded');
      }
      await page.waitForSelector('#screen-onboarding:not(.hidden), #screen-app:not(.hidden)', { timeout: 15_000 });
      const hasCrypto = await page.evaluate(() => !!(window.crypto && window.crypto.subtle && window.isSecureContext));
      ok = hasCrypto;
      detail = `rendered=true, webCrypto=${hasCrypto}, finalUrl=${page.url()}`;
    } catch (e) {
      detail = `failed: ${String(e.message || e).slice(0, 300)}`;
    }
    console.log(`::notice::Hosted web probe [${ok ? 'OK' : 'FAIL'}] ${url} -> ${detail}`);
    await page.close();
  }
} finally {
  await browser.close();
}
