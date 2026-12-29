// test-worktree-status.mjs —— 工作区 Git 状态采集与交付展示的失败 / 未跟踪处理
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { gitWorktreeStatus } from './workspace-version.mjs';
import { createSuite, initGitRepo, mkTmp, rmDir, writeFiles } from './test-helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const root = mkTmp('ti-wtstatus-');
const { ok, done } = createSuite();

const uiSource = fs.readFileSync(path.join(HERE, 'ui', 'scripts', '06-drawer-flow-decisions.js'), 'utf8');
const sandbox = {
  console,
  esc: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  mdToHtml: s => '<p>' + s + '</p>',
  store: { projects: [] }, drEvidence: { artifacts: [] }, drSessions: { sessions: [] }, drDecisions: [], drReviews: { cases: [] }
};
vm.runInNewContext(uiSource, sandbox, { filename: '06-drawer-flow-decisions.js' });
const { drGitClosureHint, drFlowDelivery } = sandbox;

try {
  const { dir: repo, git } = initGitRepo(path.join(root, 'repo'), { 'base.txt': 'base\n' }, 'base');

  const clean = gitWorktreeStatus(repo);
  ok('干净仓库不标记失败且计数为 0', !!clean && !clean.failed && clean.dirtyCount === 0
    && !clean.modified.length && !clean.untracked.length, JSON.stringify(clean));
  ok('干净仓库带分支名', typeof clean.branch === 'string' && clean.branch.length > 0, String(clean?.branch));
  ok('返回字段与原接口兼容', ['branch', 'modified', 'untracked', 'dirtyCount'].every(k => k in clean));

  writeFiles(repo, { 'base.txt': 'changed\n', 'newdir/b.txt': 'b\n', '新文件.txt': 'c\n' });
  const dirty = gitWorktreeStatus(repo);
  ok('已修改文件如实返回', dirty.modified.includes('base.txt'), JSON.stringify(dirty.modified));
  ok('未跟踪目录逐文件列出', dirty.untracked.includes('newdir/b.txt'), JSON.stringify(dirty.untracked));
  ok('非 ASCII 未跟踪文件名可读', dirty.untracked.includes('新文件.txt'), JSON.stringify(dirty.untracked));
  ok('dirtyCount 为已修改+未跟踪总数', dirty.dirtyCount === 3, String(dirty.dirtyCount));
  ok('正常采集不标记失败', !dirty.failed);

  const indexPath = git('rev-parse', '--path-format=absolute', '--git-path', 'index');
  fs.writeFileSync(indexPath, 'corrupted');
  const broken = gitWorktreeStatus(repo);
  ok('git 失败显式标记 failed', broken?.failed === true, JSON.stringify(broken));
  ok('失败原因随结果返回', typeof broken?.error === 'string' && broken.error.trim().length > 0);
  ok('失败时列表为空但不计入干净口径', Array.isArray(broken?.modified) && broken?.dirtyCount === 0);
  fs.rmSync(indexPath);
  git('reset', '-q');
  ok('索引恢复后重新可采集', !gitWorktreeStatus(repo).failed);

  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain);
  for (const [label, target] of [['非 git 目录返回 null', plain], ['缺失目录返回 null', path.join(root, 'nope')], ['空路径返回 null', '']]) {
    ok(label, gitWorktreeStatus(target) === null);
  }

  ok('无 git 状态不显示提示', drGitClosureHint(null) === '' && drGitClosureHint({}) === '');
  const failedHint = drGitClosureHint({ git_status: { branch: '', modified: [], untracked: [], dirtyCount: 0, failed: true, error: 'index file corrupt' } });
  ok('失败提示原因并要求人工核对', /Git 状态获取失败/.test(failedHint) && /index file corrupt/.test(failedHint) && /git status/.test(failedHint));
  ok('失败不展示成干净、不编造分支', !/工作区干净|detached HEAD/.test(failedHint));
  const dirtyHint = drGitClosureHint({ git_status: { branch: 'dev', modified: ['a.js', 'b.js'], untracked: ['c.txt'], dirtyCount: 3 } });
  ok('脏工作区给出计数与未跟踪样例', /2 个已修改、1 个未跟踪/.test(dirtyHint) && /c\.txt/.test(dirtyHint));
  ok('脏工作区不提示干净', !/工作区干净/.test(dirtyHint));
  const cleanHint = drGitClosureHint({ git_status: { branch: 'dev', modified: [], untracked: [], dirtyCount: 0 } });
  ok('真干净才提示干净', /工作区干净/.test(cleanHint) && /dev/.test(cleanHint));

  const render = (delivery) => drFlowDelivery({ status: 'doing', runtime_state: 'active', delivery });
  const mixedHtml = render({
    state: 'ready', acceptance: [], files: [{ file: 'src/a.js', additions: 2, deletions: 1 }],
    git_status: { branch: 'dev', modified: ['src/a.js', 'other.txt'], untracked: ['tmp.log'], dirtyCount: 3 }
  });
  const extraRow = mixedHtml.match(/工作区另有[\s\S]*?<\/ul>/)?.[0] || '';
  ok('额外变更单独成段并列出', /未列入本轮差异/.test(extraRow) && /other\.txt/.test(extraRow) && /tmp\.log/.test(extraRow));
  ok('本轮文件不进额外变更清单', !/src\/a\.js/.test(extraRow));
  ok('旧「工作区累计变更」口径不再出现', !mixedHtml.includes('工作区累计变更'));
  ok('折叠标题区分本轮与额外变更', /本轮 1 个文件/.test(mixedHtml) && /另有 2 个未归属本轮的变更/.test(mixedHtml));

  const ownedHtml = render({
    state: 'ready', acceptance: [], files: [{ file: 'src/a.js', additions: 1, deletions: 0 }],
    git_status: { branch: 'dev', modified: ['src/a.js'], untracked: [], dirtyCount: 1 }
  });
  ok('全部归属时不出现额外变更段', !/工作区另有|未归属/.test(ownedHtml));

  const failedHtml = render({
    state: 'ready', acceptance: [], files: [],
    git_status: { branch: '', modified: [], untracked: [], dirtyCount: 0, failed: true, error: 'boom' }
  });
  ok('失败时折叠内提示获取失败与原因', /Git 状态获取失败/.test(failedHtml) && /boom/.test(failedHtml));
  ok('失败任何位置都不提示干净', !/工作区干净/.test(failedHtml));
  ok('失败时保留折叠并提示人工核对', /请自行运行 git status/.test(failedHtml) && /请人工核对/.test(failedHtml));

  done();
} finally {
  rmDir(root);
}
