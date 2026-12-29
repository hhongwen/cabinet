import { test, expect } from '@playwright/test';
import {
  addTask, btn, clickBtn, createProject, expectNoOverflow, newProject, openCard,
  openMoreAction, openSettingsTab, seedTask, title
} from './helpers.mjs';

async function expectNarrowDialog(dlg) {
  const box = await dlg.boundingBox();
  expect(box.width).toBe(336);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  await expectNoOverflow(dlg.locator('.dlg-content'));
}

test('Agent 会话弹窗：字段与按钮同一套形状', async ({ page, request }) => {
  const { task } = await seedTask(request, 'p-style', { title: title('样式'), priority: 'p1' });
  await openCard(page, task.id, { tab: 'agents' });
  await expect(page.locator('.drawer')).toHaveClass(/on/);
  await page.locator('[data-agent-new]').click();
  await expect(page.locator('.rel-dlg')).toBeVisible();

  const m = await page.evaluate(() => {
    const dlg = document.querySelector('.rel-dlg');
    if (!dlg) return null;
    const info = (el) => {
      const c = getComputedStyle(el);
      return {
        radius: c.borderTopLeftRadius, paddingTop: parseFloat(c.paddingTop),
        borderWidth: parseFloat(c.borderTopWidth), fontPx: parseFloat(c.fontSize),
        height: Math.round(el.getBoundingClientRect().height)
      };
    };
    const okBtn = dlg.querySelector('[data-ok]');
    const r = okBtn?.getBoundingClientRect();
    const hitEl = r && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      panel: dlg.getBoundingClientRect().toJSON(),
      fields: [...dlg.querySelectorAll('.sel--field > .sel-btn, .agent-form input')].map(info),
      footer: [...dlg.querySelectorAll('.rel-act button')].map((b) => ({ text: b.textContent.trim(), ...info(b) })),
      ok: r?.toJSON() || null,
      hit: Boolean(okBtn && (hitEl === okBtn || okBtn.contains(hitEl)))
    };
  });
  expect(m).not.toBeNull();
  expect(m.fields).toHaveLength(6);
  for (const f of m.fields) expect([f.height, f.radius]).toEqual([36, '9px']);
  expect(m.footer).toHaveLength(2);
  for (const b of m.footer) {
    expect([b.radius, b.borderWidth, b.fontPx]).toEqual(['9px', 1, 12]);
    expect(b.paddingTop).toBeGreaterThanOrEqual(6);
  }
  expect([m.footer[0].radius, m.footer[0].height]).toEqual([m.footer[1].radius, m.footer[1].height]);
  expect(m.ok.bottom).toBeLessThanOrEqual(m.panel.bottom + 1);
  expect(m.hit).toBe(true);

  await expect(page.getByRole('dialog', { name: '新建 Agent 会话' })).toBeVisible();
  await expect(page.locator('.rel-dlg [data-cancel]')).toBeFocused();
  await page.locator('.rel-dlg .agent-dir').clear();
  await page.locator('.rel-dlg [data-ok]').click();
  await expect(page.locator('.rel-dlg').getByRole('alert')).toContainText('工作目录不能为空');
  await page.keyboard.press('Escape');
  await expect(page.locator('.rel-dlg')).toHaveCount(0);
  await expect(page.locator('[data-agent-new]')).toBeFocused();
});

