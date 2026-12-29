#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {parseArgs} from 'node:util';
import {preview} from './project-candidates.mjs';
import {inventory,readAg,joinAg,readCodex,readRecords,joinRecords,checkBridge,uuid,kindRe,idRe,cockpitCoverage} from './read-usage.mjs';
import {fetchMissingRates,inferVendor,MAX_RATE_DECIMALS,RAW_DEC,parseJsonPreserveDecimals,parseExactDecimal} from './lookup-price.mjs';

const help=`Offline Standard USD equivalents, never a subscription bill. Node 24+.
node scripts/audit-cost.mjs --source ag:12345678 --children --discover --pretty
node scripts/audit-cost.mjs --source codex:01234567 --turns 11111111-... --output report.json
node scripts/audit-cost.mjs --records usage.jsonl --format openai --pretty
node scripts/audit-cost.mjs --records - --format anthropic --extra-prices custom.json --pretty
node scripts/audit-cost.mjs --list-prices --vendor openai --pretty
node scripts/audit-cost.mjs --project "Example" --output candidates.json
  --list-projects             local project IDs, names and indexed member counts
  --list-prices               list bundled/loaded priced models (optional --vendor openai|anthropic|gemini|other)
  --project NAME_OR_ID        exact project name or ID, candidate preview only
  --workspace PATH            exact absolute workspace or file URI, preview only
                              previews accept only --brain, --home, --pretty, --output
  --source KIND:ID[,...]      source selector (ag:<uuid>, codex:<uuid>, or declared record KIND:ID), repeatable
  --records FILE              generic usage file (.json/.jsonl/.zst or - for stdin), repeatable
  --format NAME               standard | openai | anthropic | gemini (default: standard)
  --record-kind KIND          default kind for CLI --records (default: records or format name)
  --record-id ID              custom ID when passing a single CLI --records input
  --manifest FILE             JSON {sources:[],records:[],exclude:[],turns:[],from?,to?,children?,accessMode?}
                              or {groups:[{name,role,sources,turns?,from?,to?}],records?,accessMode?}
                              roles: work / review / coordination (exclusive)
  --turns ID[,ID...]          filter requests by turn / root_turn ID across supporting sources
  --children                  expand indexed subagents and related conversations (ag / codex)
  --exclude KIND:ID[,...]     exclude descendants from expansion
  --discover                  list peer/bridge candidates for review, no auto charge (ag)
  --db-only                   include unmatched AG DB history even with no own log (opt-in)
  --from / --to ISO           inclusive/exclusive, timezone required, CLI wins
  --at ISO                    reference UTC timestamp for timeless --records price lookup
  --access-mode MODE          explicit access mode: api | subscription | mixed (never inferred)
  --brain DIR                 Antigravity brain directory (ANTIGRAVITY_BRAIN_DIR or user home)
  --home DIR                  Codex root (CODEX_HOME or user home)
  --mcp DIR                   optional Codex bridge event index for reconciliation
  --check-cockpit             check Cockpit-Tools cache timestamps only (ag / codex)
  --cockpit-dir DIR           enable Cockpit check using another root (default ~/.cockpit_tools)
  --panel-comparison          include legacy AG/Codex UI panel comparison under diagnostics (opt-in)
  --model-factor MODEL=N      optional user assumption, repeatable (e.g. gpt-6.3-astra=1/3)
  --tier-factor TIER=N        likewise for a recorded request tier (e.g. fast=1.5)
                              factors multiply; list prices and budget fields stay unchanged
  --prices FILE               complete versioned base price map (default: sibling prices.json)
                              to replace bundled lookup exclusions, set inheritBundledUnpriced
                              to false and supply an explicit unpriced array in the full map
  --extra-prices FILE         partial overlay JSON {aliases?,models?,unpriced?,provisional?}, repeatable;
                              replaces the full version array for any named model
                              unpriced extends the active list of IDs excluded from API lookup
  --rate MODEL=U,R,W,O[@A:LU,LR,LW,LO]
                              inline USD/1M rate override (R/W allow null or -), repeatable;
                              applies across all timestamps for that model
  --fetch-missing             opt-in ONLY: download public catalogs and match uncataloged models locally
                              marks result provisional and blocks formal gate binding until verified
  --stage-id ID [--job-id ID] bind an aggregate stage report or a single job report to its card
  --reference NUMBER          fixed USD per million reference tokens (otherwise see reference.basis)
  --cold-threshold N          flag uncached input > N, cold if no cache read (off unless set)
  --output NEW_FILE           exclusive full report JSON, compact JSON summary on stdout
  --pretty / --help           pretty JSON / print this message
Exit: 0 computed, 1 partial (inspect warnings), 2 invalid arguments or I/O error.`;

const str={type:'string'},flag={type:'boolean'},ids={type:'string',multiple:true};
const FORMATS=['standard','openai','anthropic','gemini'];
const ACCESS_MODES=['api','subscription','mixed'];
const TURN_RE=/^[a-z0-9_.:-]{1,128}$/i;
const PREFIX_RE=/^[a-f0-9]{8}[a-f0-9-]{0,28}$/;

// Lossless fixed-point decimal cost arithmetic: parses raw decimal strings/JSON literals
// directly to BigInt without IEEE-754 intermediate rounding (12..24 fractional digits on USD/1M).
const MIN_RATE_DECIMALS=12;
function rateDecimal(x,allowNull=false){
  if(x===null)return allowNull?null:undefined;
  const d=parseExactDecimal(x,{maxFracDigits:MAX_RATE_DECIMALS,minPositiveExp:-MAX_RATE_DECIMALS});
  return d||undefined;
}
function rateToUnits(d,decimals){
  if(d===null)return null;
  if(d.isZero)return 0n;
  const shift=d.exp10+decimals;
  if(shift<0)throw Error('Rate precision exceeds active scale: '+d.canonical);
  return d.sig*(10n**BigInt(shift));
}
function tupleToUnits(a,decimals){return a?a.map(x=>rateToUnits(x,decimals)):null;}
function unitsToExactDecimal(units,decimals){
  if(units===0n)return '0';
  const scale=6+decimals;
  const s=units.toString();
  const raw=s.length<=scale?'0.'+'0'.repeat(scale-s.length)+s:s.slice(0,s.length-scale)+'.'+s.slice(s.length-scale);
  return raw.replace(/(\.\d*?[1-9])0+$/,'$1').replace(/\.0+$/,'');
}
function unitsToUsd(units,decimals){
  // units has scale 10^(6 + decimals) per $1.00; round to 10^-10 USD -> divide by 10^(decimals - 4).
  const div=10n**BigInt(decimals-4);
  const scaled10=(units+div/2n)/div;
  const whole=scaled10/10000000000n;
  const frac=String(scaled10%10000000000n).padStart(10,'0');
  return Number(whole.toString()+'.'+frac);
}
function unitsToMicroUsd(units,decimals){return Number(units)/(10**decimals);}
function gcdBig(a,b){let x=a<0n?-a:a,y=b<0n?-b:b;while(y!==0n){const t=x%y;x=y;y=t;}return x||1n;}
function parseRational(value){
  if(typeof value==='number'){
    const d=parseExactDecimal(value,{maxFracDigits:30,minPositiveExp:-30});
    if(!d)return null;
    if(d.isZero)return {num:0n,den:1n};
    const num=d.exp10>=0?d.sig*(10n**BigInt(d.exp10)):d.sig;
    const den=d.exp10>=0?1n:(10n**BigInt(-d.exp10));
    const g=gcdBig(num,den);
    return {num:num/g,den:den/g};
  }
  const s=String(value).trim();
  const parts=s.split('/');
  if(parts.length>2)return null;
  const toFrac=tok=>{
    const m=/^(?:(\d+)(?:\.(\d+))?|\.(\d+))$/.exec(tok);
    if(!m)return null;
    const whole=m[1]||'0',frac=m[2]||m[3]||'';
    if(frac.length>30)return null;
    const num=BigInt(whole+frac),den=10n**BigInt(frac.length);
    const g=gcdBig(num,den);
    return {num:num/g,den:den/g};
  };
  const a=toFrac(parts[0]);
  if(!a)return null;
  if(parts.length===1)return a;
  const b=toFrac(parts[1]);
  if(!b||b.num===0n)return null;
  const num=a.num*b.den,den=a.den*b.num,g=gcdBig(num,den);
  return {num:num/g,den:den/g};
}
function addRational(acc,units,num,den){
  const addNum=units*num;
  const g1=gcdBig(acc.den,den);
  const newNum=acc.num*(den/g1)+addNum*(acc.den/g1);
  const newDen=(acc.den/g1)*den;
  const g2=gcdBig(newNum,newDen);
  acc.num=newNum/g2;acc.den=newDen/g2;
}
function rationalToUsd(acc,decimals){
  // Value in USD = acc.num / (acc.den * 10^(6 + decimals)); scaled10 = round(USD * 10^10) = round(acc.num / (acc.den * 10^(decimals - 4))).
  const denom=acc.den*(10n**BigInt(decimals-4));
  const scaled10=(acc.num+denom/2n)/denom;
  const whole=scaled10/10000000000n;
  const frac=String(scaled10%10000000000n).padStart(10,'0');
  return Number(whole.toString()+'.'+frac);
}

