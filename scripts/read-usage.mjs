// Offline readers. Keep inference payloads, account identities and response IDs out of reports.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {createZstdDecompress,zstdDecompressSync} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const kindRe = /^[a-z][a-z0-9_-]{0,31}$/;
export const idRe = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
const turnRe = /^[a-z0-9_.:-]{1,128}$/i;
const isoTzRe = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const integer = n => Number.isSafeInteger(n) && n >= 0;
const normalizeTurn = v => typeof v==='string'&&uuid.test(v.trim())?v.trim().toLowerCase():undefined;
const normalizeGenericTurn = v => {
  if(typeof v!=='string')return undefined;
  const t=v.trim();
  if(!turnRe.test(t))return undefined;
  return uuid.test(t)?t.toLowerCase():t;
};
export const names = dir => fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
const count = (s,k,n=1) => { s[k]=(s[k]||0)+n; };

export function parseTimestamp(v){
  if(typeof v==='number'){
    if(!Number.isFinite(v)||v<=0)return NaN;
    // Truncate downward to millisecond precision, matching Date.parse() on sub-ms ISO strings.
    const ms=v<1e11?Math.floor(v*1000):Math.floor(v);
    return Number.isSafeInteger(ms)&&ms>0&&ms<8.64e15?ms:NaN;
  }
  if(typeof v!=='string')return NaN;
  const s=v.trim();
  if(!isoTzRe.test(s))return NaN;
  const ts=Date.parse(s);
  return Number.isFinite(ts)&&new Date(s.slice(0,10)).toISOString().slice(0,10)===s.slice(0,10)?ts:NaN;
}

export function query(file, fn, warn) {
  if (!fs.existsSync(file)) return false;
  let db;
  try {
    // Opening an offline WAL-mode DB normally can create -shm and -wal files.
    const wal = fs.statSync(file+'-wal',{throwIfNoEntry:false})?.size;
    if (wal && !fs.existsSync(file+'-shm')) {
      warn('walWithoutShm'); return false;
    }
    const uri = pathToFileURL(file).href+'?mode=ro'+(wal?'':'&immutable=1');
    db = new DatabaseSync(uri,{readOnly:true,allowExtension:false});
    // Immutable conversation DBs interleave small metadata with large blobs.
    // Let the OS read the referenced pages directly, never map an active WAL.
    if(!wal&&file.endsWith('.db'))db.exec('PRAGMA mmap_size=268435456');
    db.exec('PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; BEGIN');
    fn(db);
    return true;
  } catch(e) { warn('sqlite:'+path.basename(file)+':'+(e.code||'schema')); return false; }
  finally { db?.close(); }
}

async function readLines(file, visit, warn, parse=JSON.parse) {
  const before=fs.statSync(file), size=256*1024;
  const stream=fs.createReadStream(file,{highWaterMark:size});
  const data=file.endsWith('.zst')?stream.pipe(createZstdDecompress({chunkSize:size})):stream;
  if(data!==stream) stream.on('error', e=>data.destroy(e));
  const lines=createInterface({input:data,crlfDelay:Infinity});
  let n=0, failed;
  try {
    // Avoid per-line async iteration on large mirrors. Validate even non-metering rows.
    lines.on('line',line=>{
      n++;
      if(failed||!line.trim())return;
      let row;
      try {row=parse(line.charCodeAt(0)===0xfeff?line.slice(1):line);}
      catch {warn('invalidJSON:'+path.basename(file)+':'+n);return;}
      if(!row || typeof row!=='object'||Array.isArray(row)){warn('invalidRow:'+n);return;}
      try {visit(row,n);}catch(e){failed=e;}
    });
    await once(lines,'close');
    if(!failed){
      const after=fs.statSync(file);
      if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ino!==after.ino)warn('changedDuringRead:'+path.basename(file));
    }
  } catch(e) {warn('read:'+path.basename(file)+':'+n+':'+(e.code||e.name));}
  finally {lines.close();stream.destroy();data.destroy();}
  // Propagate business errors (e.g. overlappingGroups) consistently with JSON/stdin readers.
  if(failed)throw failed;
}

