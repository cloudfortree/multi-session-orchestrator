// Index preview only. No request parsing, price lookup, or billing selector.
import fs from 'node:fs';
import path from 'node:path';
import {names,query,uuid} from './read-usage.mjs';

function workspace(value){
  if(!value)return;
  let s=value;
  if(/^file:/i.test(s)){
    const url=new URL(s);
    s=(url.hostname?'//'+url.hostname:'')+decodeURIComponent(url.pathname);
  }
  s=s.replaceAll('\\','/').replace(/^\/\/\?\//,'').replace(/^\/(?=[a-z]:\/)/i,'');
  if(/^(?:[a-z]:\/|\/\/)/i.test(s))return path.win32.normalize(s).replace(/\\$/,'').toLowerCase();
  if(s.startsWith('/'))return path.posix.normalize(s).replace(/(.)\/$/,'$1');
}
const iso=t=>Number.isFinite(t)&&t>0?new Date(t).toISOString():null;
function firstLogTime(brain,id){
  for(const name of ['transcript.jsonl','transcript_full.jsonl']){
    const file=path.join(brain,id,'.system_generated','logs',name);
    let fd;
    try{
      fd=fs.openSync(file,'r');
      const b=Buffer.alloc(512);
      const head=b.toString('utf8',0,fs.readSync(fd,b)).split('\n',1)[0];
      const t=iso(Date.parse(head.match(/"created_at"\s*:\s*"([^"]+)"/)?.[1]));
      if(t)return t;
    }catch{ /* Index-only or inherited conversation. */ }
    finally{if(fd!=null)fs.closeSync(fd);}
  }
  return null;
}
export function preview(opt){
  const list=opt['list-projects'],target=opt.workspace&&workspace(opt.workspace);
  if(opt.workspace&&!target)throw Error('--workspace requires an absolute path or file URI');
  const projects=[],candidates=[],counts={},warnings=[],notes=['Review ownership, titles and time ranges before copying IDs to a separate manifest. Shared roots and descendants can include unrelated work.'];
  const warn=x=>warnings.push(x);
  for(const kind of ['ag','codex']){
    const ag=kind==='ag',groups=new Map(),rows=new Map(),parents=new Map(),children=new Map();
    function group(id){
      if(!groups.has(id))groups.set(id,{kind,id,names:new Set(),roots:new Set(),count:0});
      return groups.get(id);
    }
    function link(id,parent){
      if(!uuid.test(parent)||!uuid.test(id))return;
      if(!parents.has(id))parents.set(id,new Set());
      if(!children.has(parent))children.set(parent,new Set());
      parents.get(id).add(parent);children.get(parent).add(id);
    }
    function member(row,paths){
      if(!uuid.test(row.id))return;
      if(rows.has(row.id)){
        if(rows.get(row.id).projectId!==row.projectId)warn('differentProjectIndexes:'+row.id);
        return;
      }
      row.paths=paths.map(workspace).filter(Boolean);
      rows.set(row.id,row);
      if(row.projectId)group(row.projectId).count++;
    }
    const files=ag?[path.resolve(opt.brain,'..','conversation_summaries.db')]:
      names(opt.home).filter(n=>/^state_\d+\.sqlite$/.test(n)).sort((a,b)=>b.localeCompare(a,'en',{numeric:true})).map(n=>path.join(opt.home,n));
    let loaded=false;
    for(const file of files){
      if(query(file,d=>{
        const all=sql=>d.prepare(sql).iterate();
        const has=t=>!!d.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(t);
        if(ag){
          for(const r of all('SELECT conversation_id id,project_id projectId,title,last_modified_time modified,workspace_uris roots,parent_conversation_id parent FROM conversation_summaries')){
            let paths=[];
            try{paths=JSON.parse(r.roots||'[]');if(!Array.isArray(paths))throw Error();}
            catch{paths=[];warn('invalidWorkspace:'+r.id);}
            member(r,paths);link(r.id,r.parent);
            if(r.projectId&&r.paths?.length)for(const p of r.paths)group(r.projectId).roots.add(p);
          }
          if(has('conversations_fts')){
            for(const x of all("SELECT conversation_id id,project,archived FROM conversations_fts WHERE project<>'' OR archived=1")){
              const row=rows.get(x.id);
              if(row&&x.archived)row.archived=true;
              if(row?.projectId&&x.project)group(row.projectId).names.add(x.project);
            }
          }else notes.push('agProjectNamesUnavailable: use project ID or workspace');
          if(has('conversation_parents'))for(const r of all('SELECT conversation_id,parent_id FROM conversation_parents'))link(r.conversation_id,r.parent_id);
          else warn('missingIndex:conversation_parents');
        }else{
          if(has('projects')){for(const r of all('SELECT id,name FROM projects'))if(r.name)group(r.id).names.add(r.name);}
          else notes.push('codexProjectNamesUnavailable');
          if(has('project_roots'))for(const r of all('SELECT project_id,path FROM project_roots'))group(r.project_id).roots.add(workspace(r.path));
          const cols=new Set(d.prepare('PRAGMA table_info(threads)').all().map(r=>r.name));
          const pick=(key,other='NULL')=>cols.has(key)?key:other;
          const title=cols.has('name')?"coalesce(nullif(name,''),"+pick('title')+")":pick('title');
          const time=k=>'coalesce('+pick(k+'_ms')+','+pick(k)+'*1000)';
          for(const r of all('SELECT id,'+pick('project_id')+' projectId,cwd,substr('+title+',1,100) title,'+pick('archived')+' archived,'+
            time('created_at')+' started,'+time('updated_at')+' updated,'+
            pick('attached_thread_parent_id')+' attached FROM threads')){
            member(r,[r.cwd]);link(r.id,r.attached);
          }
          if(has('thread_spawn_edges'))for(const r of all('SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges'))link(r.child_thread_id,r.parent_thread_id);
          else warn('missingIndex:thread_spawn_edges');
        }
      },warn))loaded=true;
    }
    if(!loaded){warn(kind+'IndexUnavailable');continue;}
    const selected=new Map(),roots=new Set();
    for(const g of groups.values()){
      if(!list&&!(target?g.roots.has(target):g.id===opt.project||g.names.has(opt.project)))continue;
      projects.push({kind,id:g.id,names:[...g.names],count:g.count});
      selected.set(g.id,g);
      for(const p of g.roots)if(p)roots.add(p);
    }
    if(list)continue;
    if(selected.size>1)notes.push(kind+'MultipleProjects: verify each project ID');
    const hits=new Map();
    for(const r of rows.values()){
      if(target){if(r.paths.includes(target))hits.set(r.id,'workspace');}
      else if(selected.has(r.projectId)){
        hits.set(r.id,'project');
        if(!ag&&r.paths[0])roots.add(r.paths[0]);
      }
    }
    if(!target)for(const r of rows.values())if(!hits.has(r.id)&&r.paths.some(p=>roots.has(p)))hits.set(r.id,'sameWorkspace');
    for(const id of hits.keys())for(const child of children.get(id)||[])if(!hits.has(child))hits.set(child,'descendant');
    const tally=counts[kind]={};
    for(const [id,via] of hits){
      const r=rows.get(id),risk=[];
      if(!r)risk.push('relationOnly');
      if(r?.archived)risk.push('archived');
      if(r?.paths.length>1)risk.push('multipleRoots');
      if(r?.projectId&&!selected.has(r.projectId)&&via!=='workspace')risk.push('otherProject');
      if(via==='sameWorkspace')risk.push('workspaceOnly');
      if(r?.attached)risk.push('attached');
      tally[via]=(tally[via]||0)+1;
      candidates.push({source:kind+':'+id,kind,id,via,projectId:r?.projectId||null,parents:[...parents.get(id)||[]],
        title:r?.title?.split(/\r?\n/,1)[0].slice(0,100)||null,
        first:ag?firstLogTime(opt.brain,id):iso(r?.started),last:ag?iso(Date.parse(r?.modified)):iso(r?.updated),risk});
    }
  }
  if(!(list?projects:candidates).length)warn('noMatches');
  return {mode:list?'projects':'candidates',ok:!warnings.length,requiresReview:true,notes,warnings,
    projectCount:projects.length,projects,...(list?{}:{counts,candidateCount:candidates.length,candidates})};
}
