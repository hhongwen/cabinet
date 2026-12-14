import { test, expect } from '@playwright/test';
import { addTask, newProject, title } from './helpers.mjs';

test('送审前区分普通审阅、强复核与档位，配置入口直达角色', async ({page,request})=>{
  const prev = await (await request.get('/api/settings')).json();
  const roles = {design_review:{agent:'opencode',model:'magpie/auto/glm-5.3-flash',effort:'xhigh'},
    design_review_strong:{agent:'',model:''},plan:{agent:'opencode',model:'planner'}};
  try {
    const project = await newProject(request,title('审阅检查'),[{path:process.cwd(),primary:true}]);
    const task = await addTask(request,project,{title:title('汇总方案')});
    const base = '/api/tasks/'+task.id;
    expect((await request.post('/api/settings',{data:{role_defaults:roles}})).ok()).toBeTruthy();
    expect((await request.post(base+'/dispatch',{data:{role:'plan'}})).ok()).toBeTruthy();
    await expect.poll(async()=> (await (await request.get(base+'/sessions')).json()).sessions[0]?.last_turn?.status).toBe('completed');
    await page.goto('/#board');
    await page.locator('.card[data-id="'+task.id+'"]').click();
    const overview=page.locator('#drOverview');
    await expect(overview.locator('[aria-label="送审配置"]')).toContainText('glm-5.3-flash');
    await expect(overview.locator('#drStrongReview')).toBeDisabled();
    await expect(overview.locator('[data-flow-review-plan]')).toBeEnabled();
    await expect(overview.locator('[data-flow-review-plan]')).toBeInViewport();
    await expect(overview.getByText('方案全文')).toBeVisible();
    await overview.getByText(/^审阅设置/).click();
    await overview.getByRole('button',{name:'配置强模型复核'}).click();
    const model = page.locator('#c-rd-design_review_strong');
    const effort = page.locator('#cfg-role-advanced [data-role="design_review_strong"] [data-role-effort]');
    await expect(page.locator('[data-role="design_review"] [data-role-effort]')).toHaveValue('xhigh');
    await model.fill('magpie/auto/glm-5.3-flash');
    await model.press('Tab');
    await expect(effort).toHaveValue('max');
    await model.fill('another/model');
    await model.press('Tab');
    await expect(effort).toHaveValue('');
    await expect(page.locator('#cfg-role-advanced [data-role="design_review_strong"]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#cfg')).not.toBeVisible();
    await overview.getByText('本次 OpenCode 审阅用默认档位').click();
    let sent;
    await page.route('**/review-plan',route=>{
      sent=route.request().postDataJSON();
      return route.fulfill({status:202,json:{queued:true}});
    });
    await overview.locator('[data-flow-review-plan]').click();
    await expect.poll(()=>sent).toMatchObject({strongReview:false,defaultReviewEffort:true});
  } finally {
    await request.post('/api/settings',{data:{role_defaults:prev.role_defaults}});
  }
});
