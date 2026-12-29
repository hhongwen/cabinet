import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {
  addSession, addTask, apiGet, apiPatch, apiPost, btn, cardOf, clickBtn, createProject,
  expectHiddenButtons, expectTexts, getTask, initGitRepo, makeTempDir, openCard,
  openSettingsTab, saveContext, waitPost, withSettings
} from './helpers.mjs';

const CHECK_SCRIPT = "import fs from 'node:fs'; if(fs.readFileSync('source.txt','utf8')!=='updated') process.exit(1); console.log('pass');";
const pollDeliveryState = (request, base, state, timeout) =>
  expect.poll(async () => (await apiGet(request, `${base}/delivery`)).delivery?.state, timeout ? { timeout } : undefined).toBe(state);

for (const rejected of [false, true]) {
  test(`非 Git 父目录补录：${rejected ? '审阅退回原开发会话' : '核对、测试、审阅与签字'}`, async ({ page, request }) => {
    const tmp = makeTempDir('cabinet-recovered-e2e-');
    const make = (name) => {
      const repo = initGitRepo(path.join(tmp.dir, name), { 'source.txt': 'original', 'check.mjs': CHECK_SCRIPT }, 'feat/test', 'base');
      const base = repo.head;
      fs.writeFileSync(path.join(repo.dir, 'source.txt'), 'updated');
      return { workspace: repo.dir, base, head: repo.commit('work'), git: repo.git };
    };
    try {
      await withSettings(request, { role_defaults: { dev: { agent: 'opencode' }, impl_review: { agent: 'codex' } } }, async () => {
        const a = make('backend'), b = make('web');
        fs.writeFileSync(path.join(a.workspace, 'notes-unrelated.txt'), 'not in delivery');
        const project = await createProject(request, path.basename(tmp.dir), {
          dirs: [{ path: tmp.dir, primary: true }],
          test_targets: [a, b].map((r) => ({ workspace: r.workspace, command: 'node check.mjs' }))
        });
        const requirement = '## 验收标准\n- 两仓库实现核对' + (rejected ? ' 补录返工测试' : '');
        const task = await addTask(request, { project_id: project.id, title: '补录两个仓库', text: requirement });
        const base = `/api/tasks/${task.id}`;
        await apiPatch(request, base, { status: 'doing', autopilot: true });
        await saveContext(request, task.id, requirement);
        const session = await addSession(request, task.id, { role: 'dev', agent: 'opencode', working_directory: tmp.dir });
        await apiPost(request, `/api/sessions/${session.id}/turns`, { text: '已完成已有 Git 提交' }, 202);
        await pollDeliveryState(request, base, 'blocked');

        const ov = await openCard(page, task.id, { project: project.name });
        await expect(ov.getByRole('heading', { name: '补录已有 Git 提交 → 核对 → 继续验收' })).toBeVisible();
        await ov.locator('#drRecoveryRepos').fill([a, b].map((r) => `${r.workspace} | ${r.base} | ${r.head}`).join('\n'));
        await clickBtn(ov, '核对提交范围');
        await expect(ov.locator('#drRecoveryPreview')).toContainText('notes-unrelated.txt');
        await clickBtn(ov, '确认全部涉及仓库已列出且属于本任务，补录提交');
        await expect(btn(ov, '逐仓库隔离测试并审阅')).toBeVisible();
        await clickBtn(ov, '逐仓库隔离测试并审阅');

        if (rejected) {
          await expect(ov.getByRole('heading', { name: '按审阅意见退回原开发会话' })).toBeVisible({ timeout: 25000 });
          await expectHiddenButtons(ov, ['逐仓库隔离测试并审阅', '确认验收完成']);
          await expect(ov.getByRole('checkbox', { name: /修复测试边界/ })).toBeChecked();
          const before = (await apiGet(request, `${base}/delivery`)).delivery;
          await apiPatch(request, `/api/projects/${project.id}`, {
            test_targets: [a, b].map((r) => ({ workspace: r.workspace, command: 'node check.mjs updated' }))
          });
          await page.reload();
          if (!await ov.isVisible()) await cardOf(page, task.id).click();
          await clickBtn(ov, '原版本重跑测试并审阅');
          await expect(ov).toContainText('连续两轮出现同类问题', { timeout: 25000 });
          expect((await apiGet(request, `${base}/delivery`)).delivery.diff_id).toBe(before.diff_id);
          await ov.locator('#drReworkNote').fill('补充修复说明');
          expect((await waitPost(page, `${base}/rework`, () => clickBtn(ov, '将选中项退回原开发会话'))).status()).toBe(202);
          const inspectBtn = btn(ov, '查看系统识别的提交范围');
          await expect(inspectBtn).toBeVisible({ timeout: 25000 });
          await expect(ov.locator('#drRecoveryRepos')).toHaveValue(`${a.workspace} | ${a.base} | ${a.git('rev-parse', 'HEAD')}\n${b.workspace} | ${b.base} | ${b.head}`);
          await expect(ov.locator('#drRecoveryRepos')).not.toBeVisible();
          await inspectBtn.click();
          const preview = ov.locator('#drRecoveryPreview');
          for (const t of ['待验收范围：2 个仓库，3 个已提交文件', /1 个本地未提交文件不纳入/, /不会推送、部署或直接结案/]) {
            await expect(preview.getByText(t, typeof t === 'string' ? { exact: true } : undefined)).toBeVisible();
          }
          await expect(preview.getByText(a.workspace, { exact: true })).not.toBeVisible();
          await expect(preview.getByText(/node check\.mjs/).first()).not.toBeVisible();
          const techToggle = preview.getByText('技术详情：路径、提交、文件和测试命令', { exact: true });
          await techToggle.click();
          await expect(preview.getByText(a.workspace, { exact: true })).toBeVisible();
          await expect(preview).toContainText('notes-unrelated.txt');
          await techToggle.click();
          await clickBtn(ov, '确认已提交范围并继续验收');
          await expect(btn(ov, '确认验收完成')).toBeVisible({ timeout: 25000 });
          expect(fs.readFileSync(path.join(a.workspace, 'notes-unrelated.txt'), 'utf8')).toBe('mixed dirty note');
          return;
        }
        await expect(btn(ov, '确认验收完成')).toBeVisible({ timeout: 25000 });
        await ov.getByText('查看逐仓库提交及测试证据', { exact: true }).click();
        await expectTexts(ov, [a.head, b.head, '全部仓库隔离测试通过']);
        await ov.getByRole('checkbox', { name: /两仓库实现核对/ }).click();
        await clickBtn(ov, '确认验收完成');
        await expect(ov).toContainText('交付已签字');
        expect((await getTask(request, task.id)).task.status).toBe('done');
        expect(fs.readFileSync(path.join(a.workspace, 'notes-unrelated.txt'), 'utf8')).toBe('not in delivery');
      });
    } finally {
      tmp.cleanup();
    }
  });
}