test('窄屏深色：设置和待决定的页脚可达，选项跟随全局主题', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 480 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.route('**/api/models', (route) => route.fulfill({ json: { from: 'test', data: [{ id: 'test/a' }, { id: 'test/b' }] } }));
  await page.goto('/#board');
  await clickBtn(page, '设置');
  const cfg = page.getByRole('dialog', { name: '设置' });
  const cancel = btn(cfg, '取消');
  await cancel.click({ trial: true });
  const model = cfg.getByRole('combobox', { name: '模型' });
  await model.fill('test/');
  await cfg.getByRole('option', { name: 'test/b' }).click();
  await expect(model).toHaveValue('test/b');
  await clickBtn(cfg, /模型通道/);
  const contrast = await cfg.getByRole('option', { selected: true }).evaluate((el) => {
    const lum = (rgb) => {
      const c = rgb.match(/[\d.]+/g).slice(0, 3).map((n) => {
        const s = Number(n) / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
    };
    const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
    const { color, backgroundColor } = getComputedStyle(el);
    const stops = getComputedStyle(document.querySelector('.sidebar')).backgroundImage.match(/rgba?\([^)]+\)/g) || [];
    const navColor = getComputedStyle(document.querySelector('#cntArch')).color;
    return { option: ratio(color, backgroundColor), sidebar: Math.min(...stops.map((s) => ratio(navColor, s))), sidebarStops: stops.length };
  });
  expect(contrast.sidebarStops).toBeGreaterThan(0);
  expect(contrast.sidebar).toBeGreaterThanOrEqual(4.5);
  expect(contrast.option).toBeGreaterThanOrEqual(4.5);
  await page.keyboard.press('Escape');
  await expect(cfg).toBeVisible();
  await cfg.getByRole('tab', { name: '角色与 Prompt' }).click();
  const content = cfg.locator('.dlg-content');
  const dev = cfg.locator('.role-default-row[data-role="dev"]');
  await expect(dev.getByText('推理档位', { exact: true })).toBeVisible();
  const cols = () => dev.evaluate((row) => getComputedStyle(row).gridTemplateColumns.split(' ').length);
  expect(await cols()).toBe(3);
  await expectNoOverflow(content);
  for (const width of [768, 1280]) {
    await page.setViewportSize({ width, height: 700 });
    await expect(cfg.locator('#cfg-role-core .role-default-head')).toBeVisible();
    expect(await cols()).toBe(5);
    await expectNoOverflow(content);
  }
  await page.setViewportSize({ width: 360, height: 480 });
  await cancel.click();
  await page.locator('#navDecisions').click();
  const inbox = page.getByRole('dialog', { name: '全局待决定' });
  await btn(inbox, '关闭').click({ trial: true });
  await expectNarrowDialog(inbox);
  await page.setViewportSize({ width: 1280, height: 700 });
  expect((await inbox.boundingBox()).width).toBe(560);
});

test('项目编辑弹窗：宽屏分组，窄屏页脚可达', async ({ page, request }) => {
  const project = await createProject(request, title('p-editor'));
  const projectsTab = await openSettingsTab(page, '项目管理', '/#board');
  await page.locator(`#projList .proj-row[data-pid="${project.id}"]`).click();
  const editor = page.getByRole('dialog', { name: '编辑项目' });
  await expect(editor.getByLabel('名称', { exact: true })).toBeFocused();
  expect((await editor.boundingBox()).width).toBe(560);
  const left = await btn(editor, '删除', true).boundingBox();
  const right = await btn(editor, '取消').boundingBox();
  expect(right.x - (left.x + left.width)).toBeGreaterThan(8);

  await page.setViewportSize({ width: 360, height: 480 });
  await expectNarrowDialog(editor);
  for (const name of ['归档项目', '删除', '取消', '保存']) await btn(editor, name, true).click({ trial: true });
  await page.keyboard.press('Escape');
  await expect(editor).toBeHidden();
  await expect(projectsTab).toBeFocused();
});

test('关系弹窗：勾选行不许露出原生 checkbox / radio', async ({ page, request }) => {
  const project = await newProject(request, title('p-pick'));
  for (const n of ['甲', '乙', '丙']) await addTask(request, project, { title: title(n) });
  await page.goto('/#board');
  await page.locator('.card').first().click();
  await expect(page.locator('.drawer')).toHaveClass(/on/);
  await openMoreAction(page, '关系与管理');
  await page.locator('.sect[data-k="rel"] .sect-toggle').click();
  await page.locator('[data-merge]').first().click();
  await expect(page.locator('.rel-dlg')).toBeVisible();

  const m = await page.evaluate(() => {
    const dlg = document.querySelector('.rel-dlg');
    return {
      native: [...dlg.querySelectorAll('.rel-pick input')].map((i) => {
        const s = getComputedStyle(i);
        return { opacity: parseFloat(s.opacity), maxDim: Math.max(parseFloat(s.width), parseFloat(s.height)) };
      }),
      boxes: [...dlg.querySelectorAll('.rel-pick .box')].map((b) => {
        const s = getComputedStyle(b);
        return { width: s.width, radius: s.borderTopLeftRadius };
      })
    };
  });
  expect(m.native.length).toBeGreaterThan(0);
  expect(m.boxes).toHaveLength(m.native.length);
  for (const n of m.native) { expect(n.opacity).toBe(0); expect(n.maxDim).toBeLessThanOrEqual(1); }
  for (const b of m.boxes) { expect(b.width).toBe('16px'); expect(['5px', '50%']).toContain(b.radius); }
  await page.locator('.rel-pick').first().click();
  const bg = await page.evaluate(() => getComputedStyle(document.querySelector('.rel-pick input:checked + .box'))?.backgroundImage);
  expect(bg).toContain('linear-gradient');
});
