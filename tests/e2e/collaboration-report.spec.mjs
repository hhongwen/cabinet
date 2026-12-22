import { devDir, test } from './dev-workspace.mjs';
import { expect } from '@playwright/test';
import { addTask, newProject, title } from './helpers.mjs';

test('任务概览显示本任务的用量且未上报费用不显示免费',async({page,request})=>{
  const project = await newProject(request,title('资源报告'),[{path:devDir,primary:true}]);
  const task = await addTask(request,project,{title:title('资源报告')});
  const url = '/api/tasks/'+task.id+'/sessions';
  const res = await request.post(url,{data:{agent:'opencode',role:'dev',working_directory:devDir}});
  expect(res.ok()).toBeTruthy();
  const {session} = await res.json();
  const send = await request.post('/api/sessions/'+session.id+'/turns',{data:{text:'CAB-EXP-002'}});
  expect(send.ok()).toBeTruthy();
  const read = async()=> (await (await request.get(url)).json()).collaboration;
  await expect.poll(async()=> (await read())?.measured_count).toBe(1);
  expect((await read()).totals).toMatchObject({input_tokens:345,cache_read_tokens:120,cost:null});
  await page.goto('/#board');
  await page.locator('.card[data-id="'+task.id+'"]').click();
  const panel = page.locator('#drOverview details').filter({hasText:'AI 协作报告'}).last();
  await panel.locator('summary').first().click();
  await expect(panel).toContainText('345');
  await expect(panel).toContainText('120');
  await expect(panel).toContainText('未知');
  await page.setViewportSize({width:390,height:844});
  await page.emulateMedia({colorScheme:'dark'});
  await expect(panel).toBeVisible();
  expect(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(2);
});