const rolloutId=name=>name.match(/^rollout-.*?([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:_.*)?\.jsonl(?:\.zst)?$/i)?.[1].toLowerCase();
// Only index filenames and relationship columns. No prompt/title search, no account queries.
export function inventory(opt, warn) {
  const agRoot=path.resolve(opt.brain,'..'), dbRoot=path.join(agRoot,'conversations');
  const agRequested=opt.sources.filter(x=>x.kind==='ag').map(x=>x.id);
  const codexRequested=opt.sources.filter(x=>x.kind==='codex').map(x=>x.id);
  const agNames=new Set(), codexNames=new Set(), edges=[], files=new Map(), indexed=new Map();
  const excluded=new Set(opt.exclude);
  if(agRequested.length) {
    for(const name of names(opt.brain)) if(uuid.test(name)) agNames.add(name);
    for(const name of names(dbRoot)) if(name.endsWith('.db') && uuid.test(name.slice(0,-3))) agNames.add(name.slice(0,-3));
    if(opt.children) {
      const ok=query(path.join(agRoot,'conversation_summaries.db'), db=>{
        for(const [table,column,role] of [['conversation_summaries','parent_conversation_id','subagent'],['conversation_parents','parent_id','related']]) {
          try{
            for(const r of db.prepare('SELECT conversation_id AS id,'+column+' AS parent FROM '+table+' WHERE '+column+' IS NOT NULL').iterate())
              if(uuid.test(r.id)&&uuid.test(r.parent)) edges.push({kind:'ag',id:r.id,parent:r.parent,role});
          }catch{warn('missingIndex:'+table);}
        }
      },warn);
      if(!ok) warn('agRelationsUnavailable');
    }
  }
  function index(dir) {
    if(!fs.existsSync(dir)) return;
    for(const e of fs.readdirSync(dir,{withFileTypes:true})){
      const file=path.join(dir,e.name);
      if(e.isDirectory()) {index(file);continue;}
      const id=rolloutId(e.name);
      if(!id)continue;
      codexNames.add(id);
      if(!files.has(id))files.set(id,new Set());
      files.get(id).add(file);
    }
  }
  if(codexRequested.length) {
    for(const folder of ['sessions','archived_sessions']) index(path.join(opt.home,folder));
    let edgeIndex=false;
    for(const file of names(opt.home).filter(s=>/^state_\d+\.sqlite$/.test(s))){
      query(path.join(opt.home,file),db=>{
        for(const r of db.prepare('SELECT id,rollout_path FROM threads').iterate()){
          if(!uuid.test(r.id))continue;
          const id=r.id.toLowerCase();
          codexNames.add(id);
          if(r.rollout_path){
            if(!indexed.has(id))indexed.set(id,new Set());
            indexed.get(id).add(r.rollout_path);
          }
        }
        if(opt.children) {
          for(const r of db.prepare('SELECT parent_thread_id AS parent,child_thread_id AS id FROM thread_spawn_edges').iterate())
            if(uuid.test(r.id)&&uuid.test(r.parent)) edges.push({kind:'codex',...r,role:'subagent'});
          edgeIndex=true;
        }
      },warn);
    }
    if(opt.children&&!edgeIndex)warn('codexRelationsUnavailable');
  }
  for(const edge of edges) (edge.kind==='ag'?agNames:codexNames).add(edge.id);
  function select(kind,requested,all) {
    const out=new Map();
    for(const prefix of requested){
      const list=[...all].filter(n=>n.startsWith(prefix));
      if(list.length>1)throw Error('Ambiguous '+kind+' prefix '+prefix+'; supply full UUID');
      const id=list[0]||prefix;
      if(!uuid.test(id)) throw Error('Unknown '+kind+' prefix '+prefix+'; check root and ID');
      out.set(id,{kind,id,role:'explicit',adapter:'native'});
    }
    if(opt.children) for(const id of out.keys()) for(const e of edges)
      if(e.kind===kind && e.parent===id && !out.has(e.id) && !excluded.has(kind+':'+e.id))
        out.set(e.id,{...e,adapter:'native'});
    return [...out.values()];
  }
  const recordMap=new Map();
  for(const rec of opt.records||[]){
    const key=rec.kind+':'+rec.id;
    if(recordMap.has(key))throw Error('Duplicate record source: '+key);
    recordMap.set(key,{kind:rec.kind,id:rec.id,role:'explicit',adapter:'records',file:rec.path,format:rec.format});
  }
  const list=[
    ...select('ag',agRequested,agNames),
    ...select('codex',codexRequested,codexNames),
    ...recordMap.values()
  ];
  const seenKeys=new Set();
  for(const s of list) {
    const key=s.kind+':'+s.id;
    if(seenKeys.has(key))throw Error('Duplicate source: '+key);
    seenKeys.add(key);
    if(excluded.has(key)) throw Error('Explicit selection also excluded: '+key);
    if(s.adapter==='records')continue;
    if(s.kind==='ag')s.db=path.join(dbRoot,s.id+'.db');
    else if(s.kind==='codex') {
      const matches=files.get(s.id)||new Set();
      s.indexed=indexed.has(s.id);
      for(let p of indexed.get(s.id)||[]){
        if(rolloutId(path.basename(p))!==s.id){warn(s.id+':indexThreadMismatch');continue;}
        if(!fs.existsSync(p))p=p.endsWith('.zst')?p.slice(0,-4):p+'.zst';
        if(!fs.existsSync(p)){
          if(![...matches].some(f=>path.basename(f,'.zst')===path.basename(p,'.zst')))warn(s.id+':indexedRolloutMissing');
          continue;
        }
        if(!matches.has(p)&&![...matches].some(f=>path.basename(f)===path.basename(p)&&
           fs.realpathSync.native(f)===fs.realpathSync.native(p)))matches.add(p);
      }
      s.files=[...matches].sort();
    }
  }
  return list;
}

// A narrow Protobuf wire reader, deliberately limited to the metering fields.
function fields(bytes, keep) {
  const buf=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const out={};let i=0;
  function int(){
    let v=0;
    for(let shift=0;shift<=63 && i<buf.length;shift+=7) {
      const c=buf[i++];v+=(c&127)*2**shift;
      if(c<128)return v;
    }
    throw Error('varint');
  }
  while(i<buf.length){
    const tag=int(), key=tag>>>3, wire=tag&7;
    let val;
    if(wire===0)val=int();
    else if(wire===2) {const n=int();val=buf.subarray(i,i+n);i+=n;}
    else if(wire===1||wire===5)i+=wire===1?8:4;
    else throw Error('wire');
    if(i>buf.length || key===0)throw Error('truncated');
    if(keep.includes(key)&&val!==undefined)out[key]=val;
  }
  return out;
}
function stepUsage(buf) {
  if(!buf)return;
  const f=fields(buf,[1,9,11]);
  if(!f[9])return;
  const u=fields(f[9],[1,2,3,4,5,7,9,10]);
  const thinking=u[9]??(u[10]!=null||!u[3]?0:null),output=u[10]!=null?u[10]+thinking:(u[3]??thinking??0);
  if(!output&&!u[2]&&!u[4]&&!u[5])return;
  const ts=fields(f[1],[1,2]);
  return {time:ts[1]*1000,ms:Math.floor((ts[2]??0)/1e6),model:String(u[1]??f[11]??'unknown'),
    identity:u[7]?.toString().trim(),uncached:u[2]??0,read:u[5]??0,write:u[4]??0,output,thinking,
    mismatch:u[3]!=null&&u[3]!==output};
}
const usageFields=['uncached','read','write','output','thinking'];
function partialUsage(x){
  const raw={uncached:x.input_tokens,read:x.cache_read_tokens,write:x.cache_write_tokens,output:x.output_tokens,
    thinking:x.thinking_tokens??x.reasoning_output_tokens};
  const out={};
  for(const k of usageFields)if(raw[k]!=null)out[k]=raw[k];
  return out;
}
function partialConflict(row,target){
  return row.compact!==target.compact||
    usageFields.some(k=>Object.hasOwn(row.known,k)&&target[k]!=null&&target[k]!==row.known[k])||
    (Object.hasOwn(row.known,'thinking')&&target.output!=null&&row.known.thinking>target.output);
}
function valid(r,allowTimeless=false) {
  const timeOk=allowTimeless&&r.time===null?true:integer(r.time);
  return timeOk && [r.uncached,r.read,r.write,r.output].every(integer) &&
    integer(r.uncached+r.read+r.write+r.output) &&
    (r.thinking==null||integer(r.thinking)&&r.thinking<=r.output);
}
const vector = r => [r.uncached,r.read,r.write,r.output].join(',');
const coord = r => r.step+':'+r.time;
const second = r => r.step+':'+Math.floor(r.time/1000);
const agKey = r => coord(r)+':'+vector(r);

// Keep all raw evidence across mirrors and shared IDs. An unrecognised
// integer supplies no contrary identity. Two distinct *resolved* names do.
function mergeModel(row,other,opt) {
  if(!other.models&&!row.models&&row.model===other.model)return;
  const models=[...new Set([...(row.models||[row.model]),...(other.models||[other.model])]
    .filter(x=>opt.modelName(x)!=='unknown').map(String))];
  row.models=models;
  const named=models.filter(x=>!opt.unmapped(x));
  row.model=named[0]??models[0];
  row.modelConflict=new Set(named.map(opt.modelName)).size>1;
}

// Thread settings and latency are not evidence of the delivered service tier.
function requestTier(p){
  const tiers=new Set([p.service_tier,p.serviceTier,p.speed_mode,p.speed,p.usage?.service_tier,p.message?.usage?.service_tier,p.response?.service_tier]
    .filter(v=>typeof v==='string'&&/^[a-z0-9_.-]{1,40}$/i.test(v)&&!/^(unknown|auto)$/i.test(v))
    .map(v=>v.toLowerCase()));
  return tiers.size===1?[...tiers][0]:undefined;
}
function mergeTier(row,other,warn){
  if(row.tier&&other.tier&&row.tier!==other.tier){
    warn('tierConflict:'+row.tier+'|'+other.tier);
    row.ambiguousTier=true;
  }
  row.tier=row.ambiguousTier?undefined:row.tier??other.tier;
}

export async function readAg(s,opt,warn) {
  const info=s.source={}, local=new Map(), dbRows=[], links=new Map(), seenSteps=new Map();
  const missing=new Map(),times=new Map();
  const sKey=s.kind+':'+s.id;
  const dir=path.join(opt.brain,s.id,'.system_generated','logs');
  for(const name of ['transcript.jsonl','transcript_full.jsonl']){
    const file=path.join(dir,name);
    if(!fs.existsSync(file))continue;
    info[name]=0;
    let creating=false, sending=false;
    await readLines(file,(x,line)=>{
      info[name]=line;
      const step=x.step_index,time=Date.parse(x.created_at);
      if(integer(step))info.firstStep=Math.min(info.firstStep??step,step);
      if(opt.discover && x.type==='GENERIC' && (sending||creating)) {
        const text=String(x.content||'');
        if(creating) for(const m of text.matchAll(/"(?:rootConversationId|conversationId|id)"\s*:\s*"([a-f0-9-]{36})"/gi))
          if(uuid.test(m[1])&&m[1]!==s.id)links.set(m[1],'peerReceipt');
        if(sending) for(const m of text.matchAll(/"threadId"\s*:\s*"([a-f0-9-]{36})"/gi))
          if(uuid.test(m[1]))links.set(m[1],'codexReceipt');
      }
      if(x.type==='PLANNER_RESPONSE')creating=sending=false;
      if(x.tool_calls && opt.discover && time>=opt.start && time<opt.end){
        for(const {name,args} of x.tool_calls) {
          if(name==='run_command' && args?.CommandLine?.includes('CreateConversation'))creating=true;
          if(/^codex_(send|steer|review)$/.test(args?.ToolName))sending=true;
          const target=args?.Recipient||args?.Arguments?.threadId;
          if(uuid.test(target)&&(name==='send_message'||/^codex_(send|steer|review)$/.test(args?.ToolName)))
            links.set(target,name==='send_message'?'peer':'codex');
        }
      }
      if((x.type==='PLANNER_RESPONSE'||x.type==='CHECKPOINT')&&(x.input_tokens==null||x.output_tokens==null)){
        if(!integer(step)||!integer(time)){warn('missingUsageIdentity:'+name+':'+line);return;}
        const known=partialUsage(x);
        if(Object.values(known).some(v=>!integer(v))||
           Object.hasOwn(known,'thinking')&&Object.hasOwn(known,'output')&&known.thinking>known.output){
          warn('invalidUsage:'+name+':'+line);return;
        }
        if(time>=opt.start&&time<opt.end&&(!opt.groups||opt.groups.some(g=>g.sources.includes(sKey)&&time>=g.start&&time<g.end))){
          const row={step,time,model:x.model,tier:requestTier(x),source:name,line,compact:x.type==='CHECKPOINT',known};
          const key=coord(row),prev=missing.get(key);
          if(prev){
            mergeModel(prev,row,opt);mergeTier(prev,row,warn);
            if(prev.compact!==row.compact||usageFields.some(k=>Object.hasOwn(prev.known,k)&&Object.hasOwn(known,k)&&prev.known[k]!==known[k])){
              prev.inconsistent=true;warn('mirrorConflict:'+name+':'+line);
            }
            const wasEmpty=!Object.keys(prev.known).length;
            for(const [k,v] of Object.entries(known))if(!Object.hasOwn(prev.known,k))prev.known[k]=v;
            if(wasEmpty&&Object.keys(prev.known).length){prev.source=name;prev.line=line;}
          }else missing.set(key,row);
        }
        return;
      }
      if(x.input_tokens==null && x.output_tokens==null && x.cache_read_tokens==null && x.cache_write_tokens==null)return;
      const row={step,time,model:x.model,tier:requestTier(x),source:name,line,compact:x.type==='CHECKPOINT',
        uncached:x.input_tokens,read:x.cache_read_tokens??0,write:x.cache_write_tokens??0,
        output:x.output_tokens,thinking:x.thinking_tokens??x.reasoning_output_tokens??null};
      if(!integer(step)||!valid(row)) {warn('invalidUsage:'+name+':'+line);return;}
      const key=coord(row), old=local.get(key);
      if(old){
        if(row.time!==old.time||row.compact!==old.compact||vector(row)!==vector(old)||
           row.thinking!=null&&old.thinking!=null&&row.thinking!==old.thinking)warn('mirrorConflict:'+name+':'+line);
        else {count(info,'mirrorRows');old.thinking??=row.thinking;}
        mergeModel(old,row,opt);mergeTier(old,row,warn);return;
      }
      if(seenSteps.has(step))count(info,'reusedSteps');
      seenSteps.set(step,time);
      local.set(key,row);
    },warn);
  }
  // Most transcripts round to seconds, whereas DB timestamps include nanos.
  // Preserve distinct logged milliseconds on a reused index. Resolve a DB
  // copy only against the same second and, for collisions, exact milliseconds.
  for(const rows of [local,missing])for(const r of rows.values()){
    const key=second(r);
    if(!times.has(key))times.set(key,new Set());
    times.get(key).add(r.time);
  }
  info.db=query(s.db,db=>{
    for(const x of db.prepare('SELECT idx,step_type,metadata FROM steps ORDER BY idx').iterate()){
      let row;
      try {row=stepUsage(x.metadata);} catch {warn('invalidProto:'+x.idx);continue;}
      if(!row)continue;
      if(row.mismatch||!valid(row)){warn('invalidDBUsage:'+x.idx);continue;}
      row.step=x.idx;
      const stamps=times.get(second(row));
      if(stamps&&!(stamps.size===1&&stamps.has(row.time))){
        const exact=row.time+row.ms;
        if(stamps.has(exact))row.time=exact;
        else if(stamps.size===1&&!row.ms)row.time=stamps.values().next().value;
        else {warn('ambiguousDBTime:step='+x.idx);continue;}
      }
      dbRows.push({...row,compact:x.step_type===23,source:'steps'});
    }
  },warn);
  if(info.db)info.dbRows=dbRows.length;
  info.logRows=local.size;
  if(missing.size){
    info.noUsageRows=missing.size;
    const indexed=new Map(dbRows.map(d=>[coord(d),d]));
    for(const [key,row] of missing){
      const {known,inconsistent,...meta}=row;
      if(local.has(key)){
        const full=local.get(key);
        if(!inconsistent&&partialConflict(row,full))warn('mirrorConflict:'+row.source+':'+row.line);
        else if(!inconsistent&&Object.hasOwn(known,'thinking')&&full.thinking==null)full.thinking=known.thinking;
        mergeModel(full,meta,opt);mergeTier(full,meta,warn);continue;
      }
      const d=indexed.get(key);
      if(d && d.compact===row.compact){
        if(inconsistent||partialConflict(row,d)){
          if(!inconsistent)warn('dbConflict:'+row.line);
          local.set(key,{...d,...meta,dbConflict:true});
          continue;
        }
        mergeModel(meta,d,opt);
        local.set(key,{...d,...meta,thinking:d.thinking??known.thinking??null});
        count(info,'dbRecovered');
      }else{
        count(info,'unresolvedUsage');
        warn('missingTokenFields:step='+row.step+':time='+new Date(row.time).toISOString());
      }
    }
  }
  if(!local.size&&!dbRows.length)warn('missingUsage');
  if(opt.discover)info.candidates=[...links].map(([id,via])=>({id,via}));
  return {s,local,dbRows,warn};
}

// A rollback may reuse the same index. A side conversation may have a DB clone
// with thousands of parent messages and a transcript containing only new steps.
export function joinAg(inputs,opt,emit) {
  const catalog=new Map(),done=new Set(),models=new Map(),origins=new Map();
  // Only a shared message ID establishes common history. A step/time/token
  // collision with a different conversation's own log is never a copy link.
  for(const input of inputs){
    input.peers=new Set();
    input.owned=new Map(input.dbRows.map(r=>[coord(r),r]));
    for(const d of input.dbRows){
      if(!d.identity)continue;
      const key=agKey(d), origin=origins.get(d.identity);
      if(origin){
        if(origin!==input){input.peers.add(origin);origin.peers.add(input);}
        const known=models.get(d.identity);
        if(known.vector!==vector(d)||known.time!==d.time)input.warn('idConflict:step='+d.step);
        mergeModel(known,d,opt);
      }else{
        origins.set(d.identity,input);
        models.set(d.identity,{model:d.model,vector:vector(d),time:d.time});
      }
      if(!input.local.has(coord(d))){
        if(!catalog.has(key))catalog.set(key,[]);
        catalog.get(key).push({input,d});
      }
    }
  }
  // Resolve identities and model conflicts before emitting the first copy.
  for(const {s,local,owned,peers,warn} of inputs) {
    const info=s.source;
    for(const [key,r] of local) {
      if(r.dbConflict)continue;
      let d=owned.get(key);
      if(d && vector(d)!==vector(r)){warn('dbConflict:'+r.line);r.dbConflict=true;continue;}
      if(!d){
        const matches=(catalog.get(agKey(r))||[]).filter(x=>peers.has(x.input));
        d=matches[0]?.d;
        if(matches.some(x=>x.d.identity!==d.identity)){warn('ambiguousDB:'+r.line);d=null;}
        if(d)count(info,'crossMatched');
      }
      if(d){
        mergeModel(r,d,opt);
        if(r.thinking!=null&&d.thinking!=null&&r.thinking!==d.thinking)warn('thinkingConflict:step='+r.step);
        r.thinking=d.thinking??r.thinking;
        if(d.identity){
          r.identity=d.identity;
          done.add(d.identity);
          mergeModel(models.get(d.identity),r,opt);
        }
      }else count(info,'logOnly');
    }
  }
  function charge(s,r){
    if(r.identity)mergeModel(r,models.get(r.identity),opt);
    const key=r.identity?JSON.stringify(['ag','id',r.identity]):JSON.stringify(['ag','local',s.id,r.step,r.time,r.uncached,r.read,r.write,r.output]);
    emit(s,r,key);
  }
  for(const {s,local} of inputs)for(const r of local.values())if(!r.dbConflict)charge(s,r);
  for(const {s,local,dbRows,warn} of inputs) {
    const info=s.source;
    for(const d of dbRows) {
      if(local.has(coord(d))) continue;
      if(done.has(d.identity)||d.step<info.firstStep){count(info,'inheritedOrShared');continue;}
      if(!local.size&&!opt.dbOnly){count(info,'unattributedDB');continue;}
      if(!local.size)count(info,'dbOnlyOptIn');
      count(info,'dbSupplement');
      charge(s,d);
    }
    if(info.unattributedDB)warn('dbWithoutOwnLog');
    if(!local.size&&dbRows.length&&!info.unattributedDB&&!info.dbOnlyOptIn) info.inheritedOnly=true;
  }
}

function codexUsage(u, at, warn) {
  if(!u)return;
  const input=u.input_tokens, read=u.cached_input_tokens??0, write=u.cache_write_input_tokens??0;
  const output=u.output_tokens, thinking=u.reasoning_output_tokens??null;
  if(input===0 && output===0)return; // Context size after compaction is not usage.
  const row={...at,uncached:input-read-write,read,write,output,thinking};
  if(!valid(row)||!integer(input)||u.total_tokens!=null && input+output!==u.total_tokens){
    warn('invalidUsage:'+at.file+':'+at.line);return;
  }
  return row;
}
function delta(now, prior) {
  if(!now||!prior)return;
  const v={};
  for(const key of ['input_tokens','cached_input_tokens','cache_write_input_tokens','output_tokens','reasoning_output_tokens','total_tokens']){
    if(now[key]==null && prior[key]==null)continue;
    if(!integer(now[key])||!integer(prior[key])||now[key]<prior[key])return;
    v[key]=now[key]-prior[key];
  }
  return v;
}
export async function readCodex(s,opt,emit,warn) {
  const info=s.source={indexed:s.indexed,files:s.files.length};
  const compactions=new Set(), records=[], legacy=[], turns=new Set(), tokens=new Set(),contexts=new Map();
  if(!s.files.length)warn('rolloutMissing');
  for(const file of s.files){
    if(file.endsWith('.zst'))count(info,'zstd');
    const filename=path.basename(file);
    let model,turn,rootTurn,prior,foreign=false;
    function record(p,at,embedded=false){
      if(!p)return;
      if((p.thread_id||p.session_id||s.id)!==s.id){count(info,'foreignRecords');return;}
      if(embedded&&(!p.response_id||p.response_id!==at.compactId))return;
      if(!p.usage){warn('missingRecordUsage:'+at.line);return;}
      if(!p.usage.input_tokens&&!p.usage.output_tokens){warn('emptyRecordUsage:'+filename+':'+at.line);return;}
      const hasTurn=p.turn_id!=null,pTurn=hasTurn?normalizeTurn(p.turn_id):undefined;
      const sameTurn=!hasTurn||!turn||pTurn===turn;
      const hasRoot=p.root_turn_id!=null,pRoot=hasRoot?normalizeTurn(p.root_turn_id):undefined;
      const r=codexUsage(p.usage,{...at,model:p.model||(sameTurn?model:undefined),
        explicitModel:!!p.model,tier:requestTier(p),turn:hasTurn?pTurn:turn,
        rootTurn:hasRoot?pRoot:(sameTurn?rootTurn:undefined)},warn);
      if(!r)return;
      if(!p.response_id) warn('noResponseId:'+at.file+':'+at.line);
      if(!p.model)count(info,'contextModel');
      if(r.turn)turns.add(r.turn);
      if(r.rootTurn)turns.add(r.rootTurn);
      records.push({...r,source:embedded?'compacted':'record',id:p.response_id});
    }
    await readLines(file,(x,line)=>{
      if(!['session_meta','turn_context','event_msg','token_usage_record','compacted'].includes(x.type))return;
      const p=x.payload||{};
      if(x.type==='event_msg'&&!['task_started','token_count','thread_settings_applied'].includes(p.type))return;
      const at={time:Date.parse(x.timestamp),line,file:filename};
      if(x.type==='session_meta'){
        foreign=(p.id||p.session_id||s.id)!==s.id;
        if(foreign)warn('sessionIdMismatch:'+at.file);
        if(p.forked_from_id)info.forkedFrom=p.forked_from_id;
        model=p.model;turn=rootTurn=prior=undefined;
        return;
      }
      if(foreign)return;
      if(x.type==='turn_context'||x.type==='event_msg'&&p.type==='task_started'){
        const nextTurn=normalizeTurn(p.turn_id),nextRoot=normalizeTurn(p.root_turn_id);
        if(turn&&turn!==nextTurn)model=undefined;
        if(x.type==='turn_context'){
          model=p.model||model;
          if(turn!==nextTurn)rootTurn=undefined;
          if(nextTurn&&p.model){
            if(!contexts.has(nextTurn))contexts.set(nextTurn,{identities:new Set(),models:new Set()});
            const context=contexts.get(nextTurn);
            context.identities.add(opt.modelName(p.model));
            context.models.add(p.model);
          }
        }
        rootTurn=p.root_turn_id!=null?nextRoot:(nextTurn===turn?rootTurn:undefined);
        turn=nextTurn;
        return;
      }
      if(x.type==='event_msg'&&p.type==='thread_settings_applied'){
        if(p.thread_settings?.service_tier!=null)count(info,'tierSettings');
        return;
      }
      if(x.type==='token_usage_record'){record(p,at);return;}
      if(x.type==='compacted'){
        if(p.compaction_response_id) {
          compactions.add(p.compaction_response_id);
          record(p.latest_token_usage_record,{...at,compactId:p.compaction_response_id},true);
        }else count(info,'unlinkedCompactions');
        return;
      }
      if(x.type!=='event_msg'||p.type!=='token_count')return;
      count(info,'snapshots');
      // Preserve coarse evidence of discontinuities, never derive quota charges.
      const limits=p.rate_limits;
      if(limits && turn && opt.traceTurn?.(s,turn,at.time)){
        const trace=(s.rateSignals??=new Map());
        if(!trace.has(turn))trace.set(turn,{samples:0,plans:[],limitEvents:0});
        const entry=trace.get(turn);
        entry.samples++;
        if(typeof limits.plan_type==='string' && /^[a-z0-9_-]{1,32}$/i.test(limits.plan_type) &&
          !entry.plans.includes(limits.plan_type))entry.plans.push(limits.plan_type);
        if(limits.rate_limit_reached_type)entry.limitEvents++;
        const window=[limits.primary?.resets_at,limits.secondary?.resets_at];
        if(window.every(integer)){
          // Snapshot reset timestamps can jitter by a second. Report their
          // observed spread, without inferring a reset or an account switch.
          entry.window??={min:[...window],max:[...window]};
          entry.resetSpanSeconds=window.map((x,i)=>{
            entry.window.min[i]=Math.min(x,entry.window.min[i]);
            entry.window.max[i]=Math.max(x,entry.window.max[i]);
            return entry.window.max[i]-entry.window.min[i];
          });
        }
      }
      const t=p.info, total=t?.total_token_usage, last=t?.last_token_usage;
      if(!t){count(info,'emptySnapshots');return;}
      const old=prior;
      if(total)prior=total;
      if(last && !last.input_tokens && !last.output_tokens){count(info,'contextSnapshots');return;}
      if(!last&&total&&old&&integer(total.total_tokens)&&total.total_tokens===old.total_tokens&&
        total.input_tokens===old.input_tokens&&total.output_tokens===old.output_tokens){count(info,'repeatedSnapshots');return;}
      const usage=last??delta(total,old);
      if(!usage){count(info,'baselineOnly');return;}
      const r=codexUsage(usage,{...at,model,turn,rootTurn,tier:requestTier(usage)},warn);
      if(!r)return;
      // A new Turn or segment can begin by replaying the previous Turn's last
      // snapshot. The cumulative counters and last vector identify that copy.
      const signature=[s.id,total?.total_tokens??at.time,total?.input_tokens,total?.cached_input_tokens,
        total?.cache_write_input_tokens,total?.output_tokens,total?.reasoning_output_tokens,vector(r),r.thinking].join(':');
      if(tokens.has(signature)){count(info,'repeatedSnapshots');return;}
      tokens.add(signature);
      legacy.push({...r,signature,source:last?'last':'delta'});
    },warn);
  }
  // An opening compaction can precede the first context in a fresh segment.
  // Use only an unambiguous context of the same Turn, even across rollouts.
  // A normalized identity can itself be an exact price key. Recover the original
  // spellings so the audit can still distinguish exact and ambiguous evidence.
  for(const r of records)if(!r.model&&contexts.get(r.turn)?.identities.size===1){
    const {models}=contexts.get(r.turn);
    r.model=models.values().next().value;
    if(models.size>1)r.models=[...models];
    if(r.source==='record')count(info,'turnModelRecovered');
  }
  const unique=new Map(),vectors=new Map();
  // Prefer originals. Never let a later embedded timestamp move a request
  // across a cutoff. A disagreeing second original needs reconciliation.
  for(const embedded of [false,true])for(const r of records){
    if((r.source==='compacted')!==embedded)continue;
    const id=r.id||[s.id,r.time,vector(r)].join(':');
    const old=unique.get(id);
    if(!old){unique.set(id,r);continue;}
    const backup=embedded&&old.source==='record';
    if(backup)count(info,'embeddedCopies');
    else count(info,'repeatedRecords');
    if(!backup&&old.time!==r.time)warn('responseTimeConflict:'+old.file+':'+old.line+'|'+r.file+':'+r.line);
    if(r.explicitModel&&!old.explicitModel){
      old.model=r.model;old.explicitModel=true;delete old.models;delete old.modelConflict;
    }else if(old.explicitModel===r.explicitModel)mergeModel(old,r,opt);
    mergeTier(old,r,warn);
    if(old.modelConflict||vector(old)!==vector(r)||old.thinking!=null&&r.thinking!=null&&old.thinking!==r.thinking||
       old.turn&&r.turn&&old.turn!==r.turn||old.rootTurn&&r.rootTurn&&old.rootTurn!==r.rootTurn)
      warn('idConflict:'+r.file+':'+r.line+':raw='+(old.models||[old.model]).join('|'));
    old.thinking??=r.thinking;
    old.turn??=r.turn;old.rootTurn??=r.rootTurn;
    if(!backup)old.copies=(old.copies||0)+1;
  }
  for(const [id,r] of unique){
    r.compact=compactions.has(r.id);
    const key=vector(r);
    vectors.set(key,(vectors.get(key)||0)+1);
    emit(s,r,JSON.stringify(['codex','id',id]));
  }
  for(const id of compactions) if(!unique.has(id))warn('missingCompactionUsage');
  for(const r of legacy) {
    const key=vector(r), hits=vectors.get(key)||0;
    if(hits){vectors.set(key,hits-1);count(info,'matchedSnapshots');continue;}
    if(records.length||info.forkedFrom) {
      // An unmatched snapshot in a modern/forked rollout might be inherited.
      count(info,'unresolvedSnapshots');warn('checkUnmatchedSnapshot:'+r.file+':'+r.line);continue;
    }
    count(info,'estimatedRecords');
    emit(s,r,JSON.stringify(['codex','event',r.signature]));
  }
  if(info.unlinkedCompactions)warn('unlinkedCompactions');
  if(!records.length&&legacy.length)warn('legacyOnly');
  if(!records.length&&!legacy.length)warn('missingUsage');
  if(opt.mcp)s.turns=turns;
}

// Universal record reader supporting explicit standard, openai, anthropic, and gemini usage formats.
const plainObj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const hasOwnAny=(obj,keys)=>plainObj(obj)&&keys.some(k=>Object.hasOwn(obj,k)&&obj[k]!==undefined);

const STANDARD_KEYS=['uncached','read','write','output','thinking','total','total_tokens'];
const OPENAI_KEYS=['input_tokens','prompt_tokens','output_tokens','completion_tokens','total_tokens',
  'cached_input_tokens','cache_write_input_tokens','cache_write_tokens','cache_write_tokens_details','reasoning_output_tokens',
  'input_tokens_details','prompt_tokens_details','output_tokens_details','completion_tokens_details'];
const ANTHROPIC_KEYS=['input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens','cache_creation'];
const GEMINI_KEYS=['promptTokenCount','prompt_token_count','candidatesTokenCount','candidates_token_count',
  'thoughtsTokenCount','thoughts_token_count','totalTokenCount','total_token_count',
  'cachedContentTokenCount','cached_content_token_count','cacheWriteTokenCount','cache_write_token_count',
  'toolUsePromptTokenCount','tool_use_prompt_token_count'];
const GEMINI_INTERACTION_KEYS=['total_tokens','totalTokens','total_input_tokens','totalInputTokens',
  'total_cached_tokens','totalCachedTokens','total_cache_write_tokens','totalCacheWriteTokens',
  'total_output_tokens','totalOutputTokens','total_thought_tokens','totalThoughtTokens',
  'total_tool_use_tokens','totalToolUseTokens'];
const GEMINI_ANY_KEYS=[...GEMINI_KEYS,...GEMINI_INTERACTION_KEYS];
const VENDOR_AMBIGUOUS_KEYS=[...new Set([...OPENAI_KEYS,...ANTHROPIC_KEYS,...GEMINI_ANY_KEYS,
  'usageMetadata','usage_metadata'])].filter(k=>k!=='input_tokens'&&k!=='total_tokens');
const NOT_GEMINI_KEYS=[...new Set([...OPENAI_KEYS,...ANTHROPIC_KEYS])].filter(k=>k!=='total_tokens');
const NOT_OPENAI_KEYS=[...GEMINI_ANY_KEYS,...ANTHROPIC_KEYS].filter(k=>!OPENAI_KEYS.includes(k));
const GEMINI_ONLY_KEYS=GEMINI_ANY_KEYS.filter(k=>k!=='total_tokens');
const OPENAI_WRITE_KEYS=['cache_write_tokens','cache_write_tokens_details','cache_write_input_tokens'];

function normalizeRecordId(v){
  if(typeof v==='string'&&v.trim())return v.trim();
  if(typeof v==='number'&&Number.isSafeInteger(v)&&v>=0)return String(v);
  return null;
}

function uniqueDefined(values,label,at,warn){
  const vals=values.filter(v=>v!==undefined&&v!==null);
  if(!vals.length)return {value:undefined};
  const uniq=[...new Set(vals)];
  if(uniq.length>1){warn(label+':'+at.file+':'+at.line);return {conflict:true};}
  return {value:uniq[0]};
}

function resolveMetadataTime(candidates,at,warn){
  const times=[];
  for(const raw of candidates){
    if(raw===undefined||raw===null)continue;
    const t=parseTimestamp(raw);
    if(!Number.isFinite(t)){warn('invalidTimestamp:'+at.file+':'+at.line);return {invalid:true};}
    times.push(t);
  }
  if(!times.length)return {time:null};
  const uniq=[...new Set(times)];
  if(uniq.length>1){warn('timestampConflict:'+at.file+':'+at.line);return {invalid:true};}
  return {time:uniq[0]};
}

// Only an explicit creation time in a wrapped response distinguishes the
// server clock from the logger's. Validate both, never average or round them.
function resolveVendorTime(x,hasNestedUsage,innerCreated,otherTimes,at,warn){
  const logged=[x.timestamp,x.time];
  const response=[x.created_at,x.created,...innerCreated,...otherTimes];
  if(!hasNestedUsage||!innerCreated.some(v=>v!=null))
    return resolveMetadataTime([...logged,...response],at,warn);
  const outer=resolveMetadataTime(logged,at,warn);
  return outer.invalid?outer:resolveMetadataTime(response,at,warn);
}

function resolveAliasIdGroup(candidates,at,warn){
  const ids=[];
  for(const raw of candidates){
    if(raw===undefined||raw===null)continue;
    const id=normalizeRecordId(raw);
    if(!id){warn('invalidRecordId:'+at.file+':'+at.line);return {invalid:true};}
    ids.push(id);
  }
  if(!ids.length)return {id:null};
  const uniq=[...new Set(ids)];
  if(uniq.length>1){warn('recordIdConflict:'+at.file+':'+at.line);return {invalid:true};}
  return {id:uniq[0]};
}

function sameNormalizedUsage(a,b){
  return a.uncached===b.uncached&&a.read===b.read&&a.write===b.write&&a.output===b.output&&a.thinking===b.thinking;
}

function parseStandardContainer(u,at,warn){
  if(!hasOwnAny(u,STANDARD_KEYS))return {skip:true};
  const totalRes=uniqueDefined([u.total,u.total_tokens],'usageFieldConflict',at,warn);
  if(totalRes.conflict)return {error:true};
  const row={uncached:u.uncached,read:u.read??0,write:u.write??0,output:u.output,thinking:u.thinking??null};
  const total=totalRes.value;
  if(!valid({...row,time:null},true)||(total!==undefined&&(!integer(total)||row.uncached+row.read+row.write+row.output!==total))){
    warn('invalidUsage:'+at.file+':'+at.line);
    return {error:true};
  }
  if(row.uncached+row.read+row.write+row.output===0){warn('emptyRecordUsage:'+at.file+':'+at.line);return {error:true};}
  return {row};
}

function hasMalformedContainer(values,at,warn){
  for(const v of values){
    if(v!==undefined&&v!==null&&!plainObj(v)){
      warn('invalidUsage:'+at.file+':'+at.line);
      return true;
    }
  }
  return false;
}

function ambiguousStandardUsage(u){
  if(hasOwnAny(u,VENDOR_AMBIGUOUS_KEYS))return true;
  if(!Object.hasOwn(u,'input_tokens'))return false;
  // An isolated annotation may use either vendor convention. It must
  // corroborate an explicit tuple in this container, never fill it in.
  if(![u.uncached,u.read,u.write,u.output,u.input_tokens].every(integer))return true;
  return u.input_tokens!==u.uncached&&u.input_tokens!==u.uncached+u.read+u.write;
}

function extractStandard(x,at,warn){
  if(hasMalformedContainer([x.usage],at,warn))return {error:true};
  const hasUsageObj=plainObj(x.usage);
  if(ambiguousStandardUsage(x)||(hasUsageObj&&ambiguousStandardUsage(x.usage))||
     [x.interaction?.usage,x.response?.usage,x.response?.usageMetadata,x.response?.usage_metadata,x.message?.usage]
       .some(u=>hasOwnAny(u,VENDOR_AMBIGUOUS_KEYS))){
    warn('ambiguousUsageFormat:'+at.file+':'+at.line);
    return {error:true};
  }
  const containers=[];
  if(hasUsageObj&&hasOwnAny(x.usage,STANDARD_KEYS))containers.push(x.usage);
  if(hasOwnAny(x,STANDARD_KEYS))containers.push(x);
  if(!containers.length)return {skip:true};
  const parsed=[];
  for(const c of containers){
    const res=parseStandardContainer(c,at,warn);
    if(res.error)return {error:true};
    if(res.row)parsed.push(res.row);
  }
  if(parsed.length>1&&!sameNormalizedUsage(parsed[0],parsed[1])){
    warn('usageContainerConflict:'+at.file+':'+at.line);
    return {error:true};
  }
  const modelRes=uniqueDefined([x.model,x.usage?.model],'modelFieldConflict',at,warn);
  if(modelRes.conflict)return {error:true};
  const tm=resolveMetadataTime([x.timestamp,x.created_at,x.created,x.time],at,warn);
  const reqId=resolveAliasIdGroup([x.requestId,x.request_id],at,warn);
  const respId=resolveAliasIdGroup([x.response_id,x.responseId,x.id],at,warn);
  if(tm.invalid||reqId.invalid||respId.invalid)return {error:true};
  return {row:{...at,...parsed[0],time:tm.time,reqId:reqId.id,respId:respId.id,model:modelRes.value}};
}

function parseOpenAiContainer(u,at,warn){
  const invalid=()=>{warn('invalidUsage:'+at.file+':'+at.line);return {error:true};};
  const inputs=[u.input_tokens_details,u.prompt_tokens_details];
  if(hasMalformedContainer([...inputs,u.output_tokens_details,u.completion_tokens_details],at,warn))return {error:true};
  const inRes=uniqueDefined([u.input_tokens,u.prompt_tokens],'usageFieldConflict',at,warn);
  const outRes=uniqueDefined([u.output_tokens,u.completion_tokens],'usageFieldConflict',at,warn);
  const readRes=uniqueDefined([...inputs.map(d=>d?.cached_tokens),u.cached_input_tokens],'usageFieldConflict',at,warn);
  const thinkRes=uniqueDefined([u.output_tokens_details?.reasoning_tokens,u.completion_tokens_details?.reasoning_tokens,u.reasoning_output_tokens],'usageFieldConflict',at,warn);
  const sources=[...inputs,u].filter(Boolean);
  const writes=sources.map(d=>d.cache_write_tokens).filter(v=>v!==undefined);
  if(u.cache_write_input_tokens!=null)writes.push(u.cache_write_input_tokens);
  if(!writes.every(integer))return invalid();
  const explicit=writes.length>0;
  const longWrites=[];
  // Each breakdown is a complete assertion. Never splice two different copies into one TTL sum.
  for(const source of sources){
    const d=source.cache_write_tokens_details;
    if(d===undefined)continue;
    if(!plainObj(d))return invalid();
    const {ttl_30m_tokens:short=0,ttl_12h_tokens:long=0,...extra}=d;
    if(!integer(short)||!integer(long)||!integer(short+long)||
       !hasOwnAny(d,['ttl_30m_tokens','ttl_12h_tokens'])||
       Object.keys(extra).some(k=>!explicit||/ttl|tokens?/i.test(k)))return invalid();
    writes.push(short+long);
    longWrites.push(long);
  }
  const writeRes=uniqueDefined(writes,'usageFieldConflict',at,warn);
  const longRes=uniqueDefined(longWrites,'usageFieldConflict',at,warn);
  if([inRes,outRes,readRes,thinkRes,writeRes,longRes].some(r=>r.conflict))return {error:true};
  const input=inRes.value,output=outRes.value,read=readRes.value??0,write=writeRes.value??0,thinking=thinkRes.value??null;
  if(![input,output,read,write].every(integer))return invalid();
  const row={uncached:input-read-write,read,write,output,thinking};
  if(!valid({...row,time:null},true)||(u.total_tokens!=null&&input+output!==u.total_tokens))return invalid();
  if(input===0&&output===0){warn('emptyRecordUsage:'+at.file+':'+at.line);return {error:true};}
  return {row,longWrite:longRes.value};
}

function extractOpenAi(x,at,warn){
  const body=plainObj(x.response)?x.response:null;
  if(hasMalformedContainer([x.usage,body?.usage],at,warn))return {error:true};
  const candidates=[body?.usage,x.usage,x];
  if([...candidates,x.interaction?.usage,x.usageMetadata,x.usage_metadata,body?.usageMetadata,body?.usage_metadata]
    .some(u=>hasOwnAny(u,NOT_OPENAI_KEYS))){
    warn('ambiguousUsageFormat:'+at.file+':'+at.line);return {error:true};
  }
  const containers=candidates.filter(c=>hasOwnAny(c,OPENAI_KEYS));
  if(!containers.length)return {skip:true};
  const parsed=[];
  for(const c of containers){
    const res=parseOpenAiContainer(c,at,warn);
    if(res.error)return {error:true};
    parsed.push(res);
  }
  const long=uniqueDefined(parsed.map(p=>p.longWrite),'usageContainerConflict',at,warn);
  if(long.conflict)return {error:true};
  if(parsed.slice(1).some(p=>!sameNormalizedUsage(parsed[0].row,p.row))){
    warn('usageContainerConflict:'+at.file+':'+at.line);
    return {error:true};
  }
  const modelRes=uniqueDefined([x.model,body?.model,...containers.map(c=>c.model)],'modelFieldConflict',at,warn);
  if(modelRes.conflict)return {error:true};
  const wrapped=containers.includes(body?.usage);
  const tm=resolveVendorTime(x,wrapped,[body?.created_at,body?.created],[body?.timestamp],at,warn);
  const reqId=resolveAliasIdGroup([x.requestId,x.request_id,body?.requestId,body?.request_id],at,warn);
  const respId=resolveAliasIdGroup([x.response_id,x.responseId,body?.response_id,body?.responseId,body?.id??x.id],at,warn);
  if(tm.invalid||reqId.invalid||respId.invalid)return {error:true};
  if(long.value>0)warn('openai12hCacheWrite:'+at.file+':'+at.line);
  return {row:{...at,...parsed[0].row,time:tm.time,reqId:reqId.id,respId:respId.id,model:modelRes.value}};
}

function parseAnthropicContainer(u,at,warn){
  if(!hasOwnAny(u,ANTHROPIC_KEYS))return {skip:true};
  let write=u.cache_creation_input_tokens;
  if(u.cache_creation!==undefined&&u.cache_creation!==null){
    if(!plainObj(u.cache_creation)){warn('invalidUsage:'+at.file+':'+at.line);return {error:true};}
    const {ephemeral_5m_input_tokens:e5,ephemeral_1h_input_tokens:e1h,...other}=u.cache_creation;
    if((e5!==undefined&&!integer(e5))||(e1h!==undefined&&!integer(e1h))||
       (write==null&&Object.keys(other).length)){
      warn('invalidUsage:'+at.file+':'+at.line);return {error:true};
    }
    if(e5!==undefined||e1h!==undefined){
      const detailSum=(e5??0)+(e1h??0);
      if(!integer(detailSum)||(write!==undefined&&write!==detailSum)){
        warn('invalidUsage:'+at.file+':'+at.line);return {error:true};
      }
      write=detailSum;
      if(e1h>0)warn('anthropic1hCacheWrite:'+at.file+':'+at.line);
    }
  }
  write??=0;
  const row={uncached:u.input_tokens,read:u.cache_read_input_tokens??0,write,output:u.output_tokens,thinking:null};
  if(!valid({...row,time:null},true)){warn('invalidUsage:'+at.file+':'+at.line);return {error:true};}
  if(row.uncached+row.read+row.write+row.output===0){warn('emptyRecordUsage:'+at.file+':'+at.line);return {error:true};}
  return {row};
}

function extractAnthropic(x,at,warn){
  const msg=plainObj(x.message)?x.message:null;
  if(hasMalformedContainer([x.usage,msg?.usage],at,warn))return {error:true};
  // Keep legacy annotations on explicitly selected Messages records. A foreign write would change the input split.
  if([msg?.usage,x.usage,x,x.interaction?.usage,x.usageMetadata,x.usage_metadata].some(u=>
    hasOwnAny(u,GEMINI_ONLY_KEYS)||[u,u?.input_tokens_details,u?.prompt_tokens_details].some(d=>hasOwnAny(d,OPENAI_WRITE_KEYS)))){
    warn('ambiguousUsageFormat:'+at.file+':'+at.line);return {error:true};
  }
  const containers=[];
  const wrapped=hasOwnAny(msg?.usage,ANTHROPIC_KEYS);
  if(wrapped)containers.push(msg.usage);
  if(plainObj(x.usage)&&hasOwnAny(x.usage,ANTHROPIC_KEYS))containers.push(x.usage);
  if(hasOwnAny(x,ANTHROPIC_KEYS))containers.push(x);
  if(!containers.length)return {skip:true};
  const parsed=[];
  for(const c of containers){
    const res=parseAnthropicContainer(c,at,warn);
    if(res.error)return {error:true};
    if(res.row)parsed.push(res.row);
  }
  if(parsed.slice(1).some(r=>!sameNormalizedUsage(parsed[0],r))){
    warn('usageContainerConflict:'+at.file+':'+at.line);
    return {error:true};
  }
  const modelRes=uniqueDefined([x.model,msg?.model],'modelFieldConflict',at,warn);
  if(modelRes.conflict)return {error:true};
  const tm=resolveVendorTime(x,wrapped,[msg?.created_at],[],at,warn);
  const reqId=resolveAliasIdGroup([x.requestId,x.request_id],at,warn);
  const respId=resolveAliasIdGroup([x.response_id,x.responseId,msg?.id??x.id],at,warn);
  if(tm.invalid||reqId.invalid||respId.invalid)return {error:true};
  return {row:{...at,...parsed[0],time:tm.time,reqId:reqId.id,respId:respId.id,model:modelRes.value}};
}

function parseGeminiContainer(u,at,warn){
  const interaction=hasOwnAny(u,GEMINI_INTERACTION_KEYS);
  if(interaction&&hasOwnAny(u,GEMINI_KEYS)){
    warn('ambiguousUsageFormat:'+at.file+':'+at.line);return {error:true};
  }
  // Resolve aliases within one API only. Independent copies are checked below.
  const fields=interaction?[
    [u.total_input_tokens,u.totalInputTokens],[u.total_tool_use_tokens,u.totalToolUseTokens],
    [u.total_cached_tokens,u.totalCachedTokens],[u.total_cache_write_tokens,u.totalCacheWriteTokens],
    [u.total_output_tokens,u.totalOutputTokens],[u.total_thought_tokens,u.totalThoughtTokens],
    [u.total_tokens,u.totalTokens]
  ]:[
    [u.promptTokenCount,u.prompt_token_count],[u.toolUsePromptTokenCount,u.tool_use_prompt_token_count],
    [u.cachedContentTokenCount,u.cached_content_token_count],[u.cacheWriteTokenCount,u.cache_write_token_count],
    [u.candidatesTokenCount,u.candidates_token_count],[u.thoughtsTokenCount,u.thoughts_token_count],
    [u.totalTokenCount,u.total_token_count]
  ];
  const counts=fields.map(pair=>uniqueDefined(pair,'usageFieldConflict',at,warn));
  if(counts.some(r=>r.conflict))return {error:true};
  const [prompt,toolUse=0,read=0,write=0,candidates,thoughts,total]=counts.map(r=>r.value);
  const invalid=()=>{warn('invalidUsage:'+at.file+':'+at.line);return {error:true};};
  if(!integer(prompt)||counts.some(({value})=>value!==undefined&&!integer(value))||
     read+write>prompt||!integer(prompt+toolUse))return invalid();
  // A missing output count can mean zero for a blocked response if the total corroborates it.
  if(interaction&&candidates===undefined&&total===undefined)return invalid();
  const output=(candidates??0)+(thoughts??0);
  const thinking=thoughts??(total!==undefined?0:null);
  const row={uncached:prompt-read-write+toolUse,read,write,output,thinking};
  if(!valid({...row,time:null},true)||(total!==undefined&&prompt+toolUse+output!==total))return invalid();
  if(prompt+toolUse+output===0){warn('emptyRecordUsage:'+at.file+':'+at.line);return {error:true};}
  return {row,toolUse};
}

function extractGemini(x,at,warn){
  const respBody=plainObj(x.response)?x.response:null;
  const interBody=plainObj(x.interaction)?x.interaction:null;
  const bodies=[respBody,interBody,x].filter(Boolean);
  const containers=[],owners=[],innerCreated=[],otherTimes=[x.createTime,x.create_time],detachedTimes=[];
  for(const body of bodies){
    const usage=[body.usageMetadata,body.usage_metadata,body.usage];
    if(hasMalformedContainer(usage,at,warn))return {error:true};
    if(body===x)usage.push(x);
    if(usage.some(c=>hasOwnAny(c,NOT_GEMINI_KEYS))){
      warn('ambiguousUsageFormat:'+at.file+':'+at.line);return {error:true};
    }
    const local=usage.filter(c=>hasOwnAny(c,GEMINI_ANY_KEYS));
    containers.push(...local);
    if(local.length)owners.push(body);
    if(body!==x){
      // Only the wrapper that supplied usage can distinguish its clock from the logger's.
      const times=local.length?innerCreated:detachedTimes;
      times.push(body.createTime,body.create_time,body.created,body.created_at);
      (local.length?otherTimes:detachedTimes).push(body.timestamp);
    }
  }
  if(!containers.length)return {skip:true};
  const parsed=[];
  for(const c of containers){
    const res=parseGeminiContainer(c,at,warn);
    if(res.error)return {error:true};
    parsed.push(res);
  }
  if(parsed.slice(1).some(p=>p.toolUse!==parsed[0].toolUse||!sameNormalizedUsage(parsed[0].row,p.row))){
    warn('usageContainerConflict:'+at.file+':'+at.line);
    return {error:true};
  }
  const wrapped=owners.some(b=>b!==x);
  // A sibling without usage cannot assign its ID or model to an independently metered response.
  const metadata=wrapped?bodies.filter(b=>b===x||owners.includes(b)):bodies;
  const modelRes=uniqueDefined([...metadata,...containers].flatMap(c=>[c.modelVersion,c.model_version,c.model]),'modelFieldConflict',at,warn);
  if(modelRes.conflict)return {error:true};
  if(!wrapped)otherTimes.push(...detachedTimes);
  const tm=resolveVendorTime(x,wrapped,innerCreated,otherTimes,at,warn);
  if(tm.invalid)return {error:true};
  if(wrapped&&detachedTimes.length){
    const extra=resolveMetadataTime(detachedTimes,at,warn);
    if(extra.invalid)return {error:true};
    if(extra.time!==null&&extra.time!==tm.time){warn('timestampConflict:'+at.file+':'+at.line);return {error:true};}
  }
  const reqId=resolveAliasIdGroup(metadata.flatMap(b=>[b.requestId,b.request_id]),at,warn);
  const nestedIds=metadata.filter(b=>b!==x&&b.id!=null).map(b=>b.id);
  const respId=resolveAliasIdGroup([
    ...metadata.flatMap(b=>[b.responseId,b.response_id]),...nestedIds,
    ...(!nestedIds.length||owners.includes(x)?[x.id]:[])
  ],at,warn);
  if(reqId.invalid||respId.invalid)return {error:true};
  return {row:{...at,...parsed[0].row,time:tm.time,reqId:reqId.id,respId:respId.id,model:modelRes.value}};
}

const formatExtractors={standard:extractStandard,openai:extractOpenAi,anthropic:extractAnthropic,gemini:extractGemini};

// JSON.parse can round a fraction to a safe integer, including a tiny negative to -0.
// Check the original decimal only for token counts, leaving timestamps and other metadata alone.
function parseRecordJson(text){
  if(!/:\s*-?\d+[.eE]/.test(text))return JSON.parse(text);
  return JSON.parse(text,(key,value,ctx)=>{
    if(!Number.isSafeInteger(value)||!/[.eE]/.test(ctx.source)||
       !(/(?:_tokens|Tokens|TokenCount|_token_count)$/.test(key)||STANDARD_KEYS.includes(key)))return value;
    const [mantissa,exponent=0]=ctx.source.split(/[eE]/);
    const fraction=(mantissa.split('.')[1]?.length??0)-Number(exponent);
    return fraction>0&&/[1-9]/.test(mantissa.replace('.','').slice(-fraction))?NaN:value;
  });
}

export async function readRecords(s,opt,warn){
  const format=s.format||'standard';
  const extractor=formatExtractors[format];
  if(!extractor)throw Error('Unsupported record format: '+format);
  const labelName=s.file==='-'?'stdin':path.basename(s.file);
  const info=s.source={format,input:labelName,rows:0};
  const parsedRows=[];
  function handleRow(x,line){
    info.rows++;
    const rawAccess=x.accessMode??x.access_mode;
    let accessMode;
    if(rawAccess!=null){
      const m=typeof rawAccess==='string'?rawAccess.trim().toLowerCase():'';
      if(m==='api'||m==='subscription')accessMode=m;
      else warn('invalidAccessMode:'+labelName+':'+line);
    }
    const rawTurn=x.turn??x.turn_id,rawRoot=x.rootTurn??x.root_turn_id;
    const turn=rawTurn!=null?normalizeGenericTurn(rawTurn):undefined;
    const rootTurn=rawRoot!=null?normalizeGenericTurn(rawRoot):undefined;
    const at={
      line,
      file:labelName,
      source:'records',
      turn,
      rootTurn,
      compact:Boolean(x.compact??x.is_compaction??false),
      tier:requestTier(x),
      accessMode
    };
    const res=extractor(x,at,warn);
    if(res.skip){count(info,'skippedRows');return;}
    if(res.error)return;
    parsedRows.push(res.row);
  }
  if(s.file==='-'){
    const text=(opt.stdinText??'').replace(/^\uFEFF/,'').trim();
    if(!text){warn('missingUsage');return {s,format,rows:[],warn};}
    let parsed,okWhole=false;
    try{parsed=parseRecordJson(text);okWhole=true;}catch{}
    if(okWhole){
      if(Array.isArray(parsed)){
        parsed.forEach((item,i)=>{
          if(!plainObj(item))warn('invalidRow:'+(i+1));
          else handleRow(item,i+1);
        });
      }else if(plainObj(parsed)){
        handleRow(parsed,1);
      }else warn('invalidRow:1');
    }else{
      let n=0;
      for(const line of text.split(/\r?\n/)){
        n++;
        if(!line.trim())continue;
        let row;
        try{row=parseRecordJson(line.charCodeAt(0)===0xfeff?line.slice(1):line);}
        catch{warn('invalidJSON:stdin:'+n);continue;}
        if(!plainObj(row)){warn('invalidRow:'+n);continue;}
        handleRow(row,n);
      }
    }
  }else if(!fs.existsSync(s.file)){
    warn('recordFileMissing:'+labelName);
    return {s,format,rows:[],warn};
  }else if(/\.jsonl(?:\.zst)?$/i.test(s.file)){
    if(s.file.endsWith('.zst'))info.zstd=1;
    await readLines(s.file,handleRow,warn,parseRecordJson);
  }else{
    const before=fs.statSync(s.file);
    let raw;
    try{
      const buf=fs.readFileSync(s.file);
      raw=(s.file.endsWith('.zst')?zstdDecompressSync(buf):buf).toString('utf8').replace(/^\uFEFF/,'');
      if(s.file.endsWith('.zst'))info.zstd=1;
    }catch(e){warn('read:'+labelName+':0:'+(e.code||e.name));return {s,format,rows:[],warn};}
    const trimmed=raw.trim();
    if(trimmed){
      let parsed,okWhole=false;
      try{parsed=parseRecordJson(trimmed);okWhole=true;}catch{}
      if(okWhole){
        if(Array.isArray(parsed)){
          parsed.forEach((item,i)=>{
            if(!plainObj(item))warn('invalidRow:'+(i+1));
            else handleRow(item,i+1);
          });
        }else if(plainObj(parsed)){
          handleRow(parsed,1);
        }else warn('invalidRow:1');
      }else{
        let n=0;
        for(const line of raw.split(/\r?\n/)){
          n++;
          if(!line.trim())continue;
          let row;
          try{row=parseRecordJson(line.charCodeAt(0)===0xfeff?line.slice(1):line);}
          catch{warn('invalidJSON:'+labelName+':'+n);continue;}
          if(!plainObj(row)){warn('invalidRow:'+n);continue;}
          handleRow(row,n);
        }
      }
    }
    const after=fs.statSync(s.file);
    if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ino!==after.ino)warn('changedDuringRead:'+labelName);
  }
  if(!parsedRows.length)warn('missingUsage');
  return {s,format,rows:parsedRows,warn};
}