function parseModelIdentity(raw){
  const trimmed=String(raw??'').trim()||'unknown';
  const lower=trimmed.toLowerCase();
  const step1=lower.replace(/^models\//,'');
  let malformed=/^models\//.test(step1);
  let declaredVendor=null,bare=step1;
  const vm=/^([a-z0-9][a-z0-9._-]{0,31})\/(.+)$/.exec(step1);
  if(vm){
    const rawProv=vm[1];
    declaredVendor=rawProv==='google'?'gemini':rawProv;
    bare=vm[2];
    if(rawProv==='models'||bare.includes('/')||/^(?:models|openai|anthropic|google)\//.test(bare))malformed=true;
  }
  const bareVendor=inferVendor(bare);
  const vendorMismatch=Boolean(declaredVendor&&bareVendor&&declaredVendor!==bareVendor);
  const deepBare=lower.replace(/^(?:(?:models|[a-z0-9][a-z0-9._-]{0,31})\/)+/,'');
  return {trimmed,lower,step1,bare,deepBare,declaredVendor,bareVendor,malformed,vendorMismatch};
}
const AMBIGUOUS_KEY=Symbol('ambiguousKey');
const vendorPrefixOf=v=>v==='gemini'?'google':v;
const vendorOf=id=>id.declaredVendor||id.bareVendor;
function extractProvider(idStr){
  const s=String(idStr??'').trim().toLowerCase().replace(/^models\//,'');
  const slash=s.indexOf('/');
  if(slash>0){
    const p=s.slice(0,slash);
    return p==='google'?'gemini':p;
  }
  return inferVendor(s);
}
function canonicalModelKey(id,effVendor=null){
  if(id.malformed)return {ok:false,status:'malformed'};
  if(id.vendorMismatch)return {ok:false,status:'vendorConflict'};
  const ownVendor=vendorOf(id);
  if(effVendor&&ownVendor&&effVendor!==ownVendor)return {ok:false,status:'vendorConflict'};
  const finalVendor=effVendor||ownVendor||null;
  if(finalVendor&&/^\d+$/.test(id.bare))return {ok:false,status:'vendorConflict'};
  let key;
  if(id.bareVendor)key=id.bare;
  else if(finalVendor)key=vendorPrefixOf(finalVendor)+'/'+id.bare;
  else key=id.step1;
  return {ok:true,key,vendor:finalVendor};
}
function canonicalKeyOf(raw,effVendor=null){
  const c=canonicalModelKey(parseModelIdentity(raw),effVendor);
  return c.ok?c.key:null;
}

const json=f=>{
  const data=fs.readFileSync(f,'utf8').replace(/^\uFEFF/,'');
  try{return JSON.parse(data);}catch{throw Error('Invalid JSON in '+path.basename(f.toString()));}
};
const priceJson=f=>{
  const data=fs.readFileSync(f,'utf8').replace(/^\uFEFF/,'');
  try{return parseJsonPreserveDecimals(data);}catch{throw Error('Invalid JSON in '+path.basename(f.toString()));}
};
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&!(RAW_DEC in x);

function instant(x,fallback) {
  if(x==null)return fallback;
  if(typeof x!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(x)||
     !Number.isFinite(Date.parse(x))||new Date(x.slice(0,10)).toISOString().slice(0,10)!==x.slice(0,10))
    throw Error('Use an ISO timestamp with timezone and at most millisecond precision');
  return Date.parse(x);
}

function canonicalFileIdentity(filePath){
  let real=path.resolve(filePath);
  let inode=null;
  try{
    real=fs.realpathSync.native(real);
    const st=fs.statSync(real,{bigint:true});
    if(st.ino!==0n)inode=String(st.dev)+':'+String(st.ino);
  }catch{}
  const norm=process.platform==='win32'?real.toLowerCase():real;
  return {norm,inode,pathDigest:hash(norm)};
}

function parseSourceToken(raw,requireFullUuid=false){
  if(typeof raw!=='string')throw Error('Invalid source selector');
  const trimmed=raw.trim(),colon=trimmed.indexOf(':');
  if(colon<=0||colon===trimmed.length-1)throw Error('Source must use KIND:ID format: '+raw);
  const kind=trimmed.slice(0,colon).toLowerCase(),rawId=trimmed.slice(colon+1);
  if(!kindRe.test(kind))throw Error('Invalid source kind: '+kind);
  if(kind==='ag'||kind==='codex'){
    const id=rawId.toLowerCase();
    if(requireFullUuid?!uuid.test(id):!PREFIX_RE.test(id))
      throw Error('Invalid '+kind+' identifier'+(requireFullUuid?' (use full UUID)':'')+': '+rawId);
    return {kind,id,key:kind+':'+id};
  }
  if(!idRe.test(rawId))throw Error('Invalid source ID: '+rawId);
  return {kind,id:rawId,key:kind+':'+rawId};
}

function parseTurnToken(raw){
  if(typeof raw!=='string')throw Error('Invalid turn identifier');
  const t=raw.trim();
  if(!TURN_RE.test(t))throw Error('Invalid turn identifier: '+raw);
  return uuid.test(t)?t.toLowerCase():t;
}

function sanitizeIdFromPath(filePath,index,used){
  const base=filePath==='-'?'stdin':path.basename(filePath).replace(/\.(?:jsonl|json)(?:\.zst)?$/i,'').replace(/[^a-z0-9._-]+/gi,'-').replace(/^-+|-+$/g,'');
  let id=base&&idRe.test(base)?base:'input-'+index;
  let suffix=2;
  while(used.has(id)){id=(base||'input')+'-'+suffix++;}
  used.add(id);
  return id;
}

function parseRecordSpec(entry,baseDir,defaultFormat,usedIds,index){
  if(typeof entry==='string'){
    const resolved=entry==='-'?'-':path.resolve(baseDir,entry);
    const kind=defaultFormat==='standard'?'records':defaultFormat;
    const id=sanitizeIdFromPath(entry,index,usedIds);
    return {kind,id,path:resolved,format:defaultFormat};
  }
  if(!object(entry))throw Error('Each record entry must be a path or object');
  for(const k of Object.keys(entry))if(!['path','format','kind','id'].includes(k))throw Error('Unknown record key '+k);
  if(typeof entry.path!=='string'||!entry.path.trim())throw Error('Record entry requires path');
  const format=(entry.format??defaultFormat).toLowerCase();
  if(!FORMATS.includes(format))throw Error('Invalid record format: '+format);
  const kind=(entry.kind??(format==='standard'?'records':format)).toLowerCase();
  if(!kindRe.test(kind)||kind==='ag'||kind==='codex')throw Error('Invalid record kind: '+kind);
  const id=entry.id!=null?String(entry.id).trim():sanitizeIdFromPath(entry.path,index,usedIds);
  if(!idRe.test(id))throw Error('Invalid record id: '+id);
  usedIds.add(id);
  const resolved=entry.path==='-'?'-':path.resolve(baseDir,entry.path);
  return {kind,id,path:resolved,format};
}

// A reusable thread can contain work for many tasks. Match individual records
// before aggregation and disallow implicit expansion of the accounting boundary.
function parseGroups(list,recordKeys){
  if(!Array.isArray(list)||!list.length)throw Error('groups must be a nonempty array');
  const names=new Set();
  return list.map(g=>{
    if(!object(g))throw Error('Each group must be an object');
    for(const k of Object.keys(g))if(!['name','role','sources','turns','from','to'].includes(k))throw Error('Unknown group key '+k);
    if(typeof g.name!=='string'||!g.name.trim()||g.name.length>80||names.has(g.name))throw Error('Missing or duplicate group name');
    names.add(g.name);
    if(!['work','review','coordination'].includes(g.role))throw Error('Group role: work, review or coordination');
    if(!Array.isArray(g.sources)||!g.sources.length)throw Error('Select sources in '+g.name);
    const parsedSources=[];
    for(const raw of g.sources){
      const tok=parseSourceToken(raw,true);
      if(tok.kind!=='ag'&&tok.kind!=='codex'&&!recordKeys.has(tok.key))
        throw Error('Unknown group source '+tok.key+' in '+g.name+' (declare in manifest records)');
      parsedSources.push(tok);
    }
    const sources=[...new Set(parsedSources.map(x=>x.key))];
    const rawTurns=g.turns??[];
    if(!Array.isArray(rawTurns))throw Error('turns must be an array in '+g.name);
    const turns=[...new Set(rawTurns.map(parseTurnToken))];
    if(turns.length&&sources.every(k=>k.startsWith('ag:')))throw Error('ag sources do not carry turns in '+g.name);
    const start=instant(g.from,-Infinity),end=instant(g.to,Infinity);
    if(start>=end)throw Error('Invalid group window: '+g.name);
    if(g.role!=='work'&&(!Number.isFinite(start)||!Number.isFinite(end))&&
       (!turns.length||sources.some(k=>k.startsWith('ag:'))))
      throw Error('Review and coordination require explicit turns or a bounded time window');
    return {name:g.name,role:g.role,sources,turns,start,end,totals:zero(),hits:new Set()};
  });
}

function matches(g,s,r){
  const sKey=s.kind+':'+s.id;
  if(!g.sources.includes(sKey))return false;
  if(r.time===null){
    if(Number.isFinite(g.start)||Number.isFinite(g.end))return false;
  }else if(r.time<g.start||r.time>=g.end)return false;
  // AG sources have no turn field; mixed groups apply turn filtering only to turn-capable sources.
  return s.kind==='ag'||!g.turns.length||g.turns.includes(r.turn)||g.turns.includes(r.rootTurn);
}

function parseRateArg(raw){
  const eq=raw.indexOf('=');
  if(eq<=0||eq===raw.length-1)throw Error('Invalid --rate. Use MODEL=U,R,W,O[@ABOVE:LU,LR,LW,LO]');
  const model=raw.slice(0,eq).trim().toLowerCase().replace(/^models\//,'');
  if(!model||!/^[a-z0-9][a-z0-9._:/-]{0,120}$/i.test(model))throw Error('Invalid model name in --rate: '+model);
  const spec=raw.slice(eq+1).trim();
  const [basePart,longPart,extra]=spec.split('@');
  if(extra!==undefined)throw Error('Invalid --rate syntax: '+raw);
  const parseTuple=part=>{
    const vals=part.split(',');
    if(vals.length!==4)throw Error('Rate tuple must have 4 values U,R,W,O: '+raw);
    return vals.map((tok,i)=>{
      const t=tok.trim().toLowerCase();
      if((t==='null'||t==='-')&&(i===1||i===2))return null;
      const d=parseExactDecimal(t,{maxFracDigits:MAX_RATE_DECIMALS,minPositiveExp:-MAX_RATE_DECIMALS});
      if(!d)throw Error('Invalid or over-precision rate (max '+MAX_RATE_DECIMALS+' decimals) in --rate: '+raw);
      return d.canonical;
    });
  };
  const rule={rates:parseTuple(basePart)};
  if(longPart!==undefined){
    const colon=longPart.indexOf(':');
    if(colon<=0||colon===longPart.length-1)throw Error('Invalid long tier in --rate: '+raw);
    const aboveStr=longPart.slice(0,colon).trim(),tupleStr=longPart.slice(colon+1).trim();
    if(!/^\d+$/.test(aboveStr)||!Number.isSafeInteger(Number(aboveStr)))throw Error('Invalid above threshold in --rate: '+raw);
    rule.above=Number(aboveStr);
    rule.long=tupleStr.toLowerCase()==='null'?null:parseTuple(tupleStr);
  }
  return {model,rule};
}

function options(){
  const {values:v}=parseArgs({options:{
    'model-factor':ids,'tier-factor':ids,
    project:str,workspace:str,'list-projects':flag,'list-prices':flag,vendor:str,
    source:ids,records:ids,format:str,'record-kind':str,'record-id':str,
    exclude:ids,turns:ids,children:flag,discover:flag,'db-only':flag,
    'stage-id':str,'job-id':str,'check-cockpit':flag,'cockpit-dir':str,'panel-comparison':flag,'cold-threshold':str,
    from:str,to:str,at:str,'access-mode':str,
    manifest:str,brain:str,home:str,mcp:str,
    prices:str,'extra-prices':ids,rate:ids,'fetch-missing':flag,
    reference:str,output:str,pretty:flag,help:{...flag,short:'h'}
  }});
  if(v.help){console.log(help);process.exit(0);}
  v.home=path.resolve(v.home||process.env.CODEX_HOME||path.join(os.homedir(),'.codex'));
  v.brain=path.resolve(v.brain||process.env.ANTIGRAVITY_BRAIN_DIR||path.join(os.homedir(),'.gemini','antigravity','brain'));
  for(const [key,arg] of Object.entries(v))if(typeof arg==='string'&&!arg.trim())throw Error('Empty --'+key);
  v.inlineRates=(v.rate||[]).map(parseRateArg);
  if(v['list-prices']){
    const allowed=['list-prices','vendor','prices','extra-prices','rate','inlineRates','pretty','output','brain','home'];
    if(Object.keys(v).some(k=>!allowed.includes(k)))
      throw Error('--list-prices accepts only --vendor, --prices, --extra-prices, --rate, --pretty, --output');
    if(v.vendor&&!['openai','anthropic','gemini','other'].includes(v.vendor.toLowerCase()))
      throw Error('Invalid --vendor: use openai, anthropic, gemini or other');
    v.listPrices=true;
    return v;
  }
  if(v.vendor!=null)throw Error('--vendor is only valid with --list-prices');
  const modes=['project','workspace','list-projects'].filter(k=>v[k]!=null);
  if(modes.length){
    if(modes.length!==1||!String(v[modes[0]]).trim()||
       Object.keys(v).some(k=>![...modes,'brain','home','output','pretty','inlineRates'].includes(k)))
      throw Error('Preview only: select one of --list-projects / --project / --workspace without audit options');
    v.preview=true;return v;
  }
  if((v['job-id']!=null&&!v['stage-id'])||['stage-id','job-id'].some(k=>v[k]!=null&&!v[k].trim()))
    throw Error('Use a non-empty --stage-id and optionally --job-id');
  const format=(v.format||'standard').toLowerCase();
  if(!FORMATS.includes(format))throw Error('Invalid --format: use '+FORMATS.join(', '));
  if(v['record-kind']!=null&&(!kindRe.test(v['record-kind'].toLowerCase())||['ag','codex'].includes(v['record-kind'].toLowerCase())))
    throw Error('Invalid --record-kind');
  if(v['record-id']!=null&&(!idRe.test(v['record-id'])||(v.records?.length||0)!==1))
    throw Error('--record-id requires exactly one --records input and a valid ID');
  const m=v.manifest?json(v.manifest):{};
  if(!object(m))throw Error('Expected manifest object');
  const manifestDir=v.manifest?path.dirname(path.resolve(v.manifest)):process.cwd();
  if(v['check-cockpit']||v['cockpit-dir'])v.cockpit=path.resolve(v['cockpit-dir']||path.join(os.homedir(),'.cockpit_tools'));
  const accessModeRaw=v['access-mode']??m.accessMode;
  if(accessModeRaw!=null){
    if(typeof accessModeRaw!=='string'||!ACCESS_MODES.includes(accessModeRaw.toLowerCase()))
      throw Error('Invalid accessMode: use '+ACCESS_MODES.join(', '));
    v.accessMode=accessModeRaw.toLowerCase();
  }
  const usedIds=new Set();
  const records=[];
  if(m.records!=null){
    if(!Array.isArray(m.records))throw Error('Expected array for records');
    m.records.forEach((entry,i)=>records.push(parseRecordSpec(entry,manifestDir,'standard',usedIds,i+1)));
  }
  for(const [i,filePath] of (v.records||[]).entries()){
    const kind=(v['record-kind']||(format==='standard'?'records':format)).toLowerCase();
    const id=v['record-id']||sanitizeIdFromPath(filePath,records.length+i+1,usedIds);
    records.push({kind,id,path:filePath==='-'?'-':path.resolve(filePath),format});
  }
  // Reject duplicate physical record inputs so the same file is never billed twice under synthetic IDs.
  const seenFiles=new Set(),seenInodes=new Set();
  for(const rec of records){
    if(rec.path==='-')continue;
    const fid=canonicalFileIdentity(rec.path);
    rec.pathDigest=fid.pathDigest;
    if(seenFiles.has(fid.norm)||(fid.inode&&seenInodes.has(fid.inode)))
      throw Error('Duplicate record file: '+path.basename(rec.path));
    seenFiles.add(fid.norm);
    if(fid.inode)seenInodes.add(fid.inode);
  }
  const recordKeys=new Set(records.map(r=>r.kind+':'+r.id));
  if(records.filter(r=>r.path==='-').length>1)throw Error('Stdin (-) can only be used once');
  if(Object.hasOwn(m,'groups')){
    if(Object.keys(m).some(k=>!['groups','records','accessMode','modelFactors','tierFactors'].includes(k))||
       ['source','records','format','record-kind','record-id','turns','children','from','to','exclude','db-only','discover'].some(k=>v[k]!=null))
      throw Error('Grouped manifests define their own complete scope; use a separate discovery run');
    v.groups=parseGroups(m.groups,recordKeys);
    const groupSourceKeys=[...new Set(v.groups.flatMap(g=>g.sources))];
    v.sources=groupSourceKeys.filter(k=>k.startsWith('ag:')||k.startsWith('codex:')).map(k=>parseSourceToken(k,true));
    const usedRecordKeys=new Set(groupSourceKeys.filter(k=>recordKeys.has(k)));
    v.records=records.filter(r=>usedRecordKeys.has(r.kind+':'+r.id));
  }else{
    for(const k of Object.keys(m))if(!['sources','records','exclude','turns','from','to','children','accessMode','modelFactors','tierFactors'].includes(k))
      throw Error('Unknown manifest key '+k);
    if(m.sources!=null&&!Array.isArray(m.sources))throw Error('Expected array for sources');
    const rawSources=[...(v.source||[]),...(m.sources||[])].flatMap(x=>typeof x==='string'?x.split(','):[x]);
    const parsedNative=[],explicitRecordKeys=new Set();
    for(const raw of rawSources){
      const tok=parseSourceToken(raw,false);
      if(tok.kind==='ag'||tok.kind==='codex'){
        parsedNative.push(tok);
      }else if(recordKeys.has(tok.key)){
        explicitRecordKeys.add(tok.key);
      }else{
        throw Error('Unknown source '+tok.key+'; use ag:<id>, codex:<id>, or declare it in records / --records');
      }
    }
    v.sources=parsedNative;
    v.records=explicitRecordKeys.size
      ?records.filter(r=>explicitRecordKeys.has(r.kind+':'+r.id))
      :records;
  }
  for(const k of ['modelFactors','tierFactors']){
    if(Object.hasOwn(m,k)&&!object(m[k]))throw Error('Expected an object for '+k);
    v[k]=m[k];
  }
  if(m.children!=null&&typeof m.children!=='boolean')throw Error('children must be boolean');
  if(m.exclude!=null&&!Array.isArray(m.exclude))throw Error('Expected array for exclude');
  if(m.turns!=null&&!Array.isArray(m.turns))throw Error('Expected array for turns');
  v.exclude=[...(v.exclude||[]),...(m.exclude||[])].flatMap(x=>typeof x==='string'?x.split(','):[x])
    .map(raw=>parseSourceToken(raw,true).key);
  v.turns=[...(v.turns||[]),...(m.turns||[])].flatMap(x=>typeof x==='string'?x.split(','):[x]).map(parseTurnToken);
  if(!v.sources.length&&!v.records.length)throw Error('Select --source, --records, or --manifest');
  const hasTurnCapable=v.sources.some(s=>s.kind==='codex')||v.records.length>0;
  if(v.turns.length&&!hasTurnCapable)throw Error('--turns requires a source with turn IDs (e.g. codex or records)');
  v.start=instant(v.from??m.from,-Infinity);v.end=instant(v.to??m.to,Infinity);
  if(v.start>=v.end)throw Error('Expected --from before --to');
  v.at=instant(v.at,Date.now());
  v.traceTurn=(s,turn,time)=>time>=v.start&&time<v.end&&(v.groups?
    v.groups.some(g=>g.turns.includes(turn)&&matches(g,s,{turn,time})):v.turns.includes(turn));
  v.children??=m.children??false;v.dbOnly=!!v['db-only'];v.fetchMissing=!!v['fetch-missing'];
  v.panelComparison=!!v['panel-comparison'];
  if(v.dbOnly&&!v.sources.some(s=>s.kind==='ag'))throw Error('--db-only requires at least one ag source');
  if(v.mcp&&!fs.statSync(v.mcp).isDirectory())throw Error('Expected --mcp directory');
  if(v.reference!=null&&!(Number(v.reference)>0&&Number.isFinite(Number(v.reference))))throw Error('Invalid --reference');
  if(v['cold-threshold']!=null){
    if(!/^\d+$/.test(v['cold-threshold'])||!Number.isSafeInteger(Number(v['cold-threshold'])))throw Error('Invalid --cold-threshold');
    v.coldThreshold=Number(v['cold-threshold']);
  }
  if(v.records.some(r=>r.path==='-'))v.stdinText=fs.readFileSync(0,'utf8');
  return v;
}

function parseRateTuple(a){
  if(!Array.isArray(a)||a.length!==4)return null;
  const out=[];
  for(let i=0;i<4;i++){
    const d=rateDecimal(a[i],i===1||i===2);
    if(d===undefined)return null;
    out.push(d);
  }
  return out;
}

function parseExactSafeInt(v){
  if(v&&typeof v==='object'&&RAW_DEC in v){
    return /^\d+$/.test(v[RAW_DEC])&&Number.isSafeInteger(v.value)?v.value:null;
  }
  return Number.isSafeInteger(v)&&v>=0?v:null;
}

function validateVersions(id,versions){
  let prev=-Infinity;
  if(!Array.isArray(versions)||!versions.length)throw Error('Invalid versions: '+id);
  return versions.map((v,idx)=>{
    if(!object(v)||Object.keys(v).some(k=>!['since','rates','above','long'].includes(k)))throw Error('Invalid rate fields: '+id);
    const ts=instant(v.since,-Infinity);
    const rates=parseRateTuple(v.rates);
    const hasLong=Object.hasOwn(v,'above')||Object.hasOwn(v,'long');
    const above=hasLong?parseExactSafeInt(v.above):undefined;
    const long=hasLong?(v.long===null?null:parseRateTuple(v.long)):undefined;
    if((idx>0&&ts<=prev)||!rates||(hasLong&&(above===null||long===undefined||(v.long!==null&&!long))))
      throw Error('Invalid rates: '+id);
    prev=ts;
    return {
      ...(v.since!==undefined?{since:v.since}:{}),
      rates,
      ...(hasLong?{above,long}:{}),
      ts
    };
  });
}

const MAX_ALIAS_HOPS=16;

// Validate the effective book and resolve live records with the same rules.
// An unqualified alias can inherit a provider only when a record is read.
function resolvePriceIdentity(prices,raw){
  const input=parseModelIdentity(raw),start=canonicalModelKey(input);
  if(!start.ok)return {identity:input.trimmed,name:input.trimmed,status:start.status};
  let id=input,canon=start,blocked=false,visited;
  for(;;){
    const identity=canon.key;
    const hit=prices.modelNormIndex.get(identity);
    if(hit!==undefined){
      // Only the original record can select an exact spelling in an ambiguous group.
      if(hit===AMBIGUOUS_KEY&&(visited||!Object.hasOwn(prices.models,input.trimmed)))
        return {identity,name:identity,status:'ambiguousPrice'};
      const name=hit===AMBIGUOUS_KEY?input.trimmed:hit;
      return {identity,name,status:'priced',versions:prices.models[name]};
    }
    blocked||=[identity,id.step1,id.bare,id.deepBare].some(
      k=>!k||k==='unknown'||/^\d+$/.test(k)||prices.unpriced.has(k));
    let alias=!visited&&Object.hasOwn(prices.aliases,input.trimmed)?input.trimmed:prices.aliasNormIndex.get(identity);
    if(alias===undefined&&canon.vendor&&!id.bareVendor){
      alias=prices.aliasNormIndex.get(id.bare);
      // A bare alias may simply add a provider (foo -> vendor/foo). Once
      // qualified, applying that same fallback again would create a false cycle.
      if(alias!==undefined&&alias!==AMBIGUOUS_KEY&&canonicalKeyOf(prices.aliases[alias])===identity)
        alias=undefined;
    }
    if(alias===undefined)return {identity,name:identity,status:blocked?'builtinUnpriced':'uncataloged'};
    if(visited?.has(identity))throw Error('Alias cycle: '+identity);
    if(alias===AMBIGUOUS_KEY)return {identity,name:identity,status:'ambiguousAlias'};
    visited??=new Set();
    if(visited.size>=MAX_ALIAS_HOPS)throw Error('Alias depth exceeds '+MAX_ALIAS_HOPS+': '+alias);
    visited.add(identity);
    id=parseModelIdentity(prices.aliases[alias]);
    if(id.malformed)throw Error('Invalid alias target: '+alias);
    canon=canonicalModelKey(id,canon.vendor);
    if(!canon.ok)return {identity:start.key,name:input.trimmed,status:canon.status};
  }
}

function priceBook(opt) {
  const bundledFile=new URL('prices.json',import.meta.url);
  const base=priceJson(opt.prices||bundledFile);
  if(!object(base)||typeof base.revision!=='string'||!base.revision.trim()||!object(base.aliases)||!object(base.models)||!Object.keys(base.models).length)
    throw Error('Expected revision, aliases and models');
  if(Object.hasOwn(base,'provisional')&&typeof base.provisional!=='boolean')
    throw Error('provisional must be boolean');

  const unpricedSet=new Set();
  function extendUnpriced(list){
    if(list===undefined)return;
    if(!Array.isArray(list)||list.some(k=>typeof k!=='string'||!k.trim()))
      throw Error('Expected unpriced to be an array of non-empty model IDs');
    for(const raw of list){
      const id=parseModelIdentity(raw);
      unpricedSet.add(id.step1);
      const key=canonicalKeyOf(raw);
      if(key)unpricedSet.add(key);
    }
  }
  if(Object.hasOwn(base,'inheritBundledUnpriced')&&typeof base.inheritBundledUnpriced!=='boolean')
    throw Error('inheritBundledUnpriced must be boolean');
  const independent=opt.prices&&base.inheritBundledUnpriced===false;
  if(independent&&!Object.hasOwn(base,'unpriced'))
    throw Error('Expected explicit unpriced array when inheritBundledUnpriced is false');
  if(opt.prices&&!independent)extendUnpriced(priceJson(bundledFile).unpriced);
  extendUnpriced(base.unpriced);

  const canonicalTuple=arr=>arr?arr.map(x=>x?x.canonical:null):null;
  const encodeVersions=vs=>vs.map(v=>({
    ...(Number.isFinite(v.ts)?{since:v.ts}:{}),
    rates:canonicalTuple(v.rates),
    ...(Object.hasOwn(v,'above')?{above:v.above,long:canonicalTuple(v.long)}:{})
  }));

  // Replace a whole canonical group at each layer boundary. Keep all exact keys
  // from the winning layer, including distinct rates that require exact input.
  const groups=new Map();
  function applyLayer(layerModels={},layerAliases={}){
    if(!object(layerModels)||!object(layerAliases))throw Error('Invalid price layer models or aliases');
    const incoming=new Map();
    for(const [kind,table] of [['model',layerModels],['alias',layerAliases]]){
      for(const [key,value] of Object.entries(table)){
        const ck=canonicalKeyOf(key);
        if(!key.trim()||!ck)throw Error('Invalid '+kind+' key: '+key);
        if(!incoming.has(ck))incoming.set(ck,{kind,entries:[]});
        const group=incoming.get(ck);
        if(group.kind!==kind)throw Error('Model and alias share a canonical key in the same layer: '+ck);
        if(kind==='model'){
          group.entries.push([key,validateVersions(key,value)]);
        }else{
          if(typeof value!=='string'||!value.trim())throw Error('Invalid alias: '+key);
          group.entries.push([key,value]);
        }
      }
    }
    for(const [ck,group] of incoming)groups.set(ck,group);
  }
  applyLayer(base.models,base.aliases);
  const legacyEnumRates={};
  for(const [k,r] of Object.entries(base.legacyEnumRates||{})){
    const parsed=parseRateTuple(r);
    if(!parsed)throw Error('Invalid legacy rates');
    legacyEnumRates[k]=parsed;
  }
  let revision=base.revision,provisional=base.provisional===true;
  let pricingSource=opt.prices?'customFile':'bundled';
  const overlays=[];
  for(const file of opt['extra-prices']||[]){
    const ov=priceJson(file);
    if(!object(ov))throw Error('Expected overlay object in '+path.basename(file));
    for(const k of Object.keys(ov))if(!['revision','provisional','sources','notes','aliases','models','unpriced'].includes(k))
      throw Error('Unknown overlay key '+k);
    if(Object.hasOwn(ov,'provisional')){
      if(typeof ov.provisional!=='boolean')throw Error('Overlay provisional must be boolean in '+path.basename(file));
      if(ov.provisional===true)provisional=true;
    }
    extendUnpriced(ov.unpriced);
    applyLayer(ov.models,ov.aliases);
    if(typeof ov.revision==='string'&&ov.revision.trim())revision+='+'+ov.revision.trim();
    overlays.push(path.basename(file));
    pricingSource='overlay';
  }
  const inlineModels=[];
  for(const {model,rule} of opt.inlineRates||[]){
    applyLayer({[model]:[rule]});
    inlineModels.push(model);
    if(pricingSource==='bundled')pricingSource='inlineRate';
  }

  const models=Object.create(null),aliases=Object.create(null);
  const modelNormIndex=new Map(),aliasNormIndex=new Map();
  for(const [ck,{kind,entries}] of groups){
    const isModel=kind==='model',index=isModel?modelNormIndex:aliasNormIndex;
    const variants=new Map();
    let representative;
    for(const [key,value] of entries){
      const sig=isModel?JSON.stringify(encodeVersions(value)):
        canonicalKeyOf(value,vendorOf(parseModelIdentity(key)))??value.trim().toLowerCase();
      // Equal rate schedules share one reference, including equivalent ISO instants.
      if(!variants.has(sig))variants.set(sig,value);
      if(isModel)models[key]=variants.get(sig);
      else aliases[key]=value;
      if(representative===undefined||key<representative)representative=key;
    }
    const exact=Object.hasOwn(isModel?models:aliases,ck);
    index.set(ck,variants.size>1?AMBIGUOUS_KEY:exact?ck:representative);
  }
  const lookup={models,aliases,modelNormIndex,aliasNormIndex,unpriced:unpricedSet};
  for(const alias of Object.keys(aliases))resolvePriceIdentity(lookup,alias);
  const computeDecimals=(extra=[])=>{
    let d=MIN_RATE_DECIMALS;
    const scan=arr=>{if(!arr)return;for(const x of arr)if(x!==null)d=Math.max(d,x.fracDigits);};
    for(const vs of Object.values(models))for(const v of vs){scan(v.rates);scan(v.long);}
    for(const vs of extra)for(const v of vs){scan(v.rates);scan(v.long);}
    for(const r of Object.values(legacyEnumRates))scan(r);
    return d;
  };
  const digestOf=(extraMap=null)=>{
    const all=Object.create(null);
    for(const [k,vs] of Object.entries(models))all[k]=encodeVersions(vs);
    if(extraMap)for(const [k,entry] of extraMap)all[k]=encodeVersions(entry.versions);
    const sorted=table=>Object.fromEntries(Object.keys(table).sort().map(k=>[k,table[k]]));
    return hash([sorted(aliases),sorted(all)]);
  };
  const legacyDigest=hash(Object.fromEntries(Object.entries(legacyEnumRates).sort((a,b)=>a[0]<b[0]?-1:1).map(([k,r])=>[k,canonicalTuple(r)])));
  return {
    revision,
    ...lookup,
    legacyEnumRates,
    legacyDigest,
    decimals:computeDecimals(),
    pricingMeta:{
      source:pricingSource,
      provisional,
      ...(independent?{inheritBundledUnpriced:false}:{}),
      ...(overlays.length?{overlays}:{}),
      ...(inlineModels.length?{inlineRates:inlineModels}:{})
    },
    digest:digestOf(),
    rehash(extraMap=null){
      const extra=extraMap?[...extraMap.values()].map(e=>e.versions):[];
      this.decimals=computeDecimals(extra);
      this.digest=digestOf(extraMap);
    }
  };
}

function listPricesReport(opt){
  const p=priceBook(opt);
  const vendors={openai:[],anthropic:[],gemini:[],other:[]};
  for(const id of Object.keys(p.models).sort()){
    const v=inferVendor(id)||'other';
    vendors[v].push(id);
  }
  const filter=opt.vendor?.toLowerCase();
  const outVendors=filter?{[filter]:vendors[filter]}:vendors;
  const counts=Object.fromEntries(Object.entries(outVendors).map(([k,v])=>[k,v.length]));
  return {
    schemaVersion:'2',
    mode:'prices',
    ok:true,
    priceRevision:p.revision,
    pricing:p.pricingMeta,
    modelCount:Object.values(outVendors).reduce((n,v)=>n+v.length,0),
    aliasCount:Object.keys(p.aliases).length,
    counts,
    models:outVendors
  };
}

function adjustments(opt,decimals){
  function factors(kind){
    const map=new Map();
    const entries=Object.entries(opt[kind+'Factors']||{});
    for(const arg of opt[kind+'-factor']||[])entries.push(arg.split('='));
    for(const [key,value,extra] of entries){
      const id=kind==='model'?opt.modelName(key):key.toLowerCase();
      const m=typeof value==='string'&&/^(\d+(?:\.\d+)?|\.\d+)(?:\/(\d+(?:\.\d+)?))?$/.exec(value);
      const factor=typeof value==='number'?value:m?Number(m[1])/Number(m[2]??1):NaN;
      const rat=parseRational(value);
      if(extra!=null||!key.trim()||!/^[a-z0-9_.:/-]+$/i.test(id)||map.has(id)||!Number.isFinite(factor)||factor<0||!rat)
        throw Error('Invalid or duplicate --'+kind+'-factor. Use ID=1/3 or ID=1.5');
      map.set(id,{value:String(value),factor,rat,matches:0});
    }
    return map;
  }
  const models=factors('model'),tiers=factors('tier');
  if(!models.size&&!tiers.size)return;
  const base={num:0n,den:1n},api={num:0n,den:1n};
  let matched=0,missing=0;
  return {
    add(model,tier,x){
      if(tiers.size&&!tier)missing++;
      const m=models.get(model),t=tiers.get(tier);
      if(m)m.matches++;
      if(t)t.matches++;
      if(m||t)matched++;
      const num=(m?.rat.num??1n)*(t?.rat.num??1n);
      const den=(m?.rat.den??1n)*(t?.rat.den??1n);
      addRational(base,x.base,num,den);
      addRational(api,x.api,num,den);
    },
    finish(total,warn){
      if(missing)warn('missingServiceTier:'+missing);
      const valid=!missing&&!total.unpriced;
      const clean=map=>Object.fromEntries([...map].map(([k,{value,factor,matches}])=>[k,{value,factor,matches}]));
      return {basis:'User factors multiply per request. Unmatched labels use 1. Not a payment or quota measurement.',
        models:clean(models),tiers:clean(tiers),matched,missingTier:missing,
        adjustedUsd:valid?rationalToUsd(base,decimals):null,adjustedApiUsd:valid?rationalToUsd(api,decimals):null};
    }
  };
}

const zero=()=>({requests:0,uncached:0,read:0,write:0,output:0,knownThinking:0,unknownSplit:0,raw:0,
  cold:0,largeUncached:0,compact:0,long:0,unpriced:0,base:0n,api:0n});
const round=n=>Number(n.toFixed(10));
function finish(x,ref,coldThreshold,decimals) {
  const {base,api,...t}=x;
  if(coldThreshold===undefined)t.cold=t.largeUncached=null;
  const baseUsd=x.unpriced?null:unitsToUsd(base,decimals),apiUsd=x.unpriced?null:unitsToUsd(api,decimals);
  const baseUsdExact=x.unpriced?null:unitsToExactDecimal(base,decimals),apiUsdExact=x.unpriced?null:unitsToExactDecimal(api,decimals);
  const baseMicro=unitsToMicroUsd(base,decimals),apiMicro=unitsToMicroUsd(api,decimals);
  return {...t,thinking:x.unknownSplit?null:x.knownThinking,visible:x.unknownSplit?null:x.output-x.knownThinking,
    baseUsd,apiUsd,baseUsdExact,apiUsdExact,
    ...(x.unpriced?{pricedBaseUsd:unitsToUsd(base,decimals),pricedApiUsd:unitsToUsd(api,decimals)}:{}),
    baseEquivalent:x.unpriced?null:Math.round(baseMicro/ref),apiEquivalent:x.unpriced?null:Math.round(apiMicro/ref),
    effectiveMultiplier:x.unpriced||!x.raw?null:round(apiMicro/(ref*x.raw)),
    longMultiplier:x.unpriced||base===0n?null:round(apiMicro/baseMicro)};
}
function add(t,x) {for(const k in t)t[k]+=x[k];}
const iso=n=>Number.isFinite(n)?new Date(n).toISOString():null;

async function audit(opt) {
  const prices=priceBook(opt), warnings=[], seen=new Map(), events=[], fetchedModels=new Map();
  const resolveModel=raw=>resolvePriceIdentity(prices,raw);
  opt.modelName=raw=>resolveModel(raw).identity;
  opt.unmapped=raw=>{
    const id=parseModelIdentity(raw);
    return !id.malformed&&!id.vendorMismatch&&!id.declaredVendor&&/^\d+$/.test(id.bare)&&
      !prices.aliasNormIndex.has(id.bare)&&!prices.modelNormIndex.has(id.bare);
  };

  const modelIds=r=>r.models?.length?r.models:[String(r.model??'unknown')];
  function resolveEvidence(r){
    if(!r.models?.length)return resolveModel(r.model);
    // An unmapped AG enum adds no contradictory evidence to a named response.
    const named=r.models.filter(raw=>!opt.unmapped(raw)&&raw!=='unknown');
    if(!named.length)return resolveModel(r.model);
    const evidence=named.sort().map(resolveModel);
    const first=evidence[0];
    const ambiguous=evidence.find(m=>m.status==='ambiguousAlias'||m.status==='ambiguousPrice');
    if(ambiguous)return ambiguous;
    if(r.modelConflict||evidence.some(m=>m.identity!==first.identity||m.status!==first.status))
      return {identity:'unknown',name:'unknown',status:'modelConflict'};
    if(evidence.some(m=>m.versions!==first.versions))
      return {identity:first.identity,name:first.identity,status:'ambiguousPrice'};
    return first;
  }

  const matchedTurns=new Set(), chargedGroups=new Map(), unattributedTurns=new Set();
  const warn=reason=>warnings.push(reason);
  const selected=inventory(opt,warn), agInputs=[];
  const recordMetaByKey=new Map(opt.records.map(r=>[r.kind+':'+r.id,r]));
  const keyOf=s=>s.kind+':'+s.id;
  if(opt['stage-id'])selected.sort((a,b)=>keyOf(a)<keyOf(b)?-1:1);
  let duplicates=0;

  function flagUnattributed(s,r,key,locFile,locLine){
    if(s.kind!=='ag'&&!r.turn&&!r.rootTurn&&!unattributedTurns.has(key)){
      unattributedTurns.add(key);
      warn(s.id+':unattributedTurn:'+(locFile||r.source)+':'+locLine);
    }
  }

  // Phase 1: ingest, filter, deduplicate.
  function collect(s,r,key,owners=[s],ownerLocs=null){
    const orderedOwners=opt['stage-id']?[...owners].sort((a,b)=>keyOf(a)<keyOf(b)?-1:1):owners;
    let chosenOwner=orderedOwners[0]||s;
    const locFor=owner=>{
      const loc=ownerLocs?.get(owner);
      return {file:loc?.file??r.file,line:loc?.line??r.line};
    };
    if(r.time===null){
      if(Number.isFinite(opt.start)||Number.isFinite(opt.end)){
        const loc=locFor(chosenOwner);
        warn(chosenOwner.id+':missingTimestamp:'+(loc.file||r.source)+':'+loc.line);
        return;
      }
    }else if(r.time<opt.start||r.time>=opt.end)return;

    const flatTurnHits=[];
    if(chosenOwner.kind!=='ag'&&opt.turns.length){
      for(const t of opt.turns)if(t===r.turn||t===r.rootTurn)flatTurnHits.push(t);
      if(!flatTurnHits.length){
        const loc=locFor(chosenOwner);
        flagUnattributed(chosenOwner,r,key,loc.file,loc.line);
        return;
      }
    }
    let group;
    if(opt.groups){
      // Evaluate group matching across ALL observing sources so an out-of-window duplicate never masks an in-window owner.
      const matchedMap=new Map();
      for(const owner of orderedOwners){
        for(const g of opt.groups){
          if(matches(g,owner,r)&&!matchedMap.has(g.name))matchedMap.set(g.name,{g,owner});
        }
      }
      if(!matchedMap.size){
        const ownerKeys=new Set(owners.map(keyOf));
        const loc=locFor(chosenOwner);
        if(r.time===null&&opt.groups.some(g=>g.sources.some(k=>ownerKeys.has(k))&&(Number.isFinite(g.start)||Number.isFinite(g.end)))){
          warn(chosenOwner.id+':missingTimestamp:'+(loc.file||r.source)+':'+loc.line);
          return;
        }
        const inWindow=g=>r.time===null?(!Number.isFinite(g.start)&&!Number.isFinite(g.end)):(r.time>=g.start&&r.time<g.end);
        if(chosenOwner.kind!=='ag'&&opt.groups.some(g=>g.sources.some(k=>ownerKeys.has(k))&&g.turns.length&&inWindow(g)))
          flagUnattributed(chosenOwner,r,key,loc.file,loc.line);
        return;
      }
      if(matchedMap.size>1)throw Error('overlappingGroups:'+[...matchedMap.keys()].join('/'));
      const hit=[...matchedMap.values()][0];
      group=hit.g;
      chosenOwner=hit.owner;
      if(chargedGroups.has(key)&&chargedGroups.get(key)!==group.name)
        throw Error('overlappingGroups:'+chargedGroups.get(key)+'/'+group.name);
      chargedGroups.set(key,group.name);
    }
    const chosenLoc=locFor(chosenOwner);
    duplicates+=r.copies||0;
    const rawModel=r.modelConflict?'unknown':r.model??'unknown',model=opt.modelName(rawModel);
    const old=seen.get(key),signature=JSON.stringify([
      r.uncached,r.read,r.write,r.output,r.thinking,model,r.tier,
      r.time,r.turn??null,r.rootTurn??null,r.accessMode??null,Boolean(r.compact)
    ]);
    if(old){
      duplicates++;
      if(signature!==old.signature)warn('idConflict:'+chosenOwner.id+':'+(chosenLoc.line??r.step));
      old.r.models=[...new Set([...modelIds(old.r),...modelIds(r)])];
      if(r.modelConflict)old.r.modelConflict=true;
      return;
    }
    seen.set(key,{signature,r});
    for(const t of flatTurnHits)matchedTurns.add(t);
    if(group)for(const t of group.turns)if(t===r.turn||t===r.rootTurn)group.hits.add(t);
    events.push({s:chosenOwner,r,group,rawModel,locFile:chosenLoc.file,locLine:chosenLoc.line});
  }

  const diagnostic=s=>x=>warn(s.id+':'+x);
  for(const s of selected)if(s.kind==='codex')await readCodex(s,opt,collect,diagnostic(s));
  const bridgeIssues=[];
  async function collectAg(){
    for(const s of selected)if(s.kind==='ag')agInputs.push(await readAg(s,opt,diagnostic(s)));
  }
  await Promise.all([collectAg(),opt.mcp&&checkBridge(selected,opt,x=>bridgeIssues.push(x))]);
  joinAg(agInputs,opt,collect);
  const recordInputs=[];
  for(const s of selected)if(s.adapter==='records')recordInputs.push(await readRecords(s,opt,diagnostic(s)));
  joinRecords(recordInputs,opt,collect);
  bridgeIssues.forEach(warn);

  // Price the complete set of evidence once, before deciding what may be fetched.
  for(const ev of events)ev.resolution=resolveEvidence(ev.r);

  // Optional opt-in API price lookup strictly for sanitized uncataloged model IDs.
  const fetchedApiInfo={};
  if(opt.fetchMissing){
    const missingForFetch=new Set();
    for(const ev of events){
      if(ev.r.modelConflict)continue;
      const {identity,status}=ev.resolution;
      if(status!=='uncataloged'||prices.aliasNormIndex.has(identity)||prices.modelNormIndex.has(identity))continue;
      missingForFetch.add(identity);
    }
    if(missingForFetch.size){
      const {fetched,failures}=await fetchMissingRates([...missingForFetch]);
      for(const [m,info] of Object.entries(fetched)){
        // Never overwrite or shadow an existing local model or alias in any normalized form.
        const mCanon=canonicalKeyOf(m);
        if(mCanon&&(prices.modelNormIndex.has(mCanon)||prices.aliasNormIndex.has(mCanon)))continue;
        const expectedVendor=extractProvider(m),matchedProvider=extractProvider(info.matchedId);
        if(expectedVendor&&matchedProvider!==expectedVendor){
          warn('priceFetchFailed:'+m+':VENDOR_MISMATCH:'+info.matchedId);
          continue;
        }
        try{
          fetchedModels.set(m,{versions:validateVersions(m,[info.rule]),provider:matchedProvider});
          fetchedApiInfo[m]={source:info.source,matchedId:info.matchedId,url:info.url,
            ...(info.unsupportedOverride?{unsupportedOverride:true}:{}),
            ...(info.baseOnly?{baseOnly:true}:{})};
        }catch(e){
          warn('priceFetchFailed:'+m+':'+e.message);
        }
      }
      if(Object.keys(fetchedApiInfo).length){
        prices.pricingMeta.provisional=true;
        prices.pricingMeta.apiLookup=true;
        prices.pricingMeta.fetched=fetchedApiInfo;
        prices.rehash(fetchedModels);
      }
      for(const f of failures)warn('priceFetchFailed:'+f.model+':'+(f.reason||(f.reasons||[]).join('|')));
    }
  }

  // Phase 2: price and aggregate.
  const decimals=prices.decimals;
  const byModel=new Map(), coldStarts=[], minutes=new Map();
  const hints=new Map(), unpriced=new Map(), tiers=new Map(), adjust=adjustments(opt,decimals);
  let unknownTier=0, legacyFallback=0, unpricedLegacy=0, timelessCharged=0;
  const turnStats=new Map(), review=zero();
  const byRole={work:zero(),review:zero(),coordination:zero()};
  const byAccess={api:zero(),subscription:zero(),unknown:zero()};
  const total=zero(), compact=zero(), agMix=zero(), panel=zero();
  const observedAccessModes=new Set();
  for(const s of selected)s.totals=zero();

  for(const {s,r,group,rawModel,locFile,locLine,resolution:resModel} of events){
    const {identity,name:model,status}=resModel;
    const versions=status==='uncataloged'?fetchedModels.get(identity)?.versions:resModel.versions;
    const ids=status==='ambiguousPrice'||status==='ambiguousAlias'?modelIds(r).toSorted():modelIds(r);
    const where=s.id+':'+(r.step!=null?'step='+r.step:locFile+':'+locLine);
    if(r.modelConflict||status==='modelConflict')warn('modelConflict:'+where+':raw='+ids.join('|'));
    if(s.kind==='ag'&&!r.modelConflict&&!opt.unmapped(rawModel)){
      for(const id of ids.filter(opt.unmapped)){
        const hk='unmappedEnum:'+id+'->'+rawModel;
        if(!hints.has(hk))hints.set(hk,{first:where,count:0});
        hints.get(hk).count++;
      }
    }
    if(r.accessMode)observedAccessModes.add(r.accessMode);
    const {uncached,read,write,output,thinking}=r,input=uncached+read+write;
    // All token counters are non-negative subsets of raw. Check before adding to any ledger.
    if(!Number.isSafeInteger(total.raw+input+output)){
      warn('tokenCountOverflow:'+where);
      continue;
    }
    const priceAt=r.time??opt.at;
    let p=!r.modelConflict&&versions?versions.findLast(v=>v.ts<=priceAt):null;
    const long=p?.above!=null&&input>p.above;
    if(p&&[p.rates,...(long?[p.long]:[])].some(a=>!a||read&&a[1]===null||write&&a[2]===null))p=null;
    if(!p){
      const prefix=status==='vendorConflict'?'modelVendorConflict'
        :status==='ambiguousPrice'?'ambiguousModelPrice'
        :status==='ambiguousAlias'?'ambiguousModelAlias'
        :'unpriced';
      const k=prefix+':'+model+':raw='+ids.join('|');
      if(!unpriced.has(k))unpriced.set(k,where);
    }
    const costUnits=a=>{
      const u=tupleToUnits(a,decimals);
      return (uncached?BigInt(uncached)*u[0]:0n)+(read?BigInt(read)*u[1]:0n)+
        (write?BigInt(write)*u[2]:0n)+(output?BigInt(output)*u[3]:0n);
    };
    const base=p?costUnits(p.rates):0n,api=p&&long?costUnits(p.long):base;
    const largeUncached=opt.coldThreshold!==undefined&&uncached>opt.coldThreshold;
    const cold=largeUncached&&read===0;
    const x={uncached,read,write,output,knownThinking:thinking??0,unknownSplit:+(thinking==null),raw:input+output,requests:1,
      compact:+!!r.compact,cold:+cold,largeUncached:+largeUncached,long:+long,unpriced:+!p,base,api};
    if(r.tier)tiers.set(r.tier,(tiers.get(r.tier)||0)+1);
    else unknownTier++;
    adjust?.add(identity,r.tier,x);
    if(!byModel.has(model))byModel.set(model,zero());
    for(const t of [total,s.totals,byModel.get(model)])add(t,x);
    const reqAccess=r.accessMode||(opt.accessMode==='api'||opt.accessMode==='subscription'?opt.accessMode:'unknown');
    add(byAccess[reqAccess],x);
    if(r.compact)add(compact,x);
    if(group){
      add(group.totals,x);
      add(byRole[group.role],x);
      if(group.role!=='work')add(review,x);
      group.peak=Math.max(group.peak??0,input);
    }
    if(s.kind!=='ag'&&(opt.turns.length||group?.turns.length)){
      const tid=r.turn||r.rootTurn;
      const tag=[s.kind+':'+s.id,tid].join('/');
      if(!turnStats.has(tag))turnStats.set(tag,{s,id:tid,totals:zero()});
      const row=turnStats.get(tag);
      add(row.totals,x);row.peak=Math.max(row.peak??0,input);
    }
    if(s.kind==='ag'){
      const alt=Object.hasOwn(prices.legacyEnumRates||{},rawModel)&&prices.legacyEnumRates[rawModel];
      if(alt)legacyFallback++;
      if(p&&model.startsWith('gemini-')&&!alt)add(agMix,x);
      if(opt.panelComparison){
        const altUsable=alt&&!(read&&alt[1]===null)&&!(write&&alt[2]===null);
        if(alt&&!altUsable){
          unpricedLegacy++;
        }else{
          const bucket=s.id+'|'+Math.floor(r.time/60000)+'|'+(alt?rawModel:model);
          minutes.set(bucket,(minutes.get(bucket)||0n)+(alt?costUnits(alt):base));
        }
      }
    }
    if(opt.panelComparison&&(s.kind==='ag'||(s.kind==='codex'&&!r.compact)))add(panel,x);
    if(cold)coldStarts.push({source:keyOf(s),id:s.id,at:iso(r.time),model,uncached,input:locFile||r.source,line:locLine,step:r.step,
      baseUsd:p?unitsToUsd(base,decimals):null,apiUsd:p?unitsToUsd(api,decimals):null});
    if(r.time!==null){
      s.first=Math.min(s.first??r.time,r.time);s.last=Math.max(s.last??r.time,r.time);
      if(!s.latest||r.time>=s.latest.time)s.latest={time:r.time,input};
    }else{
      timelessCharged++;
      s.timelessCharged=(s.timelessCharged||0)+1;
      s.latest={time:null,input};
    }
    s.maxInput=Math.max(input,s.maxInput??0);
  }

  for(const [k,where] of unpriced)warn(k+':first='+where);
  if(!total.requests)warn('emptyWindow');
  for(const id of opt.turns)if(!matchedTurns.has(id))warn('turnNotFound:'+id);
  for(const g of opt.groups||[]){
    if(!g.totals.requests)warn('emptyGroup:'+g.name);
    for(const id of g.turns)if(!g.hits.has(id))warn('turnNotFound:'+g.name+':'+id);
  }
  const adjustment=adjust?.finish(total,warn);

  let accessMode=opt.accessMode||'unknown';
  if(observedAccessModes.size){
    const derived=observedAccessModes.size>1?'mixed':[...observedAccessModes][0];
    if(accessMode==='unknown'){
      accessMode=derived==='mixed'?'mixed':(byAccess.unknown.requests>0?'partial':derived);
    }else if(accessMode!==derived&&accessMode!=='mixed'){
      warn('accessModeConflict:'+accessMode+'|'+derived);
      accessMode='mixed';
    }
  }

  // A write-only sample has zero reference value. Keep the priced audit usable.
  const mix=agMix.raw>=500000&&agMix.raw>agMix.write?agMix:{uncached:9,read:90,output:1,write:0,raw:100};
  const ref=Number(opt.reference)||((1.5*mix.uncached+0.075*mix.read+7.5*mix.output)/mix.raw);
  const finished=t=>finish(t,ref,opt.coldThreshold,decimals);
  const concise=t=>{const {requests,compact,raw,uncached,read,write,output,baseUsd,apiUsd,baseUsdExact,apiUsdExact,unpriced,pricedBaseUsd,pricedApiUsd}=finished(t);
    return {requests,ordinary:requests-compact,compact,raw,uncached,read,write,output,baseUsd,apiUsd,baseUsdExact,apiUsdExact,...(unpriced?{unpriced,pricedBaseUsd,pricedApiUsd}:{})};};
  const ledger=opt.groups?{
    byGroup:opt.groups.map(g=>({name:g.name,role:g.role,...concise(g.totals),maxInput:g.peak??null})),
    byRole:Object.fromEntries(Object.entries(byRole).map(([role,t])=>[role,concise(t)])),
    reviewWithCoordination:concise(review)
  }:undefined;
  const byTurn=turnStats.size?[...turnStats.values()].map(({s,id,totals,peak})=>{
    const signal=s.rateSignals?.get(id);
    const {window,...rateSignals}=signal||{};
    return {source:keyOf(s),turn:id,...concise(totals),maxInput:peak,
      ...(signal?{rateSignals}:{}),...(s.bridgeSignals?.has(id)?{bridgeEvent:s.bridgeSignals.get(id)}:{})};
  }):undefined;
  const sessions=selected.map(({kind,id,role,parent,source,first,last,maxInput,latest,totals,timelessCharged:tc})=>
    ({source:kind+':'+id,kind,id,role,...(parent?{parent}:{}),first:iso(first),last:iso(last),
      ...(tc?{timelessRequests:tc}:{}),maxInput,lastInput:latest?.input,meta:source,totals:finished(totals)}));

  const hasNative=selected.some(s=>s.adapter==='native');
  const hasSupplied=selected.some(s=>s.adapter==='records');
  const usageSource=hasNative&&hasSupplied?'mixedRecords':hasSupplied?'suppliedRecords':'nativeRecords';

  const diagnostics={};
  if(opt.cockpit)diagnostics.cockpit=cockpitCoverage(opt.cockpit,selected);
  if(opt.panelComparison&&hasNative){
    const agBase=selected.filter(s=>s.kind==='ag').reduce((n,s)=>n+s.totals.base,0n);
    // Round each AG minute bucket to 4 decimal places in exact BigInt (scale 10^(6+decimals) -> 10^4 divides by 10^(2+decimals)).
    const bucketDiv=10n**BigInt(2+decimals);
    let agBucketsUnits=0n;
    for(const n of minutes.values()){
      const rounded4=(n+bucketDiv/2n)/bucketDiv;
      agBucketsUnits+=rounded4*bucketDiv;
    }
    const panelTotalUnits=(panel.base-agBase)+agBucketsUnits;
    const panelValid=!panel.unpriced&&!unpricedLegacy;
    diagnostics.panelComparison={
      legacyFallback,
      ...(unpricedLegacy?{unpricedLegacy}:{}),
      raw:panel.raw,
      requests:panel.requests,
      baseUsd:panelValid?unitsToUsd(panelTotalUnits,decimals):null,
      baseUsdExact:panelValid?unitsToExactDecimal(panelTotalUnits,decimals):null,
      legacyEnumDigest:prices.legacyDigest
    };
  }

  const scopeOptions={};
  if(opt.dbOnly)scopeOptions.dbOnly=true;

  const recordSources={};
  for(const s of selected){
    if(s.adapter!=='records')continue;
    const k=keyOf(s),meta=recordMetaByKey.get(k);
    recordSources[k]=meta.path==='-'?{format:meta.format,input:'stdin'}:{format:meta.format,pathDigest:meta.pathDigest};
  }
  const sortedRecordSources=Object.keys(recordSources).length
    ?Object.fromEntries(Object.keys(recordSources).sort().map(k=>[k,recordSources[k]]))
    :undefined;

  // Pin the selection, not the moving tail of an open accounting window.
  const scope={
    ...(opt['stage-id']!=null?{stageId:opt['stage-id'],jobId:opt['job-id']??null}:{}),
    priceRevision:prices.revision,
    priceDigest:prices.digest,
    ...(prices.pricingMeta.provisional?{provisional:true}:{}),
    ...(timelessCharged>0?{timeless:true}:{}),
    sources:sessions.map(keyOf).sort(),
    ...(sortedRecordSources?{recordSources:sortedRecordSources}:{}),
    ...(Object.keys(scopeOptions).length?{options:scopeOptions}:{}),
    ...(!opt.groups?{from:iso(opt.start),to:iso(opt.end)}:{}),
    ...(opt.turns.length?{turns:[...new Set(opt.turns)].sort()}:{}),
    ...(opt.groups?{groups:opt.groups.map(g=>({
      name:g.name,
      role:g.role,
      sources:[...g.sources].sort(),
      ...(Number.isFinite(g.start)?{from:iso(g.start)}:{}),
      ...(Number.isFinite(g.end)?{to:iso(g.end)}:{}),
      ...(g.turns.length?{turns:[...g.turns].sort()}:{})
    })).sort((a,b)=>a.name<b.name?-1:1)}:{})
  };
  const scopeDigest=hash(scope);
  const meteredThrough=timelessCharged>0?null:iso(sessions.reduce((last,s)=>s.last?Math.max(last,Date.parse(s.last)):last,-Infinity));
  const accessCounts={api:byAccess.api.requests,subscription:byAccess.subscription.requests,unknown:byAccess.unknown.requests};
  const hasKnownAccess=accessCounts.api>0||accessCounts.subscription>0;
  const byAccessSummary=accessMode==='mixed'||accessMode==='partial'
    ?Object.fromEntries(Object.entries(byAccess).filter(([,t])=>t.requests>0).map(([k,t])=>{
      const f=finished(t);
      return [k,{requests:f.requests,raw:f.raw,baseUsd:f.baseUsd,apiUsd:f.apiUsd}];
    }))
    :undefined;
  const billing={
    basis:prices.pricingMeta.provisional?'provisionalApiReference':'standardListEquivalent',
    accessMode,
    ...(hasKnownAccess?{accessModeCounts:accessCounts}:{}),
    ...(byAccessSummary?{byAccessMode:byAccessSummary}:{}),
    paymentUsd:null,
    creditsCharged:null,
    quotaPercent:null
  };
  const notes=[...hints].map(([k,x])=>k+':count='+x.count+':first='+x.first);
  if(Object.values(fetchedApiInfo).some(v=>v.baseOnly))
    notes.unshift('baseOnlyEstimate:unresolved API overrides may change the price. See pricing.fetched');
  if(accessMode!=='api'&&opt.accessMode!=='api'&&selected.some(s=>s.kind==='codex'&&s.totals.long>0&&s.totals.api>s.totals.base))
    notes.unshift('codexLoginNoLongMultiplier:For Codex signed in with ChatGPT, use baseUsd/baseEquivalent for comparison and omit apiUsd unless comparing API billing. The apiUsd long-context surcharge applies only to API billing.');
  if(prices.pricingMeta.provisional)notes.push('provisionalApiPricing:verify against official vendor pricing.md before formal billing or gate binding');

  return {
    schemaVersion:'2',
    ok:!warnings.length,
    ...(warnings.length?{partial:true}:{}),
    priceRevision:prices.revision,
    pricing:prices.pricingMeta,
    scope,
    scopeDigest,
    meteredThrough,
    usageSource,
    billing,
    reference:{usdPerMillion:ref,basis:opt.reference?'fixed':mix===agMix?'recognizedGeminiMix':'fallback9/90/1'},
    serviceTiers:{counts:Object.fromEntries(tiers),missing:unknownTier},
    ...(adjustment?{adjustment}:{}),
    totals:finished(total),
    compactions:finished(compact),
    duplicates,
    ...(ledger?{ledger}:{}),
    ...(byTurn?{byTurn}:{}),
    byModel:Object.fromEntries([...byModel].map(([k,v])=>[k,finished(v)])),
    sessions,
    coldThreshold:opt.coldThreshold??null,
    coldStarts,
    ...(Object.keys(diagnostics).length?{diagnostics}:{}),
    notes,
    warningCount:warnings.length,
    warnings
  };
}

function compactReport(report,output){
  const details=output||'Use --output NEW_FILE for complete JSON';
  if(report.mode==='prices'){
    return output?{...report,details}:report;
  }
  if(report.mode){
    const {candidates,projects,warnings,...core}=report;
    return {...core,projects:projects.slice(0,12),candidates:candidates?.slice(0,6),
      truncated:projects.length>12||candidates?.length>6,warnings:(warnings||[]).slice(0,6),details};
  }
  const {byModel,sessions,coldStarts,warnings,ledger,byTurn,diagnostics,scope,notes,...core}=report;
  const summary=t=>({requests:t.requests,raw:t.raw,compact:t.compact,long:t.long,unpriced:t.unpriced,
    baseUsd:t.baseUsd,apiUsd:t.apiUsd,pricedBaseUsd:t.pricedBaseUsd,pricedApiUsd:t.pricedApiUsd});
  const cost=t=>t.baseUsd??t.pricedBaseUsd??0;
  const top=Object.entries(byModel).sort((a,b)=>cost(b[1])-cost(a[1]));
  const compactDiagnostics=diagnostics?{
    ...(diagnostics.cockpit?(()=>{const {checks,notes:cacheNotes,...freshness}=diagnostics.cockpit;return {cockpit:{...freshness,notes:cacheNotes?.slice(0,6)}};})():{}),
    ...(diagnostics.panelComparison?{panelComparison:diagnostics.panelComparison}:{})
  }:undefined;
  const first=new Map();
  for(const w of warnings){
    const category=w.replace(/^[a-f0-9-]{36}:/i,'').split(':',1)[0];
    const detail=category==='unpriced'?w.split(':first=')[0]:category==='modelConflict'?w.split(':raw=')[1]:'';
    if(!first.has(category+detail))first.set(category+detail,w);
  }
  return {
    ...core,
    ...(compactDiagnostics&&Object.keys(compactDiagnostics).length?{diagnostics:compactDiagnostics}:{}),
    ...(ledger?{ledger:{
      byGroup:ledger.byGroup.slice(0,20),
      ...(ledger.byGroup.length>20?{byGroupTruncated:true}:{}),
      byRole:ledger.byRole,
      reviewWithCoordination:ledger.reviewWithCoordination
    }}:{}),
    ...(byTurn?{selectedTurnCount:byTurn.length}:{}),
    sessionCount:sessions.length,
    modelCount:top.length,
    models:top.slice(0,12).map(([id])=>id),
    byModel:Object.fromEntries(top.slice(0,12).map(([id,t])=>[id,summary(t)])),
    topSessions:[...sessions].sort((a,b)=>cost(b.totals)-cost(a.totals)).slice(0,5)
      .map(s=>({source:s.source,kind:s.kind,id:s.id,...summary(s.totals)})),
    noteCount:notes.length,
    notes:notes.slice(0,6),
    warnings:[...first.values()].slice(0,8),
    details
  };
}

try {
  const opt=options(),report=opt.listPrices?listPricesReport(opt):opt.preview?preview(opt):await audit(opt);
  if(opt.output)fs.writeFileSync(opt.output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  const encode=x=>JSON.stringify(x,null,opt.pretty?2:0);
  if(report.mode==='prices'){
    if(opt.output){
      const {models,...brief}=report;
      console.log(encode({...brief,details:opt.output}));
    }else{
      console.log(encode(report));
    }
  }else{
    const jsonText=opt.output||report.sessions?.length>20||report.byTurn?.length>20||report.candidates?.length>20?null:encode(report);
    let out=jsonText;
    if(!out||out.length>14000){
      const summary=compactReport(report,opt.output);
      out=encode(summary);
      if(out.length>14000){
        const {schemaVersion,mode,ok,totals,billing,pricing,coldThreshold,reference,sessionCount,candidateCount,projectCount,warningCount,warnings,details}=summary;
        out=encode({schemaVersion,mode,ok,totals,billing,pricing,coldThreshold,reference,sessionCount,candidateCount,projectCount,warningCount,
          ...(summary.notes?.[0]?.startsWith('codexLoginNoLongMultiplier:')?{noteCount:summary.noteCount,notes:[summary.notes[0]]}:{}),
          warnings:(warnings||[]).slice(0,4).map(w=>w.slice(0,512)),truncated:true,details});
      }
    }
    console.log(out);
  }
  if(!report.ok){console.error(opt.preview?'Incomplete preview. Check index availability and selector.':'Partial audit. Check warnings and input coverage.');process.exitCode=1;}
}catch(e){console.error('audit-cost: '+e.message+' (see --help)');process.exitCode=2;}
