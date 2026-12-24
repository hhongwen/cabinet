// Explicit recovery for already-committed changes. The original repositories
// are read-only: inspect Git objects, then test/review detached private copies.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { gitWorkspaceRoot, openWorkspaceSnapshots } from './workspace-version.mjs';
import { resolveProjectTest } from './project-test-config.mjs';
import { redactSecrets } from './redact.mjs';

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const maxPatch = 2 * 1024 * 1024;
const env = () => {
  const result = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  for (const key of Object.keys(result)) if (key.startsWith('GIT_')
    && !['GIT_OPTIONAL_LOCKS','GIT_CONFIG_NOSYSTEM','GIT_CONFIG_GLOBAL','GIT_TERMINAL_PROMPT'].includes(key)) delete result[key];
  return result;
};
function git(cwd, args, maxBuffer = maxPatch, extraEnv = {}) {
  return execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
    '-c', 'core.fsmonitor=false', ...args], { env: {...env(),...extraEnv}, encoding:'utf8', timeout:30000, maxBuffer,
    stdio:['ignore','pipe','pipe'], windowsHide:true });
}
const paths = value => value.split('\0').filter(Boolean);
function within(parent, child) {
  const rel = path.relative(parent, child);
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}
function rootFor(project, input) {
  const raw = String(input || '').trim();
  if (!path.isAbsolute(raw) || fs.lstatSync(raw).isSymbolicLink()) throw new Error('必须指定实际 Git 根目录的绝对路径');
  const root = fs.realpathSync(raw);
  if (gitWorkspaceRoot(root) !== root) throw new Error('请选择 Git 根目录');
  if (!(project?.dirs || []).some(d => {
    try { return within(fs.realpathSync(d.path), root); } catch { return false; }
  })) throw new Error('提交仓库不在该项目已配置的源目录内');
  return root;
}
function commit(root, input) {
  const raw = String(input || '').trim();
  if (!/^[0-9a-fA-F]{7,64}$/.test(raw)) throw new Error('请明确填写 Git 提交哈希，不能使用分支或表达式');
  return git(root, ['rev-parse','--verify',raw + '^{commit}']).trim();
}
export function changedPaths(root, base, head) {
  return paths(git(root, ['diff','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z',base,head]));
}
export function dirtyPaths(root) {
  return [...new Set([
    ...paths(git(root,['diff','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z','HEAD'])),
    ...paths(git(root,['ls-files','--others','--exclude-standard','-z']))
  ])].sort();
}
function overlap(a,b) { return a === b || a.startsWith(b + '/') || b.startsWith(a + '/'); }

function inspectOne(project, input, index) {
  const workspace = rootFor(project,input.workspace);
  const head = commit(workspace,input.head);
  const base = commit(workspace,input.base);
  if (git(workspace,['rev-parse','HEAD']).trim() !== head) throw new Error('当前 HEAD 与所选提交不一致：' + workspace);
  if (head === base) throw new Error('起止提交不能相同');
  try { git(workspace,['merge-base','--is-ancestor',base,head]); }
  catch { throw new Error('起始提交必须是结束提交的祖先'); }
  const files = changedPaths(workspace,base,head);
  if (!files.length) throw new Error('提交范围没有实际修改');
  const dirty = dirtyPaths(workspace);
  if (dirty.some(d => files.some(f => overlap(d,f)))) {
    throw new Error('原仓库有与补录提交重叠的未提交改动，请先核对：' + workspace);
  }
  const name = 'repo-' + (index + 1);
  const patch = git(workspace,['diff','--no-ext-diff','--no-textconv','--no-renames','--binary','--full-index',
    '--src-prefix=a/' + name + '/', '--dst-prefix=b/' + name + '/',base,head]);
  const tree = git(workspace,['rev-parse',head + '^{tree}']).trim();
  // Do not silently omit submodules from the immutable snapshot.
  if (git(workspace,['ls-tree','-r',head]).split('\n').some(line=>/^(160000|120000) /.test(line))) {
    throw new Error('提交包含子模块或符号链接，暂不支持隔离恢复验收：' + workspace);
  }
  let testCommand = '', testError = '';
  try { testCommand = resolveProjectTest(project,workspace)?.command || ''; }
  catch (err) { testError = err.message; }
  if (!testCommand && !testError) testError = '该仓库未配置测试命令';
  return { repo: {name,workspace,base,head,tree,files,patch_sha256:digest(patch),
    unrelated_dirty:dirty,test_command:testCommand,test_error:testError}, patch };
}