// Deduplicate vendor-scoped response/request IDs across files and local IDs within each source
// BEFORE window/turn filtering, merging partial-identity clusters order-independently and
// preserving per-owner evidence locations for diagnostics.
export function joinRecords(recordInputs,opt,emit){
  const clusters=new Set(),byResp=new Map(),byReq=new Map();
  let seq=0;
  function keyFor(format,s,space,id){
    return format==='openai'||format==='anthropic'||format==='gemini'
      ?JSON.stringify(['vendor',format,space,id])
      :JSON.stringify(['records',s.kind,s.id,space,id]);
  }
  function mergeRowIntoCluster(target,srcRow,srcWarn,srcRespId,srcReqId){
    const old=target.r;
    if(old.time!=null&&srcRow.time!=null&&old.time!==srcRow.time)
      srcWarn('responseTimeConflict:'+old.file+':'+old.line+'|'+srcRow.file+':'+srcRow.line);
    mergeModel(old,srcRow,opt);
    mergeTier(old,srcRow,srcWarn);
    const idMismatch=(target.respId&&srcRespId&&target.respId!==srcRespId)||
      (target.reqId&&srcReqId&&target.reqId!==srcReqId);
    const conflict=idMismatch||old.modelConflict||vector(old)!==vector(srcRow)||
      (old.thinking!=null&&srcRow.thinking!=null&&old.thinking!==srcRow.thinking)||
      (old.turn&&srcRow.turn&&old.turn!==srcRow.turn)||
      (old.rootTurn&&srcRow.rootTurn&&old.rootTurn!==srcRow.rootTurn)||
      (old.accessMode&&srcRow.accessMode&&old.accessMode!==srcRow.accessMode)||
      (old.compact!==srcRow.compact);
    if(conflict)srcWarn('idConflict:'+srcRow.file+':'+srcRow.line);
    old.time??=srcRow.time;
    old.thinking??=srcRow.thinking;
    old.turn??=srcRow.turn;
    old.rootTurn??=srcRow.rootTurn;
    old.accessMode??=srcRow.accessMode;
    return !idMismatch;
  }
  for(const {s,format,rows,warn} of recordInputs){
    const info=s.source;
    for(const r of rows){
      const respKey=r.respId?keyFor(format,s,'resp',r.respId):null;
      const reqKey=r.reqId?keyFor(format,s,'req',r.reqId):null;
      const cResp=respKey?byResp.get(respKey):null;
      const cReq=reqKey?byReq.get(reqKey):null;
      let existing=cResp||cReq;
      if(cResp&&cReq&&cResp!==cReq){
        const canMerge=!(cResp.respId&&cReq.respId&&cResp.respId!==cReq.respId)&&
          !(cResp.reqId&&cReq.reqId&&cResp.reqId!==cReq.reqId);
        if(!canMerge){
          warn('idConflict:'+r.file+':'+r.line);
          cResp.warn('idConflict:'+cResp.r.file+':'+cResp.r.line);
          continue;
        }
        // Merge the two complementary partial-identity clusters in creation order before folding r in.
        const [target,other]=cResp.order<cReq.order?[cResp,cReq]:[cReq,cResp];
        mergeRowIntoCluster(target,other.r,other.warn,other.respId,other.reqId);
        target.r.copies=(target.r.copies||0)+(other.r.copies||0)+1;
        count(other.owners[0].source,'repeatedRecords');
        for(const owner of other.owners){
          if(!target.owners.includes(owner))target.owners.push(owner);
          const curLoc=target.ownerLocs.get(owner),otherLoc=other.ownerLocs.get(owner);
          if(otherLoc&&(!curLoc||otherLoc.line<curLoc.line))target.ownerLocs.set(owner,otherLoc);
        }
        if(!target.respId&&other.respId)target.respId=other.respId;
        if(!target.reqId&&other.reqId)target.reqId=other.reqId;
        if(other.respKey){target.respKey=other.respKey;byResp.set(other.respKey,target);}
        if(other.reqKey){target.reqKey=other.reqKey;byReq.set(other.reqKey,target);}
        if(respKey)target.key=respKey;
        clusters.delete(other);
        existing=target;
      }
      if(!existing){
        const order=++seq;
        const canonicalKey=respKey||reqKey||JSON.stringify(['records',s.kind,s.id,'row',r.line,order]);
        const c={order,key:canonicalKey,r,owners:[s],ownerLocs:new Map([[s,{file:r.file,line:r.line}]]),warn,respId:r.respId,reqId:r.reqId,respKey,reqKey};
        clusters.add(c);
        if(respKey)byResp.set(respKey,c);
        if(reqKey)byReq.set(reqKey,c);
        continue;
      }
      count(info,'repeatedRecords');
      existing.r.copies=(existing.r.copies||0)+1;
      if(!existing.owners.includes(s))existing.owners.push(s);
      if(!existing.ownerLocs.has(s))existing.ownerLocs.set(s,{file:r.file,line:r.line});
      mergeRowIntoCluster(existing,r,warn,r.respId,r.reqId);
      if(!existing.respId&&r.respId){
        existing.respId=r.respId;
        if(respKey){existing.respKey=respKey;byResp.set(respKey,existing);existing.key=respKey;}
      }
      if(!existing.reqId&&r.reqId){
        existing.reqId=r.reqId;
        if(reqKey){existing.reqKey=reqKey;byReq.set(reqKey,existing);}
      }
    }
  }
  for(const c of clusters){
    if(c.r.time===null)count(c.owners[0].source,'timelessRecords');
    emit(c.owners[0],c.r,c.key,c.owners,c.ownerLocs);
  }
}

