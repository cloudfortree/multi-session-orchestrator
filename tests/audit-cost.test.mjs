import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import http from 'node:http';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {zstdCompressSync} from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const cli=fileURLToPath(new URL('../scripts/audit-cost.mjs',import.meta.url));
const root=fs.mkdtempSync(path.join(os.tmpdir(),'usage-test-'));
after(()=>fs.rmSync(root,{recursive:true,force:true}));
const home=path.join(root,'codex'), brain=path.join(root,'brain');
const uid=i=>String(i).padStart(8,'0')+'-0000-0000-0000-000000000000';
const agSrc=i=>'ag:'+uid(i);
const cxSrc=i=>'codex:'+uid(i);
const at=i=>'2026-05-01T00:00:'+String(i).padStart(2,'0')+'Z';
function run(args,code=0,opts={}){
  const x=spawnSync(process.execPath,[cli,'--brain',brain,'--home',home,...args],{
    encoding:'utf8',
    timeout:12000,
    input:opts.input,
    env:opts.env?{...process.env,...opts.env}:process.env
  });
  assert.equal(x.status,code,x.stderr+x.stdout.slice(-490));
  return x.stdout?JSON.parse(x.stdout):x.stderr;
}
async function runAsync(args,code=0,opts={}){
  const x=await new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,'--brain',brain,'--home',home,...args],{
      env:opts.env?{...process.env,...opts.env}:process.env
    });
    let stdout='',stderr='';
    child.stdout.on('data',d=>{stdout+=d;});
    child.stderr.on('data',d=>{stderr+=d;});
    child.on('error',reject);
    child.on('close',status=>resolve({status,stdout,stderr}));
    if(opts.input!=null)child.stdin.write(opts.input);
    child.stdin.end();
  });
  assert.equal(x.status,code,x.stderr+x.stdout.slice(-490));
  return x.stdout?JSON.parse(x.stdout):x.stderr;
}
function write(p,s){fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,s);}
const lines=v=>v.map(x=>JSON.stringify(x)).join('\n')+'\n';
function writeExact2k(name='exact-2k.jsonl'){
  const p=path.join(root,name);
  const rows=[];
  for(let i=0;i<2000;i++){
    const uncached=i===0?124599:124499;
    rows.push({id:'e2k-'+i,timestamp:new Date(Date.parse('2026-05-01T00:00:00Z')+i*1000).toISOString(),
      model:'gpt-6.3-astra',uncached,read:19,write:0,output:100});
  }
  write(p,lines(rows));
  return p;
}
const ag=(i,v,full=false)=>write(path.join(brain,uid(i),'.system_generated/logs',full?'transcript_full.jsonl':'transcript.jsonl'),lines(v));
const msg=(step,time)=>({step_index:step,type:'PLANNER_RESPONSE',created_at:at(time),input_tokens:11,cache_read_tokens:21,
  cache_write_tokens:3,output_tokens:8,thinking_tokens:3,model:'gemini-4-neon-xhigh'});
const roll=(id,rows,suffix='',zip=false)=>{
  const file=path.join(home,'sessions/2026/05/01','rollout-2026-05-01T00-00-00-'+uid(id)+suffix+'.jsonl');
  const data=lines([{type:'session_meta',payload:{id:uid(id)}},...rows]);
  write(file+(zip?'.zst':''),zip?zstdCompressSync(data):data);
  return file;
};
const usage=(input,read=10,write=0)=>({input_tokens:input,cached_input_tokens:read,cache_write_input_tokens:write,
  output_tokens:5,reasoning_output_tokens:2,total_tokens:input+5});
const rec=(id,u,n=1)=>({timestamp:at(n),type:'token_usage_record',payload:{response_id:id,usage:u,model:'gpt-6.3-astra'}});
const snapshot=(u,total,n=1)=>({timestamp:at(n),type:'event_msg',payload:{type:'token_count',info:{last_token_usage:u,total_token_usage:total}}});
function db(name,fn){
  const p=path.join(root,name);
  fs.mkdirSync(path.dirname(p),{recursive:true});
  const db=new DatabaseSync(p);try{fn(db);}finally{db.close();}
}
function vint(n){const a=[];while(n>=128){a.push((n%128)|128);n=Math.floor(n/128);}return [...a,n];}
const bytes=(tag,v)=>[tag*8+2,...vint(v.length),...v];
function mkDB(id,idx,sec,mid,ty=15,model=1535) {
  db('conversations/'+uid(id)+'.db',db=>{
    db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER,step_type INTEGER,metadata BLOB)');
    const u=[8,...vint(model),16,11,24,8,32,3,40,21,...bytes(7,Buffer.from(mid)),72,3,80,5];
    const buf=Buffer.from([...bytes(1,[8,...vint(Date.parse(at(sec))/1000)]),...bytes(9,u)]);
    db.prepare('INSERT INTO steps VALUES(?,?,?)').run(idx,ty,buf);
  });
}

test('AG mirrors count once, reused step with new time survives and cutoff is exclusive',()=>{
  const v=[msg(1,1),msg(1,2),msg(2,3)];
  ag(1,v);ag(1,v,true);
  const a=run(['--source',agSrc(1),'--to',at(3)]);
  assert.equal(a.schemaVersion,'2');
  assert.deepEqual([a.totals.raw,a.totals.visible,a.totals.thinking,a.totals.write],[86,10,6,6]);
  assert.equal(a.sessions[0].source,agSrc(1));
  assert.equal(a.sessions[0].meta.reusedSteps,1);
  assert.equal(a.totals.baseUsd,0.0003123);
  assert.equal(a.turn,undefined);
  assert.equal(a.window,undefined);
  assert.equal(a.diagnostics,undefined);
  assert.equal(a.scope.dbOnly,undefined);
  assert.equal(a.scope.turns,undefined);
});

test('DB clone, mirrored log, unknown reasoning split and side-only records',()=>{
  ag(2,[msg(0,0),{...msg(1,1),thinking_tokens:undefined}]);
  mkDB(2,0,0,'prefix');mkDB(3,0,0,'prefix');
  mkDB(3,1,1,'inherited');
  ag(4,[{...msg(9,8),thinking_tokens:undefined}]);
  mkDB(4,1,1,'inherited');
  const a=run(['--source',[2,3,4].map(agSrc).join(','),'--from',at(1)]);
  assert.equal(a.totals.raw,86);
  assert.equal(a.sessions[0].meta.crossMatched,1);
  assert.equal(a.sessions[1].meta.inheritedOnly,true);
  assert.equal(a.totals.knownThinking,3);assert.equal(a.totals.thinking,null);
  assert.equal(a.totals.unknownSplit,1);
  assert.equal(run(['--source',agSrc(3)],1).totals.requests,0);
  const optIn=run(['--source',agSrc(3),'--db-only','--from',at(1)]);
  assert.equal(optIn.totals.requests,1);
  assert.deepEqual(optIn.scope.options,{dbOnly:true});
});

test('checkpoint uses DB enum and preserves split, historical comparison is opt-in under diagnostics',()=>{
  ag(5,[{...msg(2,2),type:'CHECKPOINT',model:undefined}]);mkDB(5,2,2,'checkpoint',23);
  const plain=run(['--source',agSrc(5)]);
  assert.equal(plain.diagnostics,undefined);
  const a=run(['--source',agSrc(5),'--panel-comparison']);
  assert.equal(a.compactions.requests,1);assert.equal(a.totals.visible,5);
  assert.equal(a.diagnostics.panelComparison.legacyFallback,1);assert.equal(a.totals.unknownSplit,0);
});

test('two AG relation indexes are unioned, candidates do not silently enlarge scope',()=>{
  ag(6,[{...msg(1,1),tool_calls:[{name:'send_message',args:{Recipient:uid(99)}}]}]);
  ag(7,[msg(1,2)]);ag(8,[msg(1,3)]);
  db('conversation_summaries.db',db=>{
    db.exec('CREATE TABLE conversation_summaries(conversation_id,parent_conversation_id);CREATE TABLE conversation_parents(conversation_id,parent_id)');
    db.prepare('INSERT INTO conversation_summaries VALUES(?,?)').run(uid(7),uid(6));
    db.prepare('INSERT INTO conversation_parents VALUES(?,?)').run(uid(8),uid(6));
  });
  const a=run(['--source',agSrc(6),'--children','--discover']);
  assert.equal(a.sessions[0].meta.candidates[0].id,uid(99));
  assert.equal(a.totals.requests,3);
  assert.equal(run(['--source',agSrc(6),'--children','--exclude',agSrc(7)]).totals.requests,2);
});

test('AG missing model rates stay unknown. Distinct time tiers charge writes once',()=>{
  ag(9,[{...msg(1,1),model:'unknown-host'}]);
  const a=run(['--source',agSrc(9)],1);
  assert.equal(a.totals.baseUsd,null);assert.equal(a.totals.raw,43);
  ag(10,[{...msg(1,1),created_at:'2027-01-12T00:00:00Z'}]);
  assert.equal(run(['--source',agSrc(10)]).totals.baseUsd,0.0001674);
});

test('Codex all rollouts, zstd, duplicate response, compaction and cached 272k cliff',()=>{
  const a=rec('a',usage(272000,270000)),b=rec('b',usage(272001,270000),2);
  roll(11,[a,snapshot(a.payload.usage,usage(987000)),snapshot(a.payload.usage,usage(987000))]);
  roll(11,[a,b,{type:'compacted',timestamp:at(3),payload:{compaction_response_id:'b',latest_token_usage_record:b.payload}},
    snapshot({input_tokens:0,output_tokens:0,total_tokens:555},usage(987000))],'_'+uid(31),true);
  const r=run(['--source',cxSrc(11),'--panel-comparison']);
  assert.equal(r.totals.raw,544011);assert.equal(r.totals.long,1);assert.equal(r.duplicates,1);
  assert.equal(r.sessions[0].meta.embeddedCopies,1);
  assert.equal(run(['--source',cxSrc(11),'--from',at(3)],1).totals.requests,0);
  assert.equal(r.totals.apiUsd,(2000*8+270000*.4+200+2001*16+270000*.8+300)/1e6);
  assert.equal(r.diagnostics.panelComparison.requests,1);assert.equal(r.sessions[0].meta.zstd,1);
  assert.equal(run(['--source',cxSrc(11)]).diagnostics,undefined);
  assert.equal(run(['--source',cxSrc(11),'--from',at(2),'--to',at(3)]).totals.requests,1);
});

test('model from context, not latest index model. Read, write and reasoning are subsets',()=>{
  const r=rec('c',usage(100,50,20));delete r.payload.model;
  roll(12,[{type:'turn_context',payload:{model:'gpt-6.2-sol'}},r]);
  const t=run(['--source',cxSrc(12),'--reference','2']).totals;
  assert.deepEqual([t.uncached,t.read,t.write,t.output,t.thinking,t.raw],[30,50,20,5,2,105]);
  assert.equal(t.apiUsd,0.000165);assert.equal(t.apiEquivalent,83);
});

test('unindexed thread found, spawn edges expanded, inherited records excluded',()=>{
  db('codex/state_5.sqlite',db=>{
    db.exec('CREATE TABLE threads(id,rollout_path);CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id)');
    db.prepare('INSERT INTO thread_spawn_edges VALUES(?,?)').run(uid(13),uid(14));
  });
  roll(13,[rec('d',usage(100))]);
  const inherited=rec('parent-record',usage(200));inherited.payload.thread_id=uid(13);
  roll(14,[inherited,rec('e',usage(100))]);
  const a=run(['--source',cxSrc(13),'--children']);
  assert.equal(a.sessions[0].meta.indexed,false);assert.equal(a.totals.raw,210);
});

test('legacy total deltas only after baseline, repeat suppressed and partial flagged',()=>{
  roll(15,[{type:'turn_context',payload:{model:'gpt-6.2-sol'}},snapshot(null,usage(100)),
    snapshot(null,usage(150),2),snapshot(null,usage(150),3)]);
  const t=run(['--source',cxSrc(15)],1);assert.equal(t.totals.raw,50);
  assert(t.warnings.some(s=>s.includes('legacyOnly')));
});

test('unmatched snapshots, corrupt rows and impossible token counts never get a clean pass',()=>{
  const p=roll(16,[rec('f',usage(30)),snapshot(usage(40),usage(100)),rec('bad',usage(1,10))]);
  fs.appendFileSync(p,'{"trunc":');
  const a=run(['--source',cxSrc(16)],1);
  assert.equal(a.warningCount,3);assert.equal(a.totals.raw,35);
});

test('one manifest, missing IDs, price map override, cold-start receipts and exclusive output',()=>{
  const file=path.join(root,'result.json'),manifest=path.join(root,'list.json'),rates=path.join(root,'rates.json');
  write(manifest,JSON.stringify({sources:[agSrc(17)]}));
  write(rates,JSON.stringify({revision:'test',aliases:{alias:'new'},models:{new:[{rates:[1,0,0,0]}]}}));
  ag(17,[{...msg(1,1),input_tokens:150001,cache_read_tokens:0,model:'alias'}]);
  const args=['--manifest',manifest,'--output',file,'--prices',rates,'--cold-threshold','150000'];
  assert.equal(run(args).totals.baseUsd,.150001);
  assert.equal(JSON.parse(fs.readFileSync(file)).coldStarts.length,1);
  const tuned=path.join(root,'result-tuned.json');
  const tunedOut=run(['--manifest',manifest,'--cold-threshold','200000','--output',tuned,'--prices',rates]);
  assert.equal(tunedOut.coldThreshold,200000);
  assert.equal(tunedOut.totals.baseUsd,.150001);
  assert.equal(tunedOut.totals.cold,0);
  assert.equal(tunedOut.totals.largeUncached,0);
  assert.equal(JSON.parse(fs.readFileSync(tuned)).coldStarts.length,0);
  assert.match(run(['--manifest',manifest,'--cold-threshold','-1','--prices',rates],2),/cold-threshold/);
  assert.match(run(args,2),/EEXIST/);
  assert.equal(run(['--source',agSrc(8181)],1).ok,false);
  assert.match(run(['--source','ag:../bad'],2),/Invalid/);
  assert.match(run(['--source',agSrc(1),'--from','2026-05-01'],2),/timezone/);
});

test('legacy flags and legacy manifest keys are cleanly rejected without backward compatibility',()=>{
  assert.match(run(['--ag',uid(1)],2),/Unknown option/);
  assert.match(run(['--codex',uid(11)],2),/Unknown option/);
  assert.match(run(['--source',cxSrc(11),'--turn',uid(1)],2),/Unknown option/);
  const legacyFlat=path.join(root,'legacy-flat.json');
  write(legacyFlat,JSON.stringify({ag:[uid(1)]}));
  assert.match(run(['--manifest',legacyFlat],2),/Unknown manifest key ag/);
  const legacyGroup=path.join(root,'legacy-group.json');
  write(legacyGroup,JSON.stringify({groups:[{name:'g1',role:'work',ag:[uid(1)]}]}));
  assert.match(run(['--manifest',legacyGroup],2),/Unknown group key ag/);
});

test('cold diagnostics are opt-in, strict on uncached tokens and independent of price tiers and scope',()=>{
  roll(79,[rec('equal',usage(150000,0)),rec('above',usage(150001,0),2),rec('warm',usage(300001,150000),3)]);
  const args=['--source',cxSrc(79),'--stage-id','batch'];
  const off=run(args);
  assert.equal(off.coldThreshold,null);
  assert.deepEqual(off.coldStarts,[]);
  for(const t of [off.totals,off.compactions,off.sessions[0].totals,off.byModel['gpt-6.3-astra']]){
    assert.equal(t.cold,null);
    assert.equal(t.largeUncached,null);
  }
  const enabled=run([...args,'--cold-threshold','150000']);
  assert.equal(enabled.coldThreshold,150000);
  assert.equal(enabled.scopeDigest,off.scopeDigest);
  assert.equal(enabled.totals.long,1);
  assert.deepEqual(enabled.totals,{...off.totals,cold:1,largeUncached:2});
  assert.deepEqual(enabled.coldStarts.map(x=>x.uncached),[150001]);
  const all=run([...args,'--cold-threshold','0']);
  assert.deepEqual(all.totals,{...off.totals,cold:2,largeUncached:3});
  for(const value of ['-1','1.5','9007199254740992'])
    assert.match(run([...args,'--cold-threshold='+value],2),/cold-threshold/);
});

test('equivalence reference is a reported comparison only, including write-only samples',()=>{
  const sample={...msg(1,1),cache_read_tokens:0,cache_write_tokens:0,output_tokens:0,thinking_tokens:0};
  const args=['--source',agSrc(80),'--stage-id','example'];
  ag(80,[{...sample,input_tokens:500000}]);
  const observed=run(args),fixed=run([...args,'--reference','2']);
  assert.equal(observed.reference.basis,'recognizedGeminiMix');
  assert.equal(fixed.reference.basis,'fixed');
  assert.notEqual(observed.totals.baseEquivalent,fixed.totals.baseEquivalent);
  assert.equal(observed.scopeDigest,fixed.scopeDigest);
  for(const k of ['raw','requests','baseUsd','apiUsd'])assert.equal(observed.totals[k],fixed.totals[k]);
  ag(80,[{...sample,input_tokens:0,cache_write_tokens:500000}]);
  const writes=run(args);
  assert.equal(writes.totals.raw,500000);
  assert.equal(writes.reference.basis,'fallback9/90/1');
  assert.equal(writes.reference.usdPerMillion,.2775);
});

test('restrict reused thread to selected turns, reject missing selectors',()=>{
  const r=rec('x',usage(300),2);r.payload.turn_id=uid(73);
  const q=rec('y',usage(500),3);q.payload.turn_id=uid(74);
  roll(18,[r,q]);
  const a=run(['--source',cxSrc(18),'--turns',uid(74)]);
  assert.equal(a.totals.raw,505);
  assert.deepEqual(a.scope.turns,[uid(74)]);
  assert.equal(run(['--source',cxSrc(18),'--turns',uid(75)],1).totals.raw,0);
});

function groupFile(groups,extra={}) {
  const file=path.join(root,'groups-'+Math.random().toString(36).slice(2)+'.json');
  write(file,JSON.stringify({groups,...extra}));
  return ['--manifest',file];
}
const window=(from,to)=>({from:at(from),to:at(to)});

test('review, resume, compaction and coordinator use standardized sources/turns without client boilerplate',()=>{
  const event=(id,n,kind)=>({timestamp:at(n),type:'event_msg',payload:{type:kind,turn_id:uid(id)}});
  const row=(id,n)=>{const x=rec('resp-'+id,usage(100),n);x.payload.turn_id=uid(id);return x;};
  const limit=(plan,n)=>({timestamp:at(n),type:'event_msg',payload:{type:'token_count',
    rate_limits:{plan_type:plan,rate_limit_reached_type:n===2?'exhausted':null}}});
  roll(21,[row(81,1),event(82,2,'task_started'),row(82,2),limit('team',2),
    {type:'compacted',timestamp:at(2),payload:{compaction_response_id:'resp-82'}},
    event(83,3,'task_started'),row(83,3),limit('plus',3),row(84,4)]);
  ag(22,[msg(1,1),msg(2,2),msg(3,3),msg(4,4)]);
  const groups=[
    {name:'implementation',role:'work',sources:[cxSrc(21),agSrc(22)],...window(1,2)},
    {name:'audit',role:'review',sources:[cxSrc(21)],turns:[uid(82),uid(83)]},
    {name:'organize',role:'coordination',sources:[agSrc(22)],...window(2,4)}
  ];
  const r=run(groupFile(groups));
  assert.equal(r.schemaVersion,'2');
  assert.equal(r.ledger.byRole.work.raw,148);
  assert.equal(r.ledger.byRole.review.raw,210);
  assert.equal(r.ledger.byRole.review.compact,1);
  assert.equal(r.ledger.byRole.coordination.raw,86);
  assert.equal(r.ledger.reviewWithCoordination.raw,296);
  assert.equal(r.totals.raw,444);
  assert.equal(r.byTurn.length,2);
  assert.equal(r.byTurn[0].source,cxSrc(21));
  assert.deepEqual(r.byTurn.map(x=>x.rateSignals.plans),[['team'],['plus']]);
  assert.equal(r.byTurn[0].rateSignals.limitEvents,1);
  assert.deepEqual([r.billing.quotaPercent,r.billing.creditsCharged,r.billing.paymentUsd],[null,null,null]);
  assert.equal(r.billing.basis,'standardListEquivalent');
  assert.equal(r.billing.accessMode,'unknown');
  assert.equal(r.usageSource,'nativeRecords');
  assert.equal(r.diagnostics,undefined);
  // Standardized scope.groups has no hardcoded ag/codex keys or empty turns arrays.
  const orgGroup=r.scope.groups.find(g=>g.name==='organize');
  assert.deepEqual(orgGroup.sources,[agSrc(22)]);
  assert.equal(orgGroup.ag,undefined);
  assert.equal(orgGroup.codex,undefined);
  assert.equal(orgGroup.turns,undefined);
  assert.equal(r.scope.from,undefined);
  assert.equal(r.scope.to,undefined);
  // Compact stdout summary with --output keeps ledger.byGroup for direct inspection.
  const outFile=path.join(root,'grouped-out.json');
  const compact=run([...groupFile(groups),'--output',outFile]);
  assert.equal(compact.ledger.byGroup.length,3);
  assert.match(run(groupFile([...groups,{...groups[1],name:'duplicate'}]),2),/overlappingGroups/);
  assert.match(run(groupFile([{name:'unbounded',role:'review',sources:[agSrc(22)]}]),2),/bounded time window/);
  assert.match(run([...groupFile(groups),'--children'],2),/complete scope/);
  const partial=run(groupFile([{...groups[1],turns:[uid(82),uid(88)]}]),1);
  assert(partial.warnings.some(x=>x.includes('turnNotFound')));
});

