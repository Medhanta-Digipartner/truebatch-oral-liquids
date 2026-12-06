import { expect, test } from '@playwright/test';
import { logIn } from './helpers.js';

// R13-4: the platform serves every page with a Content Security Policy that allows scripts from the app only (no
// 'unsafe-eval', no inline script). The screens run under it without a refusal: zod's `new Function('')` probe was
// refused and logged a console error on every page until zod was set jitless (web/src/no-eval.ts).
const CSP = "default-src 'self'; script-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; " +
  "connect-src 'self'; frame-src 'self' blob:; media-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

test('R13-4: My work runs under the platform CSP with no refused script, eval or inline code', async ({ page }) => {
  await page.route('**/*', async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    const headers = response.headers();
    if ((headers['content-type'] ?? '').includes('text/html')) headers['content-security-policy'] = CSP;
    await route.fulfill({ response, headers });
  });
  const refused: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy|script-src|default-src/.test(m.text())) refused.push(m.text()); });
  await page.exposeFunction('cspRefused', (what: string) => refused.push(what));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) =>
    (window as unknown as { cspRefused: (w: string) => void }).cspRefused(`${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`)));
  await logIn(page, 'op1');
  await expect(page.getByRole('heading', { name: 'My work' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'My work' })).toBeVisible();
  await page.waitForTimeout(500);
  expect(refused).toEqual([]);
});

test('R13-3: at 390 px the header tabs are one row that scrolls sideways, not a column', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await logIn(page, 'qa1');
  await expect(page.locator('header.bar nav .tab').nth(1)).toBeVisible();
  const bar = await page.locator('header.bar').evaluate((h) => {
    const tabs = Array.from(h.querySelectorAll('nav .tab')).map((t) => t.getBoundingClientRect().top);
    return { height: h.getBoundingClientRect().height, rows: new Set(tabs.map(Math.round)).size, tabs: tabs.length, page: document.documentElement.scrollWidth };
  });
  expect(bar.tabs).toBeGreaterThan(1);
  expect(bar.rows).toBe(1);
  expect(bar.height).toBeLessThan(160);
  expect(bar.page).toBeLessThanOrEqual(390);
});