// A failed attribution round still has recorded before/after Git versions.
// Propose only committed changes for human review; never certify missing
// write evidence or silently absorb mixed/uncommitted files.
export function committedRecoveryCandidates(core, diff, previous) {
  if(!diff?.meta?.recovery_issues?.length) return null;
  try{
    const bytes=fs.readFileSync(core.artifactPath(diff.id));
    if(digest(bytes)!==diff.sha256)return [];
    const rounds=JSON.parse(bytes.toString('utf8'));
    if(!Array.isArray(rounds)||!rounds.length)return [];
    if(previous&&(previous.meta.context_version!==diff.meta.context_version||
      previous.meta.requirement_hash!==diff.meta.requirement_hash))return [];
    const prior=previous?.meta.recovered_commits||[];
    const rows=prior.map(r=>{
      if(r.snapshot_artifact)throw Error('此前包含未提交快照');
      return {workspace:r.workspace,base:r.base,head:r.head};
    });
    for(const r of rounds){
      if(typeof r.workspace!=='string'||!r.before||!r.after||
        !/^[0-9a-f]{40,64}$/i.test(r.before)||! /^[0-9a-f]{40,64}$/i.test(r.after))return [];
      const old=rows.find(x=>x.workspace===r.workspace);
      if(old){
        if(old.head!==r.before)return [];
        old.head=r.after;
      }else{
        // A new dirty-only repository cannot be represented by commit recovery.
        if(r.before===r.after)return [];
        rows.push({workspace:r.workspace,base:r.before,head:r.after});
      }
    }
    if(!rows.length||rows.length>10||rows.some(r=>r.base===r.head))return [];
    return rows;
  }catch{return [];}
}

export function inspectCommitRecovery(project, entries) {
  if (!project || project.archived_at || !Array.isArray(entries) || entries.length < 1 || entries.length > 10) {
    throw new Error('请选择 1–10 个已登记项目下的 Git 仓库');
  }
  const result = entries.map((entry,index)=>inspectOne(project,entry,index));
  const repos = result.map(r=>r.repo);
  if (new Set(repos.map(r=>r.workspace)).size !== repos.length) throw new Error('每个 Git 仓库只能选择一个提交范围');
  const patch = result.map(r=>r.patch).join('\n');
  if (Buffer.byteLength(patch) > maxPatch) throw new Error('提交范围 Diff 过大，请拆分任务后恢复');
  return {repos, patch, manifest_sha256:digest(JSON.stringify(repos)), patch_sha256:digest(patch)};
}

export function ensureRecoveryExtension(previous, repos) {
  for (const old of previous || []) {
    const next = repos.find(r=>r.workspace === old.workspace);
    if (!next) throw new Error('更新补录提交时必须保留此前所有仓库');
    if(old.snapshot_artifact && !next.snapshot_artifact && !next.captured_source)
      throw new Error('之前包含未提交的交付快照，请通过原开发回合自动延续，不可直接覆盖');
    try {
      git(next.workspace,['merge-base','--is-ancestor',next.base,old.base]);
      git(next.workspace,['merge-base','--is-ancestor',old.source_version?.head||old.head,next.source_version?.head||next.head]);
    } catch { throw new Error('续办必须覆盖此前已确认提交范围，不能遗漏或改写历史：' + next.workspace); }
  }
}

