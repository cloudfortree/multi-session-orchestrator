#!/usr/bin/env node
// Offline admission and supervision. Never starts or stops a task.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {setTimeout as wait} from 'node:timers/promises';

const help=`node scripts/gate.mjs check --card CARD.json
node scripts/gate.mjs seal --card CARD.json
node scripts/gate.mjs watch --card CARD.json --interval 60
  seal    print a hash for the completed evidence set, copy digest to card before review
  check   validate the proposed action against declared constraints and evidence
  watch   check one job until alarm or completion, preserving active caps and thresholds
  --card FILE    see references/supervision.md for schema; check --card - reads stdin
                 use reason or the legacy impact + evidenceGap + whyNow fields
                 supply history for the selected action and enabled policies
                 async:false waives wakeup for supervisor lookup and retry/suite only
                 step and stage are optional, with independent limits and/or audit reports
                 policy.budgetLevels requires limits, policy.stageMultiplier requires stage.limits
                 a freeze blocks new dispatch, never interrupts a running job
  --interval N   watch sample seconds, 1..60 (default 60)
Exit 0 checks passed or done receipt only, 1 blocked/alarm, 2 invalid input. JSON stdout.
No network, process control, model calls or writes.`;
const number=n=>typeof n==='number' && Number.isFinite(n) && n>=0;
const plainObject=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const safeInt=(n,min=0)=>Number.isSafeInteger(n)&&n>=min;
const label=s=>typeof s==='string'&&!!s.trim();
const isoRe=/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
function parseInstant(s){
  if(typeof s!=='string'||!isoRe.test(s))return NaN;
  const ts=Date.parse(s);
  return Number.isFinite(ts)&&new Date(s.slice(0,10)).toISOString().slice(0,10)===s.slice(0,10)?ts:NaN;
}
const RAW_NUM=Symbol('rawNum');
const fileJSON=p=>{
  const text=fs.readFileSync(p,'utf8').replace(/^\uFEFF/,'');
  return JSON.parse(text,function(k,v,ctx){
    if(typeof v==='number'&&ctx&&typeof ctx.source==='string'&&this&&typeof this==='object'&&!Array.isArray(this)){
      (this[RAW_NUM]??=Object.create(null))[k]=ctx.source;
    }
    return v;
  });
};
const cardExact=(obj,k)=>obj?.[RAW_NUM]?.[k]??obj[k];
const validCardDecimal=(obj,k,n)=>{
  const src=obj?.[RAW_NUM]?.[k];
  if(src!==undefined){
    const m=/^(?:(\d+)(?:\.(\d+))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(src);
    if(!m)return false;
    const hasNonZero=/[1-9]/.test((m[1]||'')+(m[2]||'')+(m[3]||''));
    if(hasNonZero&&n===0)return false;
  }
  return number(n);
};
const EXACT_DEC_RE=/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;
function roundExactTo10(str){
  const [whole,frac='']=str.split('.');
  if(frac.length<=10)return Number(str);
  const scaled10=BigInt(whole+frac.slice(0,10))+(frac[10]>='5'?1n:0n);
  const w=scaled10/10000000000n;
  const f=String(scaled10%10000000000n).padStart(10,'0');
  return Number(w.toString()+'.'+f);
}
function validExactDecimal(s,displayVal){
  return typeof s==='string'&&EXACT_DEC_RE.test(s)&&s.length<=64&&roundExactTo10(s)===displayVal;
}
const exactOf=(obj,k)=>k.endsWith('Usd')?obj[k+'Exact']:obj[k];
function decimalCompare(a,b){
  const [x,y]=decimalUnits(a,b);
  return x<y?-1:x>y?1:0;
}
const requireValue=(ok,key)=>{if(!ok)throw Error('Invalid or missing '+key);};
const levelKeys=['record','verifyEvidence','closeOnly','reportRisks'];
const reached=(count,limit)=>limit!==undefined&&count>=limit;
function checkKeys(obj,keys,prefix){
  requireValue(plainObject(obj),prefix);
  for(const k of Object.keys(obj))requireValue(keys.includes(k),prefix+'.'+k);
}
// Missing fields leave the decision to the supervisor, including in partial policies.
function validatePolicy(p={}){
  const triggers=['maxSameFailure','minimalReproAt','maxStaleRounds'];
  const quotas=['maxReworkRounds','maxReviews','maxRechecks'];
  checkKeys(p,[...triggers,...quotas,'lookup','stageMultiplier','budgetLevels'],'policy');
  for(const k of triggers)if(p[k]!==undefined)requireValue(safeInt(p[k],1),'policy.'+k);
  for(const k of quotas)if(p[k]!==undefined)requireValue(safeInt(p[k]),'policy.'+k);
  if(p.minimalReproAt!==undefined&&p.maxSameFailure!==undefined)
    requireValue(p.minimalReproAt<=p.maxSameFailure,'policy.minimalReproAt');
  if(p.lookup!==undefined){
    checkKeys(p.lookup,['maxRounds','maxImages','maxInput'],'policy.lookup');
    for(const [k,n] of Object.entries(p.lookup))
      requireValue(safeInt(n,k==='maxInput'?1:0),'policy.lookup.'+k);
  }
  if(p.stageMultiplier!==undefined)
    requireValue(validCardDecimal(p,'stageMultiplier',p.stageMultiplier)&&decimalCompare(cardExact(p,'stageMultiplier'),0)>0,'policy.stageMultiplier');
  if(p.budgetLevels!==undefined){
    checkKeys(p.budgetLevels,levelKeys,'policy.budgetLevels');
    for(const [k,n] of Object.entries(p.budgetLevels)){
      const raw=cardExact(p.budgetLevels,k);
      requireValue(validCardDecimal(p.budgetLevels,k,n)&&decimalCompare(raw,0)>0&&decimalCompare(raw,1)<0,'policy.budgetLevels.'+k);
    }
  }
  return p;
}
// Compare the card's decimal amounts exactly. Binary sums such as 0.1 + 0.2
// can exceed a matching cap, and a fixed tolerance can hide a real overrun.
function decimalUnits(...values){
  const parts=values.map(n=>{
    const [digits,exponent=0]=String(n).toLowerCase().split('e');
    const [whole,fraction='']=digits.split('.');
    return {value:BigInt(whole+fraction),places:fraction.length-Number(exponent)};
  });
  const places=Math.max(...parts.map(x=>x.places));
  return parts.map(x=>x.value*10n**BigInt(places-x.places));
}
function measureBudget(used,reserved,base,multiplier,hard){
  const [unit,spent,held,limit,factor,cap]=decimalUnits(1,used,reserved,base,multiplier,hard??0);
  const scaled=limit*factor;
  const ceiling=hard!==undefined&&cap*unit<scaled?cap*unit:scaled;
  return {actual:spent*unit,projected:(spent+held)*unit,ceiling};
}
const allowed={
  dispatch:['lookup','execution','diagnosis'], retry:['execution','diagnosis'], suite:['execution'],
  review:['review'], recheck:['review'], accept:['decision'], monitor:['execution','diagnosis']
};
const actions=Object.keys(allowed);
const fields=['raw','requests','baseUsd','apiUsd'];
const additiveIntFields=['requests','uncached','read','write','output','raw','knownThinking','unknownSplit'];
const additiveFields=[...additiveIntFields,'baseUsd','apiUsd'];
const kindRe=/^[a-z][a-z0-9_-]{0,31}$/;
const turnRe=/^[a-z0-9_.:-]{1,128}$/i;
const validFormats=new Set(['standard','openai','anthropic','gemini']);
const validPricingSources=new Set(['bundled','customFile','overlay','inlineRate']);
const validUsageSources=new Set(['nativeRecords','suppliedRecords','mixedRecords']);
const scopeAllowedKeys=new Set(['stageId','jobId','priceRevision','priceDigest','provisional','timeless','sources','recordSources','options','from','to','turns','groups']);
const groupAllowedKeys=new Set(['name','role','sources','from','to','turns']);
const sourceKey=s=>s.kind+':'+s.id;
const sha256=s=>typeof s==='string'&&/^[a-f0-9]{64}$/i.test(s);
const jsonDigest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

function validTotals(t){
  if(!plainObject(t)||t.unpriced!==0)return false;
  if(!additiveIntFields.every(k=>safeInt(t[k])))return false;
  if(!number(t.baseUsd)||!number(t.apiUsd))return false;
  if(!validExactDecimal(t.baseUsdExact,t.baseUsd)||!validExactDecimal(t.apiUsdExact,t.apiUsd))return false;
  if(t.raw!==t.uncached+t.read+t.write+t.output)return false;
  if(t.unknownSplit>t.requests||t.knownThinking>t.output)return false;
  if(t.unknownSplit===0){
    if(t.thinking!==t.knownThinking||t.visible!==t.output-t.knownThinking)return false;
  }else if(t.thinking!==null||t.visible!==null)return false;
  if(t.requests===0&&(t.raw!==0||t.baseUsd!==0||t.apiUsd!==0||t.baseUsdExact!=='0'||t.apiUsdExact!=='0'))return false;
  if(t.requests>0&&t.raw===0)return false;
  return true;
}

function sumsMatch(list,target,keys){
  for(const k of keys){
    if(k.endsWith('Usd')){
      const scaled=decimalUnits(exactOf(target,k),...list.map(item=>exactOf(item,k)));
      const targetVal=scaled[0],sum=scaled.slice(1).reduce((a,b)=>a+b,0n);
      if(sum!==targetVal)return false;
    }else{
      const sum=list.reduce((n,item)=>n+item[k],0);
      if(sum!==target[k])return false;
    }
  }
  return true;
}

function validScope(scope,sourceSet,suppliedKeys){
  if(!plainObject(scope)||Object.keys(scope).some(k=>!scopeAllowedKeys.has(k))||
     !Array.isArray(scope.sources)||!scope.sources.length||
     !label(scope.priceRevision)||!sha256(scope.priceDigest)||
     scope.provisional!==undefined||scope.timeless!==undefined)return false;
  if(scope.options!==undefined){
    if(!plainObject(scope.options))return false;
    for(const [k,v] of Object.entries(scope.options))if(k!=='dbOnly'||v!==true)return false;
    if(scope.options.dbOnly===true&&(scope.groups!==undefined||!scope.sources.some(k=>k.startsWith('ag:'))))return false;
  }
  if(scope.turns!==undefined){
    if(!Array.isArray(scope.turns)||!scope.turns.length||scope.turns.some(t=>typeof t!=='string'||!turnRe.test(t)))return false;
  }
  if(suppliedKeys.length){
    if(!plainObject(scope.recordSources))return false;
    const keys=Object.keys(scope.recordSources).sort();
    if(JSON.stringify(keys)!==JSON.stringify([...suppliedKeys].sort()))return false;
    for(const k of keys){
      const meta=scope.recordSources[k];
      if(!plainObject(meta)||!validFormats.has(meta.format)||!sha256(meta.pathDigest)||meta.input==='stdin')return false;
    }
  }else if(scope.recordSources!==undefined)return false;
  if(scope.groups!==undefined){
    if(scope.from!==undefined||scope.to!==undefined||scope.turns!==undefined||!Array.isArray(scope.groups)||!scope.groups.length)return false;
    const names=new Set();
    for(const g of scope.groups){
      if(!plainObject(g)||Object.keys(g).some(k=>!groupAllowedKeys.has(k))||
         !label(g.name)||names.has(g.name)||!['work','review','coordination'].includes(g.role)||
         !Array.isArray(g.sources)||!g.sources.length||g.sources.some(k=>!sourceSet.has(k)))return false;
      names.add(g.name);
      const start=bound(g.from,-Infinity),end=bound(g.to,Infinity);
      if(Number.isNaN(start)||Number.isNaN(end)||!(start<end))return false;
      if(g.turns!==undefined&&(!Array.isArray(g.turns)||!g.turns.length||g.turns.some(t=>typeof t!=='string'||!turnRe.test(t))))return false;
      if(g.role!=='work'&&(!Number.isFinite(start)||!Number.isFinite(end))&&(!g.turns?.length||g.sources.some(k=>k.startsWith('ag:'))))return false;
    }
  }else{
    const start=bound(scope.from,-Infinity),end=bound(scope.to,Infinity);
    if(Number.isNaN(start)||Number.isNaN(end)||!(start<end))return false;
  }
  return true;
}

// Reuse the full audit's session rows as per-source meters. No parallel ledger.
function meters(r){
  if(r?.schemaVersion!=='2'||r?.ok!==true||r.partial||r.warningCount!==0||!Array.isArray(r.warnings)||r.warnings.length||
     !plainObject(r.pricing)||r.pricing.provisional!==false||!validPricingSources.has(r.pricing.source)||
     r.pricing.apiLookup!==undefined||r.pricing.fetched!==undefined||
     !plainObject(r.billing)||r.billing.basis!=='standardListEquivalent'||
     !validUsageSources.has(r.usageSource)||!validTotals(r.totals)||!Array.isArray(r.sessions)||
     !plainObject(r.byModel)||!r.priceRevision||
     r.scope?.priceRevision!==r.priceRevision||jsonDigest(r.scope)!==r.scopeDigest||
     !label(r.meteredThrough))return;
  const rows=new Map(),suppliedKeys=[];
  let last=-Infinity,hasNative=false,hasSupplied=false;
  for(const s of r.sessions){
    if(!plainObject(s)||typeof s.kind!=='string'||!kindRe.test(s.kind)||!label(s.id)||s.source!==sourceKey(s)||
       s.timelessRequests!==undefined||!validTotals(s.totals))return;
    if(s.kind==='ag'||s.kind==='codex')hasNative=true;
    else{hasSupplied=true;suppliedKeys.push(s.source);}
    if(s.totals.requests){
      const firstTs=parseInstant(s.first),lastTs=parseInstant(s.last);
      if(!(firstTs<=lastTs))return;
      last=Math.max(last,lastTs);
    }else if(s.first!=null||s.last!=null)return;
    rows.set(sourceKey(s),s);
  }
  const expectedUsage=hasNative&&hasSupplied?'mixedRecords':hasSupplied?'suppliedRecords':'nativeRecords';
  if(r.usageSource!==expectedUsage)return;
  if(rows.size!==r.sessions.length||JSON.stringify([...rows.keys()].sort())!==JSON.stringify(r.scope.sources)||
     !validScope(r.scope,rows,suppliedKeys)||last!==parseInstant(r.meteredThrough))return;
  // Verify each metered session's timestamps fall within its declared scope windows.
  for(const [key,s] of rows){
    if(s.kind!=='ag'&&s.kind!=='codex'&&(!plainObject(s.meta)||s.meta.format!==r.scope.recordSources[key].format))return;
    if(!s.totals.requests)continue;
    const slices=slicesFor(r.scope,key);
    if(!slices)return;
    const fTs=parseInstant(s.first),lTs=parseInstant(s.last);
    if(!slices.some(sl=>fTs>=sl.start&&fTs<sl.end)||!slices.some(sl=>lTs>=sl.start&&lTs<sl.end))return;
  }
  if(!sumsMatch(r.sessions.map(s=>s.totals),r.totals,additiveFields))return;
  const modelTotals=Object.values(r.byModel);
  if(modelTotals.some(t=>!validTotals(t))||!sumsMatch(modelTotals,r.totals,additiveFields))return;
  if(r.scope.groups){
    if(!plainObject(r.ledger)||!Array.isArray(r.ledger.byGroup)||r.ledger.byGroup.length!==r.scope.groups.length)return;
    const expectedGroups=new Map(r.scope.groups.map(g=>[g.name,g.role]));
    const seenGroups=new Set();
    const grpKeys=['requests','uncached','read','write','output','raw','baseUsd','apiUsd'];
    for(const g of r.ledger.byGroup){
      if(!plainObject(g)||!label(g.name)||!label(g.role)||seenGroups.has(g.name)||
         !expectedGroups.has(g.name)||expectedGroups.get(g.name)!==g.role||
         (g.unpriced!==undefined&&g.unpriced!==0)||
         !['requests','uncached','read','write','output','raw'].every(k=>safeInt(g[k]))||
         !number(g.baseUsd)||!number(g.apiUsd)||
         !validExactDecimal(g.baseUsdExact,g.baseUsd)||!validExactDecimal(g.apiUsdExact,g.apiUsd)||
         g.raw!==g.uncached+g.read+g.write+g.output)return;
      seenGroups.add(g.name);
    }
    if(seenGroups.size!==expectedGroups.size||!sumsMatch(r.ledger.byGroup,r.totals,grpKeys))return;
  }
  return rows;
}
function bound(ts,fallback){
  if(ts==null)return fallback;
  return parseInstant(ts);
}
function slicesFor(scope,key){
  if(Array.isArray(scope.groups)){
    const out=[];
    for(const g of scope.groups){
      if(!Array.isArray(g?.sources)||!g.sources.includes(key))continue;
      const start=bound(g.from,-Infinity),end=bound(g.to,Infinity);
      if(Number.isNaN(start)||Number.isNaN(end)||!(start<end))return null;
      out.push({start,end,turns:!key.startsWith('ag:')&&Array.isArray(g.turns)&&g.turns.length?new Set(g.turns):null});
    }
    return out.length?out:null;
  }
  const start=bound(scope.from,-Infinity),end=bound(scope.to,Infinity);
  if(Number.isNaN(start)||Number.isNaN(end)||!(start<end))return null;
  return [{start,end,turns:!key.startsWith('ag:')&&Array.isArray(scope.turns)&&scope.turns.length?new Set(scope.turns):null}];
}
function intervalsCover(slices,targetStart,targetEnd){
  if(!slices.length||!(targetStart<=targetEnd))return false;
  const sorted=slices.map(s=>[s.start,s.end]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  let [curStart,curEnd]=sorted[0];
  for(let i=1;i<sorted.length;i++){
    const [s,e]=sorted[i];
    if(s<=curEnd)curEnd=Math.max(curEnd,e);
    else{
      if(curStart<=targetStart&&curEnd>=targetEnd)return true;
      curStart=s;curEnd=e;
    }
  }
  return curStart<=targetStart&&curEnd>=targetEnd;
}
function scopeCovers(stageScope,stepScope,stepRows){
  if(!stageScope||!stepScope||stageScope.priceDigest!==stepScope.priceDigest)return false;
  for(const [key,row] of stepRows){
    if(key.startsWith('ag:')&&Boolean(stageScope.options?.dbOnly)!==Boolean(stepScope.options?.dbOnly))return false;
    if(!key.startsWith('ag:')&&!key.startsWith('codex:')){
      const sm=stageScope.recordSources?.[key],jm=stepScope.recordSources?.[key];
      if(!sm||!jm||sm.format!==jm.format||sm.pathDigest!==jm.pathDigest)return false;
    }
    const stageSlices=slicesFor(stageScope,key),stepSlices=slicesFor(stepScope,key);
    if(!stageSlices||!stepSlices)return false;
    const first=row.totals.requests?parseInstant(row.first):NaN;
    const last=row.totals.requests?parseInstant(row.last):NaN;
    for(const slice of stepSlices){
      const reqStart=Number.isFinite(slice.start)?slice.start:(Number.isFinite(first)?first:-Infinity);
      const reqEnd=Number.isFinite(slice.end)?slice.end:(Number.isFinite(last)?last+1:Infinity);
      const covered=candidates=>intervalsCover(candidates,slice.start,slice.end)||intervalsCover(candidates,reqStart,reqEnd);
      if(!slice.turns){
        if(!covered(stageSlices.filter(s=>!s.turns)))return false;
      }else{
        for(const t of slice.turns){
          if(!covered(stageSlices.filter(s=>!s.turns||s.turns.has(t))))return false;
        }
      }
    }
  }
  return true;
}
function covers(current,prior){
  for(const [id,old] of prior){
    const row=current.get(id);
    if(!row||fields.some(k=>decimalCompare(exactOf(row.totals,k),exactOf(old.totals,k))<0))return false;
    if(old.totals.requests&&(parseInstant(row.first)>parseInstant(old.first)||parseInstant(row.last)<parseInstant(old.last)))return false;
  }
  return true;
}
function sameFile(dir,a,b){
  const ra=path.resolve(dir,a),rb=path.resolve(dir,b);
  if(ra===rb||(process.platform==='win32'&&ra.toLowerCase()===rb.toLowerCase()))return true;
  try{
    const sa=fs.statSync(ra,{bigint:true}),sb=fs.statSync(rb,{bigint:true});
    return sa.dev===sb.dev&&sa.ino===sb.ino&&sa.ino!==0n;
  }catch{return false;}
}
function applyReport(b,key,c,dir,used,reports,watchReports) {
  let report;
  try {report=fileJSON(path.resolve(dir,b.report));}catch{return 'incompleteAudit';}
  if(report?.schemaVersion!=='2'||report?.ok!==true||!validUsageSources.has(report.usageSource)||
     !plainObject(report.pricing)||report.pricing.provisional!==false||report.pricing.apiLookup!==undefined||
     report.pricing.fetched!==undefined||!plainObject(report.billing)||report.billing.basis!=='standardListEquivalent'||
     report.scope?.provisional!==undefined||report.scope?.timeless!==undefined||!report.totals)return 'incompleteAudit';
  if(b.reportDigest!==undefined&&jsonDigest(report)!==b.reportDigest)return 'reportTampered';
  const scope=report.scope;
  if(!scope||scope.stageId!==c.stageId||(scope.jobId??null)!==(key==='step'?c.id:null)||
     !scope.sources?.length||!scope.priceRevision||scope.priceRevision!==report.priceRevision||
     !sha256(scope.priceDigest)||
     report.scopeDigest!==b.scopeDigest||
     jsonDigest(scope)!==b.scopeDigest)return 'scopeMismatch';
  const last=parseInstant(b.meteredThrough),next=parseInstant(report.meteredThrough);
  if(!Number.isFinite(last)||!Number.isFinite(next)||next<last)return 'staleCutoff';
  for(const k of fields){
    if(!number(report.totals[k]))return 'incompleteAudit';
    if(k.endsWith('Usd')&&!validExactDecimal(report.totals[k+'Exact'],report.totals[k]))return 'incompleteAudit';
    if(used[k]!=null){
      if(!number(Number(used[k])))return 'usageRegression';
      const regressed=b.previousReport?decimalCompare(report.totals[k],used[k])<0&&decimalCompare(exactOf(report.totals,k),used[k])<0
        :decimalCompare(exactOf(report.totals,k),used[k])<0;
      if(regressed)return 'usageRegression';
    }
  }
  const rows=meters(report);
  if(!rows)return 'incompleteAudit';
  // Reject an incompatible current scope before requesting its history.
  if(key==='stage'&&reports.step&&(reports.step.priceRevision!==report.priceRevision||
     !scopeCovers(scope,reports.step.scope,reports.step.rows)||
     !covers(rows,reports.step.rows)))return 'stepNotCovered';
  // Explicitly separate first baseline approval from every continuation refresh.
  const priorFrame=watchReports?.[key];
  const reportDigest=watchReports&&jsonDigest(report);
  const repeated=priorFrame&&priorFrame.reportDigest===reportDigest&&sameFile(dir,priorFrame.report,b.report);
  let previousDigest;
  if(b.baseline===true){
    if(next!==last)return 'staleCutoff';
    if(fields.some(k=>used[k]!=null&&decimalCompare(used[k],0)>0))return 'sourceHistoryRequired';
    if(priorFrame&&(!priorFrame.baseline||priorFrame.meteredThrough!==report.meteredThrough))
      return 'sourceHistoryRequired';
  }else{
    if(!b.previousReport)return 'sourceHistoryRequired';
    if(sameFile(dir,b.report,b.previousReport))return 'sourceHistoryMismatch';
    let previous;
    try{previous=fileJSON(path.resolve(dir,b.previousReport));}catch{return 'sourceHistoryRequired';}
    const prior=meters(previous);
    if(!prior||previous.scopeDigest!==b.scopeDigest||parseInstant(previous.meteredThrough)!==last||
       fields.some(k=>used[k]!=null&&decimalCompare(used[k],previous.totals[k])!==0&&decimalCompare(used[k],exactOf(previous.totals,k))!==0))return 'sourceHistoryMismatch';
    if(!covers(rows,prior))return 'sourceRegression';
    // Polling can repeat a pair or skip intermediate reports. A new pair's
    // predecessor must cover the last accepted sample, even at the same cutoff.
    previousDigest=watchReports&&jsonDigest(previous);
    if(priorFrame&&!(repeated&&priorFrame.previousDigest===previousDigest)&&!covers(prior,priorFrame.rows))
      return 'sourceHistoryMismatch';
  }
  if(priorFrame&&(priorFrame.scopeDigest!==report.scopeDigest||!covers(rows,priorFrame.rows)))return 'sourceRegression';
  if(priorFrame&&b.baseline===true&&!repeated)return 'sourceHistoryRequired';
  reports[key]={rows,scope,priceRevision:report.priceRevision,report:b.report,scopeDigest:report.scopeDigest,
    meteredThrough:report.meteredThrough,baseline:b.baseline===true,reportDigest,previousDigest};
  // Apply exact unrounded report totals to budget comparisons. Reservations belong to the caller.
  for(const k of fields)used[k]=exactOf(report.totals,k);
}
// A report can establish actuals without setting a cap. A cap never implies
// another dimension or a second budget, and reservations are always separate.
function budgetInputs(b,key,needsReserve){
  const keys=['limits','used','reserve','report','scopeDigest','reportDigest','meteredThrough','previousReport','baseline'];
  if(key==='stage')keys.push('hardLimits');
  checkKeys(b,keys,key);
  const {limits={},used={},reserve={},hardLimits:hard={}}=b;
  if(['report','previousReport','scopeDigest','reportDigest','meteredThrough','baseline'].some(k=>Object.hasOwn(b,k)))
    requireValue(label(b.report),key+'.report');
  if(b.reportDigest!==undefined)requireValue(sha256(b.reportDigest),key+'.reportDigest');
  if(b.baseline!==undefined)requireValue(typeof b.baseline==='boolean',key+'.baseline');
  if(b.previousReport!==undefined){
    requireValue(label(b.previousReport),key+'.previousReport');
    requireValue(b.baseline!==true,key+'.baseline conflicts with previousReport');
  }
  if(b.limits===undefined)requireValue(label(b.report),key+'.limits or '+key+'.report');
  else requireValue(plainObject(limits)&&Object.keys(limits).length>0,key+'.limits');
  requireValue(plainObject(hard)&&Object.entries(hard).every(
    ([k,n])=>Object.hasOwn(limits,k)&&validCardDecimal(hard,k,n)&&n>0),key+'.hardLimits');
  requireValue(plainObject(used),key+'.used');
  for(const [k,n] of Object.entries(used))requireValue(label(k)&&validCardDecimal(used,k,n),key+'.used.'+k);
  requireValue(plainObject(reserve),key+'.reserve');
  for(const [k,n] of Object.entries(reserve))
    requireValue(Object.hasOwn(limits,k)&&validCardDecimal(reserve,k,n),key+'.reserve.'+k);
  for(const [k,n] of Object.entries(limits)){
    requireValue(label(k)&&validCardDecimal(limits,k,n)&&n>0,key+'.limits.'+k);
    if(!b.report||!fields.includes(k))requireValue(validCardDecimal(used,k,used[k]),key+'.used.'+k);
    if(needsReserve)requireValue(validCardDecimal(reserve,k,reserve[k]),key+'.reserve.'+k);
  }
  const exactUsed={...used};
  for(const k of Object.keys(used))exactUsed[k]=cardExact(used,k);
  return {limits,used:exactUsed,reserve,hard};
}
function digest(c,dir){
  if(c.batch!==undefined)requireValue(label(c.batch),'batch');
  const identity=[c.stageId,c.id,c.batchId,c.batch??c.batchId,c.criterionId,c.revision,c.owner,c.receipt];
  requireValue(c.action==='accept'&&c.completed===true&&identity.every(label),'completed production identity and receipt');
  requireValue(label(c.criterion)&&label(c.scope),'criterion and scope');
  requireValue(typeof c.userVisible==='boolean','userVisible');
  requireValue(Array.isArray(c.files)&&c.files.length>0&&c.files.every(label),'files');
  const hash=createHash('sha256'),buf=Buffer.alloc(1024*1024);
  // Fix the acceptance terms before review. The reviewer supplies findings later.
  hash.update(JSON.stringify([...identity,c.criterion,c.scope,c.userVisible]));
  for(const name of [...new Set(c.files)].sort()){
    const file=path.resolve(dir,name),fd=fs.openSync(file,'r');
    try{
      const before=fs.fstatSync(fd);
      requireValue(before.isFile()&&before.size>0,'nonempty file '+name);
      hash.update(JSON.stringify([name,before.size]));
      let n;
      while((n=fs.readSync(fd,buf,0,buf.length,null))>0)hash.update(buf.subarray(0,n));
      const after=fs.statSync(file);
      requireValue(['ino','size','mtimeMs','ctimeMs'].every(k=>before[k]===after[k]),'stable file '+name);
    }finally{fs.closeSync(fd);}
  }
  return hash.digest('hex');
}
function evaluate(c,dir,watch){
  requireValue(actions.includes(c.action),'action ('+actions.join(', ')+')');
  for(const k of ['id','stageId','batchId','criterionId','criterion','scope','owner','exit'])requireValue(label(c[k]),k);
  requireValue(label(c.reason)||['impact','evidenceGap','whyNow'].every(k=>label(c[k])),
    'reason or impact + evidenceGap + whyNow');
  for(const k of ['sameFailure','reworkRounds','reviews','rechecks','staleRounds'])
    if(c[k]!==undefined)requireValue(safeInt(c[k]),k);
  for(const k of ['async','rework'])if(c[k]!==undefined)requireValue(typeof c[k]==='boolean',k);
  requireValue(['supervisor','worker'].includes(c.role),'role');
  requireValue(['lookup','execution','diagnosis','review','decision'].includes(c.kind),'kind');
  const p=validatePolicy(c.policy);
  const needHistory=k=>requireValue(c[k]!==undefined,k);
  const reasons=[],events=[],levels={};
  const stop=(cond,reason)=>{if(cond)reasons.push(reason);};
  stop(!allowed[c.action].includes(c.kind),'actionKindMismatch');
  stop(c.authorized!==true,'outsideAuthority');
  stop(c.alreadyCovered!==false && !['accept','monitor'].includes(c.action),'evidenceAlreadyCoversOrUnknown');
  const scopedTest=c.action==='dispatch'&&Object.hasOwn(c,'runScope');
  stop(c.role==='supervisor' && (['execution','diagnosis'].includes(c.kind)||scopedTest||
    c.kind==='lookup'&&(c.readOnly!==true||c.small!==true||c.independent!==true)),'delegate');
  if(c.role==='supervisor'&&c.kind==='lookup'){
    const {maxRounds,maxImages,maxInput}=p.lookup??{};
    for(const [k,limit] of [['rounds',maxRounds],['images',maxImages],['input',maxInput]])
      if(limit!==undefined||c[k]!==undefined)requireValue(safeInt(c[k]),k);
    stop((maxRounds!==undefined&&c.rounds>maxRounds)||(maxImages!==undefined&&c.images>maxImages)||
      reached(c.input,maxInput),'handoff');
  }
  if(c.action==='accept'){
    stop(c.role!=='supervisor'||c.kind!=='decision'||!label(c.receipt)||!label(c.reviewer)||
      c.reviewer.trim()===c.owner.trim(),'independentReceiptRequired');
    stop(c.completed!==true||!label(c.digest)||c.digest!==digest(c,dir),'unsealedOrChanged');
    for(const k of ['feedbackSynced','versionBound','directProof','allRequiredPassed','independent','releaseAuthorized'])
      stop(c[k]!==true,k);
    stop(c.contested!==false,'unresolvedFeedback');
    requireValue(typeof c.userVisible==='boolean','userVisible');
    if(c.userVisible)stop(!label(c.positive)||!label(c.negative)||c.positive.trim()===c.negative.trim()||c.discriminates!==true,'missingBlackBoxEvidence');
  } else if(c.action!=='monitor'){
    if(c.action==='review'){
      if(p.maxReviews!==undefined||c.rechecks>0)needHistory('reviews');
      stop(reached(c.reviews,p.maxReviews)||(c.rechecks>0&&c.reviews===0),'reviewLimit');
    }else if(c.action==='recheck'){
      needHistory('reviews');
      if(p.maxRechecks!==undefined)needHistory('rechecks');
      stop(c.reviews===0||!label(c.delta)||reached(c.rechecks,p.maxRechecks),'recheckScope');
    }else{
      const testing=c.action!=='dispatch'||scopedTest;
      const canNarrow=testing||c.kind==='execution';
      if(c.action==='retry'||c.error!==undefined||c.changedVariable!==undefined||
         p.maxSameFailure!==undefined||(canNarrow&&p.minimalReproAt!==undefined))needHistory('sameFailure');
      if(p.maxStaleRounds!==undefined)needHistory('staleRounds');
      const arbitrate=reached(c.sameFailure,p.maxSameFailure)||reached(c.staleRounds,p.maxStaleRounds);
      stop(arbitrate,'arbitrate');
      const minimal=canNarrow&&!arbitrate&&reached(c.sameFailure,p.minimalReproAt);
      if(testing||minimal){
        stop(!label(c.caseId)||!['case','group','full'].includes(c.runScope),'invalidRunScope');
        stop(c.runScope!=='case'&&(!label(c.invalidated)||minimal),'targetOnly');
        stop(c.runScope==='full'&&!label(c.fullReason),'fullReasonRequired');
        stop(minimal&&c.minimalRepro!==true,'minimalReproductionOnly');
      }
      if(p.maxReworkRounds!==undefined&&(testing||c.sameFailure>0||c.rework===true)){
        needHistory('reworkRounds');
        stop(reached(c.reworkRounds,p.maxReworkRounds),'reworkLimit');
      }
      stop(c.sameFailure>0&&(!label(c.error)||!label(c.changedVariable)),'needReproduction');
    }
    const localLookup=c.action==='dispatch'&&!scopedTest&&c.role==='supervisor'&&c.kind==='lookup';
    const sync=c.async===false&&(localLookup||['retry','suite'].includes(c.action));
    stop(!sync&&(!label(c.callback)||!(parseInstant(c.deadline)>Date.now())),'noWakeup');
  }
  const reports={};
  if(watch?.card)checkWatchContract(watch.card,c);
  let peak={actual:0n,ceiling:1n},reconcile=false,overLimit=false;
  const priorReasons=reasons.length;
  for(const key of ['step','stage']){
    const b=c[key];
    if(b===undefined)continue;
    const {limits,used,reserve,hard}=budgetInputs(b,key,c.action!=='monitor'&&c.action!=='accept');
    // Check every binding, including report-only blocks and acceptance cards.
    if(b.report){
      const issue=applyReport(b,key,c,dir,used,reports,watch?.reports);
      if(issue){reconcile=true;reasons.push(key+'.'+issue);}
    }
    if(watch){
      // Compare actuals after applying the report, including the first manual-to-native handoff.
      const high=watch.used[key]??=new Map();
      for(const [k,n] of Object.entries(used)){
        if(b.report&&fields.includes(k)&&!reports[key])continue; // Already marked for reconciliation.
        requireValue(!high.has(k)||decimalCompare(n,high.get(k))>=0,'decreased '+key+'.used.'+k+' during watch');
        high.set(k,n);
      }
    }
    if(b.limits===undefined)continue;
    const levelsForBudget=levels[key]={};
    const multiplier=key==='stage'?(p.stageMultiplier??1):1;
    const multExact=key==='stage'&&p.stageMultiplier!==undefined?cardExact(p,'stageMultiplier'):1;
    for(const [k,n] of Object.entries(limits)){
      const scaled=n*multiplier;
      requireValue(number(scaled)&&scaled>0,'policy.stageMultiplier for '+k);
      // A failed audit can leave a native meter unknown. Never substitute zero.
      if(used[k]===undefined)continue;
      const cap=Object.hasOwn(hard,k)?hard[k]:undefined;
      const capExact=Object.hasOwn(hard,k)?cardExact(hard,k):undefined;
      const resExact=Object.hasOwn(reserve,k)?cardExact(reserve,k):0;
      const meter=measureBudget(used[k],resExact,cardExact(limits,k),multExact,capExact);
      const ratio=Number(used[k])/Math.min(scaled,cap??Infinity);
      const rounded=Number(ratio.toFixed(5));
      levelsForBudget[k]=rounded===1&&meter.actual!==meter.ceiling?ratio:rounded;
      if(meter.actual*peak.ceiling>peak.actual*meter.ceiling)peak=meter;
      const exceeded=meter.actual>=meter.ceiling||meter.projected>meter.ceiling;
      overLimit||=exceeded;
      stop(c.action!=='accept'&&exceeded,key+'.'+k+'.exhausted');
    }
  }
  requireValue(p.stageMultiplier===undefined||levels.stage!==undefined,'policy.stageMultiplier requires stage.limits');
  requireValue(!Object.keys(p.budgetLevels??{}).length||levels.step||levels.stage,'policy.budgetLevels requires step.limits or stage.limits');
  for(const key of levelKeys){
    const threshold=p.budgetLevels?.[key];
    if(threshold===undefined)continue;
    const [unit,mark]=decimalUnits(1,cardExact(p.budgetLevels,key));
    if(peak.actual*unit>=peak.ceiling*mark)events.push(key);
  }
  if(peak.actual>=peak.ceiling)events.push('freezeDispatch');
  if(c.action!=='accept') {
    stop(events.includes('verifyEvidence')&&!label(c.proof),'missingProgressEvidence');
    stop(events.includes('closeOnly')&&c.closeOnly!==true,'scopeFrozen');
    stop(events.includes('reportRisks')&&!label(c.risks),'riskReportRequired');
  }
  const budgetStatus=reconcile?'reconcile':overLimit?'exhausted':reasons.length>priorReasons?'blocked':'ok';
  let state;
  if(watch || c.action==='monitor'){
    requireValue(c.action==='monitor','watch needs monitor');
    const h=c.health;
    requireValue(['running','failed','done'].includes(h?.state),'health.state');
    requireValue(number(h.timeoutSeconds)&&h.timeoutSeconds>0,'health.timeoutSeconds');
    const age=(Date.now()-parseInstant(h.lastProgress))/1000;
    requireValue(Number.isFinite(age)&&age>=-5,'health.lastProgress');
    state=h.state;
    stop(state==='failed','jobFailed');
    stop(state==='running'&&age>=h.timeoutSeconds,'noProgress');
    stop(state==='running'&&!(parseInstant(c.deadline)>Date.now()),'deadline');
  }
  // A budget alarm can accompany a receipt. Invalid authority or role cannot.
  const terminalReceipt=state==='done'&&priorReasons===0;
  if(terminalReceipt)events.push('terminalReceiptOnly');
  const allowNextAction=!reasons.length&&budgetStatus==='ok'&&c.action!=='monitor';
  if(watch&&!reconcile){watch.card=c;watch.reports=reports;}
  return {id:c.id,ok:terminalReceipt||!reasons.length,state,jobState:state,allowNextAction,budgetStatus,events,reasons,levels};
}
// Each snapshot retains or tightens the previous one, including mid-watch additions.
function checkWatchContract(previous,current){
  for(const k of ['id','stageId','batchId','owner','criterionId','kind'])
    requireValue(previous[k]===current[k],'changed '+k+' during watch');
  for(const [k] of Object.entries(previous.policy?.budgetLevels??{})){
    const next=current.policy?.budgetLevels?.[k];
    requireValue(next!==undefined,'dropped policy.budgetLevels.'+k+' during watch');
    requireValue(decimalCompare(cardExact(current.policy.budgetLevels,k),cardExact(previous.policy.budgetLevels,k))<=0,
      'raised policy.budgetLevels.'+k+' during watch');
  }
  for(const key of ['step','stage']){
    const req=previous[key];
    if(!req)continue;
    const cur=current[key];
    requireValue(Boolean(cur),'dropped '+key+' budget during watch');
    if(req.report)requireValue(cur.report,'dropped '+key+'.report during watch');
    if(req.reportDigest)requireValue(cur.reportDigest,'dropped '+key+'.reportDigest during watch');
    for(const field of ['limits','hardLimits']){
      for(const [k] of Object.entries(req[field]??{})){
        const name=key+'.'+field+'.'+k+' during watch';
        requireValue(Object.hasOwn(cur[field]??{},k),'dropped '+name);
        requireValue(decimalCompare(cardExact(cur[field],k),cardExact(req[field],k))<=0,'raised '+name);
      }
    }
    if(key==='stage'&&req.limits){
      const curMult=current.policy?.stageMultiplier!==undefined?cardExact(current.policy,'stageMultiplier'):1;
      const prevMult=previous.policy?.stageMultiplier!==undefined?cardExact(previous.policy,'stageMultiplier'):1;
      requireValue(decimalCompare(curMult,prevMult)<=0,'raised policy.stageMultiplier during watch');
    }
  }
}
try{
  const {values:v,positionals:[cmd,...rest]}=parseArgs({allowPositionals:true,options:{
    card:{type:'string'},interval:{type:'string',default:'60'},help:{type:'boolean',short:'h'}}});
  if(v.help){console.log(help);process.exit(0);}
  const sec=Number(v.interval),watch=cmd==='watch';
  requireValue((watch||cmd==='check'||cmd==='seal')&&v.card&&!rest.length,'command or --card');
  requireValue(Number.isInteger(sec)&&sec>=1&&sec<=60,'--interval (1..60)');
  const stdin=v.card==='-';
  requireValue(!stdin||cmd==='check','stdin only supports check');
  const file=stdin?0:path.resolve(v.card),dir=stdin?process.cwd():path.dirname(file);
  if(cmd==='seal'){
    const card=fileJSON(file);
    console.log(JSON.stringify({batch:card.batch??card.batchId,digest:digest(card,path.dirname(file))}));
    process.exit(0);
  }
  const state=watch?{used:{},reports:{}}:undefined;
  for(;;){
    const result=evaluate(fileJSON(file),dir,state);
    if(!watch||!result.ok||result.state!=='running'){
      console.log(JSON.stringify(result));process.exitCode=result.ok?0:1;break;
    }
    await wait(sec*1000);
  }
}catch(e){console.error('gate: '+e.message+' (see --help)');process.exitCode=2;}
