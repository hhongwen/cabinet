import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

for (const rejected of [false,true]) test('非 Git 父目录补录：'+(rejected?'审阅退回原开发会话':'核对、测试、审阅与签字'),async({page,request})=>{
  const parent=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cabinet-recovered-e2e-')));
  const roles=(await (await request.get('/api/settings')).json()).role_defaults;
  const make=name=>{
    const workspace=path.join(parent,name);fs.mkdirSync(workspace);
    const git=(...args)=>execFileSync('git',['-C',workspace,...args],{encoding:'utf8'}).trim();
    git('init','-q','-b','feat/test');
    fs.writeFileSync(path.join(workspace,'source.txt'),'original');
    fs.writeFileSync(path.join(workspace,'check.mjs'),"import fs from 'node:fs'; if(fs.readFileSync('source.txt','utf8')!=='updated') process.exit(1); console.log('pass');");
    git('add','-A');git('-c','user.name=Test','-c','user.email=a@example.invalid','commit','-qm','base');
    const base=git('rev-parse','HEAD');fs.writeFileSync(path.join(workspace,'source.txt'),'updated');
    git('add','-A');git('-c','user.name=Test','-c','user.email=a@example.invalid','commit','-qm','work');
    return {workspace,base,head:git('rev-parse','HEAD')};
  };
  try{
    const a=make('backend'),b=make('web');
    fs.writeFileSync(path.join(a.workspace,'notes-unrelated.txt'),'not in delivery');
    await request.post('/api/settings',{data:{role_defaults:{dev:{agent:'opencode'},impl_review:{agent:'codex'}}}});
    const created=await request.post('/api/projects',{data:{name:path.basename(parent),dirs:[{path:parent,primary:true}],
      test_targets:[a,b].map(r=>({workspace:r.workspace,command:'node check.mjs'}))}});
    expect(created.ok()).toBeTruthy();const project=await created.json();
    const requirement='## 验收标准\n- 两仓库实现核对'+(rejected?' 补录返工测试':'');
    const task=(await (await request.post('/api/tasks',{data:{classify:false,project_id:project.id,title:'补录两个仓库',text:requirement}})).json());
    const base='/api/tasks/'+task.id;
    expect((await request.patch(base,{data:{status:'doing',autopilot:true}})).ok()).toBeTruthy();
    expect((await request.post(base+'/context',{data:{body:requirement,expectedVersion:0}})).ok()).toBeTruthy();
    const ses=await request.post(base+'/sessions',{data:{role:'dev',agent:'opencode',working_directory:parent}});
    expect(ses.ok()).toBeTruthy();const session=await ses.json();
    const sid=session.session?.id||session.id;
    expect((await request.post('/api/sessions/'+sid+'/turns',{data:{text:'已完成已有 Git 提交'}})).status()).toBe(202);
    await expect.poll(async()=> (await (await request.get(base+'/delivery')).json()).delivery?.state).toBe('blocked');
    await page.goto('/#board');await page.locator('#navProjects').getByText(project.name,{exact:true}).click();
    await page.locator('.card[data-id="'+task.id+'"]').click();
    const ov=page.locator('#drOverview');
    await expect(ov.getByRole('heading',{name:'补录已有 Git 提交 → 核对 → 继续验收'})).toBeVisible();
    await ov.locator('#drRecoveryRepos').fill([a,b].map(r=>r.workspace+' | '+r.base+' | '+r.head).join('\n'));
    await ov.getByRole('button',{name:'核对提交范围'}).click();
    await expect(ov.locator('#drRecoveryPreview')).toContainText('notes-unrelated.txt');
    await ov.getByRole('button',{name:'确认全部涉及仓库已列出且属于本任务，补录提交'}).click();
    await expect(ov.getByRole('button',{name:'逐仓库隔离测试并审阅'})).toBeVisible();
    await ov.getByRole('button',{name:'逐仓库隔离测试并审阅'}).click();
    if(rejected){
      await expect(ov.getByRole('heading',{name:'按审阅意见退回原开发会话'})).toBeVisible({timeout:25000});
      await expect(ov.getByRole('button',{name:'逐仓库隔离测试并审阅'})).toHaveCount(0);
      await expect(ov.getByRole('button',{name:'确认验收完成'})).toHaveCount(0);
      await expect(ov.getByRole('checkbox',{name:/修复测试边界/})).toBeChecked();
      await ov.locator('#drReworkNote').fill('补充修复说明');
      const response=page.waitForResponse(r=>r.url().endsWith(base+'/rework')&&r.request().method()==='POST');
      await ov.getByRole('button',{name:'将选中项退回原开发会话'}).click();
      expect((await response).status()).toBe(202);
      await expect.poll(async()=> (await (await request.get(base+'/delivery')).json()).delivery?.recovered_rework_required).toBe(false);
      return;
    }
    await expect(ov.getByRole('button',{name:'确认验收完成'})).toBeVisible({timeout:25000});
    await expect(ov.getByText('逐仓库提交及测试证据',{exact:true})).toBeVisible();
    await expect(ov).toContainText(a.head);await expect(ov).toContainText(b.head);
    await expect(ov).toContainText('全部仓库隔离测试通过');
    await ov.getByRole('checkbox',{name:/两仓库实现核对/}).click();
    await ov.getByRole('button',{name:'确认验收完成'}).click();
    await expect(ov).toContainText('交付已签字');
    expect((await (await request.get(base)).json()).task.status).toBe('done');
    expect(fs.readFileSync(path.join(a.workspace,'notes-unrelated.txt'),'utf8')).toBe('not in delivery');
  }finally{
    await request.post('/api/settings',{data:{role_defaults:roles}});fs.rmSync(parent,{recursive:true,force:true});
  }
});