export function currentRecovery(core, task, project, diff) {
  if (!diff?.meta?.recovered_commits) throw new Error('不是补录提交证据');
  if (task.project_id ? task.project_id !== project?.id : task.project !== project?.name) throw new Error('任务所属项目已变化');
  if (project?.id !== diff.meta.project_id) throw new Error('任务所属项目已变化');
  const manifest=diff.meta.recovered_commits;
  const synthetic=manifest.some(r=>r.snapshot_artifact);
  const current = synthetic ? {
    repos:manifest.map((r,i)=>r.snapshot_artifact ? validateCapturedRepo(core,task,project,r) : inspectOne(project,r,i).repo),
    patch_sha256:diff.meta.patch_sha256
  } : inspectCommitRecovery(project,manifest);
  // Unrelated dirty details and current test commands are displayed live; commit
  // evidence is bound solely to selected immutable objects and exact patch.
  const identity = r=>({name:r.name,workspace:r.workspace,base:r.base,head:r.head,tree:r.tree,files:r.files,patch_sha256:r.patch_sha256,source_version:r.source_version,snapshot_artifact:r.snapshot_artifact});
  if (JSON.stringify(current.repos.map(identity)) !== JSON.stringify(diff.meta.recovered_commits.map(identity))
    || current.patch_sha256 !== diff.meta.patch_sha256
    || digest(fs.readFileSync(core.artifactPath(diff.id))) !== diff.sha256) throw new Error('补录提交证据已变化');
  return current;
}

export function writeRecoveryArtifact(core,task,turn,project,selection,requirementHash,contextVersion,autoCapture = null) {
  const relative = 'artifacts/' + turn.id + '-recovered-' + crypto.randomUUID() + '.diff';
  fs.mkdirSync(path.join(core.dataDir,'artifacts'),{recursive:true});
  // Match the artifact hash to the displayed redacted patch, while retaining
  // each original commit patch hash in metadata for deterministic re-check.
  fs.writeFileSync(path.join(core.dataDir,relative),redactSecrets(selection.patch));
  return core.addArtifact({taskId:task.id,sourceKind:'turn',sourceId:turn.id,kind:'diff',
    path:relative,mediaType:'text/x-diff',checkState:'checked',
    checkNote:autoCapture ? '自动采集：回合前后提交及写入事件匹配；Git 对象核验通过' : '人工确认提交范围；Git 对象核验通过，测试与审阅仍待执行',
    meta:{recovered_commits:selection.repos,manifest_sha256:selection.manifest_sha256,patch_sha256:selection.patch_sha256,
      project_id:project.id,requirement_hash:requirementHash,context_version:contextVersion,
      worktree_changed:true,unattributed_paths:[], ...(autoCapture ? {auto_capture:autoCapture} : {})}});
}