test('newer global event, sync and quota do not hide stale per-thread and missing AG rows',()=>{
  const cockpit=path.join(root,'cockpit'), sec=n=>Date.parse(at(n))/1000;
  roll(23,[rec('original',usage(110),5)]);
  ag(24,[msg(0,5)]);ag(25,[msg(0,6)]);
  const args=['--source',[cxSrc(23),agSrc(24),agSrc(25)].join(',')];
  const native=run(args);
  db('cockpit/codex_session_usage.sqlite',d=>{
    d.exec('CREATE TABLE session_usage_events(session_id,timestamp,input_tokens);CREATE TABLE session_usage_meta(key,value)');
    const add=d.prepare('INSERT INTO session_usage_events VALUES(?,?,99999999)');
    add.run(uid(23),sec(1));add.run(uid(99),sec(8));
    d.prepare('INSERT INTO session_usage_meta VALUES(?,?)').run('last_synced_at',String(sec(9)));
  });
  db('cockpit/codex-quota-history-v1.sqlite',d=>{
    d.exec('CREATE TABLE quota_samples(observed_at,identity)');
    d.prepare('INSERT INTO quota_samples VALUES(?,?)').run(sec(10)*1000,'confidential-sample');
  });
  const scan=path.join(cockpit,'antigravity_token_usage','scan-cache-v4-abc.json');
  write(scan,JSON.stringify({schemaVersion:4,entries:{[uid(24)]:{t:[[sec(2)*1000],[sec(1)*1000]]}}}));
  const r=run([...args,'--cockpit-dir',cockpit]);
  assert.equal(r.diagnostics.cockpit.usedForTotals,false);
  assert.deepEqual(r.totals,native.totals);
  assert.deepEqual(r.diagnostics.cockpit.counts,{behind:2,missing:1});
  assert.equal(r.diagnostics.cockpit.global.lastQuotaSample,new Date(at(10)).toISOString());
  assert(!JSON.stringify(r).includes('confidential-sample'));
  assert.equal(r.diagnostics.cockpit.checks.find(x=>x.id===uid(23)).status,'behind');
  write(scan,JSON.stringify({schemaVersion:4,entries:{[uid(24)]:{t:[[sec(5)*1000]]}}}));
  assert.equal(run([...args,'--cockpit-dir',cockpit]).diagnostics.cockpit.counts.noTailGap,1);
  write(scan,'not JSON');
  const broken=run([...args,'--cockpit-dir',cockpit]);
  assert.deepEqual(broken.totals,native.totals);
  assert.equal(broken.diagnostics.cockpit.counts.unavailable,2);
  assert(broken.diagnostics.cockpit.notes.includes('scanUnreadable'));
});

test('cache-only input cannot create a charged request or a successful audit',()=>{
  db('empty-cache/codex_session_usage.sqlite',d=>{
    d.exec('CREATE TABLE session_usage_events(session_id,timestamp,input_tokens)');
    d.prepare('INSERT INTO session_usage_events VALUES(?,?,?)').run(uid(29),Date.parse(at(9))/1000,7000000);
  });
  const r=run(['--source',cxSrc(29),'--cockpit-dir',path.join(root,'empty-cache')],1);
  assert.equal(r.totals.requests,0);
  assert.equal(r.diagnostics.cockpit.counts.noNativeUsage,1);
  assert.equal(r.ok,false);assert(r.warnings.some(x=>x.includes('rolloutMissing')));
});

test('an existing DB must cover each missing usage by step and time',()=>{
  const missing=(step,time)=>({type:'PLANNER_RESPONSE',status:'DONE',step_index:step,created_at:at(time),model:'gemini-4-neon'});
  const v=[msg(1,1),missing(2,2),missing(2,3)];
  ag(41,v);ag(41,v,true);mkDB(41,2,2,'current');
  const r=run(['--source',agSrc(41)],1);
  assert.equal(r.ok,false);assert.equal(r.totals.requests,2);
  assert.equal(r.sessions[0].meta.dbRecovered,1);
  assert.equal(r.sessions[0].meta.unresolvedUsage,1);
  assert(r.warnings.some(x=>x.includes('missingTokenFields:step=2')));
  const before=run(['--source',agSrc(41),'--to',at(3)]);
  assert.equal(before.totals.requests,2);
  assert.equal(before.meteredThrough,new Date(at(2)).toISOString());
  assert.notEqual(r.scopeDigest,before.scopeDigest);
  ag(42,[missing(2,2)]);mkDB(42,2,2,'only');
  assert.equal(run(['--source',agSrc(42)]).totals.requests,1);
});

test('a duplicate response with conflicting normalized models is counted once and flagged',()=>{
  const a=rec('shared-id',usage(120000)),b=structuredClone(a);
  b.payload.model='gpt-6.2-sol';
  roll(43,[a,b]);
  const result=run(['--source',cxSrc(43)],1);
  assert.equal(result.totals.requests,1);
  assert(result.warnings.some(x=>x.includes('idConflict')));
});

test('independent same-step messages survive one or both local databases and equivalent aliases',()=>{
  ag(51,[msg(1,1)]);ag(52,[msg(1,1)]);
  ag(51,[{...msg(1,1),model:'1535'}],true);
  const args=['--source',[51,52].map(agSrc).join(',')];
  for(let n=0;n<3;n++){
    if(n)mkDB(50+n,1,1,'separate-'+n);
    const r=run(args);
    assert.deepEqual(r.sessions.map(s=>s.totals.requests),[1,1]);
    assert.equal(r.totals.raw,86);
  }
});

test('model conflict across a log and DB or a shared ID is partial and unpriced in either order',()=>{
  const a={...msg(1,1),model:'gemini-4-hydrogen-tiered-xhigh'};
  ag(53,[a]);mkDB(53,1,1,'wrong');
  ag(54,[a]);mkDB(54,1,1,'repeat',15,1531);
  ag(55,[msg(1,1)]);mkDB(55,1,1,'repeat');
  ag(56,[a]);ag(56,[msg(1,1)],true);
  for(const list of [[53],[54,55],[55,54],[56]]){
    const r=run(['--source',list.map(agSrc).join(',')],1);
    assert.equal(r.ok,false);assert.equal(r.partial,true);
    assert(r.warnings.some(x=>x.includes('modelConflict')));
    assert.deepEqual([r.totals.requests,r.totals.raw,r.totals.baseUsd,r.totals.apiUsd],[1,43,null,null]);
  }
});

test('a named log resolves an unregistered enum without masking contradictory names or known enums',()=>{
  const name='gemini-4-carbon-high';
  ag(61,[{...msg(1,1),model:name}]);mkDB(61,1,1,'fresh',15,9001);
  const a=run(['--source',agSrc(61)]);
  assert.equal(a.byModel['gemini-4-carbon'].requests,1);
  assert.equal(a.warningCount,0);assert.match(a.notes[0],/unmappedEnum:9001.*gemini-4-carbon-high/);
  ag(62,[{...msg(1,1),model:undefined}]);mkDB(62,1,1,'only-number',15,9002);
  const b=run(['--source',agSrc(62)],1);
  assert.equal(b.totals.baseUsd,null);assert.match(b.warnings.join(),/unpriced:9002:raw=9002.*step=1/);
  ag(63,[{...msg(1,1),model:'future-model'}]);mkDB(63,1,1,'unknown-name',15,9003);
  const c=run(['--source',agSrc(63)],1);
  assert(c.byModel['future-model']);assert.match(c.warnings.join(),/unpriced:future-model.*9003/);
  assert(!c.warnings.join().includes('modelConflict'));
  ag(64,[{...msg(1,1),model:name}]);mkDB(64,1,1,'known',15,1402);
  const d=run(['--source',agSrc(64)],1);
  assert.match(d.warnings.join(),/modelConflict:.*step=1.*gemini-4-carbon-high.*1402/);
  assert.equal(d.totals.unpriced,1);
  ag(65,[{...msg(1,1),model:undefined}]);mkDB(65,1,1,'paired',15,1402);
  ag(66,[{...msg(1,1),model:undefined}]);mkDB(66,1,1,'paired',15,1427);
  const e=run(['--source',[65,66].map(agSrc).join(',')],1);
  assert.equal(e.totals.requests,1);assert.match(e.warnings.join(),/1402.*1427/);
  ag(61,[msg(1,1)],true);
  assert.match(run(['--source',agSrc(61)],1).warnings.join(),/modelConflict:.*carbon.*neon/);
});

test('official list rates, metered zero-output retries, enum identities, historical and long price boundaries',()=>{
  const tariffs=JSON.parse(fs.readFileSync(new URL('../scripts/prices.json',import.meta.url)));
  for(const [k,v] of Object.entries(tariffs.aliases))assert(tariffs.models[v]||tariffs.unpriced.includes(v),k);
  const examples=[[1400,'claude-opus-5-5-low'],[1402,'claude-opus-5-5-high'],[1417,'gemini-4-argon-high'],
    [1419,'gemini-4-argon-low'],[1427,'gemini-4-carbon-high'],[1527,'gemini-4-hydrogen-low'],
    [1528,'gemini-4-hydrogen-xhigh'],[1530,'gemini-4-hydrogen-tiered-high'],[1531,'gemini-4-hydrogen-tiered-xhigh'],
    [1534,'gemini-4-neon-low'],[1535,'gemini-4-neon-xhigh'],[1562,'gemini-helium-tiered-xhigh']];
  for(const [id,alias] of examples)assert.equal(tariffs.aliases[id],tariffs.aliases[alias]||alias);
  for(const [alias,target] of [['claude-opus-5-5-max','claude-opus-5-5'],['claude-sonnet-5-5-max','claude-sonnet-5-5']])
    assert.equal(tariffs.aliases[alias],target);
  ag(67,[{...msg(1,1),model:'claude-opus-5-5-high',output_tokens:0,thinking_tokens:0},
    {...msg(1,2),model:'1402',output_tokens:0,thinking_tokens:0}]);
  assert.equal(run(['--source',agSrc(67)]).totals.baseUsd,2*(11*4+21*.2+3*5)/1e6);
  ag(201,[{...msg(1,1),created_at:'2026-12-17T23:59:59Z',cache_write_tokens:0,model:'gemini-helium-tiered-xhigh'}]);
  assert.equal(run(['--source',agSrc(201)],1).totals.unpriced,1);
  ag(202,[{...msg(1,1),created_at:'2026-12-18T00:00:00Z',cache_write_tokens:0,model:'gemini-helium-tiered-xhigh'},
    {...msg(2,2),created_at:'2026-12-18T00:00:01Z',cache_write_tokens:0,model:'1562'}]);
  assert.equal(run(['--source',agSrc(202)]).totals.baseUsd,2*(11*1.5+21*.075+8*7.5)/1e6);
  ag(203,[{...msg(1,1),created_at:'2027-01-11T23:59:59Z',cache_write_tokens:3,model:'gemini-helium-xhigh'}]);
  assert.equal(run(['--source',agSrc(203)],1).totals.unpriced,1);
  ag(204,[{...msg(1,1),created_at:'2027-01-12T00:00:00Z',cache_write_tokens:3,model:'gemini-helium-xhigh'},
    {...msg(2,2),created_at:'2027-01-12T00:00:01Z',model:'claude-sonnet-5-5-max'},
    {...msg(3,3),created_at:'2027-01-12T00:00:02Z',model:'claude-opus-5-5-max'}]);
  assert.equal(run(['--source',agSrc(204)]).totals.baseUsd,
    ((11*1.5+21*.075+3*1.875+8*7.5)+(11*2+21*.1+3*2.5+8*10)+(11*4+21*.2+3*5+8*20))/1e6);
  const priced=(id,model,input,n,ts)=>{const a=rec(id,usage(input),n);a.payload.model=model;if(ts)a.timestamp=ts;return a;};
  roll(68,[priced('astra','gpt-6.2-astra',272001,1),priced('haiku','claude-haiku-5-5',100001,2),
    priced('pro','gemini-2.5-pro',200000,3),priced('pre','gpt-5.6-luna',20,4),
    priced('post','gpt-5.6-luna',20,5,'2026-07-30T00:00:00Z')]);
  const r=run(['--source',cxSrc(68)]);
  assert.equal(r.totals.long,2);
  assert.equal(r.byModel['gpt-6.2-astra'].apiUsd,(271991*16+10*.8+5*60)/1e6);
  assert.equal(r.byModel['gpt-5.6-luna'].baseUsd,(10+1+30+2+.2+6)/1e6);
  roll(69,[{...rec('old',usage(50,10,2)),payload:{...rec('old',usage(50,10,2)).payload,model:'gpt-5.4'}}]);
  assert.equal(run(['--source',cxSrc(69)],1).totals.unpriced,1);
});

test('request factors combine only on explicit instructions and leave the two meters and bindings intact',()=>{
  const a=rec('first',usage(110),1),b=rec('second',usage(110),2);
  a.payload.service_tier='fast';b.payload.usage.service_tier='default';
  b.payload.model='gpt-6.2-sol';
  roll(70,[a,b,a]);
  const args=['--source',cxSrc(70),'--stage-id','batch'];
  const original=run(args);
  assert.equal(original.adjustment,undefined);
  assert.deepEqual(original.serviceTiers,{counts:{fast:1,default:1},missing:0});
  const r=run([...args,'--model-factor','gpt-6.3-astra=1/3','--tier-factor','fast=1.5']);
  assert.equal(r.scopeDigest,original.scopeDigest);
  assert.deepEqual(r.totals,original.totals);
  assert.equal(r.adjustment.adjustedUsd,((800+4+200)/2+200+1+50)/1e6);
  assert.equal(r.adjustment.matched,1);
  assert.equal(r.adjustment.models['gpt-6.3-astra'].matches,1);
  assert.equal(r.adjustment.tiers.fast.matches,1);
  const manifest=path.join(root,'factor.json');
  write(manifest,JSON.stringify({sources:[cxSrc(70)],modelFactors:{'gpt-6.3-astra':'1/3'},tierFactors:{fast:1.5}}));
  assert.deepEqual(run(['--manifest',manifest]).adjustment,r.adjustment);
  for(const factor of ['fast=1/0','fast=-1','fast=1!'])assert.match(run([...args,'--tier-factor',factor],2),/factor/);
});

test('requested thread settings never fill a missing service tier or turn a partial audit into cash',()=>{
  roll(71,[{type:'event_msg',payload:{type:'thread_settings_applied',thread_settings:{service_tier:'priority'}}},
    rec('plain',usage(500))]);
  const args=['--source',cxSrc(71)];
  const standard=run(args);
  assert.equal(standard.serviceTiers.missing,1);
  const discounted=run([...args,'--model-factor=gpt-6.3-astra=1/3']);
  assert.equal(discounted.adjustment.adjustedUsd,Number((standard.totals.baseUsd/3).toFixed(10)));
  const r=run([...args,'--tier-factor','priority=1.5'],1);
  assert.deepEqual(r.totals,standard.totals);
  assert.equal(r.adjustment.adjustedUsd,null);assert.equal(r.adjustment.missingTier,1);
  assert.match(r.warnings.join(),/missingServiceTier/);
  assert.equal(r.billing.paymentUsd,null);
});

test('project preview joins names by project ID, exposes standardized source field, and cannot bill',()=>{
  const title='Example Project',uri='file:///Z%3A/Demo%20Workspace',uri2='file:///Z%3A/Secondary%20Root';
  db('idx/conversation_summaries.db',d=>{
    d.exec('CREATE TABLE conversation_summaries(conversation_id,project_id,title,last_modified_time,workspace_uris,parent_conversation_id);'+
      'CREATE TABLE conversations_fts(conversation_id,project,archived);CREATE TABLE conversation_parents(conversation_id,parent_id)');
    const add=d.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)');
    add.run(uid(1),uid(91),'First',at(8),JSON.stringify([uri,uri2]),null);
    add.run(uid(2),uid(91),'Unrelated',at(9),JSON.stringify([uri]),uid(1));
    add.run(uid(3),uid(92),'Other',at(8),JSON.stringify([uri+'-old']),null);
    add.run(uid(8),uid(95),'SecondarySibling',at(9),JSON.stringify([uri2]),null);
    d.prepare('INSERT INTO conversations_fts VALUES(?,?,?)').run(uid(1),title,0);
    d.prepare('INSERT INTO conversation_parents VALUES(?,?)').run(uid(4),uid(1));
  });
  db('idx/home/state_7.sqlite',d=>{
    d.exec('CREATE TABLE projects(id,name);CREATE TABLE project_roots(project_id,path);'+
      'CREATE TABLE threads(id,project_id,title,name,created_at,updated_at,cwd,archived);'+
      'CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id)');
    d.prepare('INSERT INTO projects VALUES(?,?)').run(uid(93),title);
    d.prepare('INSERT INTO project_roots VALUES(?,?)').run(uid(93),'Z:/Demo Workspace');
    const add=d.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?)');
    add.run(uid(5),uid(93),'private prompt','Review',1,2,'Z:/Demo Workspace',1);
    add.run(uid(6),null,'Unfiled',null,1,2,'z:\\demo workspace\\',0);
    add.run(uid(7),uid(94),'External',null,1,2,'Z:/Other',0);
    d.prepare('INSERT INTO thread_spawn_edges VALUES(?,?)').run(uid(5),uid(7));
  });
  const opt=['--brain',path.join(root,'idx/brain'),'--home',path.join(root,'idx/home')];
  const file=path.join(root,'preview.json');
  const args=[...opt,'--project',title];
  const r=run(args);
  assert.equal(r.mode,'candidates');assert.equal(r.requiresReview,true);
  assert.equal(r.totals,undefined);assert.equal(r.scopeDigest,undefined);
  assert.deepEqual(r.counts,{ag:{project:2,sameWorkspace:1,descendant:1},codex:{project:1,sameWorkspace:1,descendant:1}});
  assert.equal(r.candidateCount,7);
  assert(!JSON.stringify(r).includes('private prompt'));
  const byId=i=>r.candidates.find(x=>x.id===uid(i));
  assert.equal(byId(1).source,agSrc(1));
  assert.equal(byId(5).source,cxSrc(5));
  assert.equal(byId(1).last,new Date(at(8)).toISOString());assert.equal(byId(3),undefined);
  assert.equal(byId(8).via,'sameWorkspace');assert(byId(8).risk.includes('otherProject'));
  assert.deepEqual(byId(4).parents,[uid(1)]);assert(byId(4).risk.includes('relationOnly'));
  assert(byId(5).risk.includes('archived'));assert(byId(7).risk.includes('otherProject'));
  assert.equal(run([...opt,'--project',uid(91)]).candidateCount,4);
  assert.equal(run([...opt,'--workspace','z:/Demo Workspace']).candidateCount,6);
  assert.equal(run([...opt,'--list-projects']).mode,'projects');
  assert.match(run([...opt,'--workspace','relative'],2),/absolute/);
  assert.match(run([...args,'--source',agSrc(1)],2),/Preview only/);
  assert.match(run([...args,'--children'],2),/Preview only/);
  assert(run([...opt,'--project','Example'],1).warnings.includes('noMatches'));
  run([...args,'--output',file]);
  assert.match(run(['--manifest',file],2),/Unknown manifest key/);
  assert.match(run([...args,'--output',file],2),/EEXIST/);
});

test('deep-research snapshot aliases resolve cleanly to official standard rates',()=>{
  roll(75,[
    {timestamp:at(1),type:'token_usage_record',payload:{response_id:'dr1',usage:usage(1000,0),model:'o3-deep-research-2025-06-26'}},
    {timestamp:at(2),type:'token_usage_record',payload:{response_id:'dr2',usage:usage(1000,0),model:'o4-mini-deep-research-2025-06-26'}},
  ]);
  const r=run(['--source',cxSrc(75)]);
  assert.equal(r.totals.unpriced,0);
  assert.equal(r.byModel['o3-deep-research'].requests,1);
  assert.equal(r.byModel['o4-mini-deep-research'].requests,1);
});

test('duplicate primary timestamps across rollouts and mismatched embedded usage never certify a clean cutoff',()=>{
  roll(72,[rec('same',usage(100),1)]);
  roll(72,[rec('same',usage(100),4)],'_'+uid(99),true);
  const args=['--source',cxSrc(72)];
  for(const extra of [[],['--to',at(2)],['--from',at(2)]]){
    const r=run([...args,...extra],1);
    assert(r.warnings.some(w=>w.includes('responseTimeConflict')));
    assert.equal(r.totals.requests,extra[0]==='--from'?0:1);
  }
  const a=rec('compress',usage(170),2);
  roll(73,[a,{type:'compacted',timestamp:at(3),payload:{compaction_response_id:'compress',
    latest_token_usage_record:rec('compress',usage(80)).payload}}]);
  const r=run(['--source',cxSrc(73)],1);
  assert.equal(r.compactions.raw,175);assert.match(r.warnings.join(),/idConflict/);
});

test('large stdout remains usable and full output keeps models, turns and ordered diagnostics',()=>{
  const rows=Array.from({length:180},(_,i)=>{const r=rec('large'+i,usage(200000+i,0));r.payload.turn_id=uid(i);return r;});
  roll(74,rows);
  const file=path.join(root,'long.json');
  const args=['--source',cxSrc(74),'--turns',rows.map(x=>x.payload.turn_id).join(','),'--cold-threshold','150000'];
  const brief=run(args);
  assert.equal(brief.sessionCount,1);
  assert.equal(brief.byModel['gpt-6.3-astra'].requests,180);
  assert.equal(brief.topSessions[0].raw,brief.totals.raw);
  assert.match(brief.details,/--output/);
  assert(JSON.stringify(brief).length<9000);
  const short=run([...args,'--output',file]),full=JSON.parse(fs.readFileSync(file));
  assert.equal(short.details,file);assert.equal(full.byTurn.length,180);
  assert.equal(full.coldStarts.length,180);
  assert.deepEqual(short.totals,full.totals);
});

test('same-step subsecond history remains distinct and grouped manifests reject malformed rate versions',()=>{
  const first={...msg(8,1),created_at:'2026-05-01T00:00:01.100Z'};
  const second={...msg(8,1),created_at:'2026-05-01T00:00:01.200Z'};
  ag(75,[first,second]);ag(75,[first,second],true);
  assert.equal(run(['--source',agSrc(75)]).totals.raw,86);
  assert.equal(run(['--source',agSrc(75),'--to',second.created_at]).totals.raw,43);
  const p=path.join(root,'bad-prices.json');
  const args=groupFile([{name:'window',role:'work',sources:[agSrc(75)]}]);
  const rates=[1,0,0,1];
  for(const rule of [{rates,above:20},{rates,long:rates},{rates,abvoe:20},{rates,since:'2026-02-30T00:00:00Z'}]){
    write(p,JSON.stringify({revision:'demo',aliases:{},models:{'gemini-4-neon':[rule]}}));
    assert.match(run([...args,'--prices',p],2),/Invalid|timestamp/);
  }
});

test('duplicate indexed segment basenames, archived copies and compressed siblings preserve separate records',()=>{
  const file=roll(76,[rec('main',usage(90))]);
  const other=path.join(home,'external',path.basename(file));
  write(other,lines([rec('sibling',usage(110))]));
  db('codex/state_8.sqlite',d=>{
    d.exec('CREATE TABLE threads(id,rollout_path);CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id)');
    d.prepare('INSERT INTO threads VALUES(?,?)').run(uid(76),other);
  });
  write(path.join(home,'archived_sessions',path.basename(file)+'.zst'),zstdCompressSync(fs.readFileSync(file)));
  const r=run(['--source',cxSrc(76)]);
  assert.equal(r.sessions[0].meta.files,3);assert.equal(r.duplicates,1);
  assert.equal(r.totals.raw,210);
});

