import { test, expect } from '@playwright/test';
import { expectNotTexts, expectTexts } from './helpers.mjs';

const PAGE = 200;
const rows = (kind, prefix, count) => Array.from({ length: count }, (_, i) => (kind === 'decisions'
  ? {
    id: `${prefix}-d-${i}`, task_id: `${prefix}-task-${i % 9}`, task_title: `任务 ${i % 9}`, project: '分页验收',
    question: `${prefix}问题 ${i}`, status: 'pending', next_action: '请选择', duplicate_count: 1,
    created_at: new Date(1767225600000 + i * 1000).toISOString()
  }
  : {
    id: `${prefix}-r-${i}`, task_id: `${prefix}-task-${i % 9}`, task_title: `审理任务 ${i % 9}`,
    project: '分页验收', status: 'waiting_decision', acceptance: `验收项 ${i}`
  }));

async function mockInbox(page, { decisions = [], reviews = [] } = {}) {
  const state = {
    decisions, reviews, snapshots: { decisions: 'd-1', reviews: 'r-1' },
    fail: { decisions: null, reviews: null }, legacy: { decisions: false, reviews: false },
    requests: { decisions: [], reviews: [] }
  };
  const serve = (kind, route) => {
    const sp = new URL(route.request().url()).searchParams;
    const offsetParam = sp.get('offset'), offset = offsetParam == null ? 0 : Number(offsetParam), snapshot = sp.get('snapshot');
    state.requests[kind].push({ offset: offsetParam == null ? null : offset, snapshot });
    const fail = state.fail[kind];
    if (fail && offset >= fail.fromOffset) return route.fulfill({ status: fail.status || 500, json: { error: fail.message || '分页失败' } });
    const all = state[kind], key = kind === 'decisions' ? 'items' : 'reviews';
    if (state.legacy[kind]) return route.fulfill({ status: 200, json: { [key]: all } });
    if (offset > 0 && snapshot !== state.snapshots[kind]) return route.fulfill({ status: 409, json: { error: '快照已变化' } });
    const slice = all.slice(offset, offset + PAGE);
    const nextOffset = offset + slice.length < all.length ? offset + slice.length : null;
    return route.fulfill({ status: 200, json: { [key]: slice, total: all.length, nextOffset, snapshot: state.snapshots[kind] } });
  };
  await page.route(/\/api\/decisions\/open(?:\?.*)?$/, (r) => serve('decisions', r));
  await page.route(/\/api\/reviews\/open(?:\?.*)?$/, (r) => serve('reviews', r));
  return state;
}

const inboxRows = (page) => page.locator('#decInbox .dec-inbox-row');
const moreBtn = (page) => page.locator('#decDlg').getByRole('button', { name: /显示更多/ });

async function openAndExpand(page, expected, { clickNav = true } = {}) {
  if (clickNav) {
    await page.locator('#navDecisions').click();
    await expect(page.locator('#decDlg')).toBeVisible();
    await expect(inboxRows(page).first()).toBeVisible();
  }
  for (let i = 0; i < 80; i++) {
    if (await inboxRows(page).count() >= expected && !(await moreBtn(page).count())) break;
    if (await moreBtn(page).count()) await moreBtn(page).first().click();
    else await page.waitForTimeout(100);
  }
  await expect(inboxRows(page)).toHaveCount(expected);
  await expect(moreBtn(page)).toHaveCount(0);
}

test('1000 条决策自动跨页加载，计数完整并可分批展开', async ({ page }) => {
  const mock = await mockInbox(page, { decisions: rows('decisions', 'A', 1000) });
  await page.goto('/');
  await expect(page.locator('#cntDecisions')).toHaveText('1000');
  expect(mock.requests.decisions[0]).toMatchObject({ offset: null, snapshot: null });
  await expect.poll(() => mock.requests.decisions.some((r) => r.offset === 800 && r.snapshot === 'd-1')).toBe(true);
  await page.locator('#navDecisions').click();
  await expect(moreBtn(page)).toBeVisible();
  expect(await inboxRows(page).count()).toBeLessThan(1000);
  await openAndExpand(page, 1000, { clickNav: false });
  await expect(inboxRows(page).last()).toContainText('A问题 999');
  expect(new Set(await inboxRows(page).evaluateAll((els) => els.map((el) => el.textContent))).size).toBe(1000);
  await expect(page.locator('#cntDecisions')).toHaveText('1000');
});