function checkoutRepo(workspace,head,destination) {
  fs.mkdirSync(destination);
  git(destination,['init','-q']);
  git(destination,['-c','protocol.file.allow=always','fetch','--depth=1','--no-tags','--no-recurse-submodules','--',workspace,head],8*1024*1024);
  git(destination,['checkout','--detach',head]);
}
function materializePatch(destination,sourceHead,patch) {
  git(destination,['apply','--index','--binary',patch]);
  const tree=git(destination,['write-tree']).trim();
  const head=git(destination,['-c','user.name=Cabinet','-c','user.email=snapshot@cabinet.invalid',
    'commit-tree',tree,'-p',sourceHead,'-m','Cabinet immutable delivery snapshot'],maxPatch,
    {GIT_AUTHOR_DATE:'2000-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2000-01-01T00:00:00Z'}).trim();
  git(destination,['checkout','--detach',head]);
  return {tree,head};
}
function validateSnapshotArtifact(core,taskId,repo) {
  const artifact=core?.getArtifact(repo.snapshot_artifact);
  if(!artifact||artifact.task_id!==taskId||artifact.kind!=='delivery_snapshot'
    ||artifact.sha256!==repo.snapshot_sha256)throw Error('未提交交付快照证据不存在或已变化');
  const file=core.artifactPath(artifact.id);
  if(digest(fs.readFileSync(file))!==artifact.sha256)throw Error('交付快照内容已变化');
  return file;
}
function validateCapturedRepo(core,task,project,repo) {
  const workspace=rootFor(project,repo.workspace);
  const snapshots=openWorkspaceSnapshots(workspace);
  try{
    const source=snapshots.capture();
    if(JSON.stringify(source)!==JSON.stringify(repo.source_version))throw Error('未提交交付的原工作区版本已变化：'+workspace);
  }finally{snapshots.close();}
  validateSnapshotArtifact(core,task.id,repo);
  let testCommand='',testError='';
  try{testCommand=resolveProjectTest(project,workspace)?.command||'';}catch(e){testError=e.message;}
  if(!testCommand&&!testError)testError='该仓库未配置测试命令';
  return {...repo,test_command:testCommand,test_error:testError};
}
export function captureUncommittedRepo(core,task,turn,project,entry,index,version,owned,patch) {
  const workspace=rootFor(project,entry.workspace);
  if(patch.length>maxPatch)throw Error('未提交交付补丁过大');
  if(git(workspace,['rev-parse','HEAD']).trim()!==version.head)throw Error('采集期间 Git 版本已变化');
  const before=git(workspace,['rev-parse','--verify',entry.base+'^{commit}']).trim();
  git(workspace,['merge-base','--is-ancestor',before,version.head]);
  const name='repo-'+(index+1);
  const tmp=makeRecoveryDirectory();
  const raw=path.join(tmp,'snapshot.patch');
  fs.writeFileSync(raw,patch,{mode:0o600});
  try {
    const dest=path.join(tmp,name);
    checkoutRepo(workspace,version.head,dest);
    git(dest,['-c','protocol.file.allow=always','fetch','--depth=1','--no-tags','--no-recurse-submodules','--',workspace,before],8*1024*1024);
    const {head,tree}=materializePatch(dest,version.head,raw);
    if(git(dest,['ls-tree','-r',head]).split('\n').some(line=>/^(160000|120000) /.test(line)))throw Error('不支持包含符号链接或子模块的隔离快照');
    const files=changedPaths(dest,before,head);
    if(!files.length || files.some(f=>!owned.includes(f)))throw Error('自动快照包含未确认归属的路径');
    const full=git(dest,['diff','--no-ext-diff','--no-textconv','--no-renames','--binary','--full-index',
      '--src-prefix=a/'+name+'/','--dst-prefix=b/'+name+'/',before,head]);
    const relative='artifacts/'+turn.id+'-'+crypto.randomUUID()+'.snapshot.patch';
    fs.mkdirSync(path.join(core.dataDir,'artifacts'),{recursive:true});
    fs.writeFileSync(path.join(core.dataDir,relative),patch,{mode:0o600});
    const artifact=core.addArtifact({taskId:task.id,sourceKind:'turn',sourceId:turn.id,kind:'delivery_snapshot',
      path:relative,mediaType:'application/octet-stream',checkState:'checked',checkNote:'隔离交付快照，原仓库未提交'});
    const repo={name,workspace,base:before,head,tree,files,patch_sha256:digest(full),
      snapshot_artifact:artifact.id,snapshot_sha256:artifact.sha256,source_version:version,owned_paths:owned,
      unrelated_dirty:dirtyPaths(workspace).filter(f=>!owned.includes(f))};
    return {repo:validateCapturedRepo(core,task,project,repo),patch:full};
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
}
export function inspectAutomaticRecovery(core,task,turn,project,entries) {
  const results=entries.map((e,index)=>{
    if(e.snapshotPatch)return captureUncommittedRepo(core,task,turn,project,e,index,e.sourceVersion,e.owned,e.snapshotPatch);
    const result=inspectOne(project,e,index);
    if(e.captured_source)result.repo.captured_source=true;
    return result;
  });
  const repos=results.map(r=>r.repo);const patch=results.map(r=>r.patch).join('\n');
  if(Buffer.byteLength(patch)>maxPatch)throw Error('提交范围 Diff 过大');
  return {repos,patch,manifest_sha256:digest(JSON.stringify(repos)),patch_sha256:digest(patch)};
}
export function prepareRecoverySnapshot(repo,parent,core,taskId) {
  const destination=path.join(parent,repo.name);
  checkoutRepo(repo.workspace,repo.source_version?.head||repo.head,destination);
  if(repo.snapshot_artifact)materializePatch(destination,repo.source_version.head,validateSnapshotArtifact(core,taskId,repo));
  if(git(destination,['rev-parse','HEAD']).trim()!==repo.head||
    git(destination,['rev-parse','HEAD^{tree}']).trim()!==repo.tree||dirtyPaths(destination).length)
    throw Error('隔离工作区未能精确匹配交付版本');
  return destination;
}

export function makeRecoveryDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(),'cabinet-recovery-'));
}