test('an opening compaction resolves only from its own Turn and a resumed snapshot is not charged again',()=>{
  const start=turn_id=>({type:'event_msg',payload:{type:'task_started',turn_id}});
  const context=(turn_id,model)=>({type:'turn_context',payload:{turn_id,model}});
  const a=rec('ordinary',usage(60)),b=rec('opening',usage(300),3);
  a.payload.turn_id=uid(31);b.payload.turn_id=uid(32);delete b.payload.model;
  const mirror=snapshot(usage(60),usage(6000));
  roll(77,[start(uid(31)),context(uid(31),'gpt-6.3-astra'),a,mirror]);
  roll(77,[start(uid(32)),mirror,b,{type:'compacted',timestamp:at(4),
    payload:{compaction_response_id:'opening',latest_token_usage_record:b.payload}},context(uid(32),'gpt-6.2-sol')],'_'+uid(82),true);
  const r=run(['--source',cxSrc(77)]);
  assert.equal(r.totals.requests,2);assert.equal(r.byModel['gpt-6.2-sol'].compact,1);
  assert.equal(r.sessions[0].meta.turnModelRecovered,1);
  assert.equal(r.sessions[0].meta.repeatedSnapshots,1);
  roll(78,[start(uid(31)),context(uid(31),'gpt-6.3-astra'),start(uid(32)),b,
    context(uid(32),'gpt-6.2-sol'),context(uid(32),'gpt-6.1-terra')]);
  assert.equal(run(['--source',cxSrc(78)],1).totals.unpriced,1);
});

test('partial AG records retain known usage fields and flag conflicts against mirrors or DB',()=>{
  const full=msg(1,1);
  const conflictPartial={...full,input_tokens:10000};
  delete conflictPartial.output_tokens;delete conflictPartial.thinking_tokens;
  ag(81,[full]);ag(81,[conflictPartial],true);
  const r1=run(['--source',agSrc(81)],1);
  assert.equal(r1.ok,false);assert.equal(r1.partial,true);
  assert(r1.warnings.some(w=>w.includes('mirrorConflict')));
  ag(82,[conflictPartial]);ag(82,[full],true);
  const r2=run(['--source',agSrc(82)],1);
  assert.equal(r2.ok,false);assert(r2.warnings.some(w=>w.includes('mirrorConflict')));
  const matchPartial={type:'PLANNER_RESPONSE',step_index:1,created_at:at(1),model:'gemini-4-neon',input_tokens:11};
  ag(83,[full]);ag(83,[matchPartial],true);
  const r3=run(['--source',agSrc(83)]);
  assert.equal(r3.ok,true);assert.equal(r3.totals.requests,1);assert.equal(r3.totals.raw,43);
  const emptyPartial={type:'PLANNER_RESPONSE',step_index:2,created_at:at(2),model:'gemini-4-neon'};
  const dbConflictPartial={...emptyPartial,input_tokens:10000};
  ag(84,[dbConflictPartial]);ag(84,[emptyPartial],true);mkDB(84,2,2,'db-c1');
  const r4=run(['--source',agSrc(84)],1);
  assert.equal(r4.ok,false);assert(r4.warnings.some(w=>w.includes('dbConflict')));
  assert.equal(r4.sessions[0].meta.dbRecovered||0,0);
  ag(85,[{...emptyPartial,input_tokens:11}]);mkDB(85,2,2,'db-ok');
  const r5=run(['--source',agSrc(85)]);
  assert.equal(r5.ok,true);assert.equal(r5.totals.requests,1);assert.equal(r5.sessions[0].meta.dbRecovered,1);
  ag(86,[{...emptyPartial,input_tokens:11}]);ag(86,[{...emptyPartial,input_tokens:10000}],true);
  const r6=run(['--source',agSrc(86)],1);
  assert.equal(r6.ok,false);assert(r6.warnings.some(w=>w.includes('mirrorConflict')));
  ag(87,[{...emptyPartial,input_tokens:-5}]);
  assert(run(['--source',agSrc(87)],1).warnings.some(w=>w.includes('invalidUsage')));
  ag(88,[full]);ag(88,[{...matchPartial,type:'CHECKPOINT'}],true);
  assert(run(['--source',agSrc(88)],1).warnings.some(w=>w.includes('mirrorConflict')));
  ag(89,[{...emptyPartial,input_tokens:11}]);ag(89,[{...emptyPartial,input_tokens:10000}],true);mkDB(89,2,2,'db-ord1');
  const ro1=run(['--source',agSrc(89)],1);
  ag(93,[{...emptyPartial,input_tokens:10000}]);ag(93,[{...emptyPartial,input_tokens:11}],true);mkDB(93,2,2,'db-ord2');
  const ro2=run(['--source',agSrc(93)],1);
  assert.equal(ro1.totals.raw,0);assert.equal(ro2.totals.raw,0);
  assert.equal(ro1.totals.requests,0);assert.equal(ro2.totals.requests,0);
  assert.deepEqual(ro1.warnings.map(w=>w.replace(uid(89),'ID')),ro2.warnings.map(w=>w.replace(uid(93),'ID')));
  assert(ro1.warnings.some(w=>w.includes('mirrorConflict')));
  assert(!ro1.warnings.some(w=>w.includes('dbConflict')));
  const noThink={...full,step_index:2,created_at:at(2)};delete noThink.thinking_tokens;
  const thinkPart={type:'PLANNER_RESPONSE',step_index:2,created_at:at(2),model:'gemini-4-neon',thinking_tokens:4};
  ag(94,[noThink]);ag(94,[thinkPart],true);
  const rt1=run(['--source',agSrc(94)]);
  assert.equal(rt1.ok,true);assert.equal(rt1.totals.thinking,4);
  ag(95,[noThink]);ag(95,[thinkPart],true);mkDB(95,2,2,'db-think');
  const rt2=run(['--source',agSrc(95)],1);
  assert.equal(rt2.ok,false);assert(rt2.warnings.some(w=>w.includes('thinkingConflict')));
});

test('unattributed Codex records under turn filtering emit warnings without being charged',()=>{
  const t1=uid(91),t2=uid(92);
  const keep=rec('resp-t1',usage(20),2);keep.payload.turn_id=t1;
  const other=rec('resp-t2',usage(50),3);other.payload.turn_id=t2;
  const orphan=rec('resp-orphan',usage(10000),4);
  const outside=rec('resp-outside',usage(9000),9);
  roll(90,[keep,other,orphan,outside]);
  const flat=run(['--source',cxSrc(90),'--turns',t1,'--to',at(6)],1);
  assert.equal(flat.ok,false);assert.equal(flat.totals.requests,1);assert.equal(flat.totals.raw,25);
  assert(flat.warnings.some(w=>w.includes('unattributedTurn')));
  assert.equal(flat.warnings.filter(w=>w.includes('unattributedTurn')).length,1);
  const clean=run(['--source',cxSrc(90),'--turns',t1,'--to',at(3)]);
  assert.equal(clean.ok,true);assert.equal(clean.totals.raw,25);
  const gf=groupFile([{name:'rev',role:'review',sources:[cxSrc(90)],turns:[t1],from:at(1),to:at(6)}]);
  const grouped=run(gf,1);
  assert.equal(grouped.ok,false);assert.equal(grouped.totals.raw,25);
  assert(grouped.warnings.some(w=>w.includes('unattributedTurn')));
  const lower=uid(96),upper=lower.toUpperCase();
  const a=rec('case-lo',usage(20),2);a.payload.turn_id=lower;
  const b=rec('case-hi',usage(10003),3);b.payload.turn_id=upper;
  const c=rec('root-hi',usage(100),4);c.payload.root_turn_id=upper;
  const bad1=rec('bad-ws',usage(50),5);bad1.payload.turn_id='   ';
  const bad2=rec('bad-str',usage(60),6);bad2.payload.turn_id='not-a-uuid';
  roll(97,[a,b,c]);
  const normFlat=run(['--source',cxSrc(97),'--turns',lower]);
  assert.equal(normFlat.ok,true);assert.equal(normFlat.totals.requests,3);assert.equal(normFlat.totals.raw,10138);
  const normGrp=run(groupFile([{name:'rev2',role:'review',sources:[cxSrc(97)],turns:[upper],from:at(1),to:at(6)}]));
  assert.equal(normGrp.ok,true);assert.equal(normGrp.totals.requests,3);assert.equal(normGrp.totals.raw,10138);
  roll(98,[a,bad1,bad2]);
  const badRes=run(['--source',cxSrc(98),'--turns',lower],1);
  assert.equal(badRes.ok,false);assert.equal(badRes.totals.requests,1);
  assert.equal(badRes.warnings.filter(w=>w.includes('unattributedTurn')).length,2);
});

test('universal --records supports standard, openai, anthropic, and gemini formats with clean v2 schema',()=>{
  // 1) Standard timeless quick calculation via stdin.
  const quick=run(['--records','-','--access-mode','api'],0,{
    input:JSON.stringify({model:'claude-sonnet-5-5',uncached:100000,read:50000,write:0,output:2000})
  });
  assert.equal(quick.schemaVersion,'2');
  assert.equal(quick.usageSource,'suppliedRecords');
  assert.equal(quick.billing.accessMode,'api');
  assert.equal(quick.billing.basis,'standardListEquivalent');
  assert.equal(quick.meteredThrough,null);
  assert.equal(quick.diagnostics,undefined);
  assert.equal(quick.totals.baseUsd,(100000*2+50000*0.1+2000*10)/1e6);
  // Standard format refuses ambiguous raw input_tokens without explicit --format.
  const ambig=run(['--records','-'],1,{input:JSON.stringify({model:'gpt-6.3-astra',input_tokens:100,output_tokens:10})});
  assert(ambig.warnings.some(w=>w.includes('ambiguousUsageFormat')));
  // Timeless record under bounded --from warns instead of silently charging.
  const boundedTimeless=run(['--records','-','--from',at(1)],1,{
    input:JSON.stringify({model:'claude-sonnet-5-5',uncached:1000,output:10})
  });
  assert(boundedTimeless.warnings.some(w=>w.includes('missingTimestamp')));

  // 2) OpenAI Responses + Chat Completions (with Unix created seconds and 272k cliff).
  const openaiFile=path.join(root,'openai.jsonl');
  write(openaiFile,lines([
    {id:'resp_1',timestamp:at(1),model:'gpt-6.3-astra',turn:'turn-oa-1',accessMode:'api',
      usage:{input_tokens:272001,input_tokens_details:{cached_tokens:270000},output_tokens:500,output_tokens_details:{reasoning_tokens:200},total_tokens:272501}},
    {id:'chat_1',created:Math.floor(Date.parse(at(2))/1000),model:'gpt-6.2-sol',turn:'turn-oa-2',accessMode:'api',
      usage:{prompt_tokens:1000,prompt_tokens_details:{cached_tokens:600},completion_tokens:100,completion_tokens_details:{reasoning_tokens:40},total_tokens:1100}}
  ]));
  const oa=run(['--records',openaiFile,'--format','openai','--record-id','batch-oa']);
  assert.equal(oa.sessions[0].source,'openai:batch-oa');
  assert.equal(oa.billing.accessMode,'api');
  assert.equal(oa.totals.requests,2);
  assert.equal(oa.totals.long,1);
  assert.equal(oa.totals.thinking,240);
  assert.equal(oa.totals.visible,360);
  // Turn filtering works on generic records too.
  const oaTurn=run(['--records',openaiFile,'--format','openai','--record-id','batch-oa','--turns','turn-oa-2']);
  assert.equal(oaTurn.totals.requests,1);
  assert.equal(oaTurn.byTurn[0].source,'openai:batch-oa');
  assert.equal(oaTurn.byTurn[0].turn,'turn-oa-2');

  // 3) Anthropic Messages API + Claude Code JSONL (skips non-usage rows, exclusive input_tokens, warns on 1h cache write).
  const claudeFile=path.join(root,'claude.jsonl.zst');
  const claudeRows=lines([
    {type:'user',timestamp:at(1),content:'hello'},
    {type:'assistant',timestamp:at(2),requestId:'req_c1',message:{id:'msg_1',model:'claude-sonnet-5-5',
      usage:{input_tokens:1000,cache_read_input_tokens:4000,cache_creation_input_tokens:500,output_tokens:200}}}
  ]);
  write(claudeFile,zstdCompressSync(claudeRows));
  const cl=run(['--records',claudeFile,'--format','anthropic','--record-id','cc-1']);
  assert.equal(cl.sessions[0].source,'anthropic:cc-1');
  assert.equal(cl.sessions[0].meta.zstd,1);
  assert.equal(cl.sessions[0].meta.skippedRows,1);
  assert.deepEqual([cl.totals.uncached,cl.totals.read,cl.totals.write,cl.totals.output],[1000,4000,500,200]);
  assert.equal(cl.totals.baseUsd,(1000*2+4000*0.1+500*2.5+200*10)/1e6);
  const cl1h=run(['--records','-','--format','anthropic'],1,{
    input:JSON.stringify({timestamp:at(2),model:'claude-sonnet-5-5',usage:{input_tokens:100,cache_creation_input_tokens:200,cache_creation:{ephemeral_1h_input_tokens:200},output_tokens:50}})
  });
  assert(cl1h.warnings.some(w=>w.includes('anthropic1hCacheWrite')));

  // 4) Gemini API usageMetadata (prompt + toolUse - cached, candidates + thoughts, totalTokenCount verified).
  const gemFile=path.join(root,'gemini.json');
  write(gemFile,JSON.stringify([
    {timestamp:at(3),modelVersion:'models/gemini-4-neon',usageMetadata:{
      promptTokenCount:10000,toolUsePromptTokenCount:400,cachedContentTokenCount:8000,
      candidatesTokenCount:500,thoughtsTokenCount:300,totalTokenCount:11200}},
    {timestamp:at(4),modelVersion:'gemini-helium',usageMetadata:{
      promptTokenCount:2000,cachedContentTokenCount:1000,candidatesTokenCount:100,totalTokenCount:2100}}
  ]));
  const gm=run(['--records',gemFile,'--format','gemini','--record-id','gem-1'],1);
  assert.equal(gm.totals.requests,2);
  assert.deepEqual([gm.totals.uncached,gm.totals.read,gm.totals.output,gm.totals.thinking],[3400,9000,900,300]);
  assert.equal(gm.byModel['gemini-4-neon'].requests,1);
  assert.equal(gm.byModel['gemini-helium'].unpriced,1); // 2026-05-01 is before 2026-12-18 GA!

  // Mixed accessMode conflict detection.
  const mixMode=run(['--records','-','--access-mode','api'],1,{
    input:JSON.stringify({timestamp:at(1),model:'gpt-6.3-astra',uncached:100,output:10,accessMode:'subscription'})
  });
  assert.equal(mixMode.billing.accessMode,'mixed');
  assert(mixMode.warnings.some(w=>w.includes('accessModeConflict')));
});

test('--list-prices, --extra-prices overlay, --rate inline, and opt-in --fetch-missing',async()=>{
  const lp=run(['--list-prices','--vendor','anthropic']);
  assert.equal(lp.mode,'prices');
  assert.equal(lp.counts.anthropic,29);
  assert(lp.models.anthropic.includes('claude-sonnet-5-6'));
  assert(lp.models.anthropic.includes('claude-sonnet-5-5'));

  // Inline --rate with long tier and null cache write.
  const rated=run(['--records','-','--rate','custom-llm=2,0.2,-,10@1000:4,0.4,-,20'],0,{
    input:JSON.stringify([
      {timestamp:at(1),model:'custom-llm',uncached:600,read:400,output:100},
      {timestamp:at(2),model:'custom-llm',uncached:700,read:400,output:100}
    ])
  });
  assert.equal(rated.pricing.source,'inlineRate');
  assert.equal(rated.pricing.provisional,false);
  assert.equal(rated.totals.long,1);
  assert.equal(rated.totals.baseUsd,((600+700)*2+(400+400)*0.2+200*10)/1e6);
  assert.equal(rated.totals.apiUsd,((600*2+400*0.2+100*10)+(700*4+400*0.4+100*20))/1e6);

  // --extra-prices overlay preserves provisional flag when set.
  const provFile=path.join(root,'prov-overlay.json');
  write(provFile,JSON.stringify({revision:'prov-1',provisional:true,models:{'custom-ov':[{rates:[5,0.5,null,15]}]}}));
  const ovRes=run(['--records','-','--extra-prices',provFile],0,{
    input:JSON.stringify({timestamp:at(1),model:'custom-ov',uncached:1000,output:100})
  });
  assert.equal(ovRes.pricing.provisional,true);
  assert.equal(ovRes.scope.provisional,true);
  assert.equal(ovRes.billing.basis,'provisionalApiReference');
  assert.equal(ovRes.totals.baseUsd,(1000*5+100*15)/1e6);

  // Opt-in --fetch-missing via loopback mock server (never overwrites existing versioned models or queries internal labels).
  const hits=[];
  const server=http.createServer((req,res)=>{
    hits.push(req.url);
    if(req.url==='/or.json'){
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({data:[
        {id:'deepseek/deepseek-v4',pricing:{prompt:'0.0000005',input_cache_read:'0.0000001',completion:'0.000002'}},
        {id:'google/gemini-helium',pricing:{prompt:'0.000099',completion:'0.000099'}}
      ]}));
      return;
    }
    if(req.url==='/md.json'){
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({xai:{models:{'grok-next':{id:'grok-next',cost:{input:3,output:15,cache_read:0.3}}}}}));
      return;
    }
    res.writeHead(404);res.end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  try{
    const env={PRICE_LOOKUP_OPENROUTER_URL:base+'/or.json',PRICE_LOOKUP_MODELS_DEV_URL:base+'/md.json'};
    const fetched=await runAsync(['--records','-','--fetch-missing'],0,{
      input:JSON.stringify([
        {timestamp:at(1),model:'deepseek-v4',uncached:100000,read:50000,output:1000},
        {timestamp:at(2),model:'grok-next',uncached:100000,read:0,output:1000}
      ]),
      env
    });
    assert.equal(fetched.ok,true);
    assert.equal(fetched.pricing.provisional,true);
    assert.equal(fetched.pricing.apiLookup,true);
    assert.equal(fetched.scope.provisional,true);
    assert.equal(fetched.billing.basis,'provisionalApiReference');
    assert.equal(fetched.totals.baseUsd,((100000*0.5+50000*0.1+1000*2)+(100000*3+1000*15))/1e6);
    assert(fetched.notes.some(n=>n.includes('provisionalApiPricing')));

    // Exercise casing and prefixes with a synthetic route added by a partial overlay.
    const guardFile=path.join(root,'synthetic-routes.json');
    const route='gemini-synthetic-test-route';
    write(guardFile,JSON.stringify({unpriced:[route]}));
    hits.length=0;
    const guarded=await runAsync(['--records','-','--extra-prices',guardFile,'--fetch-missing'],1,{
      input:JSON.stringify([
        {timestamp:'2026-12-17T00:00:00Z',model:'gemini-helium',uncached:100,output:10},
        {timestamp:'2026-12-17T00:00:01Z',model:'google/gemini-helium',uncached:100,output:10},
        {timestamp:'2026-12-19T00:00:00Z',model:route,uncached:100,output:10},
        {timestamp:'2026-12-19T00:00:01Z',model:route.toUpperCase(),uncached:100,output:10},
        {timestamp:'2026-12-19T00:00:02Z',model:'models/'+route,uncached:100,output:10},
        {timestamp:'2026-12-19T00:00:03Z',model:'models/12345',uncached:100,output:10}
      ]),
      env
    });
    assert.equal(guarded.totals.unpriced,6);
    assert.equal(guarded.pricing.provisional,false);
    assert.equal(hits.length,0);
  }finally{
    server.close();
  }
});

