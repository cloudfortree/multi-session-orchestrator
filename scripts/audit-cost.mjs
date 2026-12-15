#!/usr/bin/env node
import fs from 'node:fs';
import {preview} from './project-candidates.mjs';
import os from 'node:os';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {inventory,readAg,joinAg,readCodex,checkBridge,uuid,cockpitCoverage} from './read-usage.mjs';

const help=`Offline Standard USD equivalents, never a subscription bill. Node 24+.
node scripts/audit-cost.mjs --ag 12345678 --children --discover --pretty
node scripts/audit-cost.mjs --codex 01234567,abcdef12 --from 2026-01-01T00:00:00Z --output report.json
node scripts/audit-cost.mjs --project "Example" --output candidates.json
  --list-projects             local project IDs, names and indexed member counts
  --project NAME_OR_ID        exact project name or ID, candidate preview only
  --workspace PATH            exact absolute workspace or file URI, preview only
                              previews accept only --brain, --home, --pretty, --output
  --ag / --codex ID[,ID...]   UUID or unique prefix (8+ chars), repeatable
  --manifest FILE             JSON {ag:[],codex:[],exclude:[],turn:[],from?,to?,children?}
                              or {groups:[{name,role,ag?,codex?,turn?,from?,to?}]}
                              roles: work / review / coordination (exclusive, full UUIDs)
  --check-cockpit             check cache timestamps only, never use as billing input
  --cockpit-dir DIR           enable check using another root (default ~/.cockpit_tools)
  --turn UUID[,UUID...]       filter Codex requests by turn_id (also accepts root_turn_id)
  --children                  expand indexed subagents and related conversations
  --exclude UUID[,UUID...]    exclude descendants from expansion
  --discover                  list peer/bridge candidates for review, no auto charge
  --db-only                   include unmatched DB history even with no own log (opt-in)
  --from / --to ISO           inclusive/exclusive, timezone required, CLI wins
  --brain DIR                 brain directory (ANTIGRAVITY_BRAIN_DIR or user home)
  --home DIR                  Codex root (CODEX_HOME or user home)
  --mcp DIR                   optional bridge event index for reconciliation
  --model-factor MODEL=N      optional user assumption, repeatable (e.g. gpt-6.3-astra=1/3)
  --tier-factor TIER=N        likewise for a recorded request tier (e.g. fast=1.5)
                              factors multiply; list prices and budget fields stay unchanged
  --prices FILE               complete versioned price map (default: sibling prices.json)
  --stage-id ID [--job-id ID] bind an aggregate stage report or a single job report to its card
  --reference NUMBER          fixed USD per million reference tokens (otherwise see reference.basis)
  --cold-threshold N          flag uncached input > N, cold if no cache read (off unless set)
  --output NEW_FILE           exclusive report including cold starts, short JSON stdout
  --pretty / --help           pretty JSON / print this message
Exit: 0 computed, 1 partial (inspect warnings), 2 invalid arguments or I/O error.`;
const str={type:'string'},flag={type:'boolean'},ids={type:'string',multiple:true};
const json=f=>{
  const data=fs.readFileSync(f,'utf8').replace(/^\uFEFF/,'');
  try{return JSON.parse(data);}catch{throw Error('Invalid JSON in '+path.basename(f.toString()));}
};
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);

