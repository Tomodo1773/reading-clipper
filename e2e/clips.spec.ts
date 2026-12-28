import { expect, test, type Page } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';

async function checkPage(page: Page, state: string) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect.soft(violations, state).toEqual([]);
  expect
    .soft(await page.locator('html').evaluate((html) => html.scrollWidth <= html.clientWidth), state)
    .toBe(true);
  return page.screenshot({ path: test.info().outputPath(state + '.png'), fullPage: true });
}

test('保存した本文を読み、片付けた状態が再読み込み後も残る', async ({ page, request, baseURL }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.context().route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === baseURL) return route.continue();
    errors.push(url.href);
    return route.abort();
  });
  const reset = await request.post('/__local/reset', { headers: { 'X-Local-Test': '1' } });
  expect(reset.ok()).toBe(true);
  await page.goto('/clips');
  const dismiss = page.getByRole('button', { name: '「Worker設計」を片付ける' });
  await expect(dismiss).toBeVisible();
  const pending = await checkPage(page, 'pending');
  const read = page.getByRole('link', { name: '読む', exact: true });
  await read.click();
  await expect(page.getByRole('article')).toContainText('Queueで重い処理を分離する。');
  await checkPage(page, 'article');
  await page.getByRole('link', { name: '← Clips' }).click();
  await expect(dismiss).toBeVisible();
  // 同じブラウザで往復前後だけを比べる。OS間のフォント差は持ち込まない。
  await page.mouse.move(0, 0);
  const returned = await page.screenshot({ fullPage: true, path: test.info().outputPath('returned.png') });
  expect(returned.equals(pending), '本文から戻ったときに一覧の表示が変わった').toBe(true);
  await dismiss.click();
  await expect(page.getByText('全部片付いた。')).toBeVisible();
  await page.reload();
  await expect(dismiss).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '片付けたもの（1件）' })).toBeVisible();
  await expect(read).toBeVisible();
  await checkPage(page, 'dismissed');
  expect(errors).toEqual([]);
});