for (const environmentOnly of [false, true]) {
  test(`自动多仓：${environmentOnly ? '环境验收补充证据同版本再审' : '项目识别、界面启动、已提交和未提交变更自动返工验收'}`, async ({ page, request }) => {
    test.setTimeout(90000);
    const tmp = makeTempDir('cabinet-e2e-auto-multi-');
    const make = (name) => initGitRepo(path.join(tmp.dir, name), {
      'source.txt': 'original', 'package.json': JSON.stringify({ scripts: { test: 'node check.mjs' } }), 'check.mjs': CHECK_SCRIPT
    }, 'feat/test', 'base');
    try {
      await withSettings(request, {
        role_defaults: { dev: { agent: 'opencode' }, impl_review: { agent: 'codex' } }, auto_rework_rounds: 1
      }, async () => {
        const a = make('backend'), b = make('web');
        const project = await createProject(request, path.basename(tmp.dir), {
          dirs: [{ path: tmp.dir, primary: true }], default_agent: 'opencode'
        });
        await openSettingsTab(page, '项目管理', '/#board');
        await page.locator(`#projList .proj-row[data-pid="${project.id}"]`).click();
        await clickBtn(page, '识别仓库并建议测试命令');
        await expect(page.locator('#p-discover-result')).toContainText('发现 2 个仓库');
        await expect(page.locator('#p-test-targets')).toHaveValue(`${a.dir} | npm test\n${b.dir} | npm test`);
        await page.locator('#projForm button[type="submit"]').click();
        await expect(page.locator('#projDlg')).toBeHidden();
        await page.reload();
        await expect(page.locator('#cfg')).toBeHidden();

        const titleText = environmentOnly ? '真实环境界面验收' : '自动双仓界面验收';
        const requirement = '## 验收标准\n- ' + titleText;
        const task = await addTask(request, { project_id: project.id, title: titleText, text: requirement });
        const base = `/api/tasks/${task.id}`;
        await apiPatch(request, base, { autopilot: true, dev_ready: true });
        await saveContext(request, task.id, requirement);
        const ov = await openCard(page, task.id, { project: project.name });
        const dev = btn(ov, '直接开发', true);
        await expect(dev).toBeVisible();
        const dispatched = await waitPost(page, `${base}/dispatch`, () => dev.click(), 10000);
        expect(dispatched.status(), await dispatched.text()).toBe(202);

        if (environmentOnly) {
          await expect(ov.getByRole('heading', { name: '待调整测试配置' })).toBeVisible({ timeout: 40000 });
          await expectHiddenButtons(ov, ['将选中项退回原开发会话']);
          const rerun = btn(ov, '原版本重跑测试并审阅');
          await expect(rerun).toBeVisible();
          await expect(rerun).toBeDisabled();
          await expect(ov).toContainText('测试命令与上次审阅相同');
          const original = (await apiGet(request, `${base}/delivery`)).delivery;
          await clickBtn(ov, '修改项目测试配置');
          const command = page.getByRole('textbox', { name: 'backend 测试命令' });
          await expect(command).toHaveValue('npm test');
          await command.fill('npm test --silent');
          await page.locator('#projForm button[type="submit"]').click();
          await expect(rerun).toBeEnabled();
          await rerun.click();
          await expect(ov.getByRole('heading', { name: '代码已过，待环境验证' })).toBeVisible({ timeout: 40000 });
          await expectHiddenButtons(ov, ['将选中项退回原开发会话', '确认验收完成']);
          const before = (await apiGet(request, `${base}/delivery`)).delivery;
          expect(before.diff_id).toBe(original.diff_id);
          await clickBtn(ov, '已知悉待环境项，冻结代码并进入实测');
          await expect(ov.getByRole('heading', { name: '代码已冻结，待真实环境实测' })).toBeVisible({ timeout: 15000 });
          await expectHiddenButtons(ov, ['已知悉待环境项，冻结代码并进入实测', '确认验收完成']);
          expect((await getTask(request, task.id)).task.status).not.toBe('done');
          await ov.locator('#drEnvironmentEvidence').fill('浏览器隔离模拟验收：测试环境、当前版本与测试报告均一致，所有测试断言正常。模拟记录 fixture。');
          await clickBtn(ov, '提交实测证据并继续审阅');
          await pollDeliveryState(request, base, 'ready', 45000);
          expect((await apiGet(request, `${base}/delivery`)).delivery.diff_id).toBe(before.diff_id);
        }
        await pollDeliveryState(request, base, 'ready', 60000);
        await expect(btn(ov, '确认验收完成')).toBeVisible();
        await expect(ov.locator('#drRecoveryRepos')).toHaveCount(0);
        const sheet = (await apiGet(request, `${base}/delivery`)).delivery;
        expect(sheet.recovered.repos).toHaveLength(2);
        expect(sheet.recovered.testsOk).toBeTruthy();
        expect(sheet.recovered.reviewOk).toBeTruthy();
        expect(sheet.recovered.repos[1].snapshot_artifact).toBeTruthy();
        expect(b.git('rev-parse', 'HEAD')).toBe(b.head);
        expect(fs.existsSync(path.join(a.dir, 'fix.txt'))).toBe(!environmentOnly);
        await ov.getByRole('checkbox', { name: titleText }).click();
        await clickBtn(ov, '确认验收完成');
        await expect(ov).toContainText('交付已签字');
      });
    } finally {
      tmp.cleanup();
    }
  });
}