test('mixed source groups, time windows and access modes keep their accounting boundaries',()=>{
  // P0-01: mixed AG + generic record group with turns matches flat selection identically (never drops AG).
  ag(120,[{...msg(1,2),input_tokens:20000,cache_read_tokens:0,cache_write_tokens:0,output_tokens:500,thinking_tokens:0}]);
  const recP0=path.join(root,'p0-rec.jsonl');
  write(recP0,lines([{id:'p0-1',timestamp:at(2),model:'gpt-6.2-sol',turn:'t-keep',uncached:1000,output:10}]));
  const flatP0=run(['--source',agSrc(120),'--records',recP0,'--record-id','rec1','--turns','t-keep','--from',at(1),'--to',at(5)]);
  const grpP0=run(groupFile([{name:'mix',role:'work',sources:[agSrc(120),'records:rec1'],turns:['t-keep'],from:at(1),to:at(5)}],
    {records:[{path:recP0,kind:'records',id:'rec1',format:'standard'}]}));
  assert.equal(flatP0.totals.requests,2);
  assert.equal(grpP0.totals.requests,2);
  assert.equal(grpP0.totals.raw,flatP0.totals.raw);
  assert.equal(grpP0.totals.baseUsd,flatP0.totals.baseUsd);

  // P0-02: mixed timed + timeless records in one source marks scope.timeless and nulls meteredThrough.
  const mixTime=run(['--records','-','--at','2026-07-30T00:00:00Z'],0,{
    input:JSON.stringify([
      {timestamp:'2026-07-29T00:00:00Z',model:'gpt-5.6-luna',uncached:1000,output:10},
      {model:'gpt-5.6-luna',uncached:1000,output:10}
    ])
  });
  assert.equal(mixTime.scope.timeless,true);
  assert.equal(mixTime.meteredThrough,null);
  assert.equal(mixTime.sessions[0].timelessRequests,1);
  assert.equal(mixTime.totals.requests,2);

  // P1-02: dedup runs before window/turn filtering and detects time/turn/accessMode/compact conflicts.
  const dupFile=path.join(root,'dup-conflict.jsonl');
  write(dupFile,lines([
    {id:'dup-1',timestamp:'2026-07-29T00:00:00Z',model:'gpt-5.6-luna',turn:'t1',accessMode:'api',uncached:1000,output:10},
    {id:'dup-1',timestamp:'2026-07-30T00:00:00Z',model:'gpt-5.6-luna',turn:'t2',accessMode:'subscription',compact:true,uncached:1000,output:10}
  ]));
  const dupRes=run(['--records',dupFile,'--turns','t1,t2'],1);
  assert.equal(dupRes.totals.requests,1);
  assert(dupRes.warnings.some(w=>w.includes('responseTimeConflict')));
  assert(dupRes.warnings.some(w=>w.includes('idConflict')));
  assert(dupRes.warnings.some(w=>w.includes('turnNotFound:t2')));
  // Split windows do not silently bill both copies cleanly.
  const splitBefore=run(['--records',dupFile,'--to','2026-07-30T00:00:00Z'],1);
  const splitAfter=run(['--records',dupFile,'--from','2026-07-30T00:00:00Z'],1);
  assert(splitBefore.warnings.some(w=>w.includes('responseTimeConflict')));
  assert(splitAfter.warnings.some(w=>w.includes('responseTimeConflict')));
  assert.equal(splitAfter.totals.requests,0);

  // P1-03: duplicate physical record file rejected.
  const singleFile=path.join(root,'once.json');
  write(singleFile,JSON.stringify({id:'only-1',timestamp:at(1),model:'gpt-6.2-sol',uncached:100,output:10}));
  assert.match(run(['--records',singleFile,'--records',path.join(root,'.','once.json')],2),/Duplicate record file/);

  // P1-04: nested OpenAI response.id/created_at, Gemini responseId/createTime, and numeric IDs dedup cleanly.
  const nestedOa=run(['--records','-','--format','openai'],0,{
    input:JSON.stringify([
      {response:{id:'resp_nested_1',created_at:Math.floor(Date.parse(at(3))/1000),model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}}},
      {response:{id:'resp_nested_1',created_at:Math.floor(Date.parse(at(3))/1000),model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}}}
    ])
  });
  assert.equal(nestedOa.totals.requests,1);
  assert.equal(nestedOa.duplicates,1);
  assert.equal(nestedOa.meteredThrough,new Date(at(3)).toISOString());

  const nestedGem=run(['--records','-','--format','gemini'],0,{
    input:JSON.stringify([
      {responseId:42,createTime:at(4),modelVersion:'gemini-4-neon',usageMetadata:{promptTokenCount:100,candidatesTokenCount:10,totalTokenCount:110}},
      {responseId:42,createTime:at(4),modelVersion:'gemini-4-neon',usageMetadata:{promptTokenCount:100,candidatesTokenCount:10,totalTokenCount:110}}
    ])
  });
  assert.equal(nestedGem.totals.requests,1);
  assert.equal(nestedGem.duplicates,1);
  assert.equal(nestedGem.meteredThrough,new Date(at(4)).toISOString());

  // P1-05: strict malformed/contradictory usage checks across all 4 formats.
  assert(run(['--records','-'],1,{input:JSON.stringify({model:'gpt-6.2-sol',uncached:100,output:10,input_tokens:999})}).warnings.some(w=>w.includes('ambiguousUsageFormat')));
  assert(run(['--records','-','--format','openai'],1,{input:JSON.stringify({model:'gpt-6.2-sol',usage:{input_tokens:100,prompt_tokens:200,output_tokens:10}})}).warnings.some(w=>w.includes('usageFieldConflict')));
  assert(run(['--records','-','--format','openai'],1,{input:JSON.stringify([
    {model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}},
    {model:'gpt-6.2-sol',usage:{total_tokens:500}}
  ])}).warnings.some(w=>w.includes('invalidUsage')));
  assert(run(['--records','-','--format','anthropic'],1,{input:JSON.stringify({model:'claude-sonnet-5-5',usage:{input_tokens:100,output_tokens:10,cache_creation_input_tokens:0,cache_creation:{ephemeral_5m_input_tokens:500}}})}).warnings.some(w=>w.includes('invalidUsage')));
  assert(run(['--records','-','--format','gemini'],1,{input:JSON.stringify({model:'gemini-4-neon',usageMetadata:{promptTokenCount:100,cachedContentTokenCount:150,toolUsePromptTokenCount:200,candidatesTokenCount:10}})}).warnings.some(w=>w.includes('invalidUsage')));
  assert(run(['--records','-','--format','gemini'],1,{input:JSON.stringify([
    {model:'gemini-4-neon',usageMetadata:{promptTokenCount:100,candidatesTokenCount:10,totalTokenCount:110}},
    {model:'gemini-4-neon',usageMetadata:{totalTokenCount:500}}
  ])}).warnings.some(w=>w.includes('invalidUsage')));

  // P1-06: non-boolean provisional in overlay rejected.
  for(const badVal of ['true',1]){
    const badOv=path.join(root,'bad-prov-'+String(badVal)+'.json');
    write(badOv,JSON.stringify({provisional:badVal,models:{'m1':[{rates:[1,0,0,1]}]}}));
    assert.match(run(['--records',singleFile,'--extra-prices',badOv],2),/provisional must be boolean/);
  }

  // P1-09: --list-prices applies --rate, rejects bad --rate, and handles >14k model lists without crashing.
  const lpRate=run(['--list-prices','--vendor','other','--rate','my-custom=1,-,-,5']);
  assert.equal(lpRate.pricing.source,'inlineRate');
  assert(lpRate.models.other.includes('my-custom'));
  assert.match(run(['--list-prices','--rate','bad'],2),/Invalid --rate/);
  const hugeOv=path.join(root,'huge-ov.json');
  write(hugeOv,JSON.stringify({models:Object.fromEntries(Array.from({length:1000},(_,i)=>['zz-model-'+String(i).padStart(4,'0'),[{rates:[1,0,0,2]}]]))}));
  const lpHuge=run(['--list-prices','--extra-prices',hugeOv]);
  assert.equal(lpHuge.ok,true);
  assert(lpHuge.modelCount>=1110);

  // P1-10: flat manifest & CLI sources accept declared record keys.
  const flatRecManifest=path.join(root,'flat-rec.json');
  write(flatRecManifest,JSON.stringify({
    records:[
      {path:singleFile,kind:'openai',id:'oa-only',format:'standard'},
      {path:recP0,kind:'records',id:'unused-rec',format:'standard'}
    ],
    sources:['openai:oa-only']
  }));
  const flatRecRes=run(['--manifest',flatRecManifest]);
  assert.deepEqual(flatRecRes.scope.sources,['openai:oa-only']);
  assert.equal(flatRecRes.totals.requests,1);

  // P2-02: sub-ms Unix timestamp truncates downward identically to Date.parse() on ISO strings.
  const cutoff='2026-05-01T00:00:01.000Z';
  const subIso=run(['--records','-','--to',cutoff],0,{input:JSON.stringify({timestamp:'2026-05-01T00:00:00.9999Z',model:'gpt-6.2-sol',uncached:100,output:10})});
  const subNum=run(['--records','-','--to',cutoff],0,{input:JSON.stringify({timestamp:Date.parse(cutoff)/1000-0.0001,model:'gpt-6.2-sol',uncached:100,output:10})});
  assert.equal(subIso.totals.requests,1);
  assert.equal(subNum.totals.requests,1);

  // P2-03: partial vs mixed accessMode reports counts and per-mode cost breakdown.
  const partialAccess=run(['--records','-'],0,{input:JSON.stringify([
    {timestamp:at(1),model:'gpt-6.2-sol',uncached:1000,output:10,accessMode:'api'},
    {timestamp:at(2),model:'gpt-6.2-sol',uncached:2000,output:20}
  ])});
  assert.equal(partialAccess.billing.accessMode,'partial');
  assert.deepEqual(partialAccess.billing.accessModeCounts,{api:1,subscription:0,unknown:1});
  assert.equal(partialAccess.billing.byAccessMode.api.requests,1);
  assert.equal(partialAccess.billing.byAccessMode.unknown.requests,1);

  const mixedAccess=run(['--records','-'],0,{input:JSON.stringify([
    {timestamp:at(1),model:'gpt-6.2-sol',uncached:1000,output:10,accessMode:'api'},
    {timestamp:at(2),model:'gpt-6.2-sol',uncached:2000,output:20,accessMode:'subscription'}
  ])});
  assert.equal(mixedAccess.billing.accessMode,'mixed');
  assert.equal(mixedAccess.billing.byAccessMode.api.requests,1);
  assert.equal(mixedAccess.billing.byAccessMode.subscription.requests,1);

  // P2-06: overlappingGroups on JSONL throws exit 2 identically to JSON/stdin.
  const overlapJsonl=path.join(root,'overlap.jsonl');
  write(overlapJsonl,lines([{id:'ov1',timestamp:at(2),model:'gpt-6.2-sol',uncached:100,output:10}]));
  assert.match(run(groupFile([
    {name:'g1',role:'work',sources:['records:ov'],from:at(1),to:at(4)},
    {name:'g2',role:'work',sources:['records:ov'],from:at(1),to:at(4)}
  ],{records:[{path:overlapJsonl,kind:'records',id:'ov',format:'standard'}]}),2),/overlappingGroups/);
});

test('structured request IDs, usage containers and exact totals survive duplicate records',async()=>{
  // P0-R1: source IDs and request IDs containing ":id:" never collide.
  const colA=path.join(root,'col-a.json'),colB=path.join(root,'col-b.json');
  write(colA,JSON.stringify({id:'ops:id:9',timestamp:at(1),model:'gpt-6.2-sol',uncached:1000,output:10}));
  write(colB,JSON.stringify({id:'9',timestamp:at(1),model:'gpt-6.2-sol',uncached:1000,output:10}));
  const colManifest=path.join(root,'col-manifest.json');
  write(colManifest,JSON.stringify({records:[
    {path:colA,kind:'acct',id:'alpha',format:'standard'},
    {path:colB,kind:'acct',id:'alpha:id:ops',format:'standard'}
  ]}));
  const colRes=run(['--manifest',colManifest]);
  assert.equal(colRes.totals.requests,2);
  assert.equal(colRes.totals.raw,2020);
  assert.equal(colRes.duplicates,0);

  // P0-R2: partial cache/reasoning details, standard total conflict, and contradictory dual usage containers fail closed.
  assert(run(['--records','-','--format','openai'],1,{input:JSON.stringify([
    {timestamp:at(1),model:'gpt-6.2-sol',usage:{input_tokens:1000,output_tokens:10}},
    {timestamp:at(2),model:'gpt-6.2-sol',usage:{input_tokens_details:{cached_tokens:9000}}}
  ])}).warnings.some(w=>w.includes('invalidUsage')));
  assert(run(['--records','-','--format','openai'],1,{input:JSON.stringify([
    {timestamp:at(1),model:'gpt-6.2-sol',usage:{input_tokens:1000,output_tokens:10}},
    {timestamp:at(2),model:'gpt-6.2-sol',usage:{output_tokens_details:{reasoning_tokens:500}}}
  ])}).warnings.some(w=>w.includes('invalidUsage')));
  assert(run(['--records','-','--format','openai'],1,{input:JSON.stringify({
    timestamp:at(1),model:'gpt-6.2-sol',
    usage:{input_tokens:1000,output_tokens:10},
    response:{usage:{input_tokens:5,output_tokens:1}}
  })}).warnings.some(w=>w.includes('usageContainerConflict')));
  assert(run(['--records','-'],1,{input:JSON.stringify({model:'gpt-6.2-sol',output_tokens:10})}).warnings.some(w=>w.includes('ambiguousUsageFormat')));
  assert(run(['--records','-'],1,{input:JSON.stringify({model:'gpt-6.2-sol',uncached:1000,output:10,total:1010,total_tokens:9999})}).warnings.some(w=>w.includes('usageFieldConflict')));
  assert(run(['--records','-','--format','gemini'],1,{input:JSON.stringify([
    {timestamp:at(1),model:'gemini-4-neon',usageMetadata:{promptTokenCount:100,candidatesTokenCount:10,totalTokenCount:110}},
    {timestamp:at(2),model:'gemini-4-neon',cacheWriteTokenCount:500}
  ])}).warnings.some(w=>w.includes('invalidUsage')));

  // P0-R3: 2,000 requests totaling exact $2,000 produces exact 2000 (no 1999.9999999999 drift).
  const exact2k=writeExact2k('exact-2k-r2.jsonl');
  const r2k=run(['--records',exact2k]);
  assert.equal(r2k.totals.requests,2000);
  assert.equal(r2k.totals.raw,249236100);
  assert.equal(r2k.totals.baseUsd,2000);
  assert.equal(r2k.totals.apiUsd,2000);

  // P1-R1: same vendor response ID across two export files deduplicates & detects cross-file conflicts before windowing.
  const oaF1=path.join(root,'oa-export-1.json'),oaF2=path.join(root,'oa-export-2.json');
  write(oaF1,JSON.stringify({id:'resp_S',timestamp:'2026-07-29T00:00:00Z',model:'gpt-5.6-luna',accessMode:'api',usage:{input_tokens:1000,output_tokens:10}}));
  write(oaF2,JSON.stringify({id:'resp_S',timestamp:'2026-07-30T00:00:00Z',model:'gpt-5.6-luna',accessMode:'subscription',usage:{input_tokens:1000,output_tokens:10}}));
  const xfile=run(['--records',oaF1,'--records',oaF2,'--format','openai'],1);
  assert.equal(xfile.totals.requests,1);
  assert(xfile.warnings.some(w=>w.includes('responseTimeConflict')));
  assert(xfile.warnings.some(w=>w.includes('idConflict')));

  // P1-R2: requestId / request_id / response_id across formats, separate request_id + id without false conflict, and standard numeric created.
  const oaReqId=run(['--records','-','--format','openai'],0,{input:JSON.stringify([
    {requestId:'req-1',timestamp:at(1),model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}},
    {requestId:'req-1',timestamp:at(1),model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}}
  ])});
  assert.equal(oaReqId.totals.requests,1);assert.equal(oaReqId.duplicates,1);
  const oaBothIds=run(['--records','-','--format','openai'],0,{input:JSON.stringify({
    request_id:'req-A',id:'resp-B',timestamp:at(1),model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}
  })});
  assert.equal(oaBothIds.ok,true);assert.equal(oaBothIds.totals.requests,1);
  const gemReqId=run(['--records','-','--format','gemini'],0,{input:JSON.stringify([
    {request_id:'greq-1',timestamp:at(1),model:'gemini-4-neon',usageMetadata:{promptTokenCount:100,candidatesTokenCount:10,totalTokenCount:110}},
    {requestId:'greq-1',timestamp:at(1),model:'gemini-4-neon',usageMetadata:{promptTokenCount:100,candidatesTokenCount:10,totalTokenCount:110}}
  ])});
  assert.equal(gemReqId.totals.requests,1);assert.equal(gemReqId.duplicates,1);
  const anthRespId=run(['--records','-','--format','anthropic'],0,{input:JSON.stringify([
    {response_id:'aresp-1',timestamp:at(1),model:'claude-sonnet-5-5',usage:{input_tokens:100,output_tokens:10}},
    {response_id:'aresp-1',timestamp:at(1),model:'claude-sonnet-5-5',usage:{input_tokens:100,output_tokens:10}}
  ])});
  assert.equal(anthRespId.totals.requests,1);assert.equal(anthRespId.duplicates,1);
  const stdCreated=run(['--records','-'],0,{input:JSON.stringify({created:Math.floor(Date.parse(at(5))/1000),model:'gpt-6.2-sol',uncached:100,output:10})});
  assert.equal(stdCreated.meteredThrough,new Date(at(5)).toISOString());

  // Vendor mismatches, nested prefixes and synthetic routes must stay offline.
  const customFile=path.join(root,'custom-routes.json');
  const synthetic='gemini-test-only-router';
  write(customFile,JSON.stringify({revision:'custom-1',unpriced:[synthetic],aliases:{'test-route':synthetic},
    models:{'gpt-6.2-sol':[{rates:[2,0.2,0,12]}]}}));
  const hits=[];
  const srv=http.createServer((req,res)=>{hits.push(req.url);res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[]}));});
  await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+srv.address().port;
  try{
    const env={PRICE_LOOKUP_OPENROUTER_URL:base+'/or.json',PRICE_LOOKUP_MODELS_DEV_URL:base+'/md.json'};
    const badPref=await runAsync(['--records','-','--fetch-missing'],1,{
      input:JSON.stringify([
        {timestamp:at(1),model:'openai/gemini-4-neon',uncached:100,output:10},
        {timestamp:at(2),model:'google/gpt-5.6-luna',uncached:100,output:10},
        {timestamp:at(3),model:'models/models/12345',uncached:100,output:10},
        {timestamp:'2026-12-17T00:00:00Z',model:'models/models/gemini-helium',uncached:100,output:10},
        {timestamp:at(4),model:'google/models/'+synthetic,uncached:100,output:10}
      ]),
      env
    });
    assert.equal(badPref.totals.unpriced,5);
    assert.equal(hits.length,0);
    const customGuard=await runAsync(['--records','-','--prices',customFile,'--fetch-missing'],1,{
      input:JSON.stringify([synthetic,'test-route','google/'+synthetic.toUpperCase()].map(model=>
        ({timestamp:at(1),model,uncached:100,output:10}))),
      env
    });
    assert.equal(customGuard.totals.unpriced,3);
    assert.equal(hits.length,0);
  }finally{
    srv.close();
  }
});

test('group ownership, response IDs, decimal rates and optional panel costs remain consistent',async()=>{
  // P0-T1: cross-file duplicate in grouped manifest is billed once under its in-window owner, invariant to file order.
  const t1A=path.join(root,'p0t1-a.jsonl'),t1B=path.join(root,'p0t1-b.jsonl');
  const sharedResp={id:'resp_X',timestamp:'2026-07-30T00:05:00Z',model:'gpt-5.6-luna',usage:{input_tokens:9000,output_tokens:10}};
  write(t1A,lines([
    {id:'resp_A',timestamp:'2026-07-29T00:05:00Z',model:'gpt-5.6-luna',usage:{input_tokens:100,output_tokens:10}},
    sharedResp
  ]));
  write(t1B,lines([
    {id:'resp_B',timestamp:'2026-07-30T00:06:00Z',model:'gpt-5.6-luna',usage:{input_tokens:100,output_tokens:10}},
    sharedResp
  ]));
  const mAB=groupFile([
    {name:'day29',role:'work',sources:['openai:a'],from:'2026-07-29T00:00:00Z',to:'2026-07-30T00:00:00Z'},
    {name:'day30',role:'work',sources:['openai:b'],from:'2026-07-30T00:00:00Z',to:'2026-07-31T00:00:00Z'}
  ],{records:[
    {path:t1A,kind:'openai',id:'a',format:'openai'},
    {path:t1B,kind:'openai',id:'b',format:'openai'}
  ]});
  const mBA=groupFile([
    {name:'day30',role:'work',sources:['openai:b'],from:'2026-07-30T00:00:00Z',to:'2026-07-31T00:00:00Z'},
    {name:'day29',role:'work',sources:['openai:a'],from:'2026-07-29T00:00:00Z',to:'2026-07-30T00:00:00Z'}
  ],{records:[
    {path:t1B,kind:'openai',id:'b',format:'openai'},
    {path:t1A,kind:'openai',id:'a',format:'openai'}
  ]});
  const rAB=run([...mAB,'--stage-id','stage-t1']),rBA=run([...mBA,'--stage-id','stage-t1']);
  assert.equal(rAB.ok,true);
  assert.equal(rAB.totals.requests,3);
  assert.equal(rAB.totals.raw,9230);
  assert.equal(rBA.totals.requests,3);
  assert.equal(rBA.totals.raw,9230);
  assert.equal(rAB.totals.baseUsd,rBA.totals.baseUsd);
  assert.equal(rAB.scopeDigest,rBA.scopeDigest);
  assert.equal(rAB.ledger.byGroup.find(g=>g.name==='day30').raw,9120);
  assert.equal(rBA.ledger.byGroup.find(g=>g.name==='day30').raw,9120);
  // Same response hitting two exclusive groups across files throws overlappingGroups.
  assert.match(run(groupFile([
    {name:'g1',role:'work',sources:['openai:a'],from:'2026-07-29T00:00:00Z',to:'2026-07-31T00:00:00Z'},
    {name:'g2',role:'work',sources:['openai:b'],from:'2026-07-29T00:00:00Z',to:'2026-07-31T00:00:00Z'}
  ],{records:[
    {path:t1A,kind:'openai',id:'a',format:'openai'},
    {path:t1B,kind:'openai',id:'b',format:'openai'}
  ]}),2),/overlappingGroups/);

  // P0-T2: malformed non-object usage / usageMetadata (array, string, number) fails closed with invalidUsage.
  for(const [fmt,badRow,goodRow] of [
    ['openai',{timestamp:at(2),model:'gpt-6.2-sol',usage:[100,10]},{timestamp:at(1),model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}}],
    ['openai',{timestamp:at(2),model:'gpt-6.2-sol',response:{usage:'corrupt'}},{timestamp:at(1),model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}}],
    ['anthropic',{timestamp:at(2),model:'claude-sonnet-5-5',message:{usage:[1,2]}},{timestamp:at(1),model:'claude-sonnet-5-5',usage:{input_tokens:100,output_tokens:10}}],
    ['gemini',{timestamp:at(2),model:'gemini-4-neon',usageMetadata:'bad'},{timestamp:at(1),model:'gemini-4-neon',usageMetadata:{promptTokenCount:100,candidatesTokenCount:10,totalTokenCount:110}}],
    ['standard',{timestamp:at(2),model:'gpt-6.2-sol',usage:[100]},{timestamp:at(1),model:'gpt-6.2-sol',uncached:100,output:10}]
  ]){
    const res=run(['--records','-','--format',fmt],1,{input:JSON.stringify([goodRow,badRow])});
    assert.equal(res.ok,false,fmt);
    assert(res.warnings.some(w=>w.includes('invalidUsage')),fmt+': '+JSON.stringify(res.warnings));
  }

  // P0-T3: lossless 13-decimal rate across 3,000 requests reaches exact $100; >24-decimal rate rejected.
  const p0t3File=path.join(root,'p0t3-3k.jsonl');
  write(p0t3File,lines(Array.from({length:3000},(_,i)=>({
    id:'t3-'+i,timestamp:new Date(Date.parse('2026-05-01T00:00:00Z')+i*1000).toISOString(),
    model:'unit-test',uncached:100000,read:0,write:0,output:0
  }))));
  const rT3=run(['--records',p0t3File,'--rate','unit-test=0.3333333333334,-,-,0']);
  assert.equal(rT3.ok,true);
  assert.equal(rT3.totals.baseUsd,100);
  assert.equal(rT3.totals.apiUsd,100);
  assert.match(run(['--records',p0t3File,'--rate','unit-test=1e-25,-,-,0'],2),/over-precision|max 24/);

  // P1-T1: dual respId+reqId indexing deduplicates partial-ID copies, flags reqId with two different message.ids, and falls back to outer OpenAI id.
  const anthPartial=run(['--records','-','--format','anthropic'],0,{input:JSON.stringify([
    {timestamp:at(1),requestId:'req_p1',message:{id:'msg_p1',model:'claude-sonnet-5-5',usage:{input_tokens:100,output_tokens:10}}},
    {timestamp:at(1),message:{id:'msg_p1',model:'claude-sonnet-5-5',usage:{input_tokens:100,output_tokens:10}}}
  ])});
  assert.equal(anthPartial.ok,true);
  assert.equal(anthPartial.totals.requests,1);
  assert.equal(anthPartial.duplicates,1);

  const anthIdConflict=run(['--records','-','--format','anthropic'],1,{input:JSON.stringify([
    {timestamp:at(1),requestId:'req_same',message:{id:'msg_1',model:'claude-sonnet-5-5',usage:{input_tokens:100,output_tokens:10}}},
    {timestamp:at(1),requestId:'req_same',message:{id:'msg_2',model:'claude-sonnet-5-5',usage:{input_tokens:100,output_tokens:10}}}
  ])});
  assert(anthIdConflict.warnings.some(w=>w.includes('idConflict')));

  const oaOuterId=run(['--records','-','--format','openai'],0,{input:JSON.stringify([
    {id:'outer_resp_1',timestamp:at(1),response:{model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}}},
    {id:'outer_resp_1',timestamp:at(1),response:{model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}}}
  ])});
  assert.equal(oaOuterId.ok,true);
  assert.equal(oaOuterId.totals.requests,1);
  assert.equal(oaOuterId.duplicates,1);

  // P1-T3: vendor-prefixed bare numeric enums (openai/1535, anthropic/1535) stay unpriced and trigger zero network hits.
  const hits=[];
  const srv=http.createServer((req,res)=>{
    hits.push(req.url);
    if(req.url==='/md.json'){
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({xai:{models:{'grok-micro':{id:'grok-micro',cost:{input:1e-13,output:1e-13}}}}}));
      return;
    }
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({data:[]}));
  });
  await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+srv.address().port;
  try{
    const env={PRICE_LOOKUP_OPENROUTER_URL:base+'/or.json',PRICE_LOOKUP_MODELS_DEV_URL:base+'/md.json'};
    const numPref=await runAsync(['--records','-','--fetch-missing'],1,{
      input:JSON.stringify([
        {timestamp:at(1),model:'openai/1535',uncached:100,output:10},
        {timestamp:at(2),model:'anthropic/1535',uncached:100,output:10}
      ]),
      env
    });
    assert.equal(numPref.totals.unpriced,2);
    assert.equal(hits.length,0);

    // P2-T2: models.dev 1e-13 USD/1M stays non-zero (no quantization to 0).
    const tinyFetch=await runAsync(['--records','-','--fetch-missing'],0,{
      input:JSON.stringify({timestamp:at(1),model:'grok-micro',uncached:1e12,output:0}),
      env
    });
    assert.equal(tinyFetch.ok,true);
    assert.equal(tinyFetch.totals.baseUsd,1e-7);
  }finally{
    srv.close();
  }

  // P1-T4: --panel-comparison never crashes on legacyEnumRates with null cache rate.
  const legacyNullPrices=path.join(root,'legacy-null-prices.json');
  write(legacyNullPrices,JSON.stringify({
    revision:'legacy-null-test',
    aliases:{'1535':'gemini-4-neon'},
    models:{'gemini-4-neon':[{rates:[3,0.15,0,15]}]},
    legacyEnumRates:{'1535':[3,0.15,null,15]}
  }));
  ag(121,[{...msg(1,2),model:'1535',input_tokens:2000,cache_read_tokens:500,cache_write_tokens:200,output_tokens:50,thinking_tokens:0}]);
  const noPanel=run(['--source',agSrc(121),'--prices',legacyNullPrices]);
  assert.equal(noPanel.ok,true);
  assert.equal(noPanel.diagnostics,undefined);
  const withPanel=run(['--source',agSrc(121),'--prices',legacyNullPrices,'--panel-comparison']);
  assert.equal(withPanel.ok,true);
  assert.equal(withPanel.diagnostics.panelComparison.baseUsd,null);
  assert.equal(withPanel.diagnostics.panelComparison.unpricedLegacy,1);

  // P2-T3: exact rational adjustments() matches totals.baseUsd with zero float drift (self-contained fixture).
  const exact2k=writeExact2k('exact-2k-r3.jsonl');
  const rAdj=run(['--records',exact2k,'--model-factor','gpt-6.3-astra=1']);
  assert.equal(rAdj.totals.baseUsd,2000);
  assert.equal(rAdj.adjustment.adjustedUsd,2000);
  assert.equal(rAdj.adjustment.adjustedApiUsd,2000);
});