export function recoveredTests(core, task, diff, repos) {
  const all = core.listArtifacts(task.id,{kind:'test',limit:200});
  const result = repos.map(repo=>{
    const test = all.find(a=>a.meta?.diff_id === diff.id && a.meta?.diff_sha256 === diff.sha256 &&
      a.meta?.execution?.recovery_commit === repo.head && a.meta?.execution?.workspace === repo.workspace);
    let ok = !!(test && test.check_state === 'checked' && test.meta.test_origin === 'cabinet' &&
      test.meta.command === repo.test_command && repo.test_command && test.meta.exitCode === 0 &&
      test.meta.execution.status === 'finished' && test.meta.execution.project_id === diff.meta.project_id &&
      test.meta.execution.recovery_tree === repo.tree);
    try { if (ok) ok = digest(fs.readFileSync(core.artifactPath(test.id))) === test.sha256; }
    catch { ok = false; }
    return {workspace:repo.workspace,head:repo.head,command:repo.test_command,ok,test_id:test?.id || null,
      status:test?.meta?.execution?.status || 'pending',exit_code:test?.meta?.exitCode ?? null,
      reason:repo.test_error || (ok ? '' : test?.check_note || '缺少当前提交的隔离测试通过证据')};
  });
  return result;
}

export function recoveryReadiness(core,task,project,diff) {
  try {
    const {repos} = currentRecovery(core,task,project,diff);
    const tests = recoveredTests(core,task,diff,repos);
    const ids = tests.map(t=>t.test_id);
    const proof = core.listArtifacts(task.id,{kind:'recovered_review',limit:200}).find(a=>a.meta?.diff_id === diff.id);
    const turn = proof && core.getTurn(proof.meta.turn_id);
    const session = turn && core.getSession(turn.session_id);
    let reviewOk = !!(proof && proof.check_state === 'checked' && proof.meta.diff_sha256 === diff.sha256
      && proof.meta.verdict === 'pass' && proof.meta.covered_repositories === true && JSON.stringify(proof.meta.test_ids) === JSON.stringify(ids)
      && turn?.status === 'completed' && session?.task_id === task.id && session.role === 'review' && session.read_only);
    try {
      if (reviewOk) reviewOk = digest(fs.readFileSync(core.artifactPath(proof.id))) === proof.sha256;
      if(reviewOk&&proof.meta.environment_evidence_id){
        const e=core.getArtifact(proof.meta.environment_evidence_id);
        reviewOk=!!(e&&e.task_id===task.id&&e.kind==='environment_evidence'&&e.meta.diff_id===diff.id
          &&e.sha256===proof.meta.environment_evidence_sha256&&digest(fs.readFileSync(core.artifactPath(e.id)))===e.sha256);
      }
    }
    catch { reviewOk = false; }
    return {repos, tests, testsOk:tests.every(t=>t.ok), reviewOk, review_id:proof?.id || null};
  } catch(err) { return {repos:diff.meta.recovered_commits,tests:[],testsOk:false,reviewOk:false,error:err.message}; }
}

// Do not inherit environment secrets / database targets into isolated tests.
// Explicit configured commands may intentionally supply test-only settings.
export function isolatedTestEnvironment(parent, project) {
  const env = {};
  for (const key of ['PATH','Path','SystemRoot','WINDIR','COMSPEC','PATHEXT','LANG','LC_ALL','TZ']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // Prevent a pre-existing editable virtualenv/project-local toolchain from
  // importing original dirty sources through PATH.
  const key=env.PATH ? 'PATH' : 'Path';
  if (env[key]) env[key]=env[key].split(path.delimiter).filter(p=>{
    if (!path.isAbsolute(p)) return false;
    try {
      const candidate=fs.realpathSync(p);
      return !(project?.dirs || []).some(d=>{
        try { return within(fs.realpathSync(d.path),candidate); } catch { return false; }
      });
    } catch { return false; }
  }).join(path.delimiter);
  const home = path.join(parent,'home');
  fs.mkdirSync(home,{recursive:true});
  return {...env, HOME:home,USERPROFILE:home,TMPDIR:parent,TEMP:parent,TMP:parent,
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform === 'win32' ? 'NUL' : '/dev/null'};
}
