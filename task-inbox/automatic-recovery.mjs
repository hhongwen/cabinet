// Capture authorized child Git roots before and after a normal development turn.
import fs from 'node:fs';
import path from 'node:path';
import {gitWorkspaceRoot,openWorkspaceSnapshots,observedWritePaths} from './workspace-version.mjs';
import {dirtyPaths,changedPaths,inspectAutomaticRecovery,ensureRecoveryExtension,writeRecoveryArtifact} from './recovered-commits.mjs';

const within=(parent,child)=>{const r=path.relative(parent,child);return !r||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep));};
const skip=new Set(['node_modules','vendor','dist','build','target','__pycache__']);
const overlap=(a,b)=>a===b||a.startsWith(b+'/')||b.startsWith(a+'/');

// Never follow symlinks, scan outside authorized project dirs, or silently truncate discovery.
export function discoverDevelopmentRepos(project,dir){
  const cwd=fs.realpathSync(dir);
  const approved=(project?.dirs||[]).map(d=>fs.realpathSync(d.path));
  if(!approved.some(d=>within(d,cwd)))return [];
  const roots=[];let visited=0;
  function walk(current,depth){
    if(++visited>1000)throw Error('项目仓库扫描范围过大，请在项目设置中缩小源目录');
    if(fs.existsSync(path.join(current,'.git'))){
      const git=gitWorkspaceRoot(current);
      if(git===current&&approved.some(d=>within(d,git)))roots.push(git);
      return;
    }
    const children=fs.readdirSync(current,{withFileTypes:true}).filter(e=>e.isDirectory()&&!e.name.startsWith('.')&&!skip.has(e.name));
    if(depth>=5){if(children.length)throw Error('项目仓库目录层级过深，请在项目设置中明确仓库范围');return;}
    for(const e of children.sort((a,b)=>a.name.localeCompare(b.name)))walk(path.join(current,e.name),depth+1);
  }
  walk(cwd,0);
  if(roots.length>10)throw Error('单次开发最多覆盖10个仓库，请缩小项目范围');
  return roots.sort();
}

