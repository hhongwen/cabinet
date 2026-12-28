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
      const before=(await (await request.get(base+'/delivery')).json()).delivery;
      expect((await request.patch('/api/projects/'+project.id,{data:{
        test_targets:[a,b].map(r=>({workspace:r.workspace,command:'node check.mjs updated'}))
      }})).ok()).toBeTruthy();
      await page.reload();
      if(!await ov.isVisible()) await page.locator('.card[data-id="'+task.id+'"]').click();
      await ov.getByRole('button',{name:'原版本重跑测试并审阅'}).click();
      await expect(ov).toContainText('连续两轮出现同类问题',{timeout:25000});
      expect((await (await request.get(base+'/delivery')).json()).delivery.diff_id).toBe(before.diff_id);
      await ov.locator('#drReworkNote').fill('补充修复说明');
      const response=page.waitForResponse(r=>r.url().endsWith(base+'/rework')&&r.request().method()==='POST');
      await ov.getByRole('button',{name:'将选中项退回原开发会话'}).click();
      expect((await response).status()).toBe(202);
      await expect(ov.getByRole('button',{name:'查看系统识别的提交范围'})).toBeVisible({timeout:25000});
      const nextHead=execFileSync('git',['-C',a.workspace,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
      await expect(ov.locator('#drRecoveryRepos')).toHaveValue(a.workspace+' | '+a.base+' | '+nextHead+'\n'+b.workspace+' | '+b.base+' | '+b.head);
      await expect(ov.locator('#drRecoveryRepos')).not.toBeVisible();
      await ov.getByRole('button',{name:'查看系统识别的提交范围'}).click();
      const preview=ov.locator('#drRecoveryPreview');
      await expect(preview.getByText('待验收范围：2 个仓库，3 个已提交文件',{exact:true})).toBeVisible();
      await expect(preview.getByText(/1 个本地未提交文件不纳入/)).toBeVisible();
      await expect(preview.getByText(/不会推送、部署或直接结案/)).toBeVisible();
      await expect(preview.getByText(a.workspace,{exact:true})).not.toBeVisible();
      await expect(preview.getByText(/node check\.mjs/).first()).not.toBeVisible();
      await preview.getByText('技术详情：路径、提交、文件和测试命令',{exact:true}).click();
      await expect(preview.getByText(a.workspace,{exact:true})).toBeVisible();
      await expect(preview).toContainText('notes-unrelated.txt');
      await preview.getByText('技术详情：路径、提交、文件和测试命令',{exact:true}).click();
      await ov.getByRole('button',{name:'确认已提交范围并继续验收'}).click();
      await expect(ov.getByRole('button',{name:'确认验收完成'})).toBeVisible({timeout:25000});
      expect(fs.readFileSync(path.join(a.workspace,'notes-unrelated.txt'),'utf8')).toBe('mixed dirty note');
      return;
    }
    await expect(ov.getByRole('button',{name:'确认验收完成'})).toBeVisible({timeout:25000});
    await expect(ov.getByText('查看逐仓库提交及测试证据',{exact:true})).toBeVisible();
    await ov.getByText('查看逐仓库提交及测试证据',{exact:true}).click();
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


for (const environmentOnly of [false,true]) test('自动多仓：'+(environmentOnly?'环境验收补充证据同版本再审':'项目识别、界面启动、已提交和未提交变更自动返工验收'),async({page,request})=>{
  test.setTimeout(90000);
  const parent=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cabinet-e2e-auto-multi-')));
  const settings=await (await request.get('/api/settings')).json();
  const make=name=>{
    const cwd=path.join(parent,name);fs.mkdirSync(cwd);
    execFileSync('git',['-C',cwd,'init','-q','-b','feat/test']);
    fs.writeFileSync(path.join(cwd,'source.txt'),'original');
    fs.writeFileSync(path.join(cwd,'package.json'),JSON.stringify({scripts:{test:'node check.mjs'}}));
    fs.writeFileSync(path.join(cwd,'check.mjs'),"import fs from 'node:fs';if(fs.readFileSync('source.txt','utf8')!=='updated') process.exit(1);");
    execFileSync('git',['-C',cwd,'add','-A']);
    execFileSync('git',['-C',cwd,'-c','user.name=Test','-c','user.email=e2e@example.invalid','commit','-qm','base']);
    return {cwd,head:execFileSync('git',['-C',cwd,'rev-parse','HEAD'],{encoding:'utf8'}).trim()};
  };
  try{
    const a=make('backend'),b=make('web');
    await request.post('/api/settings',{data:{role_defaults:{dev:{agent:'opencode'},impl_review:{agent:'codex'}},auto_rework_rounds:1}});
    const project=await (await request.post('/api/projects',{data:{name:path.basename(parent),dirs:[{path:parent,primary:true}],default_agent:'opencode'}})).json();
    await page.goto('/#board');await page.click('#settingsBtn');await page.getByRole('tab',{name:'项目管理'}).click();
    await page.locator('#projList .proj-row[data-pid="'+project.id+'"]').click();
    await page.getByRole('button',{name:'识别仓库并建议测试命令'}).click();
    await expect(page.locator('#p-discover-result')).toContainText('发现 2 个仓库');
    await expect(page.locator('#p-test-targets')).toHaveValue(a.cwd+' | npm test\n'+b.cwd+' | npm test');
    await page.locator('#projForm button[type="submit"]').click();
    await expect(page.locator('#projDlg')).toBeHidden();
    await page.reload();
    await expect(page.locator('#cfg')).toBeHidden();
    const title=environmentOnly?'真实环境界面验收':'自动双仓界面验收';
    const requirement='## 验收标准\n- '+title;
    const task=await (await request.post('/api/tasks',{data:{classify:false,project_id:project.id,title,text:requirement}})).json();
    const base='/api/tasks/'+task.id;
    await request.patch(base,{data:{autopilot:true,dev_ready:true}});
    await request.post(base+'/context',{data:{body:requirement,expectedVersion:0}});
    await page.goto('/#board');await page.locator('#navProjects').getByText(project.name,{exact:true}).click();
    await page.locator('.card[data-id="'+task.id+'"]').click();
    const ov=page.locator('#drOverview');
    const dev=ov.getByRole('button',{name:'直接开发',exact:true});
    await expect(dev).toBeVisible();
    const dispatch=page.waitForResponse(r=>r.url().endsWith(base+'/dispatch')&&r.request().method()==='POST',{timeout:10000});
    await dev.click();
    const dispatched=await dispatch; expect(dispatched.status(),await dispatched.text()).toBe(202);
    if(environmentOnly){
      await expect(ov.getByRole('heading',{name:'待调整测试配置'})).toBeVisible({timeout:40000});
      await expect(ov.getByRole('button',{name:'将选中项退回原开发会话'})).toHaveCount(0);
      const rerun=ov.getByRole('button',{name:'原版本重跑测试并审阅'});
      await expect(rerun).toBeVisible();
      await expect(rerun).toBeDisabled();
      await expect(ov).toContainText('测试命令与上次审阅相同');
      const original=(await (await request.get(base+'/delivery')).json()).delivery;
      await ov.getByRole('button',{name:'修改项目测试配置'}).click();
      const command=page.getByRole('textbox',{name:'backend 测试命令'});
      await expect(command).toHaveValue('npm test');
      await command.fill('npm test --silent');
      await page.locator('#projForm button[type="submit"]').click();
      await expect(rerun).toBeEnabled();
      await rerun.click();
      await expect(ov.getByRole('heading',{name:'代码已过，待环境验证'})).toBeVisible({timeout:40000});
      await expect(ov.getByRole('button',{name:'将选中项退回原开发会话'})).toHaveCount(0);
      await expect(ov.getByRole('button',{name:'确认验收完成'})).toHaveCount(0);
      const before=(await (await request.get(base+'/delivery')).json()).delivery;
      expect(before.diff_id).toBe(original.diff_id);
      await ov.locator('#drEnvironmentEvidence').fill('浏览器隔离模拟验收：测试环境、当前版本与测试报告均一致，所有测试断言正常。模拟记录 fixture。');
      await ov.getByRole('button',{name:'提交实测证据并继续审阅'}).click();
      await expect.poll(async()=> (await (await request.get(base+'/delivery')).json()).delivery?.state,{timeout:45000}).toBe('ready');
      expect((await (await request.get(base+'/delivery')).json()).delivery.diff_id).toBe(before.diff_id);
    }
    await expect.poll(async()=> (await (await request.get(base+'/delivery')).json()).delivery?.state,{timeout:60000}).toBe('ready');
    await expect(ov.getByRole('button',{name:'确认验收完成'})).toBeVisible();
    await expect(ov.locator('#drRecoveryRepos')).toHaveCount(0);
    const sheet=(await (await request.get(base+'/delivery')).json()).delivery;
    expect(sheet.recovered.repos.length).toBe(2);expect(sheet.recovered.testsOk).toBeTruthy();expect(sheet.recovered.reviewOk).toBeTruthy();
    expect(sheet.recovered.repos[1].snapshot_artifact).toBeTruthy();
    expect(execFileSync('git',['-C',b.cwd,'rev-parse','HEAD'],{encoding:'utf8'}).trim()).toBe(b.head);
    expect(fs.existsSync(path.join(a.cwd,'fix.txt'))).toBe(!environmentOnly);
    await expect(ov.getByRole('checkbox',{name:title})).toBeVisible();
    await ov.getByRole('checkbox',{name:title}).click();
    await ov.getByRole('button',{name:'确认验收完成'}).click();
    await expect(ov).toContainText('交付已签字');
  }finally{
    await request.post('/api/settings',{data:{role_defaults:settings.role_defaults,auto_rework_rounds:settings.auto_rework_rounds}});
    fs.rmSync(parent,{recursive:true,force:true});
  }
});