export async function checkBridge(selected,opt,warn){
  async function check(s){
    const info=s.source,turns=s.turns,issues=[];
    const report=x=>issues.push(s.id+':'+x);
    const root=path.join(opt.mcp,s.id), unlinked=new Set();
    const sKey=s.kind+':'+s.id;
    info.mcpEvents=0;
    const eventFiles=names(root).filter(f=>f.endsWith('.jsonl'));
    info.mcpFiles=eventFiles.length;
    for(const f of eventFiles) {
      await readLines(path.join(root,f),x=>{
        if(['mcp.quota_wait_entered','mcp.quota_resumed_via_prompt'].includes(x.data?.type)
           && x.data.threadId===s.id && opt.traceTurn?.(s,x.data.turnId,Date.parse(x.ts))){
          const signals=(s.bridgeSignals??=new Map());
          signals.set(x.data.turnId,x.data.type);
        }
        if(x.data?.method!=='thread/tokenUsage/updated')return;
        const p=x.data.params;
        if(p?.threadId!==s.id||!p.tokenUsage?.last)return;
        if(opt.turns.length&&!opt.turns.includes(p.turnId))return;
        const ts=Date.parse(x.ts);
        if(opt.groups && !opt.groups.some(g=>g.sources.includes(sKey)&&ts>=g.start&&ts<g.end&&
          (!g.turns.length||g.turns.includes(p.turnId))))return;
        if(ts<opt.start||ts>=opt.end)return;
        info.mcpEvents++;
        if(!turns.has(p.turnId))unlinked.add(p.turnId);
      },report);
    }
    if(unlinked.size){info.unlinkedTurns=[...unlinked].slice(0,12);report('mcpTurnMissing');}
    return issues;
  }
  // Bound open streams. Replay diagnostics in manifest order; bridge events
  // never determine request ownership or participate in deduplication.
  const threads=selected.filter(s=>s.kind==='codex');
  for(let i=0;i<threads.length;i+=6){
    const results=await Promise.all(threads.slice(i,i+6).map(check));
    for(const issues of results)issues.forEach(warn);
  }
}

