// CAB-EXP-001 黑盒验收：全局待决定的跨页加载、原子发布与决策/审理独立失败。
// 两个接口全部由 page.route 模拟，不依赖真实后端的分页与快照实现。
import { test, expect } from '@playwright/test';

const PAGE = 200;

function decision(i, prefix) {
  return {
    id: `${prefix}-d-${i}`,
    task_id: `${prefix}-task-${i % 9}`,
    task_title: `任务 ${i % 9}`,
    project: '分页验收',
    question: `${prefix}问题 ${i}`,
    status: 'pending',
    next_action: '请选择',
    duplicate_count: 1,
    created_at: new Date(1767225600000 + i * 1000).toISOString()
  };
}

function review(i, prefix) {
  return {
    id: `${prefix}-r-${i}`,
    task_id: `${prefix}-task-${i % 9}`,
    task_title: `审理任务 ${i % 9}`,
    project: '分页验收',
    status: 'waiting_decision',
    acceptance: `验收项 ${i}`
  };
}

function rows(kind, prefix, count) {
  return Array.from({ length: count }, (_, i) => kind === 'decisions' ? decision(i, prefix) : review(i, prefix));
}

// 模拟真实分页协议：首请求无参数，后续 offset+snapshot；offset>0 的快照不匹配返回 409。
async function mockInbox(page, { decisions = [], reviews = [] } = {}) {
  const state = {
    decisions,
    reviews,
    snapshots: { decisions: 'd-1', reviews: 'r-1' },
    fail: { decisions: null, reviews: null },
    legacy: { decisions: false, reviews: false },
    requests: { decisions: [], reviews: [] }
  };
  const serve = (kind, route) => {
    const url = new URL(route.request().url());
    const offsetParam = url.searchParams.get('offset');
    const offset = offsetParam == null ? 0 : Number(offsetParam);
    const snapshot = url.searchParams.get('snapshot');
    state.requests[kind].push({ offset: offsetParam == null ? null : offset, snapshot });
    const fail = state.fail[kind];
    if (fail && offset >= fail.fromOffset) {
      return route.fulfill({
        status: fail.status || 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: fail.message || '分页失败' })
      });
    }
    const all = state[kind];
    if (state.legacy[kind]) {
      return route.fulfill({ status: 200, json: kind === 'decisions' ? { items: all } : { reviews: all } });
    }
    if (offset > 0 && snapshot !== state.snapshots[kind]) {
      return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: '快照已变化' }) });
    }
    const slice = all.slice(offset, offset + PAGE);
    const nextOffset = offset + slice.length < all.length ? offset + slice.length : null;
    const body = kind === 'decisions' ? { items: slice } : { reviews: slice };
    return route.fulfill({
      status: 200,
      json: { ...body, total: all.length, nextOffset, snapshot: state.snapshots[kind] }
    });
  };
  await page.route(/\/api\/decisions\/open(?:\?.*)?$/, route => serve('decisions', route));
  await page.route(/\/api\/reviews\/open(?:\?.*)?$/, route => serve('reviews', route));
  return state;
}

const inboxRows = (page) => page.locator('#decInbox .dec-inbox-row');
const moreButton = (page) => page.locator('#decDlg').getByRole('button', { name: /显示更多/ });

async function openInbox(page) {
  await page.locator('#navDecisions').click();
  await expect(page.locator('#decDlg')).toBeVisible();
  await expect(inboxRows(page).first()).toBeVisible();
}

async function expandAll(page, expected) {
  for (let i = 0; i < 80; i++) {
    const shown = await inboxRows(page).count();
    if (shown >= expected && !(await moreButton(page).count())) break;
    if (await moreButton(page).count()) await moreButton(page).first().click();
    else await page.waitForTimeout(100);
  }
  await expect(inboxRows(page)).toHaveCount(expected);
  await expect(moreButton(page)).toHaveCount(0);
}

test('1000 条决策自动跨页加载，计数完整并可分批展开', async ({ page }) => {
  const mock = await mockInbox(page, { decisions: rows('decisions', 'A', 1000), reviews: [] });
  await page.goto('/');
  await expect(page.locator('#cntDecisions')).toHaveText('1000');

  expect(mock.requests.decisions[0]).toMatchObject({ offset: null, snapshot: null });
  await expect.poll(() => mock.requests.decisions.some(r => r.offset === 800 && r.snapshot === 'd-1')).toBe(true);

  await openInbox(page);
  await expect(moreButton(page)).toBeVisible();
  expect(await inboxRows(page).count()).toBeLessThan(1000);
  await expandAll(page, 1000);
  await expect(inboxRows(page)).toHaveCount(1000);
  await expect(inboxRows(page).last()).toContainText('A问题 999');
  const texts = await inboxRows(page).evaluateAll(els => els.map(el => el.textContent));
  expect(new Set(texts).size).toBe(1000);
  await expect(page.locator('#cntDecisions')).toHaveText('1000');
});