test('lossless rate inputs, identity merging and evidence locations preserve priced usage',async()=>{
  // P0-Q1 (1): 20,480 * 1,048,576 * 41.909515857696533203125 / 1e6 = exact $900,000 (lossless 21-decimal rate).
  const f900k=path.join(root,'p0q1-900k.jsonl');
  const lines900k=[];
  const baseTs=Date.parse('2026-07-29T00:00:00Z');
  for(let i=0;i<20480;i++){
    lines900k.push(JSON.stringify({id:'q1-'+i,timestamp:new Date(baseTs+i*1000).toISOString(),
      model:'unit-test',uncached:1048576,read:0,write:0,output:0}));
  }
  write(f900k,lines900k.join('\n')+'\n');
  const r900k=run(['--records',f900k,'--rate','unit-test=41.909515857696533203125,-,-,0']);
  assert.equal(r900k.ok,true);
  assert.equal(r900k.totals.baseUsd,900000);
  assert.equal(r900k.totals.baseUsdExact,'900000');
  assert.equal(r900k.totals.apiUsd,900000);

  // P0-Q1 (2): distinct high-precision rates produce distinct baseUsdExact AND distinct priceDigest.
  const bigRec=JSON.stringify({timestamp:at(1),model:'unit-test',uncached:1048576000000,read:0,write:0,output:0});
  const rPrecA=run(['--records','-','--rate','unit-test=0.59604644775390625,-,-,0'],0,{input:bigRec});
  const rPrecB=run(['--records','-','--rate','unit-test=0.5960464477539062,-,-,0'],0,{input:bigRec});
  assert.equal(rPrecA.totals.baseUsd,625000);
  assert.equal(rPrecA.totals.baseUsdExact,'625000');
  assert.equal(rPrecB.totals.baseUsd,624999.9999999999);
  assert.equal(rPrecB.totals.baseUsdExact,'624999.9999999999475712');
  assert.notEqual(rPrecA.scope.priceDigest,rPrecB.scope.priceDigest);

  // P0-Q1 (3): 25-decimal ordinary decimals and raw JSON 1e-400 are rejected cleanly in both CLI and --extra-prices.
  for(const badRate of ['0.1234567890123456789012345','1.0000000000000000000000001','1e-400']){
    assert.match(run(['--records','-','--rate','unit-test='+badRate+',-,-,0'],2,{input:bigRec}),/over-precision|Invalid/);
  }
  const underflowOv=path.join(root,'ov-1e-400.json');
  write(underflowOv,'{"revision":"bad","models":{"unit-test":[{"rates":[1e-400,0,0,0]}]}}');
  assert.match(run(['--records','-','--extra-prices',underflowOv],2,{input:bigRec}),/Invalid rates/);
  const over25Ov=path.join(root,'ov-25dec.json');
  write(over25Ov,'{"revision":"bad25","models":{"unit-test":[{"rates":[0.1234567890123456789012345,0,0,0]}]}}');
  assert.match(run(['--records','-','--extra-prices',over25Ov],2,{input:bigRec}),/Invalid rates/);

  // P1-Q1: all 6 permutations of A(reqId only), B(respId only), C(both) merge into 1 request, 2 duplicates, 0 warnings.
  const recA={request_id:'R',timestamp:at(1),model:'gpt-6.2-sol',usage:{input_tokens:1000,output_tokens:10}};
  const recB={id:'S',timestamp:at(1),model:'gpt-6.2-sol',usage:{input_tokens:1000,output_tokens:10}};
  const recC={request_id:'R',id:'S',timestamp:at(1),model:'gpt-6.2-sol',usage:{input_tokens:1000,output_tokens:10}};
  const perms=[
    [recA,recB,recC],[recB,recA,recC],[recA,recC,recB],
    [recB,recC,recA],[recC,recA,recB],[recC,recB,recA]
  ];
  for(const p of perms){
    const res=run(['--records','-','--format','openai'],0,{input:JSON.stringify(p)});
    assert.equal(res.ok,true);
    assert.equal(res.totals.requests,1);
    assert.equal(res.totals.raw,1010);
    assert.equal(res.duplicates,2);
    assert.equal(res.sessions[0].meta.repeatedRecords,2);
  }

  // P1-Q3: custom alias conflicting with declared vendor prefix stays unpriced, emits modelVendorConflict, and triggers 0 network hits.
  const aliasConflictOv=path.join(root,'alias-vendor-conflict.json');
  write(aliasConflictOv,JSON.stringify({revision:'ov-alias',aliases:{'review-probe':'gemini-4-neon'}}));
  const hits=[];
  const srv=http.createServer((req,res)=>{
    hits.push(req.url);
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({data:[{id:'openai/review-probe',pricing:{prompt:'0.000001',completion:'0.000002'}}]}));
  });
  await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+srv.address().port;
  try{
    const env={PRICE_LOOKUP_OPENROUTER_URL:base+'/or.json',PRICE_LOOKUP_MODELS_DEV_URL:base+'/md.json'};
    const conf=await runAsync(['--records','-','--extra-prices',aliasConflictOv,'--fetch-missing'],1,{
      input:JSON.stringify({timestamp:at(1),model:'openai/review-probe',uncached:100,output:10}),
      env
    });
    assert.equal(conf.ok,false);
    assert.equal(conf.totals.unpriced,1);
    assert.equal(conf.pricing.provisional,false);
    assert.equal(hits.length,0);
    assert(conf.warnings.some(w=>w.includes('modelVendorConflict:openai/review-probe')));
  }finally{
    srv.close();
  }

  // P2-Q1: cross-file duplicate with different file & line numbers reports coldStarts pointing to the billed in-window owner.
  const csA=path.join(root,'cold-a.jsonl'),csB=path.join(root,'cold-b.jsonl');
  const sharedCold={id:'resp_cold_X',timestamp:'2026-07-30T00:05:00Z',model:'gpt-5.6-luna',usage:{input_tokens:9000,output_tokens:10}};
  write(csA,lines([
    {id:'resp_cold_A1',timestamp:'2026-07-29T00:05:00Z',model:'gpt-5.6-luna',usage:{input_tokens:100,output_tokens:10}},
    sharedCold
  ]));
  write(csB,lines([
    {id:'resp_cold_B1',timestamp:'2026-07-30T00:01:00Z',model:'gpt-5.6-luna',usage:{input_tokens:100,output_tokens:10}},
    {id:'resp_cold_B2',timestamp:'2026-07-30T00:02:00Z',model:'gpt-5.6-luna',usage:{input_tokens:100,output_tokens:10}},
    sharedCold
  ]));
  const coldGrp=run([...groupFile([
    {name:'day29',role:'work',sources:['openai:a'],from:'2026-07-29T00:00:00Z',to:'2026-07-30T00:00:00Z'},
    {name:'day30',role:'work',sources:['openai:b'],from:'2026-07-30T00:00:00Z',to:'2026-07-31T00:00:00Z'}
  ],{records:[
    {path:csA,kind:'openai',id:'a',format:'openai'},
    {path:csB,kind:'openai',id:'b',format:'openai'}
  ]}),'--cold-threshold','5000']);
  assert.equal(coldGrp.ok,true);
  assert.equal(coldGrp.coldStarts.length,1);
  assert.equal(coldGrp.coldStarts[0].source,'openai:b');
  assert.equal(coldGrp.coldStarts[0].input,'cold-b.jsonl');
  assert.equal(coldGrp.coldStarts[0].line,3);
});

test('bulk identity merges preserve alias lookup and exact minute-bucket rounding',async()=>{
  // P1-02: valid alias pointing to uncataloged public model fetches cleanly AND stays 100% invariant across all 6 bridge permutations.
  const aliasOv=path.join(root,'r5-alias-probe.json');
  write(aliasOv,JSON.stringify({revision:'ov-r5',aliases:{'my-new-model':'gpt-probe'}}));
  const hits=[];
  const srv=http.createServer((req,res)=>{
    hits.push(req.url);
    if(req.url==='/or.json'){
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({data:[
        {id:'openai/gpt-probe',pricing:{prompt:'0.000001',completion:'0.000002'}}
      ]}));
      return;
    }
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({}));
  });
  await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+srv.address().port;
  try{
    const env={PRICE_LOOKUP_OPENROUTER_URL:base+'/or.json',PRICE_LOOKUP_MODELS_DEV_URL:base+'/md.json'};
    // Single aliased record fetches gpt-probe -> 1000*1/1e6 + 10*2/1e6 = 0.00102.
    hits.length=0;
    const singleAlias=await runAsync(['--records','-','--extra-prices',aliasOv,'--fetch-missing'],0,{
      input:JSON.stringify({timestamp:at(1),model:'my-new-model',uncached:1000,output:10}),
      env
    });
    assert.equal(singleAlias.ok,true);
    assert.equal(singleAlias.pricing.provisional,true);
    assert.equal(singleAlias.totals.baseUsdExact,'0.00102');
    assert.equal(hits.length,1);

    // All 6 permutations of A(reqId + alias), B(respId + target), C(both + target) produce identical results.
    const recA={request_id:'R5',timestamp:at(1),model:'my-new-model',usage:{input_tokens:1000,output_tokens:10}};
    const recB={id:'S5',timestamp:at(1),model:'gpt-probe',usage:{input_tokens:1000,output_tokens:10}};
    const recC={request_id:'R5',id:'S5',timestamp:at(1),model:'gpt-probe',usage:{input_tokens:1000,output_tokens:10}};
    for(const perm of [
      [recA,recB,recC],[recB,recA,recC],[recA,recC,recB],
      [recB,recC,recA],[recC,recA,recB],[recC,recB,recA]
    ]){
      hits.length=0;
      const r=await runAsync(['--records','-','--format','openai','--extra-prices',aliasOv,'--fetch-missing'],0,{
        input:JSON.stringify(perm),
        env
      });
      assert.equal(r.ok,true);
      assert.equal(r.totals.requests,1);
      assert.equal(r.duplicates,2);
      assert.equal(r.totals.baseUsdExact,'0.00102');
      assert.equal(r.pricing.provisional,true);
      assert.equal(hits.length,1);
    }
  }finally{
    srv.close();
  }

  // P2-01: exact BigInt 4-decimal minute-bucket rounding for --panel-comparison + distinct legacyEnumDigest.
  ag(122,[{...msg(1,2),model:'1535',input_tokens:1,cache_read_tokens:0,cache_write_tokens:0,output_tokens:0,thinking_tokens:0}]);
  const makePanelPrices=(name,rateLit)=>{
    const p=path.join(root,name);
    write(p,`{"revision":"panel-test","aliases":{"1535":"gemini-4-neon"},"models":{"gemini-4-neon":[{"rates":[3,0.15,0,15]}]},"legacyEnumRates":{"1535":[${rateLit},0,0,0]}}`);
    return p;
  };
  const pBelow=makePanelPrices('panel-below.json','49.999999999999999999999999');
  const pExact=makePanelPrices('panel-exact.json','50');
  const pAbove=makePanelPrices('panel-above.json','50.000000000000000000000001');
  const rBelow=run(['--source',agSrc(122),'--prices',pBelow,'--panel-comparison']);
  const rExact=run(['--source',agSrc(122),'--prices',pExact,'--panel-comparison']);
  const rAbove=run(['--source',agSrc(122),'--prices',pAbove,'--panel-comparison']);
  assert.equal(rBelow.diagnostics.panelComparison.baseUsd,0);
  assert.equal(rBelow.diagnostics.panelComparison.baseUsdExact,'0');
  assert.equal(rExact.diagnostics.panelComparison.baseUsd,0.0001);
  assert.equal(rExact.diagnostics.panelComparison.baseUsdExact,'0.0001');
  assert.equal(rAbove.diagnostics.panelComparison.baseUsd,0.0001);
  assert.notEqual(rBelow.diagnostics.panelComparison.legacyEnumDigest,rExact.diagnostics.panelComparison.legacyEnumDigest);

  // P2-03: bulk 2,000 complementary clusters bridged in both orders stay identical and fast (O(n) index repointing).
  const bulkCount=2000;
  const partReq=[],partResp=[],partBoth=[];
  const t0=Date.parse('2026-07-29T00:00:00Z');
  for(let i=0;i<bulkCount;i++){
    const ts=new Date(t0+i*1000).toISOString();
    partReq.push({request_id:'br-'+i,timestamp:ts,model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}});
    partResp.push({id:'bs-'+i,timestamp:ts,model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}});
    partBoth.push({request_id:'br-'+i,id:'bs-'+i,timestamp:ts,model:'gpt-6.2-sol',usage:{input_tokens:100,output_tokens:10}});
  }
  const bulkLastFile=path.join(root,'bulk-last.jsonl'),bulkFirstFile=path.join(root,'bulk-first.jsonl');
  write(bulkLastFile,lines([...partReq,...partResp,...partBoth]));
  write(bulkFirstFile,lines([...partBoth,...partReq,...partResp]));
  const rBulkLast=run(['--records',bulkLastFile,'--format','openai']);
  const rBulkFirst=run(['--records',bulkFirstFile,'--format','openai']);
  assert.equal(rBulkLast.ok,true);
  assert.equal(rBulkLast.totals.requests,bulkCount);
  assert.equal(rBulkLast.duplicates,bulkCount*2);
  assert.equal(rBulkLast.totals.baseUsdExact,rBulkFirst.totals.baseUsdExact);
  assert.equal(rBulkFirst.totals.requests,bulkCount);
  assert.equal(rBulkFirst.duplicates,bulkCount*2);
});

test('normalized aliases preserve local pricing history and vendor constraints',async()=>{
  const hits=[];
  const srv=http.createServer((req,res)=>{
    hits.push(req.url);
    if(req.url==='/or.json'){
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({data:[
        {id:'openai/gpt-probe',pricing:{prompt:'0.000001',completion:'0.000002'}},
        {id:'google/gemini-probe',pricing:{prompt:'0.000001',completion:'0.000002'}},
        {id:'google/gemini-helium',pricing:{prompt:'0.000001',completion:'0.000002'}},
        {id:'anthropic/probe-v1',pricing:{prompt:'0.000001',completion:'0.000002'}}
      ]}));
      return;
    }
    if(req.url==='/md.json'){
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({
        anthropic:{models:{'probe-v2':{id:'probe-v2',cost:{input:1,output:2}}}}
      }));
      return;
    }
    res.writeHead(404);res.end();
  });
  await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+srv.address().port;
  try{
    const env={PRICE_LOOKUP_OPENROUTER_URL:base+'/or.json',PRICE_LOOKUP_MODELS_DEV_URL:base+'/md.json'};

    // (1) Uppercase target GPT-PROBE and models/gemini-probe across all 6 bridge permutations.
    const ovUpper=path.join(root,'r6-ov-upper.json');
    write(ovUpper,JSON.stringify({revision:'ov-up',aliases:{'my-new-model':'GPT-PROBE'}}));
    const oaA={request_id:'R6',timestamp:at(1),model:'my-new-model',usage:{input_tokens:1000,output_tokens:10}};
    const oaB={id:'S6',timestamp:at(1),model:'GPT-PROBE',usage:{input_tokens:1000,output_tokens:10}};
    const oaC={request_id:'R6',id:'S6',timestamp:at(1),model:'GPT-PROBE',usage:{input_tokens:1000,output_tokens:10}};
    for(const perm of [[oaA,oaB,oaC],[oaB,oaA,oaC],[oaA,oaC,oaB],[oaB,oaC,oaA],[oaC,oaA,oaB],[oaC,oaB,oaA]]){
      hits.length=0;
      const r=await runAsync(['--records','-','--format','openai','--extra-prices',ovUpper,'--fetch-missing'],0,{input:JSON.stringify(perm),env});
      assert.equal(r.ok,true);
      assert.equal(r.totals.requests,1);
      assert.equal(r.duplicates,2);
      assert.equal(r.totals.baseUsdExact,'0.00102');
      assert.equal(r.pricing.provisional,true);
      assert.equal(hits.length,1);
    }

    const ovGem=path.join(root,'r6-ov-gem.json');
    write(ovGem,JSON.stringify({revision:'ov-gem',aliases:{'my-new-model':'models/gemini-probe'}}));
    const gA={requestId:'RG6',timestamp:at(1),modelVersion:'my-new-model',usageMetadata:{promptTokenCount:1000,candidatesTokenCount:10,totalTokenCount:1010}};
    const gB={responseId:'SG6',timestamp:at(1),modelVersion:'models/gemini-probe',usageMetadata:{promptTokenCount:1000,candidatesTokenCount:10,totalTokenCount:1010}};
    const gC={requestId:'RG6',responseId:'SG6',timestamp:at(1),modelVersion:'models/gemini-probe',usageMetadata:{promptTokenCount:1000,candidatesTokenCount:10,totalTokenCount:1010}};
    for(const perm of [[gA,gB,gC],[gB,gA,gC],[gA,gC,gB],[gB,gC,gA],[gC,gA,gB],[gC,gB,gA]]){
      hits.length=0;
      const r=await runAsync(['--records','-','--format','gemini','--extra-prices',ovGem,'--fetch-missing'],0,{input:JSON.stringify(perm),env});
      assert.equal(r.ok,true);
      assert.equal(r.totals.requests,1);
      assert.equal(r.duplicates,2);
      assert.equal(r.totals.baseUsdExact,'0.00102');
      assert.equal(r.pricing.provisional,true);
      assert.equal(hits.length,1);
    }

    // (2) Aliases to google/gemini-helium & models/gemini-helium never trigger --fetch-missing or overwrite since history.
    const ovHelium=path.join(root,'r6-ov-helium.json');
    write(ovHelium,JSON.stringify({revision:'ov-hel',aliases:{'hel-g':'google/gemini-helium','hel-m':'models/gemini-helium'}}));
    hits.length=0;
    const helRes=await runAsync(['--records','-','--extra-prices',ovHelium,'--fetch-missing'],1,{
      input:JSON.stringify([
        {timestamp:'2026-12-17T23:59:59Z',model:'hel-g',uncached:1000,output:10},
        {timestamp:'2026-12-17T23:59:59Z',model:'hel-m',uncached:1000,output:10},
        {timestamp:'2026-12-17T23:59:59Z',model:'gemini-helium',uncached:1000,output:10},
        {timestamp:'2026-12-18T00:00:01Z',model:'hel-m',uncached:1000,output:10}
      ]),
      env
    });
    assert.equal(hits.length,0);
    assert.equal(helRes.pricing.provisional,false);
    assert.equal(helRes.totals.unpriced,3);
    assert.equal(helRes.totals.requests,4);

    // (3) Local --rate / --extra-prices model is never overwritten by uppercase / models/ alias with --fetch-missing.
    const ovLocalAlias=path.join(root,'r6-ov-local.json');
    write(ovLocalAlias,JSON.stringify({revision:'ov-loc',aliases:{'alias-m':'models/gpt-probe','alias-u':'GPT-PROBE'}}));
    hits.length=0;
    const locRes=await runAsync(['--records','-','--rate','gpt-probe=9,-,-,5','--extra-prices',ovLocalAlias,'--fetch-missing'],0,{
      input:JSON.stringify([
        {timestamp:at(1),model:'gpt-probe',uncached:1000,output:10},
        {timestamp:at(2),model:'alias-m',uncached:1000,output:10},
        {timestamp:at(3),model:'alias-u',uncached:1000,output:10}
      ]),
      env
    });
    assert.equal(hits.length,0);
    assert.equal(locRes.pricing.provisional,false);
    assert.equal(locRes.totals.baseUsdExact,'0.02715');

    // (4) Neutral alias target preserves explicit vendor across OpenRouter and models.dev; missing vendor stays unpriced.
    const ovNeutral=path.join(root,'r6-ov-neutral.json');
    write(ovNeutral,JSON.stringify({revision:'ov-neu',aliases:{'my-v1':'probe-v1','my-v2':'probe-v2'}}));
    const mixOr=await runAsync(['--records','-','--extra-prices',ovNeutral,'--fetch-missing'],1,{
      input:JSON.stringify([
        {timestamp:at(1),model:'openai/my-v1',uncached:1000,output:10},
        {timestamp:at(2),model:'anthropic/my-v1',uncached:1000,output:10}
      ]),
      env
    });
    assert.equal(mixOr.ok,false);
    assert.equal(mixOr.totals.unpriced,1);
    assert.equal(mixOr.byModel['anthropic/probe-v1'].baseUsdExact,'0.00102');
    assert.equal(mixOr.byModel['openai/probe-v1'].unpriced,1);

    const mixMd=await runAsync(['--records','-','--extra-prices',ovNeutral,'--fetch-missing'],1,{
      input:JSON.stringify([
        {timestamp:at(1),model:'openai/my-v2',uncached:1000,output:10},
        {timestamp:at(2),model:'anthropic/my-v2',uncached:1000,output:10}
      ]),
      env
    });
    assert.equal(mixMd.ok,false);
    assert.equal(mixMd.totals.unpriced,1);
    assert.equal(mixMd.byModel['anthropic/probe-v2'].baseUsdExact,'0.00102');
    assert.equal(mixMd.byModel['openai/probe-v2'].unpriced,1);

    // Same report containing neutral probe-v1 (fetched from anthropic/probe-v1) AND openai/my-v1 must NOT leak Anthropic price to OpenAI.
    const leakTest=await runAsync(['--records','-','--extra-prices',ovNeutral,'--fetch-missing'],1,{
      input:JSON.stringify([
        {timestamp:at(1),model:'probe-v1',uncached:1000,output:10},
        {timestamp:at(2),model:'openai/my-v1',uncached:1000,output:10}
      ]),
      env
    });
    assert.equal(leakTest.ok,false);
    assert.equal(leakTest.totals.unpriced,1);
    assert.equal(leakTest.byModel['probe-v1'].baseUsdExact,'0.00102');
  }finally{
    srv.close();
  }
});