function instant(x,fallback) {
  if(x==null)return fallback;
  if(typeof x!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(x)||
     !Number.isFinite(Date.parse(x))||new Date(x.slice(0,10)).toISOString().slice(0,10)!==x.slice(0,10))
    throw Error('Use an ISO timestamp with timezone and at most millisecond precision');
  return Date.parse(x);
}
// A reusable thread can contain work for many tasks. Match individual records
// before aggregation. disallow implicit expansion of the accounting boundary.
function groups(list){
  if(!Array.isArray(list)||!list.length)throw Error('groups must be a nonempty array');
  const names=new Set();
  return list.map(g=>{
    for(const k of Object.keys(g))if(!['name','role','ag','codex','turn','from','to'].includes(k))throw Error('Unknown group key '+k);
    if(typeof g.name!=='string'||!g.name.trim()||g.name.length>80||names.has(g.name))throw Error('Missing or duplicate group name');
    names.add(g.name);
    if(!['work','review','coordination'].includes(g.role))throw Error('Group role: work, review or coordination');
    for(const k of ['ag','codex','turn']){
      g[k]??=[];
      if(!Array.isArray(g[k])||g[k].some(x=>typeof x!=='string'||!uuid.test(x)))throw Error('Use full UUIDs in group '+k);
      g[k]=[...new Set(g[k].map(x=>x.toLowerCase()))];
    }
    if(!g.ag.length&&!g.codex.length)throw Error('Select ag or codex in '+g.name);
    if(g.turn.length&&!g.codex.length)throw Error('Select codex for turn in '+g.name);
    g.start=instant(g.from,-Infinity);g.end=instant(g.to,Infinity);
    if(g.start>=g.end)throw Error('Invalid group window: '+g.name);
    if(g.role!=='work' && (!Number.isFinite(g.start)||!Number.isFinite(g.end)) &&
       (g.ag.length||!g.turn.length))throw Error('Review and coordination require explicit turns or a bounded time window');
    return {...g,totals:zero(),hits:new Set()};
  });
}
function matches(g,s,r){
  return g[s.kind].includes(s.id)&&r.time>=g.start&&r.time<g.end&&
    (s.kind==='ag'||!g.turn.length||g.turn.includes(r.turn)||g.turn.includes(r.rootTurn));
}
function options(){
  const {values:v}=parseArgs({options:{'model-factor':ids,'tier-factor':ids,project:str,workspace:str,'list-projects':flag,ag:ids,codex:ids,exclude:ids,turn:ids,children:flag,discover:flag,'db-only':flag,
    'stage-id':str,'job-id':str,'check-cockpit':flag,'cockpit-dir':str,'cold-threshold':str,from:str,to:str,manifest:str,brain:str,home:str,mcp:str,prices:str,reference:str,output:str,pretty:flag,help:{...flag,short:'h'}}});
  if(v.help){console.log(help);process.exit(0);}
  v.home=path.resolve(v.home||process.env.CODEX_HOME||path.join(os.homedir(),'.codex'));
  v.brain=path.resolve(v.brain||process.env.ANTIGRAVITY_BRAIN_DIR||path.join(os.homedir(),'.gemini','antigravity','brain'));
  for(const [key,arg] of Object.entries(v))if(typeof arg==='string'&&!arg.trim())throw Error('Empty --'+key);
  const modes=['project','workspace','list-projects'].filter(k=>v[k]!=null);
  if(modes.length){
    if(modes.length!==1||!String(v[modes[0]]).trim()||
       Object.keys(v).some(k=>![...modes,'brain','home','output','pretty'].includes(k)))
      throw Error('Preview only: select one of --list-projects / --project / --workspace without audit options');
    v.preview=true;return v;
  }
  if((v['job-id']!=null&&!v['stage-id'])||['stage-id','job-id'].some(k=>v[k]!=null&&!v[k].trim()))
    throw Error('Use a non-empty --stage-id and optionally --job-id');
  const m=v.manifest?json(v.manifest):{};
  if(!object(m))throw Error('Expected manifest object');
  if(v['check-cockpit']||v['cockpit-dir'])v.cockpit=path.resolve(v['cockpit-dir']||path.join(os.homedir(),'.cockpit_tools'));
  if(Object.hasOwn(m,'groups')){
    if(Object.keys(m).some(k=>!['groups','modelFactors','tierFactors'].includes(k))||['ag','codex','turn','children','from','to','exclude','db-only','discover'].some(k=>v[k]!=null))
      throw Error('Grouped manifests define their own complete scope; use a separate discovery run');
    v.groups=groups(m.groups);
    for(const k of ['ag','codex'])v[k]=[...new Set(v.groups.flatMap(g=>g[k]))];
  }
  for(const k of Object.keys(m))if(!['ag','codex','exclude','turn','from','to','children','groups','modelFactors','tierFactors'].includes(k))throw Error('Unknown manifest key '+k);
  for(const k of ['modelFactors','tierFactors']){
    if(Object.hasOwn(m,k)&&!object(m[k]))throw Error('Expected an object for '+k);
    v[k]=m[k];
  }
  if(m.children!=null&&typeof m.children!=='boolean')throw Error('children must be boolean');
  for(const k of ['ag','codex','exclude','turn']){
    if(m[k]!=null&&!Array.isArray(m[k]))throw Error('Expected array for '+k);
    v[k]=[...(v[k]||[]),...(m[k]||[])].flatMap(x=>x.toLowerCase().split(','));
    if(v[k].some(x=>['turn','exclude'].includes(k)?!uuid.test(x):!/^[a-f0-9]{8}[a-f0-9-]{0,28}$/.test(x)))throw Error('Invalid '+k+' identifier');
  }
  if(!v.ag.length&&!v.codex.length)throw Error('Select --ag or --codex');
  if(v.turn.length&&!v.codex.length)throw Error('--turn requires Codex');
  v.start=instant(v.from??m.from,-Infinity);v.end=instant(v.to??m.to,Infinity);
  if(v.start>=v.end)throw Error('Expected --from before --to');
  v.traceTurn=(s,turn,time)=>time>=v.start&&time<v.end&&(v.groups?
    v.groups.some(g=>g.turn.includes(turn)&&matches(g,s,{turn,time})):v.turn.includes(turn));
  v.children??=m.children??false;v.dbOnly=v['db-only'];
  if(v.mcp&&!fs.statSync(v.mcp).isDirectory())throw Error('Expected --mcp directory');
  if(v.reference!=null&&!(Number(v.reference)>0&&Number.isFinite(Number(v.reference))))throw Error('Invalid --reference');
  if(v['cold-threshold']!=null){
    if(!/^\d+$/.test(v['cold-threshold'])||!Number.isSafeInteger(Number(v['cold-threshold'])))throw Error('Invalid --cold-threshold');
    v.coldThreshold=Number(v['cold-threshold']);
  }
  return v;
}
function priceBook(opt) {
  const p=json(opt.prices||new URL('prices.json',import.meta.url));
  if(!object(p)||typeof p.revision!=='string'||!p.revision.trim()||!object(p.aliases)||!object(p.models)||!Object.keys(p.models).length)
    throw Error('Expected revision, aliases and models');
  for(const [a,id] of Object.entries(p.aliases)){
    if(!a.trim()||typeof id!=='string'||!id.trim()||Object.hasOwn(p.aliases,id)||Object.hasOwn(p.models,a))
      throw Error('Invalid or chained alias: '+a);
  }
  p.digest=hash([p.aliases,p.models]);
  const rates=a=>Array.isArray(a)&&a.length===4&&a.every((x,i)=>Number.isFinite(x)&&x>=0||x===null&&(i===1||i===2));
  for(const [id,versions] of Object.entries(p.models)){
    let prev=-Infinity;
    if(!Array.isArray(versions)||!versions.length)throw Error('Invalid versions: '+id);
    for(const v of versions){
      if(!object(v)||Object.keys(v).some(k=>!['since','rates','above','long'].includes(k)))throw Error('Invalid rate fields: '+id);
      v.ts=instant(v.since,-Infinity);
      if((v!==versions[0]&&v.ts<=prev)||!rates(v.rates)||((Object.hasOwn(v,'above')||Object.hasOwn(v,'long'))&&
        (!Number.isSafeInteger(v.above)||v.above<0||v.long!==null&&!rates(v.long))))throw Error('Invalid rates: '+id);
      prev=v.ts;
    }
  }
  for(const r of Object.values(p.legacyEnumRates||{}))if(!rates(r))throw Error('Invalid legacy rates');
  return p;
}
function adjustments(opt){
  function factors(kind){
    const map=new Map();
    const entries=Object.entries(opt[kind+'Factors']||{});
    for(const arg of opt[kind+'-factor']||[])entries.push(arg.split('='));
    for(const [key,value,extra] of entries){
      const id=kind==='model'?opt.modelName(key):key.toLowerCase();
      const m=typeof value==='string'&&/^(\d+(?:\.\d+)?|\.\d+)(?:\/(\d+(?:\.\d+)?))?$/.exec(value);
      const factor=typeof value==='number'?value:m?Number(m[1])/Number(m[2]??1):NaN;
      if(extra!=null||!key.trim()||!/^[a-z0-9_.-]+$/i.test(id)||map.has(id)||!Number.isFinite(factor)||factor<0)
        throw Error('Invalid or duplicate --'+kind+'-factor. Use ID=1/3 or ID=1.5');
      map.set(id,{value:String(value),factor,matches:0});
    }
    return map;
  }
  const models=factors('model'),tiers=factors('tier');
  if(!models.size&&!tiers.size)return;
  let base=0,api=0,matched=0,missing=0;
  return {
    add(model,tier,x){
      if(tiers.size&&!tier)missing++;
      const m=models.get(model),t=tiers.get(tier);
      if(m)m.matches++;
      if(t)t.matches++;
      if(m||t)matched++;
      const f=(m?.factor??1)*(t?.factor??1);
      base+=x.base*f;api+=x.api*f;
      if(!Number.isFinite(base+api))throw Error('Adjustment overflow');
    },
    finish(total,warn){
      if(missing)warn('missingServiceTier:'+missing);
      const valid=!missing&&!total.unpriced;
      return {basis:'User factors multiply per request. Unmatched labels use 1. Not a payment or quota measurement.',
        models:Object.fromEntries(models),tiers:Object.fromEntries(tiers),matched,missingTier:missing,
        adjustedUsd:valid?round(base/1e6):null,adjustedApiUsd:valid?round(api/1e6):null};
    }
  };
}
const zero=()=>({requests:0,uncached:0,read:0,write:0,output:0,knownThinking:0,unknownSplit:0,raw:0,
  cold:0,largeUncached:0,compact:0,long:0,unpriced:0,base:0,api:0});