export function openMultiCapture(project,dir,roots){
  const entries=[];
  const allWrites=new Set(), externalWrites=new Set();
  try{
    for(const workspace of roots){
      const snapshots=openWorkspaceSnapshots(workspace);
      try{entries.push({workspace,snapshots,before:snapshots.capture(),dirty:dirtyPaths(workspace),writes:new Set()});}
      catch(e){snapshots.close();throw e;}
    }
  }catch(e){for(const entry of entries)entry.snapshots.close();throw e;}
  return {
    observe(event){
      for(const rel of observedWritePaths(event,dir,dir))allWrites.add(rel);
      const root=path.parse(dir).root;
      for(const rel of observedWritePaths(event,dir,root)){
        const resolved=path.resolve(root,rel);
        if(!within(dir,resolved))externalWrites.add(resolved);
      }
      for(const e of entries)for(const file of observedWritePaths(event,dir,e.workspace))e.writes.add(file);
    },
    finish({core,task,turn,contextVersion,requirement,status}){
      if(JSON.stringify(discoverDevelopmentRepos(project,dir))!==JSON.stringify(roots))
        throw Error('开发过程中仓库列表变化，须核对改动归属后继续');
      const previous=core.listArtifacts(task.id,{kind:'diff',limit:200}).find(a=>a.meta?.recovered_commits);
      const prior=previous?.meta.recovered_commits||[];
      const selected=[];const candidates=[];const uncertain=[];const roundChanges=[];let changed=false;
      const outside=[...allWrites].filter(file=>!roots.some(root=>within(root,path.resolve(dir,file))));
      if(outside.length)uncertain.push('存在授权目录内非 Git 仓库写入：'+outside.join('、'));
      if(externalWrites.size)uncertain.push('有工作目录之外的写入事件，须核对范围');
      for(const e of entries){
        const after=e.snapshots.capture();const diff=e.snapshots.compare(e.before,after);
        const old=prior.find(r=>r.workspace===e.workspace);
        const headChanged=after.head!==e.before.head;
        const priorSourceOk=!old||(old.snapshot_artifact
          ? JSON.stringify(old.source_version)===JSON.stringify(e.before)
          : old.head===e.before.head);
        if(old&& (previous.meta.context_version!==contextVersion || previous.meta.requirement_hash!==requirement || !priorSourceOk))
          uncertain.push('上次交付与本轮起始版本不一致：'+path.basename(e.workspace));
        const delta=headChanged&&e.before.head&&after.head?changedPaths(e.workspace,e.before.head,after.head):[];
        const affected=[...new Set([...diff.paths,...delta])];
        if(headChanged||diff.patch.length){
          changed=true;
          const previouslyOwned=old?.snapshot_artifact&&priorSourceOk?old.owned_paths||[]:[];
          const unobserved=affected.filter(f=>!e.writes.has(f));
          if((headChanged&&!delta.length)||(!headChanged&&!diff.worktree&&diff.index)
            ||affected.some(f=>e.dirty.some(d=>overlap(d,f)&&!previouslyOwned.includes(d))))
            uncertain.push('本轮包含已有未归属或仅暂存区的变更：'+path.basename(e.workspace));
          if(unobserved.length)uncertain.push('缺少写入归属证据：'+path.basename(e.workspace)+' / '+unobserved.join('、'));
          roundChanges.push({workspace:e.workspace,before:e.before.head,after:after.head,paths:affected,unobserved});
        }
        if(!affected.length&&!old)continue;
        const owned=[...new Set([...(old?.owned_paths||old?.files||[]),...affected])].sort();
        const base=old?.base||e.before.head;
        if(!base||!after.head){uncertain.push('仓库缺少基线提交：'+path.basename(e.workspace));continue;}
        const snapshotPatch=e.snapshots.worktreePatchFromHead(after,owned);
        if(snapshotPatch.length){
          selected.push({workspace:e.workspace,base,head:after.head,sourceVersion:after,owned,snapshotPatch});
        }else if(base!==after.head){
          selected.push({workspace:e.workspace,base,head:after.head,captured_source:!!old?.snapshot_artifact});
          candidates.push({workspace:e.workspace,base,head:after.head});
        }else{
          uncertain.push('本轮变更没有可核对的交付内容：'+path.basename(e.workspace));
        }
      }
      if(!changed)return;
      // Preserve the original repo-N mapping across rework, independent of discovery order.
      const order=r=>{const i=prior.findIndex(old=>old.workspace===r.workspace);return i<0?prior.length:i;};
      selected.sort((a,b)=>order(a)-order(b)||a.workspace.localeCompare(b.workspace));
      candidates.sort((a,b)=>order(a)-order(b)||a.workspace.localeCompare(b.workspace));
      if(prior.some(r=>!selected.some(s=>s.workspace===r.workspace)))uncertain.push('本轮未覆盖此前已确认的全部仓库');
      if(status!=='completed')uncertain.push('开发回合未正常完成');
      let selection;
      if(!uncertain.length){
        try{selection=inspectAutomaticRecovery(core,task,turn,project,selected);ensureRecoveryExtension(prior,selection.repos);}
        catch(e){uncertain.push(String(e.message||e));}
      }
      if(uncertain.length||!selection){
        core.recordTurnDiff({taskId:task.id,turnId:turn.id,patch:JSON.stringify(roundChanges,null,2),checkState:'unchecked',checkNote:uncertain.join('；'),
          meta:{worktree_changed:true,context_version:contextVersion,requirement_hash:requirement,recovery_candidates:candidates.length===selected.length?candidates:[],recovery_issues:uncertain,unattributed_paths:roundChanges.flatMap(r=>r.unobserved)}});
        throw Error(uncertain.join('；'));
      }
      return writeRecoveryArtifact(core,task,turn,project,selection,requirement,contextVersion,{rounds:roundChanges});
    },
    close(){for(const e of entries)e.snapshots.close();}
  };
}

// Project settings can suggest commands but never execute or save them.
export function suggestRepositoryTests(project){
  const roots=new Set();
  for(const d of project.dirs||[]){
    const dir=fs.realpathSync(d.path);
    const root=gitWorkspaceRoot(dir);
    if(root===dir)roots.add(root);
    else if(!root)for(const r of discoverDevelopmentRepos(project,dir))roots.add(r);
  }
  const readManifest=(root,name)=>{
    try{const file=path.join(root,name),stat=fs.lstatSync(file);
      if(!stat.isFile()||stat.isSymbolicLink()||stat.size>256*1024)return '';
      return fs.readFileSync(file,'utf8');
    }catch{return '';}
  };
  return [...roots].sort().map(workspace=>{
    const existing=(project.test_targets||[]).find(t=>t.workspace===workspace);
    let suggested='';
    if(existing)return {workspace,command:existing.command,configured:true};
    try{if(typeof JSON.parse(readManifest(workspace,'package.json')).scripts?.test==='string')suggested='npm test';}catch{}
    if(!suggested&&readManifest(workspace,'pyproject.toml')&&fs.existsSync(path.join(workspace,'tests')))
      suggested='python -m pytest -q';
    if(!suggested&&readManifest(workspace,'go.mod'))suggested='go test ./...';
    return {workspace,command:suggested,configured:false};
  });
}