test('vendor-qualified prices match equivalent names and alias chains without accepting foreign rates',async()=>{
  const hits=[];
  const srv=http.createServer((req,res)=>{
    hits.push(req.url);
    if(req.url==='/or.json'){
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({data:[
        {id:'openai/gpt-probe',pricing:{prompt:'0.000001',completion:'0.000002'}},
        {id:'google/gemini-probe',pricing:{prompt:'0.000001',completion:'0.000002'}},
        {id:'anthropic/claude-probe',pricing:{prompt:'0.000001',completion:'0.000002'}},
        {id:'xai/probe-x',pricing:{prompt:'0.000001',completion:'0.000002'}},
        {id:'deepseek/probe-ds',pricing:{prompt:'0.000001',completion:'0.000002'}}
      ]}));
      return;
    }
    if(req.url==='/md.json'){
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({
        xai:{models:{'probe-x2':{id:'probe-x2',cost:{input:1,output:2}}}},
        deepseek:{models:{'probe-ds2':{id:'probe-ds2',cost:{input:1,output:2}}}}
      }));
      return;
    }
    res.writeHead(404);res.end();
  });
  await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+srv.address().port;
  try{
    const env={PRICE_LOOKUP_OPENROUTER_URL:base+'/or.json',PRICE_LOOKUP_MODELS_DEV_URL:base+'/md.json'};

    // P1-01 (1): vendor-prefixed --rate / --extra-prices match bare, uppercase, models/, and alias inputs across all 3 vendors with 0 network hits.
    const ovPrefAlias=path.join(root,'r7-ov-pref-alias.json');
    write(ovPrefAlias,JSON.stringify({revision:'ov-pa',aliases:{'a-oa':'GPT-PROBE','a-gm':'models/gemini-probe','a-an':'CLAUDE-PROBE'}}));
    hits.length=0;
    const symRate=await runAsync([
      '--records','-',
      '--rate','openai/gpt-probe=9,-,-,5',
      '--rate','google/gemini-probe=9,-,-,5',
      '--rate','anthropic/claude-probe=9,-,-,5',
      '--extra-prices',ovPrefAlias,
      '--fetch-missing'
    ],0,{
      input:JSON.stringify([
        {timestamp:at(1),model:'gpt-probe',uncached:1000,output:10},
        {timestamp:at(2),model:'a-oa',uncached:1000,output:10},
        {timestamp:at(3),model:'gemini-probe',uncached:1000,output:10},
        {timestamp:at(4),model:'a-gm',uncached:1000,output:10},
        {timestamp:at(5),model:'claude-probe',uncached:1000,output:10},
        {timestamp:at(6),model:'a-an',uncached:1000,output:10}
      ]),
      env
    });
    assert.equal(hits.length,0);
    assert.equal(symRate.pricing.provisional,false);
    assert.equal(symRate.totals.baseUsdExact,'0.0543');

    // P1-01 (2): vendor-prefixed local versioned model with since protects bare pre-since record with 0 network hits.
    const ovSince=path.join(root,'r7-ov-since.json');
    write(ovSince,JSON.stringify({revision:'ov-since',models:{'openai/gpt-probe':[{since:'2026-12-18T00:00:00Z',rates:[9,0,0,5]}]}}));
    hits.length=0;
    const sinceRes=await runAsync(['--records','-','--extra-prices',ovSince,'--fetch-missing'],1,{
      input:JSON.stringify([
        {timestamp:'2026-12-17T23:59:59Z',model:'gpt-probe',uncached:1000,output:10},
        {timestamp:'2026-12-18T00:00:01Z',model:'gpt-probe',uncached:1000,output:10}
      ]),
      env
    });
    assert.equal(hits.length,0);
    assert.equal(sinceRes.pricing.provisional,false);
    assert.equal(sinceRes.totals.unpriced,1);
    assert.equal(sinceRes.totals.pricedBaseUsd,0.00905);

    // Normalized second hop into a bundled, versioned alias.
    for(const target of ['GEMINI-HELIUM-LOW','models/gemini-helium-low','google/gemini-helium-low']){
      const file=priceFile('normalized-chain',{aliases:{'my-chain':target}});
      const result=await runAsync(['--records','-','--extra-prices',file,'--fetch-missing'],1,{
        input:lines([priceRow('my-chain',1,beforePrice),priceRow('my-chain',2),priceRow('gemini-helium',2)]),env
      });
      assert.equal(result.byModel['gemini-helium'].requests,2);
      assert.equal(result.totals.unpriced,1);
      assert.equal(result.duplicates,1);
      assert.equal(hits.length,0);
    }

    // P1-02: third-party (xAI, DeepSeek) provisional fetched prices never cross-bleed into explicit openai/ records in either API or order.
    const ovThird=path.join(root,'r7-ov-third.json');
    write(ovThird,JSON.stringify({revision:'ov-3p',aliases:{'my-x':'probe-x','my-ds':'probe-ds','my-x2':'probe-x2','my-ds2':'probe-ds2'}}));
    for(const [neutral,aliased] of [['probe-x','openai/my-x'],['probe-ds','openai/my-ds'],['probe-x2','openai/my-x2'],['probe-ds2','openai/my-ds2']]){
      for(const pair of [[neutral,aliased],[aliased,neutral]]){
        const res=await runAsync(['--records','-','--extra-prices',ovThird,'--fetch-missing'],1,{
          input:JSON.stringify([
            {timestamp:at(1),model:pair[0],uncached:1000,output:10},
            {timestamp:at(2),model:pair[1],uncached:1000,output:10}
          ]),
          env
        });
        assert.equal(res.ok,false);
        assert.equal(res.totals.requests,2);
        assert.equal(res.totals.unpriced,1);
        assert.equal(res.totals.baseUsd,null);
        assert.equal(res.totals.baseUsdExact,null);
        assert.equal(res.byModel[neutral].baseUsdExact,'0.00102');
      }
    }
  }finally{
    srv.close();
  }
});

test('registered price keys and third-party aliases retain their provider',async()=>{
  const hits=[];
  const srv=http.createServer((req,res)=>{
    hits.push(req.url);
    if(req.url==='/or.json'){
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({data:[
        {id:'google/gemini-probe',pricing:{prompt:'0.000001',completion:'0.000002'}},
        {id:'anthropic/probe-v1',pricing:{prompt:'0.000001',completion:'0.000002'}}
      ]}));
      return;
    }
    if(req.url==='/md.json'){
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({
        anthropic:{models:{'probe-v2':{id:'probe-v2',cost:{input:1,output:2}}}}
      }));
      return;
    }
    res.writeHead(404);res.end();
  });
  await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+srv.address().port;
  try{
    const env={PRICE_LOOKUP_OPENROUTER_URL:base+'/or.json',PRICE_LOOKUP_MODELS_DEV_URL:base+'/md.json'};

    // P1-01 (1): local model keys registered as models/ or UPPERCASE or prefixed alias match bare input with 0 fetches & enforce since.
    for(const regKey of ['models/gemini-probe','GOOGLE/GEMINI-PROBE']){
      const ov=path.join(root,'r8-reg-'+regKey.replace(/[^a-z0-9]/gi,'_')+'.json');
      write(ov,JSON.stringify({revision:'r8',models:{[regKey]:[{since:'2026-12-18T00:00:00Z',rates:[9,null,null,5]}]}}));
      hits.length=0;
      const r=await runAsync(['--records','-','--format','gemini','--extra-prices',ov,'--fetch-missing'],1,{
        input:JSON.stringify([
          {timestamp:'2026-12-17T23:59:59Z',modelVersion:'gemini-probe',usageMetadata:{promptTokenCount:1000,candidatesTokenCount:10,totalTokenCount:1010}},
          {timestamp:'2026-12-18T00:00:00Z',modelVersion:'gemini-probe',usageMetadata:{promptTokenCount:1000,candidatesTokenCount:10,totalTokenCount:1010}}
        ]),
        env
      });
      assert.equal(hits.length,0);
      assert.equal(r.pricing.provisional,false);
      assert.equal(r.totals.unpriced,1);
      assert.equal(r.totals.pricedBaseUsd,0.00905);
    }
    // Prefixed alias key matches bare input offline with 0 fetches.
    const ovPrefAliasKey=path.join(root,'r8-pref-alias-key.json');
    write(ovPrefAliasKey,JSON.stringify({revision:'r8a',aliases:{'google/gemini-probe':'gemini-4-neon'}}));
    hits.length=0;
    const rPrefA=await runAsync(['--records','-','--extra-prices',ovPrefAliasKey,'--fetch-missing'],0,{
      input:JSON.stringify({timestamp:at(1),model:'gemini-probe',uncached:1000,output:10}),
      env
    });
    assert.equal(hits.length,0);
    assert.equal(rPrefA.pricing.provisional,false);
    assert.equal(rPrefA.byModel['gemini-4-neon'].requests,1);

    // P1-01 (2): offline explicit vendor alias prefers openai/probe-v1 (with since) over bare probe-v1 and deduplicates cleanly with direct model.
    const ovDual=path.join(root,'r8-dual-local.json');
    write(ovDual,JSON.stringify({
      revision:'r8d',
      aliases:{'my-v1':'probe-v1'},
      models:{
        'probe-v1':[{rates:[1,0,0,2]}],
        'openai/probe-v1':[{since:'2026-12-18T00:00:00Z',rates:[9,null,null,5]}]
      }
    }));
    const rPre=run(['--records','-','--extra-prices',ovDual],1,{
      input:JSON.stringify([
        {timestamp:'2026-12-17T23:59:59Z',model:'openai/probe-v1',uncached:1000,output:10},
        {timestamp:'2026-12-17T23:59:59Z',model:'openai/my-v1',uncached:1000,output:10}
      ])
    });
    assert.equal(rPre.totals.unpriced,2);
    const rPost=run(['--records','-','--extra-prices',ovDual],0,{
      input:JSON.stringify([
        {timestamp:'2026-12-18T00:00:00Z',model:'openai/probe-v1',uncached:1000,output:10},
        {timestamp:'2026-12-18T00:00:00Z',model:'openai/my-v1',uncached:1000,output:10}
      ])
    });
    assert.equal(rPost.ok,true);
    assert.equal(rPost.totals.baseUsdExact,'0.0181');
    const rDedup=run(['--records','-','--extra-prices',ovDual],0,{
      input:JSON.stringify([
        {id:'same-id',timestamp:'2026-12-18T00:00:00Z',model:'openai/probe-v1',uncached:1000,output:10},
        {id:'same-id',timestamp:'2026-12-18T00:00:00Z',model:'openai/my-v1',uncached:1000,output:10}
      ])
    });
    assert.equal(rDedup.ok,true);
    assert.equal(rDedup.totals.requests,1);
    assert.equal(rDedup.duplicates,1);

    // P1-02: third-party explicit inputs (xai/my-x, deepseek/my-x) preserve vendor constraints across OpenRouter & models.dev in both orders.
    const ov3pExp=path.join(root,'r8-3p-explicit.json');
    write(ov3pExp,JSON.stringify({
      revision:'r8-3p',
      aliases:{'xai/my-x1':'probe-v1','deepseek/my-ds1':'probe-v1','xai/my-x2':'probe-v2','deepseek/my-ds2':'probe-v2'}
    }));
    for(const [aliased,neutral] of [['xai/my-x1','probe-v1'],['deepseek/my-ds1','probe-v1'],['xai/my-x2','probe-v2'],['deepseek/my-ds2','probe-v2']]){
      // Standalone stays unpriced (never steals anthropic/probe-v1 or anthropic/probe-v2).
      const solo=await runAsync(['--records','-','--extra-prices',ov3pExp,'--fetch-missing'],1,{
        input:JSON.stringify({timestamp:at(1),model:aliased,uncached:1000,output:10}),
        env
      });
      assert.equal(solo.ok,false);
      assert.equal(solo.totals.unpriced,1);
      assert.equal(solo.totals.baseUsdExact,null);
      // Mixed with bare neutral in both orders keeps third-party explicit record unpriced.
      for(const pair of [[neutral,aliased],[aliased,neutral]]){
        const mix=await runAsync(['--records','-','--extra-prices',ov3pExp,'--fetch-missing'],1,{
          input:JSON.stringify([
            {timestamp:at(1),model:pair[0],uncached:1000,output:10},
            {timestamp:at(2),model:pair[1],uncached:1000,output:10}
          ]),
          env
        });
        assert.equal(mix.ok,false);
        assert.equal(mix.totals.unpriced,1);
        assert.equal(mix.totals.baseUsdExact,null);
        assert.equal(mix.byModel[neutral].baseUsdExact,'0.00102');
      }
    }
  }finally{
    srv.close();
  }
});

test('vendor aliases, conflicting catalog keys and neutral rate isolation are deterministic',async()=>{
  const hits=[];
  const srv=http.createServer((req,res)=>{
    hits.push(req.url);
    if(req.url==='/or.json'){
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({data:[
        {id:'anthropic/probe-v1',pricing:{prompt:'0.000001',completion:'0.000002'}},
        {id:'xai/probe-v1',pricing:{prompt:'0.000009',completion:'0.000005'}},
        {id:'deepseek/probe-v1',pricing:{prompt:'0.000003',completion:'0.000004'}},
        {id:'openai/probe-v1',pricing:{prompt:'0.000006',completion:'0.000007'}}
      ]}));
      return;
    }
    if(req.url==='/md.json'){
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({
        anthropic:{models:{'probe-v2':{id:'probe-v2',cost:{input:1,output:2}}}},
        xai:{models:{'probe-v2':{id:'probe-v2',cost:{input:9,output:5}}}},
        deepseek:{models:{'probe-v2':{id:'probe-v2',cost:{input:3,output:4}}}},
        openai:{models:{'probe-v2':{id:'probe-v2',cost:{input:6,output:7}}}}
      }));
      return;
    }
    res.writeHead(404);res.end();
  });
  await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+srv.address().port;
  try{
    const env={PRICE_LOOKUP_OPENROUTER_URL:base+'/or.json',PRICE_LOOKUP_MODELS_DEV_URL:base+'/md.json'};

    // (1) P1-01-A: prefixed alias key pointing to neutral target propagates alias vendor to bare/case/models/ inputs,
    // enforces since, deduplicates cleanly under same responseId, and never falls back to bare or other-vendor API rates.
    const ovAliasVendor=path.join(root,'r9-alias-vendor.json');
    write(ovAliasVendor,JSON.stringify({
      revision:'r9a',
      aliases:{'google/gemini-probe':'probe-v1'},
      models:{
        'probe-v1':[{rates:[1,0,0,2]}],
        'google/probe-v1':[{since:'2026-12-18T00:00:00Z',rates:[9,null,null,5]}]
      }
    }));
    const variants=['google/gemini-probe','gemini-probe','models/gemini-probe','GEMINI-PROBE'];
    const preRows=variants.map((m,i)=>({responseId:'pre-'+i,timestamp:'2026-12-17T23:59:59Z',modelVersion:m,
      usageMetadata:{promptTokenCount:1000,candidatesTokenCount:10,totalTokenCount:1010}}));
    const postRows=variants.map((m,i)=>({responseId:'post-'+i,timestamp:'2026-12-18T00:00:00Z',modelVersion:m,
      usageMetadata:{promptTokenCount:1000,candidatesTokenCount:10,totalTokenCount:1010}}));
    hits.length=0;
    const rPreA=await runAsync(['--records','-','--format','gemini','--extra-prices',ovAliasVendor,'--fetch-missing'],1,{
      input:JSON.stringify(preRows),env
    });
    assert.equal(hits.length,0);
    assert.equal(rPreA.totals.unpriced,4);
    assert.equal(rPreA.pricing.provisional,false);
    const rPostA=run(['--records','-','--format','gemini','--extra-prices',ovAliasVendor],0,{input:JSON.stringify(postRows)});
    assert.equal(rPostA.ok,true);
    assert.equal(rPostA.totals.baseUsdExact,'0.0362');
    // Same responseId across prefixed and bare variants deduplicates with zero conflict in both orders.
    for(const pair of [['google/gemini-probe','gemini-probe'],['gemini-probe','google/gemini-probe']]){
      const rDup=run(['--records','-','--format','gemini','--extra-prices',ovAliasVendor],0,{
        input:JSON.stringify(pair.map(m=>({responseId:'same-g',timestamp:'2026-12-18T00:00:00Z',modelVersion:m,
          usageMetadata:{promptTokenCount:1000,candidatesTokenCount:10,totalTokenCount:1010}})))
      });
      assert.equal(rDup.ok,true);
      assert.equal(rDup.totals.requests,1);
      assert.equal(rDup.duplicates,1);
      assert.equal(rDup.totals.baseUsdExact,'0.00905');
    }
    // Without local google/probe-v1 (and API only has anthropic/probe-v1), bare gemini-probe stays unpriced.
    const ovAliasNoLocal=path.join(root,'r9-alias-nolocal.json');
    write(ovAliasNoLocal,JSON.stringify({revision:'r9nl',aliases:{'google/gemini-probe':'probe-v1'}}));
    const rNoAnthr=await runAsync(['--records','-','--format','gemini','--extra-prices',ovAliasNoLocal,'--fetch-missing'],1,{
      input:JSON.stringify({timestamp:at(1),modelVersion:'gemini-probe',usageMetadata:{promptTokenCount:1000,candidatesTokenCount:10,totalTokenCount:1010}}),
      env
    });
    assert.equal(rNoAnthr.ok,false);
    assert.equal(rNoAnthr.totals.unpriced,1);
    assert.equal(rNoAnthr.totals.baseUsdExact,null);

    // (2) P1-01-B: conflicting normalized keys inside the same overlay reject non-exact matches identically in both property orders.
    const ovConfM1=path.join(root,'r9-conf-m1.json'),ovConfM2=path.join(root,'r9-conf-m2.json');
    write(ovConfM1,'{"revision":"cm1","models":{"models/gemini-probe":[{"since":"2026-12-18T00:00:00Z","rates":[9,null,null,5]}],"GOOGLE/GEMINI-PROBE":[{"rates":[1,0,0,2]}]}}');
    write(ovConfM2,'{"revision":"cm2","models":{"GOOGLE/GEMINI-PROBE":[{"rates":[1,0,0,2]}],"models/gemini-probe":[{"since":"2026-12-18T00:00:00Z","rates":[9,null,null,5]}]}}');
    for(const ovPath of [ovConfM1,ovConfM2]){
      hits.length=0;
      const rAmb=await runAsync(['--records','-','--extra-prices',ovPath,'--fetch-missing'],1,{
        input:JSON.stringify({timestamp:'2026-12-18T00:00:00Z',model:'gemini-probe',uncached:1000,output:10}),
        env
      });
      assert.equal(rAmb.ok,false);
      assert.equal(rAmb.totals.unpriced,1);
      assert.equal(rAmb.totals.baseUsdExact,null);
      assert.equal(hits.length,0);
      assert(rAmb.warnings.some(w=>w.includes('ambiguousModelPrice')));
    }
    const ovConfA1=path.join(root,'r9-conf-a1.json'),ovConfA2=path.join(root,'r9-conf-a2.json');
    write(ovConfA1,'{"revision":"ca1","aliases":{"models/my-amb":"gemini-helium","MY-AMB":"gemini-4-neon"}}');
    write(ovConfA2,'{"revision":"ca2","aliases":{"MY-AMB":"gemini-4-neon","models/my-amb":"gemini-helium"}}');
    for(const ovPath of [ovConfA1,ovConfA2]){
      const rAmbA=run(['--records','-','--extra-prices',ovPath],1,{
        input:JSON.stringify({timestamp:'2026-12-18T00:00:00Z',model:'my-amb',uncached:1000,output:10})
      });
      assert.equal(rAmbA.ok,false);
      assert.equal(rAmbA.totals.unpriced,1);
      assert(rAmbA.warnings.some(w=>w.includes('ambiguousModelAlias')));
    }

    // (3) P1-02: local bare neutral rate never catches explicit provider/bare inputs offline OR blocks per-provider --fetch-missing.
    const rOff=run(['--records','-','--rate','probe-v1=1,-,-,2'],1,{
      input:JSON.stringify([
        {id:'1',timestamp:at(1),model:'probe-v1',uncached:1000,output:10},
        {id:'2',timestamp:at(2),model:'xai/probe-v1',uncached:1000,output:10},
        {id:'3',timestamp:at(3),model:'deepseek/probe-v1',uncached:1000,output:10}
      ])
    });
    assert.equal(rOff.ok,false);
    assert.equal(rOff.totals.unpriced,2);
    assert.equal(rOff.byModel['probe-v1'].baseUsdExact,'0.00102');
    assert.equal(rOff.byModel['xai/probe-v1'].unpriced,1);
    assert.equal(rOff.byModel['deepseek/probe-v1'].unpriced,1);

    for(const [bareName,rateArg] of [['probe-v1','probe-v1=1,-,-,2'],['probe-v2','probe-v2=1,-,-,2']]){
      const rFetch=await runAsync(['--records','-','--rate',rateArg,'--fetch-missing'],0,{
        input:JSON.stringify([
          {id:'f1',timestamp:at(1),model:'xai/'+bareName,uncached:1000,output:10},
          {id:'f2',timestamp:at(2),model:'deepseek/'+bareName,uncached:1000,output:10},
          {id:'f3',timestamp:at(3),model:'openai/'+bareName,uncached:1000,output:10}
        ]),
        env
      });
      assert.equal(rFetch.ok,true);
      assert.equal(rFetch.pricing.provisional,true);
      assert.equal(rFetch.totals.baseUsdExact,'0.01816');
    }
  }finally{
    srv.close();
  }
});

