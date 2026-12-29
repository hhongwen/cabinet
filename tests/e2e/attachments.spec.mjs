import { test, expect } from '@playwright/test';
import { title } from './helpers.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

async function createWithAttachment(page, label, file, thumbSel) {
  await page.goto('/#board');
  await page.fill('#text', label);
  await page.setInputFiles('#fileInput', file);
  await expect(page.locator(thumbSel)).toHaveCount(1);
  await page.press('#text', 'Enter');
  await page.locator('#navProjects .nav-link', { hasText: '默认' }).click();
  const card = page.locator('.card', { hasText: label });
  await expect(card).toBeVisible();
  return card;
}

test('贴图：缩略图出现在卡片上并可加载', async ({ page }) => {
  const card = await createWithAttachment(
    page, title('图片附件'), { name: 'e2e.png', mimeType: 'image/png', buffer: PNG }, '#thumbs img'
  );
  await expect(card.locator('.shots img')).toHaveCount(1);
  await expect.poll(async () => card.locator('.shots img').evaluate((img) => img.naturalWidth), { timeout: 10000 })
    .toBeGreaterThan(0);
});

test('文件：卡片显示附件数量，抽屉能看到文件名', async ({ page }) => {
  const card = await createWithAttachment(
    page, title('文件附件'),
    { name: 'e2e-note.txt', mimeType: 'text/plain', buffer: Buffer.from('e2e attachment\n', 'utf8') },
    '#thumbs [data-k="file"]'
  );
  await expect(card.locator('.files')).toContainText('1 个附件');
  await card.click();
  await page.locator('[data-dr-tab="materials"]').click();
  const files = page.locator('.sect[data-k="files"]');
  await files.locator('.sect-toggle').click();
  await expect(files.getByRole('link', { name: 'e2e-note.txt' })).toBeVisible();
});
