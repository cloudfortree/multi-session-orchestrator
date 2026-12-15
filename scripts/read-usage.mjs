// Offline readers. Keep inference payloads, account identities and response IDs out of reports.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {createZstdDecompress} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const integer = n => Number.isSafeInteger(n) && n >= 0;
const normalizeTurn = v => typeof v==='string'&&uuid.test(v.trim())?v.trim().toLowerCase():undefined;
export const names = dir => fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
const count = (s,k,n=1) => { s[k]=(s[k]||0)+n; };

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

async function readLines(file, visit, warn) {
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
      try {row=JSON.parse(line.charCodeAt(0)===0xfeff?line.slice(1):line);}
      catch {warn('invalidJSON:'+path.basename(file)+':'+n);return;}
      if(!row || typeof row!=='object'||Array.isArray(row)){warn('invalidRow:'+n);return;}
      try {visit(row,n);}catch(e){failed=e;}
    });
    await once(lines,'close');
    if(failed)throw failed;
    const after=fs.statSync(file);
    if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ino!==after.ino)warn('changedDuringRead:'+path.basename(file));
  } catch(e) {warn('read:'+path.basename(file)+':'+n+':'+(e.code||e.name));}
  finally {lines.close();stream.destroy();data.destroy();}
}

const rolloutId=name=>name.match(/^rollout-.*?([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:_.*)?\.jsonl(?:\.zst)?$/i)?.[1].toLowerCase();
// Only index filenames and relationship columns. No prompt/title search, no account queries.
export function inventory(opt, warn) {
  const agRoot=path.resolve(opt.brain,'..'), dbRoot=path.join(agRoot,'conversations');
  const agNames=new Set(), codexNames=new Set(), edges=[], files=new Map(), indexed=new Map();
  if(opt.ag.length) {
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
  if(opt.codex.length) {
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
  function select(kind,all) {
    const out=new Map();
    for(const prefix of opt[kind]){
      const list=[...all].filter(n=>n.startsWith(prefix));
      if(list.length>1)throw Error('Ambiguous '+kind+' prefix '+prefix+'; supply full UUID');
      const id=list[0]||prefix;
      if(!uuid.test(id)) throw Error('Unknown '+kind+' prefix '+prefix+'; check root and ID');
      out.set(id,{kind,id,role:'explicit'});
    }
    if(opt.children) for(const id of out.keys()) for(const e of edges)
      if(e.kind===kind && e.parent===id && !out.has(e.id) && !opt.exclude.includes(e.id))out.set(e.id,e);
    return [...out.values()];
  }
  const list=[...select('ag',agNames),...select('codex',codexNames)];
  for(const s of list) {
    if(opt.exclude.includes(s.id)) throw Error('Explicit selection also excluded: '+s.id);
    if(s.kind==='ag')s.db=path.join(dbRoot,s.id+'.db');
    else {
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
function valid(r) {
  return [r.time,r.uncached,r.read,r.write,r.output].every(integer) &&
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
  const tiers=new Set([p.service_tier,p.serviceTier,p.speed_mode,p.speed,p.usage?.service_tier]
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
        if(time>=opt.start&&time<opt.end&&(!opt.groups||opt.groups.some(g=>g.ag.includes(s.id)&&time>=g.start&&time<g.end))){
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
    emit(s,r,r.identity?'ag:'+r.identity:'local:'+s.id+':'+agKey(r));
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
            if(!contexts.has(nextTurn))contexts.set(nextTurn,new Set());
            contexts.get(nextTurn).add(opt.modelName(p.model));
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
  for(const r of records)if(!r.model&&contexts.get(r.turn)?.size===1){
    r.model=contexts.get(r.turn).values().next().value;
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
    emit(s,r,'codex:'+id);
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
    emit(s,r,'event:'+r.signature);
  }
  if(info.unlinkedCompactions)warn('unlinkedCompactions');
  if(!records.length&&legacy.length)warn('legacyOnly');
  if(!records.length&&!legacy.length)warn('missingUsage');
  if(opt.mcp)s.turns=turns;
}

export async function checkBridge(selected,opt,warn){
  async function check(s){
    const info=s.source,turns=s.turns,issues=[];
    const report=x=>issues.push(s.id+':'+x);
    const root=path.join(opt.mcp,s.id), unlinked=new Set();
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
        if(opt.turn.length&&!opt.turn.includes(p.turnId))return;
        const ts=Date.parse(x.ts);
        if(opt.groups && !opt.groups.some(g=>g.codex.includes(s.id)&&ts>=g.start&&ts<g.end&&
          (!g.turn.length||g.turn.includes(p.turnId))))return;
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