test('第二页失败保留旧完整数据，重试从头恢复新数据', async ({ page }) => {
  const mock = await mockInbox(page, { decisions: rows('decisions', '旧', 201), reviews: [] });
  await page.goto('/');
  await expect(page.locator('#cntDecisions')).toHaveText('201');
  await openInbox(page);
  await expandAll(page, 201);
  await expect(inboxRows(page)).toHaveCount(201);
  await expect(page.locator('#decInbox')).toContainText('旧问题 200');

  mock.decisions = rows('decisions', '新', 201);
  mock.snapshots.decisions = 'd-2';
  mock.fail.decisions = { status: 500, fromOffset: PAGE, message: '第二页失败' };
  await page.locator('#decClose').click();
  await page.locator('#navDecisions').click();
  const dlg = page.locator('#decDlg');
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toContainText(/显示上次数据|可能已过期/);
  await expect(page.locator('#cntDecisions')).toHaveText('201');
  await expect(dlg).not.toContainText('新问题');
  await expandAll(page, 201);
  await expect(inboxRows(page)).toHaveCount(201);
  await expect(dlg).toContainText('旧问题 200');

  mock.fail.decisions = null;
  const retryFrom = mock.requests.decisions.length;
  await dlg.locator('[data-inbox-retry="decisions"]').click();
  await expect.poll(() => mock.requests.decisions.slice(retryFrom).some(r => r.offset === null && r.snapshot === null)).toBe(true);
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toHaveCount(0);
  await expect(page.locator('#cntDecisions')).toHaveText('201');
  await expandAll(page, 201);
  await expect(inboxRows(page)).toHaveCount(201);
  await expect(dlg).toContainText('新问题 200');
  await expect(dlg).not.toContainText('旧问题');
});

test('第二页快照冲突时审理独立完整加载，重试后合计计数', async ({ page }) => {
  const mock = await mockInbox(page, {
    decisions: rows('decisions', '决策', 201),
    reviews: rows('reviews', '审理', 201)
  });
  mock.fail.decisions = { status: 409, fromOffset: PAGE, message: '快照已变化' };
  await page.goto('/');
  await expect.poll(() => mock.requests.reviews.some(r => r.offset === PAGE && r.snapshot === 'r-1')).toBe(true);

  await openInbox(page);
  const dlg = page.locator('#decDlg');
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toContainText(/暂无可显示数据/);
  await expect(page.locator('#cntDecisions')).toHaveText('—');
  await expandAll(page, 201);
  await expect(inboxRows(page)).toHaveCount(201);
  await expect(dlg).toContainText('审理待确认');
  await expect(dlg).toContainText('验收项 200');
  await expect(dlg).not.toContainText('决策问题');

  mock.fail.decisions = null;
  await dlg.locator('[data-inbox-retry="decisions"]').click();
  await expect(dlg.locator('[data-inbox-stale="decisions"]')).toHaveCount(0);
  await expect(page.locator('#cntDecisions')).toHaveText('402');
  await expandAll(page, 402);
  await expect(inboxRows(page)).toHaveCount(402);
  await expect(dlg).toContainText('决策问题 200');
  await expect(dlg).toContainText('验收项 200');
});

test('旧响应没有分页字段时仍展示完整列表', async ({ page }) => {
  const mock = await mockInbox(page, { decisions: rows('decisions', '旧版', 2), reviews: [] });
  mock.legacy.decisions = true;
  await page.goto('/');
  await expect(page.locator('#cntDecisions')).toHaveText('2');
  await openInbox(page);
  await expect(inboxRows(page)).toHaveCount(2);
  await expect(moreButton(page)).toHaveCount(0);
});

test('第二页缺失分页字段时不能用不完整结果更新计数', async ({page}) => {
  await page.route('**/api/reviews/open', route=>route.fulfill({json:{reviews:[]}}));
  await page.route('**/api/decisions/open*', route=>{
    const offset=new URL(route.request().url()).searchParams.get('offset');
    return route.fulfill({json: offset ? {items:[]} : {
      items:Array.from({length:200},(_,i)=>({id:'d'+i,task_id:'t',question:'问题'+i,status:'pending'})),
      total:201,snapshot:'abc',nextOffset:200
    }});
  });
  await page.goto('/');
  await expect(page.locator('#decInbox [data-inbox-stale="decisions"]')).toHaveCount(1);
  await expect(page.locator('#cntDecisions')).toHaveText('—');
  await expect(page.locator('#decInbox .dec-inbox-row')).toHaveCount(0);
});