async function loopbackCatalog(t,data,fallback={}){
  const hits=[];
  const server=http.createServer((req,res)=>{
    hits.push(req.url);
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify(req.url==='/catalog'?{data}:fallback));
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url='http://127.0.0.1:'+server.address().port;
  const env={PRICE_LOOKUP_OPENROUTER_URL:url+'/catalog',PRICE_LOOKUP_MODELS_DEV_URL:url+'/fallback'};
  return {env,hits};
}

// A stray request is observable even if the catalog would have offered a valid price.
async function guardedAudit(t){
  const {env,hits}=await loopbackCatalog(t,[{id:'openai/probe-other',pricing:{prompt:'0.000001',completion:'0.000002'}}]);
  return async(args,records,exit=0,format='standard')=>{
    const report=await runAsync(['--records','-','--format',format,...args,'--fetch-missing'],exit,
      {env,input:JSON.stringify(records)});
    assert.deepEqual(hits,[]);
    return report;
  };
}

function priceFile(name,contents){
  const file=path.join(root,name+'.json');
  write(file,JSON.stringify(contents));
  return file;
}
const priceAt='2026-12-18T00:00:00Z',beforePrice='2026-12-17T23:59:59Z';
const trialRate=[{rates:[9,null,null,5]}],alternateRate=[{rates:[1,0,0,2]}];
const priceRow=(model,id=1,timestamp=priceAt)=>({model,id:String(id),timestamp,uncached:1000,output:10});
const geminiCopy=modelVersion=>({modelVersion,responseId:'one-response',createTime:priceAt,
  usageMetadata:{promptTokenCount:1000,candidatesTokenCount:10,totalTokenCount:1010}});

test('wrapped vendor records use server creation for cutoffs, deduplication and versioned prices',()=>{
  const prices=priceFile('two-clocks',{models:{clock:[alternateRate[0],{since:priceAt,...trialRate[0]}]}});
  for(const [format,wrapper,created,usage] of [
    ['openai','response','created_at',{usage:{input_tokens:1000,output_tokens:10}}],
    ['openai','response','created',{usage:{prompt_tokens:1000,completion_tokens:10}}],
    ['anthropic','message','created_at',{usage:{input_tokens:1000,output_tokens:10}}],
    ['gemini','response','createTime',{usageMetadata:{promptTokenCount:1000,candidatesTokenCount:10}}],
    ['gemini','response','create_time',{usage_metadata:{prompt_token_count:1000,candidates_token_count:10}}],
    ['gemini','interaction','created',{usage:{total_input_tokens:1000,total_output_tokens:10}}],
    ['gemini','interaction','created_at',{usage:{totalInputTokens:1000,totalOutputTokens:10}}]
  ]){
    const rec=(timestamp,time,id='a')=>({timestamp,[wrapper]:{id,model:'clock',[created]:time,...usage}});
    const args=['--records','-','--format',format,'--extra-prices',prices];
    const rows=[rec(priceAt,beforePrice),rec(Date.parse(priceAt)+350,Date.parse(beforePrice)/1000),
      rec(Date.parse(priceAt)+3000,priceAt,'b')];
    const r=run([...args,'--from',beforePrice,'--to',priceAt],0,{input:lines(rows)});
    assert.deepEqual([r.totals.requests,r.duplicates,r.meteredThrough,r.totals.apiUsdExact],
      [1,1,new Date(beforePrice).toISOString(),'0.00102']);
    const later=run([...args,'--from',priceAt],0,{input:lines(rows)});
    assert.deepEqual([later.totals.requests,later.totals.apiUsdExact],[1,'0.00905']);
    const bad=run(args,1,{input:lines([rec('bad',priceAt),rec(priceAt,'bad'),
      {...rec(priceAt,beforePrice),created_at:priceAt},{...rec(priceAt,beforePrice),time:beforePrice},
      {...rec(priceAt,undefined),created:beforePrice},
      {timestamp:priceAt,model:'clock',...usage,[wrapper]:{[created]:beforePrice}}])});
    assert.equal(bad.totals.requests,0);
    assert.equal(bad.warnings.filter(w=>w.includes('invalidTimestamp')).length,2);
    assert.equal(bad.warnings.filter(w=>w.includes('timestampConflict')).length,4);
    const copies=run(args,1,{input:lines([rec(priceAt,beforePrice),rec(priceAt,priceAt)])});
    assert(copies.warnings.some(w=>w.includes('responseTimeConflict')));
  }
  const clash=run(['--records','-','--format','gemini'],1,{input:JSON.stringify({
    timestamp:priceAt,response:{...geminiCopy('gemini-4-neon'),create_time:Date.parse(priceAt)+1}})});
  assert(clash.warnings.some(w=>w.includes('timestampConflict')));
});

test('cache creation details can supply the total without masking invalid counts or a 1h write',()=>{
  const args=['--records','-','--format','anthropic','--rate','meter=2,1,3,4'];
  const detail=(five,hour,total,extra={})=>({timestamp:priceAt,model:'meter',usage:{
    input_tokens:10,output_tokens:2,cache_creation_input_tokens:total,
    cache_creation:{ephemeral_5m_input_tokens:five,ephemeral_1h_input_tokens:hour,...extra}}});
  const r=run(args,0,{input:lines([detail(7),detail(7,0,7),detail(0)])});
  assert.deepEqual([r.totals.requests,r.totals.write,r.totals.apiUsdExact],[3,14,'0.000126']);
  const h=run(args,1,{input:lines([detail(7,4),detail(undefined,6)])});
  assert.equal(h.totals.write,17);
  assert.equal(h.warnings.filter(w=>w.includes('anthropic1hCacheWrite')).length,2);
  const invalid=[detail(7,0,6),detail(7,0,null),detail(1,-1),detail(null),detail('5'),detail(0.5),
    detail(Number.MAX_SAFE_INTEGER,1),detail(4,0,undefined,{ephemeral_1d_input_tokens:9})];
  const bad=run(args,1,{input:lines(invalid)});
  assert.equal(bad.totals.requests,0);
  assert.equal(bad.warnings.filter(w=>w.includes('invalidUsage')).length,invalid.length);
});

test('standard accepts a corroborating input_tokens annotation only alongside a complete tuple',()=>{
  const args=['--records','-','--rate','meter=2,1,3,4'];
  const x={timestamp:priceAt,model:'meter'},u={uncached:10,read:3,write:2,output:4,total_tokens:19};
  const r=run(args,0,{input:lines([{...x,...u,input_tokens:15},{...x,usage:{...u,input_tokens:10}}])});
  assert.deepEqual([r.totals.requests,r.totals.raw,r.totals.apiUsdExact],[2,38,'0.00009']);
  const invalid=[{input_tokens:13},{input_tokens:'15'},{input_tokens:null},{read:undefined},
    {write:null},{output_tokens:4},{prompt_tokens:15},{total_tokens:18},{usage:{input_tokens:15}},
    {usage:{...u,uncached:9,total_tokens:18}},{usage:{...u,model:'other'}}];
  const bad=run(args,1,{input:lines(invalid.map(v=>({...x,...u,input_tokens:15,...v})))});
  assert.equal(bad.totals.requests,0);
  for(const why of ['ambiguousUsageFormat','invalidUsage','usageContainerConflict','modelFieldConflict'])
    assert(bad.warnings.some(w=>w.includes(why)),why);
});

test('normalized provider prices take priority over fallback aliases before and after since',async t=>{
  const audit=await guardedAudit(t);
  const file=priceFile('local-before-alias',{
    aliases:{'my-v1':'probe-other'},
    models:{'openai/my-v1':[{since:priceAt,rates:trialRate[0].rates}],'openai/probe-other':alternateRate}
  });
  const args=['--extra-prices',file];
  const forms=['openai/my-v1','OPENAI/MY-V1','models/openai/my-v1'];
  const early=await audit(args,forms.map((m,i)=>priceRow(m,i,beforePrice)),1);
  assert.equal(early.totals.unpriced,3);
  assert.equal(early.pricing.provisional,false);
  const current=await audit(args,forms.map((m,i)=>priceRow(m,i)));
  assert.equal(current.byModel['openai/my-v1'].baseUsdExact,'0.02715');
  const copies=await audit(args,forms.map(m=>priceRow(m)));
  assert.deepEqual([copies.totals.requests,copies.duplicates,copies.totals.baseUsdExact],[1,2,'0.00905']);
  const ambiguous=priceFile('bare-alias-ambiguity',{aliases:{'my-v1':'probe-other','MY-V1':'second-target'}});
  const result=await audit(['--extra-prices',ambiguous],['My-v1','openai/My-v1','models/openai/MY-V1'].map((m,i)=>priceRow(m,i)),1);
  assert.equal(result.totals.unpriced,3);
  assert(result.warnings.every(w=>w.startsWith('ambiguousModelAlias:')));
});

test('equivalent spellings and UTC instants share one price identity in any registration or copy order',()=>{
  const a='models/gemini-probe',b='GOOGLE/GEMINI-PROBE',c='gemini-probe';
  const entries=[[a,[{since:priceAt,rates:trialRate[0].rates}]],
    [b,[{since:'2026-12-18T08:00:00+08:00',rates:['9.0',null,null,'5.000']}]]];
  const digests=new Set();
  for(const pair of [entries,entries.toReversed()]){
    const file=priceFile('equivalent-schedules',{models:Object.fromEntries(pair)});
    for(const order of [[a,c],[c,a],[a,b],[b,a],[b,c],[c,b]]){
      const r=run(['--records','-','--format','gemini','--extra-prices',file],0,
        {input:JSON.stringify(order.map(geminiCopy))});
      assert.deepEqual([r.totals.requests,r.duplicates,r.totals.baseUsdExact,r.warnings],[1,1,'0.00905',[]]);
      digests.add(r.scope.priceDigest);
    }
  }
  assert.equal(digests.size,1);
});

test('all copies retain ambiguous rates and aliases even alongside exact matches',async t=>{
  const audit=await guardedAudit(t);
  const exact='gemini-probe',other='GOOGLE/GEMINI-PROBE',folded='models/gemini-probe';
  const file=priceFile('ambiguous-evidence',{models:{[exact]:trialRate,[other]:alternateRate}});
  const args=['--extra-prices',file];
  for(const [id,usd] of [[exact,'0.00905'],[other,'0.00102']]){
    const r=await audit(args,geminiCopy(id),0,'gemini');
    assert.equal(r.totals.baseUsdExact,usd);
  }
  for(const pair of [[exact,folded],[other,folded],[exact,other]]){
    for(const order of [pair,pair.toReversed()]){
      const r=await audit(args,order.map(geminiCopy),1,'gemini');
      assert.deepEqual([r.totals.requests,r.duplicates,r.totals.unpriced,r.totals.baseUsdExact],[1,1,1,null]);
      assert(r.warnings.some(w=>w.startsWith('ambiguousModelPrice:')));
    }
  }
  const aliases=priceFile('ambiguous-alias-copies',{aliases:{'my-key':'gemini-helium','MY-KEY':'gemini-4-neon'}});
  for(const order of [['my-key','My-Key'],['My-Key','my-key']]){
    const r=await audit(['--extra-prices',aliases],order.map(geminiCopy),1,'gemini');
    assert.equal(r.totals.baseUsdExact,null);
    assert(r.warnings.some(w=>w.startsWith('ambiguousModelAlias:')));
  }
});

test('Codex context recovery preserves exact and ambiguous model evidence across rollouts',()=>{
  const first='gpt-probe',second='OPENAI/GPT-PROBE',ambiguous='models/gpt-probe';
  const file=priceFile('context-schedules',{models:{[first]:trialRate,[second]:alternateRate}});
  const turn_id=uid(811);
  const row={type:'token_usage_record',timestamp:priceAt,payload:{turn_id,response_id:'context-request',
    usage:{input_tokens:1000,output_tokens:10,total_tokens:1010}}};
  const context=model=>({type:'turn_context',payload:{turn_id,model}});
  let id=820;
  for(const [names,expected] of [
    [[first],'0.00905'],[[second],'0.00102'],[[ambiguous],null],
    [[first,ambiguous],null],[[ambiguous,first],null],[[first,second],null]
  ]){
    const thread=++id;
    roll(thread,[row]);
    roll(thread,names.map(context),'_'+uid(812),true);
    const r=run(['--source',cxSrc(thread),'--extra-prices',file],expected===null?1:0);
    assert.equal(r.sessions[0].meta.turnModelRecovered,1);
    assert.equal(r.totals.baseUsdExact,expected);
    if(expected===null)assert(r.warnings.some(w=>w.startsWith('ambiguousModelPrice:')));
  }
});

test('provider-qualified chains retain the vendor, including a vendor inherited at runtime',async t=>{
  const audit=await guardedAudit(t);
  for(const provider of ['openai','xai']){
    const input=provider+'/my-v1';
    for(const key of [input,'my-v1']){
      const file=priceFile('vendor-chain',{aliases:{[key]:'probe-other',[provider+'/probe-other']:'target'},
        models:{target:alternateRate,[provider+'/target']:trialRate}});
      const report=await audit(['--extra-prices',file],priceRow(input));
      assert.equal(report.byModel[provider+'/target'].baseUsdExact,'0.00905');
      const foreign=priceFile('foreign-chain',{aliases:{[key]:'probe-other',[provider+'/probe-other']:'google/target'},
        models:{'google/target':trialRate}});
      const bad=await audit(['--extra-prices',foreign],priceRow(input),1);
      assert(bad.warnings.some(w=>w.startsWith('modelVendorConflict:')));
    }
  }
  // A distinct unqualified alias does not form a chain with a vendor-qualified price.
  const valid=priceFile('separate-aliases',{aliases:{'xai/my-v1':'probe-other','probe-other':'neutral'},
    models:{'xai/probe-other':trialRate,neutral:alternateRate}});
  const r=await audit(['--extra-prices',valid],[priceRow('xai/my-v1'),priceRow('probe-other',2)]);
  assert.equal(r.totals.baseUsdExact,'0.01007');
});

test('alias cycles, depth and intermediate ambiguity fail before any lookup',async t=>{
  const audit=await guardedAudit(t);
  const chain=n=>Object.fromEntries(Array.from({length:n},(_,i)=>['hop'+i,'hop'+(i+1)]));
  const good=priceFile('max-depth',{aliases:chain(16),models:{hop16:trialRate}});
  assert.equal((await audit(['--extra-prices',good],priceRow('hop0'))).totals.apiUsdExact,'0.00905');
  for(const [aliases,reason] of [[{a:'A'},/cycle/],[{a:'A',A:'other'},/cycle/],[{a:'models/B',b:'A'},/cycle/],
    [{'google/a':'b','google/b':'models/GOOGLE/A'},/cycle/],[chain(17),/depth/],[{a:'models/models/b'},/target/]]){
    const file=priceFile('invalid-chain',{aliases});
    assert.match(run(['--list-prices','--extra-prices',file],2),reason);
    assert.match(await audit(['--extra-prices',file],priceRow('unrelated'),2),reason);
  }
  // Replacing a local price with an alias closes a cycle across layers.
  const dynamic=priceFile('runtime-cycle',{aliases:{a:'b','xai/b':'a'},models:{'xai/a':trialRate}});
  const override=priceFile('runtime-layer',{aliases:{'xai/a':'b'}});
  assert.equal((await audit(['--extra-prices',dynamic],priceRow('xai/a'))).totals.baseUsdExact,'0.00905');
  assert.match(await audit(['--extra-prices',dynamic,'--extra-prices',override],priceRow('xai/a'),2),/cycle/);
  const inherited=priceFile('runtime-depth',{aliases:{...chain(16),'xai/hop16':'end'}});
  assert.equal(run(['--list-prices','--extra-prices',inherited]).ok,true);
  assert.match(await audit(['--extra-prices',inherited],priceRow('xai/hop0'),2),/depth/);
  const joined=priceFile('joined-chains',{aliases:{a:'b',b:'c',c:'d',C:'e',link:'middle',middle:'target'},
    models:{target:trialRate,TARGET:alternateRate}});
  const bad=await audit(['--extra-prices',joined],[priceRow('a'),priceRow('link',2)],1);
  for(const why of ['ambiguousModelAlias','ambiguousModelPrice'])assert(bad.warnings.some(w=>w.startsWith(why)));
  assert.equal(bad.totals.unpriced,2);
});

test('an excluded intermediate alias, unknown label or numeric enum never triggers a catalog request',async t=>{
  const audit=await guardedAudit(t);
  const file=priceFile('protected-hops',{unpriced:['xai/internal','private'],
    aliases:{gateway:'middle',middle:'internal','xai/internal':'probe-other',private:'probe-other',
      other:'models/PRIVATE',masked:'unknown',unknown:'probe-other',viaenum:'9001',9001:'probe-other'}});
  const r=await audit(['--extra-prices',file],['xai/gateway','other','masked','viaenum'].map((m,i)=>priceRow(m,i)),1);
  assert.deepEqual([r.totals.unpriced,r.pricing.provisional],[4,false]);
});

test('each price layer replaces earlier normalized models or aliases and rejects same-layer collisions',()=>{
  const a='models/gemini-probe',b='GOOGLE/GEMINI-PROBE',c='gemini-probe';
  const models={models:{[a]:trialRate}},aliases={aliases:{[b]:'gemini-4-neon'}};
  const first=priceFile('model-layer',models),second=priceFile('alias-layer',aliases);
  const input=JSON.stringify([a,b,c].map((m,i)=>priceRow(m,i)));
  const evaluate=(lo,hi,...options)=>run(['--records','-','--extra-prices',lo,'--extra-prices',hi,...options],0,{input});
  assert.equal(evaluate(first,second).totals.baseUsdExact,'0.00945');
  assert.equal(evaluate(second,first).totals.baseUsdExact,'0.02715');
  assert.equal(evaluate(first,second,'--rate',c+'=1,0,0,2').totals.baseUsdExact,'0.00306');
  const conflict=priceFile('multiple-models',{models:{[a]:trialRate,[b]:alternateRate}});
  assert.equal(evaluate(conflict,second).totals.baseUsdExact,'0.00945');
  assert.equal(evaluate(conflict,first).totals.baseUsdExact,'0.02715');
  for(const obj of [{...models,...aliases},{...aliases,...models}]){
    const file=priceFile('same-layer',obj);
    assert.match(run(['--records','-','--extra-prices',file],2,{input}),/same layer/);
    const base=priceFile('same-base',{revision:'fixture',...obj});
    assert.match(run(['--records','-','--prices',base],2,{input}),/same layer/);
  }
});

test('bundled, custom and overlay unpriced lists are additive and prevent network lookup',async t=>{
  const audit=await guardedAudit(t);
  const bundled=JSON.parse(fs.readFileSync(new URL('../scripts/prices.json',import.meta.url),'utf8'));
  const routes=bundled.unpriced;
  assert(routes.length>0);
  const enumKeys=Object.keys(bundled.aliases).filter(key=>/^\d+$/.test(key)&&routes.includes(bundled.aliases[key]));
  assert(enumKeys.length>0);
  const original=await audit([],routes.concat(enumKeys).map((m,i)=>priceRow(m,i)),1);
  assert.equal(original.totals.unpriced,routes.length+enumKeys.length);
  const fixture={revision:'fixture',aliases:{},models:{'sample-priced':trialRate}};
  const custom=priceFile('custom-inherit',fixture);
  const inherited=await audit(['--prices',custom],routes.map((m,i)=>priceRow(m,i)),1);
  assert.equal(inherited.totals.unpriced,routes.length);
  const empty=priceFile('custom-empty',{...fixture,unpriced:[]});
  assert.equal((await audit(['--prices',empty],priceRow(routes[0]),1)).totals.unpriced,1);
  const own=priceFile('custom-extend',{...fixture,unpriced:['local-synthetic']});
  const extra=priceFile('extra-exclusions',{
    unpriced:['models/gemini-test-label','xai/test-router','synthetic-private'],
    aliases:{'synthetic-private':'probe-other','synthetic-alias':'xai/test-router'}
  });
  const models=[...routes,'LOCAL-SYNTHETIC','google/gemini-test-label','models/XAI/test-router',
    'synthetic-private','synthetic-alias'];
  const extended=await audit(['--prices',own,'--extra-prices',extra],models.map((m,i)=>priceRow(m,i)),1);
  assert.equal(extended.totals.unpriced,models.length);
  assert.equal(extended.pricing.provisional,false);
  const invalid=priceFile('invalid-unpriced',{unpriced:'synthetic'});
  assert.match(run(['--list-prices','--extra-prices',invalid],2),/unpriced/);
});

test('only an explicit independent full price book can replace lookup exclusions',async t=>{
  const {unpriced:[collision]}=JSON.parse(fs.readFileSync(new URL('../scripts/prices.json',import.meta.url),'utf8'));
  const fixture={revision:'fixture',aliases:{},models:{sample:trialRate},inheritBundledUnpriced:false};
  for(const fields of [{},{unpriced:null},{unpriced:['']},{unpriced:[],inheritBundledUnpriced:0}]){
    const file=priceFile('invalid-independent',{...fixture,...fields});
    assert.match(run(['--list-prices','--prices',file],2),/unpriced/i);
  }
  const overlay=priceFile('invalid-overlay',{inheritBundledUnpriced:false,unpriced:[]});
  assert.match(run(['--list-prices','--extra-prices',overlay],2),/Unknown overlay key/);
  const file=priceFile('independent',{...fixture,unpriced:['custom-private']});
  const extra=priceFile('additional',{unpriced:['overlay-private']});
  const args=['--records','-','--prices',file,'--extra-prices',extra];
  const pricing={prompt:'0.000001',completion:'0.000002'};
  const {env,hits}=await loopbackCatalog(t,[{id:collision,pricing},{id:'openai/probe-other',pricing}]);
  const input=lines([priceRow(collision)]);
  assert.equal((await runAsync(args,1,{env,input})).pricing.inheritBundledUnpriced,false);
  const blocked=['custom-private','overlay-private','unknown','12345','models/models/bad'];
  const guarded=await runAsync([...args,'--fetch-missing'],1,{env,input:lines(blocked.map((m,i)=>priceRow(m,i)))});
  assert.equal(guarded.totals.unpriced,blocked.length);
  assert.deepEqual(hits,[]);
  const fetched=await runAsync([...args,'--fetch-missing'],0,{env,input});
  assert.equal(fetched.totals.baseUsdExact,'0.00102');
  assert.equal(fetched.pricing.provisional,true);
  assert.equal(fetched.scope.provisional,true);
  assert.equal(fetched.billing.basis,'provisionalApiReference');
  assert.deepEqual(hits,['/catalog']);
  const chain=priceFile('fetch-chain',{aliases:{gateway:'openai/bridge','openai/bridge':'probe-other'}});
  const r=await runAsync([...args,'--extra-prices',chain,'--fetch-missing'],0,
    {env,input:lines([priceRow('gateway'),priceRow('openai/probe-other')])});
  assert.deepEqual(Object.keys(r.pricing.fetched),['openai/probe-other']);
  assert.deepEqual([r.duplicates,r.totals.baseUsdExact,r.scope.provisional],[1,'0.00102',true]);
  assert.deepEqual(hits,['/catalog','/catalog']);
  // The bare alias supplies just the namespace. Reapplying it is not a second hop.
  const qualify=priceFile('qualify-alias',{aliases:{'probe-other':'openai/probe-other'}});
  const q=await runAsync([...args,'--extra-prices',qualify,'--fetch-missing'],0,
    {env,input:lines([priceRow('probe-other'),priceRow('openai/probe-other')])});
  assert.deepEqual([q.duplicates,q.totals.baseUsdExact,q.scope.provisional],[1,'0.00102',true]);
  assert.deepEqual(hits,['/catalog','/catalog','/catalog']);
});

test('unknown price conditions preserve known thresholds and use marked base estimates only as a last resort',async t=>{
  const pricing={prompt:'0.000001',completion:'0.000002'};
  const extension={region:'test',prompt:'0.000003'};
  const {env,hits}=await loopbackCatalog(t,[
    {id:'vendor/base',pricing:{...pricing,overrides:[extension]}},
    {id:'vendor/full',pricing:{...pricing,overrides:[extension]}},
    {id:'vendor/bounded',pricing:{...pricing,overrides:[{...extension,min_prompt_tokens:1000}]}}
  ],{vendor:{models:{full:{cost:{input:9,output:5}}}}});
  const args=['--records','-','--fetch-missing'];
  const r=await runAsync(args,0,{env,input:lines([priceRow('vendor/base'),priceRow('vendor/full',2)])});
  assert.deepEqual(hits,['/catalog','/fallback']);
  assert.deepEqual([r.pricing.provisional,r.scope.provisional,r.billing.basis],[true,true,'provisionalApiReference']);
  assert.equal(r.pricing.fetched['vendor/base'].baseOnly,true);
  assert.equal(r.pricing.fetched['vendor/base'].unsupportedOverride,true);
  assert(r.notes.some(n=>n.startsWith('baseOnlyEstimate:')));
  assert.equal(r.byModel['vendor/base'].apiUsdExact,'0.00102');
  assert.equal(r.pricing.fetched['vendor/full'].source,'models-dev');
  assert.equal(r.byModel['vendor/full'].apiUsdExact,'0.00905');
  const b=await runAsync(args,1,{env,input:lines([priceRow('vendor/bounded'),{...priceRow('vendor/bounded',2),uncached:1001}])});
  assert.deepEqual([b.totals.unpriced,b.totals.pricedApiUsd,b.totals.apiUsd],[1,0.00102,null]);
  assert.equal(b.pricing.fetched['vendor/bounded'].unsupportedOverride,true);
  assert.equal(b.pricing.fetched['vendor/bounded'].baseOnly,undefined);
  assert.deepEqual(hits,['/catalog','/fallback','/catalog']);
});

test('Codex long-context sessions surface login-state flat-rate note unless access-mode is api',async t=>{
  const home=fs.mkdtempSync(path.join(root,'codex-login-note-'));
  const id='77777777-7777-4777-8777-777777777777';
  const dir=path.join(home,'sessions','2026','12','27');
  fs.mkdirSync(dir,{recursive:true});
  const ts='2026-12-27T10:00:00.000Z';
  fs.writeFileSync(path.join(dir,'rollout-2026-12-27T10-00-00-'+id+'.jsonl'),lines([
    {timestamp:ts,type:'session_meta',payload:{id,model:'gpt-6.3-astra'}},
    {timestamp:ts,type:'turn_context',payload:{turn_id:'88888888-8888-4888-8888-888888888888',model:'gpt-6.3-astra'}},
    {timestamp:ts,type:'token_usage_record',payload:{
      response_id:'resp-long-1',model:'gpt-6.3-astra',
      usage:{input_tokens:300000,cached_input_tokens:280000,output_tokens:1000,reasoning_output_tokens:200,total_tokens:301000}
    }}
  ]));
  const baseArgs=['--home',home,'--source','codex:'+id];
  const def=run(baseArgs,0);
  assert.equal(def.ok,true);
  assert(def.totals.apiUsd>def.totals.baseUsd);
  assert(def.notes.some(n=>n.startsWith('codexLoginNoLongMultiplier:')&&n.includes('omit apiUsd unless comparing API billing')));
  const sub=run([...baseArgs,'--access-mode','subscription'],0);
  assert(sub.notes.some(n=>n.startsWith('codexLoginNoLongMultiplier:')&&n.includes('omit apiUsd unless comparing API billing')));
  const api=run([...baseArgs,'--access-mode','api'],0);
  assert(!api.notes.some(n=>n.startsWith('codexLoginNoLongMultiplier:')));
  const mixed=run([...baseArgs,'--access-mode','mixed']);
  for(const r of [sub,api,mixed]){
    assert.equal(r.scopeDigest,def.scopeDigest);
    assert.deepEqual(r.totals,def.totals);
    assert.deepEqual(r.warnings,[]);
    assert.equal(r.ok,true);
  }
  assert.match(mixed.notes[0],/^codexLoginNoLongMultiplier:/);
  const flat=run([...baseArgs,'--rate','gpt-6.3-astra=1,1,1,1@272000:1,1,1,1']);
  assert.equal(flat.totals.long,1);
  assert.deepEqual(flat.notes,[]);
  const input=lines([{...priceRow('gpt-6.2-cyber'),uncached:300000,accessMode:'api'}]);
  const noCodex=run(['--records','-'],0,{input});
  assert.deepEqual(noCodex.notes,[]);
  const conflict=run([...baseArgs,'--access-mode','api','--records','-'],1,{input:input.replace('"api"','"subscription"')});
  assert(conflict.warnings.some(w=>w.includes('accessModeConflict')));
  assert.deepEqual(conflict.notes,[]);
  const {env}=await loopbackCatalog(t,[{id:'vendor/base',pricing:{prompt:'0.000001',completion:'0.000002',
    overrides:[{region:'test',prompt:'0.000003'}]}}]);
  const compact=await runAsync([...baseArgs,'--records','-','--fetch-missing','--output',path.join(home,'report.json')],0,
    {env,input:lines([priceRow('vendor/base')])});
  assert.match(compact.notes[0],/^codexLoginNoLongMultiplier:/);
  assert.match(compact.notes[1],/^baseOnlyEstimate:/);
});

test('new bundled models (claude-*-5-6, gpt-6.2-cyber), AG enum 1556, dotted Anthropic aliases, and exact gpt-5.6-luna long rate',()=>{
  const input=lines([
    {timestamp:'2026-12-27T10:00:00Z',model:'claude-opus-5-6',uncached:100000,read:50000,write:20000,output:10000},
    {timestamp:'2026-12-27T10:00:01Z',model:'claude-sonnet-5.6',uncached:100000,read:50000,write:20000,output:10000},
    {timestamp:'2026-12-27T10:00:02Z',model:'gpt-6.2-cyber',uncached:10000,read:0,write:0,output:1000},
    {timestamp:'2026-12-27T10:00:03Z',model:'1556',uncached:100000,read:100000,write:0,output:10000},
    {timestamp:'2026-12-27T10:00:04Z',model:'gpt-5.6-luna',uncached:300000,read:0,write:0,output:100000}
  ]);
  const r=run(['--records','-'],0,{input});
  assert.equal(r.ok,true);
  assert.equal(r.byModel['claude-opus-5-6'].baseUsdExact,'0.71');
  assert.equal(r.byModel['claude-sonnet-5-6'].baseUsdExact,'0.355');
  assert.equal(r.byModel['gpt-6.2-cyber'].baseUsdExact,'0.6');
  assert.equal(r.byModel['gemini-helium'].baseUsdExact,'0.2325');
  // 300k * 0.4 / 1e6 + 100k * 1.8 / 1e6 = 0.12 + 0.18 = exact 0.3 (not 0.29999999999999998)
  assert.equal(r.byModel['gpt-5.6-luna'].apiUsdExact,'0.3');
});

test('OpenAI Responses API cache_write_tokens_details and Gemini Interactions API usage format',()=>{
  // 1) OpenAI Responses API 30m-only cache_write_tokens + details
  const oaOk=lines([
    {
      timestamp:'2026-12-27T12:00:05Z',
      response:{
        id:'resp_oa_30m',created_at:1798372800,model:'gpt-6.3-astra',
        usage:{
          input_tokens:12000,output_tokens:1000,total_tokens:13000,
          input_tokens_details:{
            cached_tokens:4000,cache_write_tokens:7000,
            cache_write_tokens_details:{ttl_30m_tokens:7000,ttl_12h_tokens:0}
          },
          output_tokens_details:{reasoning_tokens:200}
        }
      }
    },
    {
      id:'resp_oa_sum',created_at:1798372801,model:'gpt-6.3-astra',
      usage:{
        input_tokens:10000,output_tokens:500,total_tokens:10500,
        input_tokens_details:{
          cached_tokens:2000,
          cache_write_tokens_details:{ttl_30m_tokens:3000}
        }
      }
    }
  ]);
  const rOa=run(['--records','-','--format','openai'],0,{input:oaOk});
  assert.equal(rOa.ok,true);
  assert.deepEqual([rOa.totals.uncached,rOa.totals.read,rOa.totals.write,rOa.totals.output],[6000,6000,10000,1500]);

  // 2) OpenAI 12h cache write emits warning (never silently billed as 30m for clean exit 0)
  const oa12h=lines([{
    id:'resp_oa_12h',created_at:1798372802,model:'gpt-6.3-astra',
    usage:{
      input_tokens:12000,output_tokens:100,total_tokens:12100,
      input_tokens_details:{
        cached_tokens:4000,cache_write_tokens:7000,
        cache_write_tokens_details:{ttl_30m_tokens:3000,ttl_12h_tokens:4000}
      }
    }
  }]);
  const r12h=run(['--records','-','--format','openai'],1,{input:oa12h});
  assert(r12h.warnings.some(w=>w.includes('openai12hCacheWrite:')));
  assert.deepEqual([r12h.totals.uncached,r12h.totals.read,r12h.totals.write],[1000,4000,7000]);

  // 3) OpenAI cache_write_tokens mismatch or unknown TTL key fails closed
  const oaBad=lines([
    {id:'bad1',model:'gpt-6.3-astra',usage:{input_tokens:10000,output_tokens:100,input_tokens_details:{cache_write_tokens:5000,cache_write_tokens_details:{ttl_30m_tokens:4000,ttl_12h_tokens:0}}}},
    {id:'bad2',model:'gpt-6.3-astra',usage:{input_tokens:10000,output_tokens:100,input_tokens_details:{cache_write_tokens_details:{ttl_30m_tokens:1000,ttl_24h_tokens:500}}}}
  ]);
  const rBad=run(['--records','-','--format','openai'],1,{input:oaBad});
  assert.equal(rBad.totals.requests,0);

  // 4) Gemini Interactions API (direct + wrapped with distinct logger timestamp)
  const gInteract=lines([
    {
      id:'inter_1',model:'gemini-helium',created:'2026-12-27T12:00:00Z',
      usage:{
        total_input_tokens:582,total_cached_tokens:128,
        total_output_tokens:74,total_thought_tokens:49,
        total_tool_use_tokens:0,total_tokens:705
      }
    },
    {
      timestamp:'2026-12-27T12:00:09Z',
      interaction:{
        id:'inter_2',model:'gemini-4-neon',created:'2026-12-27T12:00:02Z',
        usage:{
          total_input_tokens:10000,total_cached_tokens:8000,
          total_output_tokens:200,total_thought_tokens:300,
          total_tool_use_tokens:500,total_tokens:11000
        }
      }
    }
  ]);
  const rGem=run(['--records','-','--format','gemini'],0,{input:gInteract});
  assert.equal(rGem.ok,true);
  // inter_1: uncached=454, read=128, output=123, thinking=49; inter_2: uncached=2500, read=8000, output=500, thinking=300
  assert.deepEqual([rGem.totals.uncached,rGem.totals.read,rGem.totals.write,rGem.totals.output,rGem.totals.knownThinking],[2954,8128,0,623,349]);
  assert.equal(rGem.meteredThrough,'2026-12-27T12:00:02.000Z');

  // 5) Gemini Interactions API total_tokens mismatch fails closed
  const gBad=lines([{
    id:'inter_bad',model:'gemini-helium',created:'2026-12-27T12:00:00Z',
    usage:{total_input_tokens:582,total_cached_tokens:128,total_output_tokens:74,total_thought_tokens:49,total_tokens:999}
  }]);
  const rGemBad=run(['--records','-','--format','gemini'],1,{input:gBad});
  assert.equal(rGemBad.totals.requests,0);
});

test('Responses cache writes require independent, consistent counts for each TTL and each usage copy',()=>{
  const args=['--records','-','--format','openai','--rate','meter=1,2,3,4'];
  const detail=(short,long,total,extra)=>({cache_write_tokens:total,
    cache_write_tokens_details:{ttl_30m_tokens:short,ttl_12h_tokens:long,...extra}});
  const usage=(d,more)=>({input_tokens:20,output_tokens:3,input_tokens_details:d,...more});
  const row=(u,more)=>({timestamp:priceAt,model:'meter',usage:u,...more});
  const u=usage(detail(3,2));
  const copy=run(args,1,{input:lines([row(u,{response:{usage:u}}),row(usage(detail(undefined,4)))])});
  assert.deepEqual([copy.totals.requests,copy.totals.write,copy.totals.uncached],[2,9,31]);
  assert.equal(copy.warnings.filter(w=>w.includes('openai12hCacheWrite')).length,2);
  const ok=run(args,0,{input:lines([row(usage(detail(7,0,7,{version:'1'}),{...detail(7),cache_write_input_tokens:7})),
    row(usage({cache_write_tokens:4})),row(usage({cached_tokens:3},detail(5)))])});
  assert.deepEqual([ok.totals.requests,ok.totals.write,ok.totals.uncached],[3,16,41]);
  const invalid=[
    ...[null,-1,0.1,'2',true,Number.MAX_SAFE_INTEGER+1].flatMap(v=>[row(usage(detail(v,0))),row(usage(detail(1,v)))]),
    row(usage(detail())),row(usage(detail(1,0,null))),row(usage(detail(Number.MAX_SAFE_INTEGER,1))),
    row(usage(detail(16),{cached_input_tokens:5})),row(usage(detail(undefined,undefined,2,{ttl_24h_tokens:2}))),
    row(usage({cache_write_tokens_details:null})),row(usage({cache_write_tokens_details:[]})),
    row(usage(detail(3,0,5),detail(undefined,2))),row(usage(detail(3,2),detail(2,3))),
    row(usage(detail(3),{cache_write_input_tokens:2})),row(usage(detail(3),{total_input_tokens:100})),
    row(u,{response:{usage:usage(detail(4,1))}}),row(u,{response:{usage:usage(detail(6))}}),
    row({...u,model:'other'}),row({...u,input_tokens:Number.MAX_SAFE_INTEGER})
  ];
  const bad=run(args,1,{input:lines(invalid)});
  assert.equal(bad.totals.requests,0);
  assert.equal(bad.warnings.filter(w=>w.includes('usageContainerConflict')).length,2);
  assert(!bad.warnings.some(w=>w.includes('openai12hCacheWrite')));
  const foreign=run(['--records','-','--format','anthropic','--rate','meter=1,2,3,4'],1,{input:lines([row(u)])});
  assert(foreign.warnings.some(w=>w.includes('ambiguousUsageFormat')));
  const annotated=row({input_tokens:20,cached_input_tokens:6,output_tokens:3});
  const legacy=run(['--records','-','--format','anthropic','--rate','meter=1,2,3,4'],0,{input:lines([annotated])});
  assert.deepEqual([legacy.totals.uncached,legacy.totals.read],[20,0]);
  assert.notEqual(legacy.scopeDigest,run(args,0,{input:lines([annotated])}).scopeDigest);
});

test('Gemini keeps API families separate, verifies totals and binds generation time to the metered wrapper',()=>{
  const args=['--format','gemini','--records','-','--rate','meter=1,2,3,4'];
  const usage={total_input_tokens:20,total_cached_tokens:6,total_cache_write_tokens:4,
    total_tool_use_tokens:2,total_output_tokens:3,total_thought_tokens:1,total_tokens:26};
  const usageMetadata={promptTokenCount:20,cachedContentTokenCount:6,cacheWriteTokenCount:4,
    toolUsePromptTokenCount:2,candidatesTokenCount:3,thoughtsTokenCount:1,totalTokenCount:26};
  const row=fields=>({timestamp:priceAt,model:'meter',...fields});
  const inter=more=>row({interaction:{id:'sample',usage,...more}});
  const ok=run(args,0,{input:lines([row({usage,usageMetadata}),inter({created:beforePrice}),
    row({usage:{totalInputTokens:5,totalTokens:5}})])});
  assert.deepEqual([ok.totals.requests,ok.totals.uncached,ok.totals.read,ok.totals.write,
    ok.totals.output,ok.totals.knownThinking,ok.totals.raw],[3,29,12,8,8,2,57]);
  const independent=run(args,0,{input:lines(['a','b'].map(id=>row({id,response:{usageMetadata},
    interaction:{id:'shared',requestId:'other',model:'unrelated'}})))});
  assert.deepEqual([independent.totals.requests,independent.duplicates],[2,0]);
  const clocks=run(args,1,{input:lines([
    row({response:{usageMetadata},interaction:{created:beforePrice}}),
    row({response:{createTime:beforePrice},interaction:{usage}}),
    {model:'meter',response:{usageMetadata},interaction:{created:beforePrice}},
    row({response:{usageMetadata,createTime:priceAt},interaction:{usage,created:beforePrice}})
  ])});
  assert.equal(clocks.totals.requests,0);
  assert.equal(clocks.warnings.filter(w=>w.includes('timestampConflict')).length,4);
  const max=Number.MAX_SAFE_INTEGER;
  const invalid=[
    {usage:{total_input_tokens:20}},{usage:{total_tokens:1}},{usage:{total_input_tokens:20,candidatesTokenCount:3}},
    {usage:{...usage,...usageMetadata}},{usage:{...usage,output_tokens:100}},{usage:{...usage,totalCachedTokens:7}},
    {usage,usageMetadata:{...usageMetadata,toolUsePromptTokenCount:1,promptTokenCount:21}},
    {usage:{total_input_tokens:max,total_output_tokens:2}},
    {usage:{total_input_tokens:max,total_cached_tokens:20,total_tool_use_tokens:2,total_output_tokens:0}},
    {usage:{total_input_tokens:1,total_output_tokens:max,total_thought_tokens:1}},
    {usage:{...usage,total_cache_write_tokens:15}},{usage:{...usage,total_tool_use_tokens:-1,total_tokens:23}},
    {usage:{...usage,total_thought_tokens:-1,total_tokens:24}},
    {usage:{...usage,total_cached_tokens:0.5}},{usage:{...usage,total_cache_write_tokens:-1}},
    {usage:{...usage,model:'other'}},{usage:{...usage,total_output_tokens:'3'}},
    {interaction:{usage},usage:{total_tokens:25}},{interaction:{usage},usageMetadata:{...usageMetadata,cacheWriteTokenCount:2}},
    {interaction:{usage,id:'a'},response:{usageMetadata,id:'b'}},{interaction:{usage,id:'a'},usage,id:'b'}
  ];
  const bad=run(args,1,{input:lines(invalid.map(row))});
  assert.equal(bad.totals.requests,0);
  assert.equal(bad.warnings.filter(w=>w.includes('recordIdConflict')).length,2);
  const std=run(['--records','-'],1,{input:lines([{...priceRow('gpt-6.2-sol'),interaction:{usage}}])});
  assert(std.warnings.some(w=>w.includes('ambiguousUsageFormat')));
});

test('individually safe token counts cannot overflow the aggregate ledger',()=>{
  const r=run(['--records','-','--format','gemini','--rate','meter=1,2,3,4'],1,{input:lines(
    [Number.MAX_SAFE_INTEGER-1,2].map(total_input_tokens=>({model:'meter',timestamp:priceAt,
      usage:{total_input_tokens,total_output_tokens:0}})))});
  assert(r.warnings.some(w=>w.includes('tokenCountOverflow')));
  assert.equal(r.totals.raw,Number.MAX_SAFE_INTEGER-1);
});

test('numeric token validation uses JSON literals even when fractions round to integers',()=>{
  const args=['--format','openai','--rate','meter=1,2,3,4'];
  const req=n=>'{"model":"meter","usage":{"input_tokens":12,"output_tokens":1,'+
    '"input_tokens_details":{"cache_write_tokens_details":{"ttl_30m_tokens":'+n+'}}}}';
  const rows=['1.00000000000000001','-1e-400','0.1e1','2.00','1e1'].map(req);
  const zst=path.join(root,'fractional-writes.jsonl.zst');
  write(zst,zstdCompressSync(rows.join('\n')));
  for(const r of [run([...args,'--records',zst],1),run([...args,'--records','-'],1,{input:'['+rows.join(',')+']'})]){
    assert.deepEqual([r.totals.requests,r.totals.write],[3,13]);
    assert.equal(r.warnings.filter(w=>w.includes('invalidUsage')).length,2);
  }
  const input='{"model":"meter","usage":{"total_input_tokens":12,"total_cached_tokens":-1e-400,"total_output_tokens":1}}';
  const gem=run(['--records','-','--format','gemini','--rate','meter=1,2,3,4'],1,{input});
  assert.equal(gem.totals.requests,0);
});

test('models.dev context tiers apply strictly above their own boundary during provisional audits',async t=>{
  const tier={type:'context',size:272000},high={input:4,output:15,tier};
  const cost={input:2,output:10,cache_read:0.1,cache_write:2.5,tiers:[high],context_over_200k:{input:7,output:30}};
  const {env,hits}=await loopbackCatalog(t,[],{openai:{models:{
    'gpt-example-ctx':{cost},'gpt-example-bounded':{cost:{...cost,tiers:[{...high,region:'test'}]}}
  }}});
  const args=['--records','-','--fetch-missing'];
  const rec=(uncached,id,model='gpt-example-ctx')=>({...priceRow(model,id),uncached,output:0});
  const known=await runAsync(args,0,{env,input:lines([rec(272000,1),rec(272001,2)])});
  assert.deepEqual([known.totals.long,known.totals.apiUsdExact,known.scope.provisional],[1,'1.632004',true]);
  const unknown=await runAsync(args,1,{env,input:lines([{...rec(272000,3),write:1},rec(272001,4,'gpt-example-bounded')])});
  assert.deepEqual([unknown.totals.unpriced,unknown.totals.apiUsd],[2,null]);
  assert.deepEqual(hits,['/catalog','/fallback','/catalog','/fallback']);
});