// Auxiliary observations only. No cache row may call emit(), repair a gap,
// determine a model or change the success status of a native usage audit.
export function cockpitCoverage(root, selected) {
  const at = ms => Number.isFinite(ms) && ms>0 && ms<8.64e15 ? new Date(ms).toISOString() : null;
  const checks=[], notes=[], global={};
  const note=x=>notes.push(x);
  function compare(s,latest,available,extra={}) {
    const tail=at(latest);
    const status=!Number.isFinite(s.last)?'noNativeUsage':!available?'unavailable':
      !tail?'missing':Math.floor(latest/1000)<Math.floor(s.last/1000)?'behind':'noTailGap';
    checks.push({kind:s.kind,id:s.id,status,nativeLast:at(s.last),cacheLast:tail,...extra});
  }
  const codex=selected.filter(s=>s.kind==='codex'), ag=selected.filter(s=>s.kind==='ag');
  if(codex.length){
    const cache=new Map();
    const ok=query(path.join(root,'codex_session_usage.sqlite'),db=>{
      global.lastEvent=at(db.prepare('SELECT max(timestamp) AS t FROM session_usage_events').get().t*1000);
      // The cache may have a timestamp index but no session index. A per-ID
      // MAX walks the whole time index for every absent/deferred thread.
      const ids=codex.map(s=>s.id);
      const tail=db.prepare('SELECT session_id,max(timestamp) AS t FROM session_usage_events WHERE session_id IN ('+
        ids.map(()=>'?').join(',')+') GROUP BY session_id');
      for(const r of tail.iterate(...ids))cache.set(r.session_id,r.t*1000);
      try {
        const meta=Object.fromEntries(db.prepare("SELECT key,value FROM session_usage_meta WHERE key IN ('last_synced_at','last_deferred_files','last_error_count')").all().map(r=>[r.key,Number(r.value)]));
        global.syncedAt=at(meta.last_synced_at*1000);
        global.deferred=meta.last_deferred_files;
        global.errors=meta.last_error_count;
      }catch{note('syncMetadataUnavailable');}
    },note);
    for(const s of codex)compare(s,cache.get(s.id),ok);
    // Only a global freshness marker, no account identity or remaining quota.
    const quota=query(path.join(root,'codex-quota-history-v1.sqlite'),db=>{
      global.lastQuotaSample=at(db.prepare('SELECT max(observed_at) AS t FROM quota_samples').get().t);
    },note);
    if(!quota)note('quotaHistoryUnavailable');
  }
  if(ag.length){
    const dir=path.join(root,'antigravity_token_usage');
    let entries;
    try{
      const files=names(dir).filter(n=>/^scan-cache-v\d+.*\.json$/.test(n)).map(n=>path.join(dir,n));
      if(files.length>1)note('multipleScanCachesNewestOnly');
      const file=files.sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs)[0];
      if(file){
        global.scanFileModified=at(fs.statSync(file).mtimeMs);
        const cache=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
        if(cache.schemaVersion===4 && cache.entries && typeof cache.entries==='object'&&!Array.isArray(cache.entries))
          entries=cache.entries;
        else note('unsupportedScanSchema');
      }
    }catch{note('scanUnreadable');}
    for(const s of ag){
      const item=entries?.[s.id];
      let latest=null, valid=!!entries;
      if(item){
        valid=Array.isArray(item.t);
        if(valid)for(const row of item.t) {
          if(!Array.isArray(row)||!integer(row[0])||!at(row[0])) {valid=false;break;}
          latest=Math.max(latest??0,row[0]);
        }
        if(!valid)note('unsupportedScanRow');
      }
      compare(s,valid?latest:null,valid);
    }
  }
  const counts={};
  for(const r of checks)count(counts,r.status);
  return {checked:true,usedForTotals:false,global,counts,notes,checks};
}