const round=n=>Number(n.toFixed(10));
function finish(x,ref,coldThreshold) {
  const {base,api,...t}=x;
  if(coldThreshold===undefined)t.cold=t.largeUncached=null;
  const baseUsd=x.unpriced?null:round(base/1e6),apiUsd=x.unpriced?null:round(api/1e6);
  return {...t,thinking:x.unknownSplit?null:x.knownThinking,visible:x.unknownSplit?null:x.output-x.knownThinking,
    baseUsd,apiUsd,...(x.unpriced?{pricedBaseUsd:round(base/1e6),pricedApiUsd:round(api/1e6)}:{}),
    baseEquivalent:x.unpriced?null:Math.round(base/ref),apiEquivalent:x.unpriced?null:Math.round(api/ref),
    effectiveMultiplier:x.unpriced||!x.raw?null:round(api/(ref*x.raw)),
    longMultiplier:x.unpriced||!base?null:round(api/base)};
}
function add(t,x) {for(const k in t)t[k]+=x[k];}
const iso=n=>Number.isFinite(n)?new Date(n).toISOString():null;
async function audit(opt) {
  const prices=priceBook(opt), warnings=[], seen=new Map(), byModel=new Map(), coldStarts=[], minutes=new Map();
  opt.modelName=raw=>{
    const id=String(raw??'').trim()||'unknown';
    const key=id.toLowerCase().replace(/^models\//,'');
    if(Object.hasOwn(prices.aliases,id))return prices.aliases[id];
    if(Object.hasOwn(prices.models,id))return id;
    if(Object.hasOwn(prices.aliases,key))return prices.aliases[key];
    return Object.hasOwn(prices.models,key)?key:id;
  };
  opt.unmapped=raw=>/^\d+$/.test(raw)&&!Object.hasOwn(prices.aliases,raw)&&!Object.hasOwn(prices.models,raw);
  const hints=new Map(),unpriced=new Map(),tiers=new Map(),adjust=adjustments(opt);
  let unknownTier=0;

  const matchedTurns=new Set(), turnStats=new Map(), review=zero(), chargedGroups=new Map(), unattributedTurns=new Set();
  const byRole={work:zero(),review:zero(),coordination:zero()};
  const total=zero(), compact=zero(), agMix=zero(), panel=zero();
  const warn=reason=>warnings.push(reason);
  const selected=inventory(opt,warn), inputs=[];
  // Stable ownership of a shared message across refreshes of a bound report.
  const keyOf=s=>s.kind+':'+s.id;
  if(opt['stage-id'])selected.sort((a,b)=>keyOf(a)<keyOf(b)?-1:1);
  let duplicates=0, legacyFallback=0;
  function flagUnattributed(s,r,key){
    if(s.kind==='codex'&&!r.turn&&!r.rootTurn&&!unattributedTurns.has(key)){
      unattributedTurns.add(key);
      warn(s.id+':unattributedTurn:'+(r.file||r.source)+':'+r.line);
    }
  }
  function emit(s,r,key){
    if(r.time<opt.start||r.time>=opt.end)return;
    if(s.kind==='codex'&&opt.turn.length){
      const hits=opt.turn.filter(t=>t===r.turn||t===r.rootTurn);
      if(!hits.length){flagUnattributed(s,r,key);return;}
      for(const t of hits)matchedTurns.add(t);
    }
    let group;
    if(opt.groups){
      const hits=opt.groups.filter(g=>matches(g,s,r));
      if(!hits.length){
        if(s.kind==='codex'&&opt.groups.some(g=>g.codex.includes(s.id)&&g.turn.length&&r.time>=g.start&&r.time<g.end))
          flagUnattributed(s,r,key);
        return;
      }
      if(hits.length>1)throw Error('overlappingGroups:'+hits.map(g=>g.name).join('/'));
      group=hits[0];
      if(chargedGroups.has(key)&&chargedGroups.get(key)!==group.name)
        throw Error('overlappingGroups:'+chargedGroups.get(key)+'/'+group.name);
      chargedGroups.set(key,group.name);
      for(const t of group.turn)if(t===r.turn||t===r.rootTurn)group.hits.add(t);
    }
    duplicates+=r.copies||0;
    const rawModel=r.modelConflict?'unknown':r.model??'unknown',model=opt.modelName(rawModel);
    const old=seen.get(key),signature=JSON.stringify([r.uncached,r.read,r.write,r.output,r.thinking,model,r.tier]);
    if(old){duplicates++;if(signature!==old)warn('idConflict:'+s.id+':'+(r.line??r.step));return;}
    seen.set(key,signature);
    const ids=r.models||[String(r.model??'unknown')],where=s.id+':'+(r.step!=null?'step='+r.step:r.file+':'+r.line);
    if(r.modelConflict)warn('modelConflict:'+where+':raw='+ids.join('|'));
    if(s.kind==='ag'&&!r.modelConflict&&!opt.unmapped(rawModel)){
      for(const id of ids.filter(opt.unmapped)){
        const key='unmappedEnum:'+id+'->'+rawModel;
        if(!hints.has(key))hints.set(key,{first:where,count:0});
        hints.get(key).count++;
      }
    }
    const {uncached,read,write,output,thinking}=r,input=uncached+read+write;
    let p=!r.modelConflict&&Object.hasOwn(prices.models,model)?prices.models[model].findLast(p=>p.ts<=r.time):null;
    const long=p?.above!=null&&input>p.above;
    if(p&&[p.rates,...(long?[p.long]:[])].some(a=>!a||read&&a[1]===null||write&&a[2]===null))p=null;
    if(!p){
      const k='unpriced:'+model+':raw='+ids.join('|');
      if(!unpriced.has(k))unpriced.set(k,where);
    }
    const cost=a=>uncached*a[0]+read*a[1]+write*a[2]+output*a[3];
    const base=p?cost(p.rates):0,api=p&&long?cost(p.long):base;
    const largeUncached=opt.coldThreshold!==undefined&&uncached>opt.coldThreshold;
    const cold=largeUncached&&read===0;
    const x={uncached,read,write,output,knownThinking:thinking??0,unknownSplit:+(thinking==null),raw:input+output,requests:1,
      compact:+!!r.compact,cold:+cold,largeUncached:+largeUncached,long:+long,unpriced:+!p,base,api};
    if(r.tier)tiers.set(r.tier,(tiers.get(r.tier)||0)+1);
    else unknownTier++;
    adjust?.add(model,r.tier,x);
    if(!byModel.has(model))byModel.set(model,zero());
    for(const t of [total,s.totals,byModel.get(model)])add(t,x);
    if(r.compact)add(compact,x);
    if(group){
      add(group.totals,x);
      add(byRole[group.role],x);
      if(group.role!=='work')add(review,x);
      group.peak=Math.max(group.peak??0,input);
    }
    if(s.kind==='codex'&&(opt.turn.length||group?.turn.length)){
      const id=r.turn||r.rootTurn;
      const tag=[s.id,id].join('/');
      if(!turnStats.has(tag))turnStats.set(tag,{s,id,totals:zero()});
      const row=turnStats.get(tag);
      add(row.totals,x);row.peak=Math.max(row.peak??0,input);
    }
    if(s.kind==='ag'){
      const alt=Object.hasOwn(prices.legacyEnumRates||{},rawModel)&&prices.legacyEnumRates[rawModel];
      if(alt)legacyFallback++;
      if(p&&model.startsWith('gemini-')&&!alt)add(agMix,x);
      const group=s.id+'|'+Math.floor(r.time/60000)+'|'+(alt?rawModel:model);
      minutes.set(group,(minutes.get(group)||0)+(alt?cost(alt):base));
    }
    if(s.kind==='ag'||!r.compact)add(panel,x);
    if(cold)coldStarts.push({id:s.id,at:iso(r.time),model,uncached,source:r.file||r.source,line:r.line,step:r.step,
      baseUsd:p?round(base/1e6):null,apiUsd:p?round(api/1e6):null});
    s.first=Math.min(s.first??r.time,r.time);s.last=Math.max(s.last??r.time,r.time);
    s.maxInput=Math.max(input,s.maxInput??0);
    if(!s.latest||r.time>=s.latest.time)s.latest={time:r.time,input};
  }
  // Original request order is Codex followed by joined AG logs. Scan
  // independent bridge evidence while the AG sources are being read.
  for(const s of selected)s.totals=zero();
  const diagnostic=s=>x=>warn(s.id+':'+x);
  for(const s of selected)if(s.kind==='codex')await readCodex(s,opt,emit,diagnostic(s));
  const bridgeIssues=[];
  async function collectAg(){
    for(const s of selected)if(s.kind==='ag')inputs.push(await readAg(s,opt,diagnostic(s)));
  }
  await Promise.all([collectAg(),opt.mcp&&checkBridge(selected,opt,x=>bridgeIssues.push(x))]);
  joinAg(inputs,opt,emit);
  bridgeIssues.forEach(warn);
  for(const [k,where] of unpriced)warn(k+':first='+where);
  if(!total.requests)warn('emptyWindow');
  for(const id of opt.turn)if(!matchedTurns.has(id))warn('turnNotFound:'+id);
  for(const g of opt.groups||[]){
    if(!g.totals.requests)warn('emptyGroup:'+g.name);
    for(const id of g.turn)if(!g.hits.has(id))warn('turnNotFound:'+g.name+':'+id);
  }
  const adjustment=adjust?.finish(total,warn);
  // A write-only sample has zero reference value. Keep the priced audit usable.
  const mix=agMix.raw>=500000&&agMix.raw>agMix.write?agMix:{uncached:9,read:90,output:1,write:0,raw:100};
  const ref=Number(opt.reference)||((1.5*mix.uncached+0.075*mix.read+7.5*mix.output)/mix.raw);
  const finished=t=>finish(t,ref,opt.coldThreshold);
  const concise=t=>{const {requests,compact,raw,uncached,read,write,output,baseUsd,apiUsd,unpriced,pricedBaseUsd,pricedApiUsd}=finished(t);
    return {requests,ordinary:requests-compact,compact,raw,uncached,read,write,output,baseUsd,apiUsd,...(unpriced?{unpriced,pricedBaseUsd,pricedApiUsd}:{})};};
  const ledger=opt.groups?{
    byGroup:opt.groups.map(g=>({name:g.name,role:g.role,...concise(g.totals),maxInput:g.peak??null})),
    byRole:Object.fromEntries(Object.entries(byRole).map(([role,t])=>[role,concise(t)])),
    reviewWithCoordination:concise(review)
  }:undefined;
  const byTurn=turnStats.size?[...turnStats.values()].map(({s,id,totals,peak})=>{
    const signal=s.rateSignals?.get(id);
    const {window,...rateSignals}=signal||{};
    return {thread:s.id,turn:id,...concise(totals),maxInput:peak,rateSignals:signal?rateSignals:null,
      bridgeEvent:s.bridgeSignals?.get(id)};
  }):undefined;
  const sessions=selected.map(({kind,id,role,parent,source,first,last,maxInput,latest,totals})=>
    ({kind,id,role,parent,first:iso(first),last:iso(last),maxInput,lastInput:latest?.input,source,totals:finished(totals)}));
  let panelCost=panel.base/1e6-selected.filter(s=>s.kind==='ag').reduce((n,s)=>n+s.totals.base,0)/1e6;
  for(const n of minutes.values())panelCost+=Math.round(n/100)/1e4;
  // Pin the selection, not the moving tail of an open accounting window.
  const scope={
    stageId:opt['stage-id']??null,jobId:opt['job-id']??null,priceRevision:prices.revision,
    priceDigest:prices.digest,sources:sessions.map(keyOf).sort(),dbOnly:!!opt.dbOnly,
    from:iso(opt.start),to:iso(opt.end),turn:[...new Set(opt.turn)].sort(),
    groups:opt.groups?.map(g=>({name:g.name,role:g.role,from:iso(g.start),to:iso(g.end),
      ag:[...g.ag].sort(),codex:[...g.codex].sort(),turn:[...g.turn].sort()})).sort((a,b)=>a.name<b.name?-1:1)
  };
  const scopeDigest=hash(scope);
  const meteredThrough=iso(sessions.reduce((last,s)=>s.last?Math.max(last,Date.parse(s.last)):last,-Infinity));
  const cockpit=opt.cockpit?cockpitCoverage(opt.cockpit,selected):{checked:false,usedForTotals:false};
  return {ok:!warnings.length,...(warnings.length?{partial:true}:{}),turn:opt.turn,window:opt.groups?undefined:[iso(opt.start),iso(opt.end)],priceRevision:prices.revision,
    scope,scopeDigest,meteredThrough,usageSource:'nativeRecords',quotaPercent:null,creditsCharged:null,ledger,byTurn,cockpit,
    paymentUsd:null,reference:{usdPerMillion:ref,basis:opt.reference?'fixed':mix===agMix?'recognizedGeminiMix':'fallback9/90/1'},
    serviceTiers:{counts:Object.fromEntries(tiers),missing:unknownTier},adjustment,
    totals:finished(total),compactions:finished(compact),panelComparison:{legacyFallback,raw:panel.raw,requests:panel.requests,
      baseUsd:panel.unpriced?null:round(panelCost)},duplicates,
    byModel:Object.fromEntries([...byModel].map(([k,v])=>[k,finished(v)])),sessions,coldThreshold:opt.coldThreshold??null,coldStarts,
    notes:[...hints].map(([k,x])=>k+':count='+x.count+':first='+x.first),warningCount:warnings.length,warnings};
}
function compactReport(report,output){
  const details=output||'Use --output NEW_FILE for complete JSON';
  if(report.mode){
    const {candidates,projects,warnings,...core}=report;
    return {...core,projects:projects.slice(0,12),candidates:candidates?.slice(0,6),
      truncated:projects.length>12||candidates?.length>6,warnings:warnings.slice(0,6),details};
  }
  const {byModel,sessions,coldStarts,warnings,ledger,byTurn,cockpit,scope,turn,notes,...core}=report;
  const summary=t=>({requests:t.requests,raw:t.raw,compact:t.compact,long:t.long,unpriced:t.unpriced,
    baseUsd:t.baseUsd,apiUsd:t.apiUsd,pricedBaseUsd:t.pricedBaseUsd,pricedApiUsd:t.pricedApiUsd});
  const cost=t=>t.baseUsd??t.pricedBaseUsd??0;
  const top=Object.entries(byModel).sort((a,b)=>cost(b[1])-cost(a[1]));
  const {checks,notes:cacheNotes,...freshness}=cockpit;
  const first=new Map();
  for(const w of warnings){
    const category=w.replace(/^[a-f0-9-]{36}:/i,'').split(':',1)[0];
    const detail=category==='unpriced'?w.split(':first=')[0]:category==='modelConflict'?w.split(':raw=')[1]:'';
    if(!first.has(category+detail))first.set(category+detail,w);
  }
  return {...core,cockpit:{...freshness,notes:cacheNotes?.slice(0,6)},
    ledger:ledger&&{byRole:ledger.byRole,reviewWithCoordination:ledger.reviewWithCoordination},
    selectedTurnCount:byTurn?.length,turnCount:turn.length,sessionCount:sessions.length,
    modelCount:top.length,models:top.slice(0,12).map(([id])=>id),
    byModel:Object.fromEntries(top.slice(0,12).map(([id,t])=>[id,summary(t)])),
    topSessions:[...sessions].sort((a,b)=>cost(b.totals)-cost(a.totals)).slice(0,5)
      .map(s=>({kind:s.kind,id:s.id,...summary(s.totals)})),
    noteCount:notes.length,notes:notes.slice(0,6),warnings:[...first.values()].slice(0,8),details};
}
try {
  const opt=options(),report=opt.preview?preview(opt):await audit(opt);
  if(opt.output)fs.writeFileSync(opt.output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  const encode=x=>JSON.stringify(x,null,opt.pretty?2:0);
  const jsonText=opt.output||report.sessions?.length>20||report.byTurn?.length>20||report.candidates?.length>20?null:encode(report);
  let out=jsonText;
  if(!out||out.length>14000){
    const summary=compactReport(report,opt.output);
    out=encode(summary);
    if(out.length>14000){
      const {mode,ok,totals,coldThreshold,reference,sessionCount,candidateCount,projectCount,warningCount,warnings,details}=summary;
      out=encode({mode,ok,totals,coldThreshold,reference,sessionCount,candidateCount,projectCount,warningCount,
        warnings:warnings.slice(0,4).map(w=>w.slice(0,512)),truncated:true,details});
    }
  }
  console.log(out);
  if(!report.ok){console.error(opt.preview?'Incomplete preview. Check index availability and selector.':'Partial audit. Check warnings and input coverage.');process.exitCode=1;}
}catch(e){console.error('audit-cost: '+e.message+' (see --help)');process.exitCode=2;}