test('第二页失败保留旧完整数据，重试从头恢复新数据', async ({ page }) => {
  const mock = await mockInbox(page, { decisions: rows('decisions', '旧', 201) });
  await page.goto('/');
  await expect(page.locator('#cntDecisions')).toHaveText('201');
  await openAndExpand(page, 201);
  await expect(page.locator('#decInbox')).toContainText('旧问题 200');

  mock.decisions = rows('decisions', '新', 201);
  mock.snapshots.decisions = 'd-2';
  mock.fail.decisions = { status: 500, fromOffset: PAGE, message: '第二页失败' };
  await page.locator('#decClose').click();
  await page.locator('#navDecisions').click();
  const dlg = page.locator('#decDlg');
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toContainText(/显示上次数据|可能已过期/);
  await expect(page.locator('#cntDecisions')).toHaveText('201');
  await openAndExpand(page, 201, { clickNav: false });
  await expect(dlg).toContainText('旧问题 200');
  await expect(dlg).not.toContainText('新问题');

  mock.fail.decisions = null;
  const retryFrom = mock.requests.decisions.length;
  await dlg.locator('[data-inbox-retry="decisions"]').click();
  await expect.poll(() => mock.requests.decisions.slice(retryFrom).some((r) => r.offset === null && r.snapshot === null)).toBe(true);
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toHaveCount(0);
  await expect(page.locator('#cntDecisions')).toHaveText('201');
  await openAndExpand(page, 201, { clickNav: false });
  await expect(dlg).toContainText('新问题 200');
  await expect(dlg).not.toContainText('旧问题');
});

test('第二页快照冲突时审理独立完整加载，重试后合计计数', async ({ page }) => {
  const mock = await mockInbox(page, { decisions: rows('decisions', '决策', 201), reviews: rows('reviews', '审理', 201) });
  mock.fail.decisions = { status: 409, fromOffset: PAGE, message: '快照已变化' };
  await page.goto('/');
  await expect.poll(() => mock.requests.reviews.some((r) => r.offset === PAGE && r.snapshot === 'r-1')).toBe(true);

  await openAndExpand(page, 201);
  const dlg = page.locator('#decDlg');
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toContainText(/暂无可显示数据/);
  await expect(page.locator('#cntDecisions')).toHaveText('—');
  await expectTexts(dlg, ['审理待确认', '验收项 200']);
  await expectNotTexts(dlg, ['决策问题']);

  mock.fail.decisions = null;
  await dlg.locator('[data-inbox-retry="decisions"]').click();
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toHaveCount(0);
  await expect(page.locator('#cntDecisions')).toHaveText('402');
  await openAndExpand(page, 402, { clickNav: false });
  await expectTexts(dlg, ['决策问题 200', '验收项 200']);
});

test('旧响应没有分页字段时仍展示完整列表', async ({ page }) => {
  const mock = await mockInbox(page, { decisions: rows('decisions', '旧版', 2) });
  mock.legacy.decisions = true;
  await page.goto('/');
  await expect(page.locator('#cntDecisions')).toHaveText('2');
  await openAndExpand(page, 2);
});

test('第二页缺失分页字段时不能用不完整结果更新计数', async ({ page }) => {
  await page.route('**/api/reviews/open', (r) => r.fulfill({ json: { reviews: [] } }));
  await page.route('**/api/decisions/open*', (r) => {
    const offset = new URL(r.request().url()).searchParams.get('offset');
    return r.fulfill({
      json: offset ? { items: [] } : {
        items: Array.from({ length: 200 }, (_, i) => ({ id: 'd' + i, task_id: 't', question: '问题' + i, status: 'pending' })),
        total: 201, snapshot: 'abc', nextOffset: 200
      }
    });
  });
  await page.goto('/');
  await expect(page.locator('#decInbox [data-inbox-stale="decisions"]')).toHaveCount(1);
  await expect(page.locator('#cntDecisions')).toHaveText('—');
  await expect(inboxRows(page)).toHaveCount(0);
});
