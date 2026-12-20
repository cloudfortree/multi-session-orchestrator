import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import {spawnSync} from 'node:child_process';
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
const at=i=>'2026-05-01T00:00:'+String(i).padStart(2,'0')+'Z';
function run(args,code=0){
  const x=spawnSync(process.execPath,[cli,'--brain',brain,'--home',home,...args],{encoding:'utf8',timeout:12000});
  assert.equal(x.status,code,x.stderr+x.stdout.slice(-490));
  return x.stdout?JSON.parse(x.stdout):x.stderr;
}
function write(p,s){fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,s);}
const lines=v=>v.map(x=>JSON.stringify(x)).join('\n')+'\n';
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
  const a=run(['--ag',uid(1),'--to',at(3)]);
  assert.deepEqual([a.totals.raw,a.totals.visible,a.totals.thinking,a.totals.write],[86,10,6,6]);
  assert.equal(a.sessions[0].source.reusedSteps,1);
  assert.equal(a.totals.baseUsd,0.0003123);
});
test('DB clone, mirrored log, unknown reasoning split and side-only records',()=>{
  // The rollback and its source share a real history anchor before the window.
  ag(2,[msg(0,0),{...msg(1,1),thinking_tokens:undefined}]);
  mkDB(2,0,0,'prefix');mkDB(3,0,0,'prefix');
  mkDB(3,1,1,'inherited');
  ag(4,[{...msg(9,8),thinking_tokens:undefined}]);
  mkDB(4,1,1,'inherited');
  const a=run(['--ag',[2,3,4].map(uid).join(','),'--from',at(1)]);
  assert.equal(a.totals.raw,86);
  assert.equal(a.sessions[0].source.crossMatched,1);
  assert.equal(a.sessions[1].source.inheritedOnly,true);
  assert.equal(a.totals.knownThinking,3);assert.equal(a.totals.thinking,null);
  assert.equal(a.totals.unknownSplit,1);
  assert.equal(run(['--ag',uid(3)],1).totals.requests,0);
  assert.equal(run(['--ag',uid(3),'--db-only','--from',at(1)]).totals.requests,1);
});
test('checkpoint uses DB enum and preserves split, historical comparison stays separate',()=>{
  ag(5,[{...msg(2,2),type:'CHECKPOINT',model:undefined}]);mkDB(5,2,2,'checkpoint',23);
  const a=run(['--ag',uid(5)]);
  assert.equal(a.compactions.requests,1);assert.equal(a.totals.visible,5);
  assert.equal(a.panelComparison.legacyFallback,1);assert.equal(a.totals.unknownSplit,0);
});
test('two AG relation indexes are unioned, candidates do not silently enlarge scope',()=>{
  ag(6,[{...msg(1,1),tool_calls:[{name:'send_message',args:{Recipient:uid(99)}}]}]);
  ag(7,[msg(1,2)]);ag(8,[msg(1,3)]);
  db('conversation_summaries.db',db=>{
    db.exec('CREATE TABLE conversation_summaries(conversation_id,parent_conversation_id);CREATE TABLE conversation_parents(conversation_id,parent_id)');
    db.prepare('INSERT INTO conversation_summaries VALUES(?,?)').run(uid(7),uid(6));
    db.prepare('INSERT INTO conversation_parents VALUES(?,?)').run(uid(8),uid(6));
  });
  const a=run(['--ag',uid(6),'--children','--discover']);
  assert.equal(a.sessions[0].source.candidates[0].id,uid(99));
  assert.equal(a.totals.requests,3);
  assert.equal(run(['--ag',uid(6),'--children','--exclude',uid(7)]).totals.requests,2);
});
test('AG missing model rates stay unknown. Distinct time tiers charge writes once',()=>{
  ag(9,[{...msg(1,1),model:'unknown-host'}]);
  const a=run(['--ag',uid(9)],1);
  assert.equal(a.totals.baseUsd,null);assert.equal(a.totals.raw,43);
  ag(10,[{...msg(1,1),created_at:'2027-01-12T00:00:00Z'}]);
  assert.equal(run(['--ag',uid(10)]).totals.baseUsd,0.0001674);
});
test('Codex all rollouts, zstd, duplicate response, compaction and cached 272k cliff',()=>{
  const a=rec('a',usage(272000,270000)),b=rec('b',usage(272001,270000),2);
  roll(11,[a,snapshot(a.payload.usage,usage(987000)),snapshot(a.payload.usage,usage(987000))]);
  roll(11,[a,b,{type:'compacted',timestamp:at(3),payload:{compaction_response_id:'b',latest_token_usage_record:b.payload}},
    snapshot({input_tokens:0,output_tokens:0,total_tokens:555},usage(987000))],'_'+uid(31),true);
  const r=run(['--codex',uid(11)]);
  assert.equal(r.totals.raw,544011);assert.equal(r.totals.long,1);assert.equal(r.duplicates,1);
  assert.equal(r.sessions[0].source.embeddedCopies,1);
  assert.equal(run(['--codex',uid(11),'--from',at(3)],1).totals.requests,0);
  assert.equal(r.totals.apiUsd,(2000*8+270000*.4+200+2001*16+270000*.8+300)/1e6);
  assert.equal(r.panelComparison.requests,1);assert.equal(r.sessions[0].source.zstd,1);
  assert.equal(run(['--codex',uid(11),'--from',at(2),'--to',at(3)]).totals.requests,1);
});
test('model from context, not latest index model. Read, write and reasoning are subsets',()=>{
  const r=rec('c',usage(100,50,20));delete r.payload.model;
  roll(12,[{type:'turn_context',payload:{model:'gpt-6.2-sol'}},r]);
  const t=run(['--codex',uid(12),'--reference','2']).totals;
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
  const a=run(['--codex',uid(13),'--children']);
  assert.equal(a.sessions[0].source.indexed,false);assert.equal(a.totals.raw,210);
});
test('legacy total deltas only after baseline, repeat suppressed and partial flagged',()=>{
  roll(15,[{type:'turn_context',payload:{model:'gpt-6.2-sol'}},snapshot(null,usage(100)),
    snapshot(null,usage(150),2),snapshot(null,usage(150),3)]);
  const t=run(['--codex',uid(15)],1);assert.equal(t.totals.raw,50);
  assert(t.warnings.some(s=>s.includes('legacyOnly')));
});
test('unmatched snapshots, corrupt rows and impossible token counts never get a clean pass',()=>{
  const p=roll(16,[rec('f',usage(30)),snapshot(usage(40),usage(100)),rec('bad',usage(1,10))]);
  fs.appendFileSync(p,'{"trunc":');
  const a=run(['--codex',uid(16)],1);
  assert.equal(a.warningCount,3);assert.equal(a.totals.raw,35);
});
test('one manifest, missing IDs, price map override, cold-start receipts and exclusive output',()=>{
  const file=path.join(root,'result.json'),manifest=path.join(root,'list.json'),rates=path.join(root,'rates.json');
  write(manifest,JSON.stringify({ag:[uid(17)]}));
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
  assert.equal(run(['--ag',uid(8181)],1).ok,false);
  assert.match(run(['--ag','../bad'],2),/Invalid/);
  assert.match(run(['--ag',uid(1),'--from','2026-05-01'],2),/timezone/);
});

test('cold diagnostics are opt-in, strict on uncached tokens and independent of price tiers and scope',()=>{
  roll(79,[rec('equal',usage(150000,0)),rec('above',usage(150001,0),2),rec('warm',usage(300001,150000),3)]);
  const args=['--codex',uid(79),'--stage-id','batch'];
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
  const args=['--ag',uid(80),'--stage-id','example'];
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
  const a=run(['--codex',uid(18),'--turn',uid(74)]);
  assert.equal(a.totals.raw,505);
  assert.equal(run(['--codex',uid(18),'--turn',uid(75)],1).totals.raw,0);
});

function groupFile(groups) {
  const file=path.join(root,'groups.json');
  write(file,JSON.stringify({groups}));
  return ['--manifest',file];
}
const window=(from,to)=>({from:at(from),to:at(to)});
test('review, resume, compaction and coordinator are exclusive of implementation and unrelated history',()=>{
  const event=(id,n,kind)=>({timestamp:at(n),type:'event_msg',payload:{type:kind,turn_id:uid(id)}});
  const row=(id,n)=>{const x=rec('resp-'+id,usage(100),n);x.payload.turn_id=uid(id);return x;};
  const limit=(plan,n)=>({timestamp:at(n),type:'event_msg',payload:{type:'token_count',
    rate_limits:{plan_type:plan,rate_limit_reached_type:n===2?'exhausted':null}}});
  roll(21,[row(81,1),event(82,2,'task_started'),row(82,2),limit('team',2),
    {type:'compacted',timestamp:at(2),payload:{compaction_response_id:'resp-82'}},
    event(83,3,'task_started'),row(83,3),limit('plus',3),row(84,4)]);
  ag(22,[msg(1,1),msg(2,2),msg(3,3),msg(4,4)]);
  const groups=[
    {name:'implementation',role:'work',codex:[uid(21)],ag:[uid(22)],...window(1,2)},
    {name:'audit',role:'review',codex:[uid(21)],turn:[uid(82),uid(83)]},
    {name:'organize',role:'coordination',ag:[uid(22)],...window(2,4)}
  ];
  const r=run(groupFile(groups));
  assert.equal(r.ledger.byRole.work.raw,148);
  assert.equal(r.ledger.byRole.review.raw,210);
  assert.equal(r.ledger.byRole.review.compact,1);
  assert.equal(r.ledger.byRole.coordination.raw,86);
  assert.equal(r.ledger.reviewWithCoordination.raw,296);
  assert.equal(r.totals.raw,444);
  assert.equal(r.byTurn.length,2);
  assert.deepEqual(r.byTurn.map(x=>x.rateSignals.plans),[['team'],['plus']]);
  assert.equal(r.byTurn[0].rateSignals.limitEvents,1);
  assert.deepEqual([r.quotaPercent,r.creditsCharged,r.paymentUsd],[null,null,null]);
  assert.equal(r.usageSource,'nativeRecords');
  assert.equal(r.cockpit.checked,false);
  assert.match(run(groupFile([...groups,{...groups[1],name:'duplicate'}]),2),/overlappingGroups/);
  assert.match(run(groupFile([{name:'unbounded',role:'review',ag:[uid(22)]}]),2),/bounded time window/);
  assert.match(run([...groupFile(groups),'--children'],2),/complete scope/);
  const partial=run(groupFile([{...groups[1],turn:[uid(82),uid(88)]}]),1);
  assert(partial.warnings.some(x=>x.includes('turnNotFound')));
});
test('newer global event, sync and quota do not hide stale per-thread and missing AG rows',()=>{
  const cockpit=path.join(root,'cockpit'), sec=n=>Date.parse(at(n))/1000;
  roll(23,[rec('original',usage(110),5)]);
  ag(24,[msg(0,5)]);ag(25,[msg(0,6)]);
  const args=['--codex',uid(23),'--ag',[uid(24),uid(25)].join(',')];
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
  assert.equal(r.cockpit.usedForTotals,false);
  assert.deepEqual(r.totals,native.totals);
  assert.deepEqual(r.cockpit.counts,{behind:2,missing:1});
  assert.equal(r.cockpit.global.lastQuotaSample,new Date(at(10)).toISOString());
  assert(!JSON.stringify(r).includes('confidential-sample'));
  assert.equal(r.cockpit.checks.find(x=>x.id===uid(23)).status,'behind');
  write(scan,JSON.stringify({schemaVersion:4,entries:{[uid(24)]:{t:[[sec(5)*1000]]}}}));
  assert.equal(run([...args,'--cockpit-dir',cockpit]).cockpit.counts.noTailGap,1);
  write(scan,'not JSON');
  const broken=run([...args,'--cockpit-dir',cockpit]);
  assert.deepEqual(broken.totals,native.totals);
  assert.equal(broken.cockpit.counts.unavailable,2);
  assert(broken.cockpit.notes.includes('scanUnreadable'));
});
test('cache-only input cannot create a charged request or a successful audit',()=>{
  db('empty-cache/codex_session_usage.sqlite',d=>{
    d.exec('CREATE TABLE session_usage_events(session_id,timestamp,input_tokens)');
    d.prepare('INSERT INTO session_usage_events VALUES(?,?,?)').run(uid(29),Date.parse(at(9))/1000,7000000);
  });
  const r=run(['--codex',uid(29),'--cockpit-dir',path.join(root,'empty-cache')],1);
  assert.equal(r.totals.requests,0);
  assert.equal(r.cockpit.counts.noNativeUsage,1);
  assert.equal(r.ok,false);assert(r.warnings.some(x=>x.includes('rolloutMissing')));
});

test('T06: an existing DB must cover each missing usage by step and time',()=>{
  const missing=(step,time)=>({type:'PLANNER_RESPONSE',status:'DONE',step_index:step,created_at:at(time),model:'gemini-4-neon'});
  const v=[msg(1,1),missing(2,2),missing(2,3)];
  ag(41,v);ag(41,v,true);mkDB(41,2,2,'current');
  const r=run(['--ag',uid(41)],1);
  assert.equal(r.ok,false);assert.equal(r.totals.requests,2);
  assert.equal(r.sessions[0].source.dbRecovered,1);
  assert.equal(r.sessions[0].source.unresolvedUsage,1);
  assert(r.warnings.some(x=>x.includes('missingTokenFields:step=2')));
  const before=run(['--ag',uid(41),'--to',at(3)]);
  assert.equal(before.totals.requests,2);
  assert.equal(before.meteredThrough,new Date(at(2)).toISOString());
  assert.notEqual(r.scopeDigest,before.scopeDigest);
  ag(42,[missing(2,2)]);mkDB(42,2,2,'only');
  assert.equal(run(['--ag',uid(42)]).totals.requests,1);
});
test('T07: a duplicate response with conflicting normalized models is counted once and flagged',()=>{
  const a=rec('shared-id',usage(120000)),b=structuredClone(a);
  b.payload.model='gpt-6.2-sol';
  roll(43,[a,b]);
  const result=run(['--codex',uid(43)],1);
  assert.equal(result.totals.requests,1);
  assert(result.warnings.some(x=>x.includes('idConflict')));
});

test('G5: independent same-step messages survive one or both local databases and equivalent aliases',()=>{
  ag(51,[msg(1,1)]);ag(52,[msg(1,1)]);
  ag(51,[{...msg(1,1),model:'1535'}],true);
  const args=['--ag',[51,52].map(uid).join(',')];
  for(let n=0;n<3;n++){
    if(n)mkDB(50+n,1,1,'separate-'+n);
    const r=run(args);
    assert.deepEqual(r.sessions.map(s=>s.totals.requests),[1,1]);
    assert.equal(r.totals.raw,86);
  }
});
test('G5: model conflict across a log and DB or a shared ID is partial and unpriced in either order',()=>{
  const a={...msg(1,1),model:'gemini-4-hydrogen-tiered-xhigh'};
  ag(53,[a]);mkDB(53,1,1,'wrong');
  ag(54,[a]);mkDB(54,1,1,'repeat',15,1531);
  ag(55,[msg(1,1)]);mkDB(55,1,1,'repeat');
  ag(56,[a]);ag(56,[msg(1,1)],true);
  for(const list of [[53],[54,55],[55,54],[56]]){
    const r=run(['--ag',list.map(uid).join(',')],1);
    assert.equal(r.ok,false);assert.equal(r.partial,true);
    assert(r.warnings.some(x=>x.includes('modelConflict')));
    assert.deepEqual([r.totals.requests,r.totals.raw,r.totals.baseUsd,r.totals.apiUsd],[1,43,null,null]);
  }
});

test('a named log resolves an unregistered enum without masking contradictory names or known enums',()=>{
  const name='gemini-4-carbon-high';
  ag(61,[{...msg(1,1),model:name}]);mkDB(61,1,1,'fresh',15,9001);
  const a=run(['--ag',uid(61)]);
  assert.equal(a.byModel['gemini-4-carbon'].requests,1);
  assert.equal(a.warningCount,0);assert.match(a.notes[0],/unmappedEnum:9001.*gemini-4-carbon-high/);
  ag(62,[{...msg(1,1),model:undefined}]);mkDB(62,1,1,'only-number',15,9002);
  const b=run(['--ag',uid(62)],1);
  assert.equal(b.totals.baseUsd,null);assert.match(b.warnings.join(),/unpriced:9002:raw=9002.*step=1/);
  ag(63,[{...msg(1,1),model:'future-model'}]);mkDB(63,1,1,'unknown-name',15,9003);
  const c=run(['--ag',uid(63)],1);
  assert(c.byModel['future-model']);assert.match(c.warnings.join(),/unpriced:future-model.*9003/);
  assert(!c.warnings.join().includes('modelConflict'));
  ag(64,[{...msg(1,1),model:name}]);mkDB(64,1,1,'known',15,1402);
  const d=run(['--ag',uid(64)],1);
  assert.match(d.warnings.join(),/modelConflict:.*step=1.*gemini-4-carbon-high.*1402/);
  assert.equal(d.totals.unpriced,1);
  ag(65,[{...msg(1,1),model:undefined}]);mkDB(65,1,1,'paired',15,1402);
  ag(66,[{...msg(1,1),model:undefined}]);mkDB(66,1,1,'paired',15,1427);
  const e=run(['--ag',[65,66].map(uid).join(',')],1);
  assert.equal(e.totals.requests,1);assert.match(e.warnings.join(),/1402.*1427/);
  ag(61,[msg(1,1)],true);
  assert.match(run(['--ag',uid(61)],1).warnings.join(),/modelConflict:.*carbon.*neon/);
});

test('official list rates, metered zero-output retries, enum identities, historical and long price boundaries',()=>{
  const tariffs=JSON.parse(fs.readFileSync(new URL('../scripts/prices.json',import.meta.url)));
  for(const [k,v] of Object.entries(tariffs.aliases))assert(tariffs.models[v]||tariffs.unpriced.includes(v),k);
  const examples=[[1400,'claude-opus-5-5-low'],[1402,'claude-opus-5-5-high'],[1417,'gemini-4-argon-high'],
    [1419,'gemini-4-argon-low'],[1427,'gemini-4-carbon-high'],[1527,'gemini-4-hydrogen-low'],
    [1528,'gemini-4-hydrogen-xhigh'],[1530,'gemini-4-hydrogen-tiered-high'],[1531,'gemini-4-hydrogen-tiered-xhigh'],
    [1534,'gemini-4-neon-low'],[1535,'gemini-4-neon-xhigh'],[1562,'gemini-helium-tiered-xhigh'],
    [1667,'gemini-pro-orchestrator'],[1669,'gemini-flash-worker-agy']];
  for(const [id,alias] of examples)assert.equal(tariffs.aliases[id],tariffs.aliases[alias]||alias);
  for(const [alias,target] of [['claude-opus-5-5-max','claude-opus-5-5'],['claude-sonnet-5-5-max','claude-sonnet-5-5']])
    assert.equal(tariffs.aliases[alias],target);
  ag(67,[{...msg(1,1),model:'claude-opus-5-5-high',output_tokens:0,thinking_tokens:0},
    {...msg(1,2),model:'1402',output_tokens:0,thinking_tokens:0}]);
  assert.equal(run(['--ag',uid(67)]).totals.baseUsd,2*(11*4+21*.2+3*5)/1e6);
  // gemini-helium GA 2026-12-18: pre-GA unpriced, pre-2027-01-12 allows write=0 and blocks non-zero write, 2027-01-12+ charges 1.875/1M write.
  ag(201,[{...msg(1,1),created_at:'2026-12-17T23:59:59Z',cache_write_tokens:0,model:'gemini-helium-tiered-xhigh'}]);
  assert.equal(run(['--ag',uid(201)],1).totals.unpriced,1);
  ag(202,[{...msg(1,1),created_at:'2026-12-18T00:00:00Z',cache_write_tokens:0,model:'gemini-helium-tiered-xhigh'},
    {...msg(2,2),created_at:'2026-12-18T00:00:01Z',cache_write_tokens:0,model:'1562'}]);
  assert.equal(run(['--ag',uid(202)]).totals.baseUsd,2*(11*1.5+21*.075+8*7.5)/1e6);
  ag(203,[{...msg(1,1),created_at:'2027-01-11T23:59:59Z',cache_write_tokens:3,model:'gemini-helium-xhigh'}]);
  assert.equal(run(['--ag',uid(203)],1).totals.unpriced,1);
  ag(204,[{...msg(1,1),created_at:'2027-01-12T00:00:00Z',cache_write_tokens:3,model:'gemini-helium-xhigh'},
    {...msg(2,2),created_at:'2027-01-12T00:00:01Z',model:'claude-sonnet-5-5-max'},
    {...msg(3,3),created_at:'2027-01-12T00:00:02Z',model:'claude-opus-5-5-max'}]);
  assert.equal(run(['--ag',uid(204)]).totals.baseUsd,
    ((11*1.5+21*.075+3*1.875+8*7.5)+(11*2+21*.1+3*2.5+8*10)+(11*4+21*.2+3*5+8*20))/1e6);
  const priced=(id,model,input,n,ts)=>{const a=rec(id,usage(input),n);a.payload.model=model;if(ts)a.timestamp=ts;return a;};
  roll(68,[priced('astra','gpt-6.2-astra',272001,1),priced('haiku','claude-haiku-5-5',100001,2),
    priced('pro','gemini-2.5-pro',200000,3),priced('pre','gpt-5.6-luna',20,4),
    priced('post','gpt-5.6-luna',20,5,'2026-07-30T00:00:00Z')]);
  const r=run(['--codex',uid(68)]);
  assert.equal(r.totals.long,2);
  assert.equal(r.byModel['gpt-6.2-astra'].apiUsd,(271991*16+10*.8+5*60)/1e6);
  assert.equal(r.byModel['gpt-5.6-luna'].baseUsd,(10+1+30+2+.2+6)/1e6);
  roll(69,[{...rec('old',usage(50,10,2)),payload:{...rec('old',usage(50,10,2)).payload,model:'gpt-5.4'}}]);
  assert.equal(run(['--codex',uid(69)],1).totals.unpriced,1);
});

test('request factors combine only on explicit instructions and leave the two meters and bindings intact',()=>{
  const a=rec('first',usage(110),1),b=rec('second',usage(110),2);
  a.payload.service_tier='fast';b.payload.usage.service_tier='default';
  b.payload.model='gpt-6.2-sol';
  roll(70,[a,b,a]);
  const args=['--codex',uid(70),'--stage-id','batch'];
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
  write(manifest,JSON.stringify({codex:[uid(70)],modelFactors:{'gpt-6.3-astra':'1/3'},tierFactors:{fast:1.5}}));
  assert.deepEqual(run(['--manifest',manifest]).adjustment,r.adjustment);
  for(const factor of ['fast=1/0','fast=-1','fast=1!'])assert.match(run([...args,'--tier-factor',factor],2),/factor/);
});
test('requested thread settings never fill a missing service tier or turn a partial audit into cash',()=>{
  roll(71,[{type:'event_msg',payload:{type:'thread_settings_applied',thread_settings:{service_tier:'priority'}}},
    rec('plain',usage(500))]);
  const args=['--codex',uid(71)];
  const standard=run(args);
  assert.equal(standard.serviceTiers.missing,1);
  const discounted=run([...args,'--model-factor=gpt-6.3-astra=1/3']);
  assert.equal(discounted.adjustment.adjustedUsd,Number((standard.totals.baseUsd/3).toFixed(10)));
  const r=run([...args,'--tier-factor','priority=1.5'],1);
  assert.deepEqual(r.totals,standard.totals);
  assert.equal(r.adjustment.adjustedUsd,null);assert.equal(r.adjustment.missingTier,1);
  assert.match(r.warnings.join(),/missingServiceTier/);
  assert.equal(r.paymentUsd,null);
});

test('project preview joins names by project ID, preserves cross-project and archived risks, and cannot bill',()=>{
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
  assert.equal(byId(1).last,new Date(at(8)).toISOString());assert.equal(byId(3),undefined);
  assert.equal(byId(8).via,'sameWorkspace');assert(byId(8).risk.includes('otherProject'));
  assert.deepEqual(byId(4).parents,[uid(1)]);assert(byId(4).risk.includes('relationOnly'));
  assert(byId(5).risk.includes('archived'));assert(byId(7).risk.includes('otherProject'));
  assert.equal(run([...opt,'--project',uid(91)]).candidateCount,4);
  assert.equal(run([...opt,'--workspace','z:/Demo Workspace']).candidateCount,6);
  assert.equal(run([...opt,'--list-projects']).mode,'projects');
  assert.match(run([...opt,'--workspace','relative'],2),/absolute/);
  assert.match(run([...args,'--ag',uid(1)],2),/Preview only/);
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
  const r=run(['--codex',uid(75)]);
  assert.equal(r.totals.unpriced,0);
  assert.equal(r.byModel['o3-deep-research'].requests,1);
  assert.equal(r.byModel['o4-mini-deep-research'].requests,1);
});

test('duplicate primary timestamps across rollouts and mismatched embedded usage never certify a clean cutoff',()=>{
  roll(72,[rec('same',usage(100),1)]);
  roll(72,[rec('same',usage(100),4)],'_'+uid(99),true);
  const args=['--codex',uid(72)];
  for(const extra of [[],['--to',at(2)],['--from',at(2)]]){
    const r=run([...args,...extra],1);
    assert(r.warnings.some(w=>w.includes('responseTimeConflict')));
    assert.equal(r.totals.requests,extra[0]==='--from'?0:1);
  }
  const a=rec('compress',usage(170),2);
  roll(73,[a,{type:'compacted',timestamp:at(3),payload:{compaction_response_id:'compress',
    latest_token_usage_record:rec('compress',usage(80)).payload}}]);
  const r=run(['--codex',uid(73)],1);
  assert.equal(r.compactions.raw,175);assert.match(r.warnings.join(),/idConflict/);
});

test('large stdout remains usable and full output keeps models, turns and ordered diagnostics',()=>{
  const rows=Array.from({length:180},(_,i)=>{const r=rec('large'+i,usage(200000+i,0));r.payload.turn_id=uid(i);return r;});
  roll(74,rows);
  const file=path.join(root,'long.json');
  const args=['--codex',uid(74),'--turn',rows.map(x=>x.payload.turn_id).join(','),'--cold-threshold','150000'];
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
  assert.equal(run(['--ag',uid(75)]).totals.raw,86);
  assert.equal(run(['--ag',uid(75),'--to',second.created_at]).totals.raw,43);
  const p=path.join(root,'bad-prices.json');
  const args=groupFile([{name:'window',role:'work',ag:[uid(75)]}]);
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
  const r=run(['--codex',uid(76)]);
  assert.equal(r.sessions[0].source.files,3);assert.equal(r.duplicates,1);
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
  const r=run(['--codex',uid(77)]);
  assert.equal(r.totals.requests,2);assert.equal(r.byModel['gpt-6.2-sol'].compact,1);
  assert.equal(r.sessions[0].source.turnModelRecovered,1);
  assert.equal(r.sessions[0].source.repeatedSnapshots,1);
  roll(78,[start(uid(31)),context(uid(31),'gpt-6.3-astra'),start(uid(32)),b,
    context(uid(32),'gpt-6.2-sol'),context(uid(32),'gpt-6.1-terra')]);
  assert.equal(run(['--codex',uid(78)],1).totals.unpriced,1);
});

test('P0-01: partial AG records retain known usage fields and flag conflicts against mirrors or DB',()=>{
  const full=msg(1,1);
  const conflictPartial={...full,input_tokens:10000};
  delete conflictPartial.output_tokens;delete conflictPartial.thinking_tokens;
  // Full then partial, and partial then full.
  ag(81,[full]);ag(81,[conflictPartial],true);
  const r1=run(['--ag',uid(81)],1);
  assert.equal(r1.ok,false);assert.equal(r1.partial,true);
  assert(r1.warnings.some(w=>w.includes('mirrorConflict')));
  ag(82,[conflictPartial]);ag(82,[full],true);
  const r2=run(['--ag',uid(82)],1);
  assert.equal(r2.ok,false);assert(r2.warnings.some(w=>w.includes('mirrorConflict')));
  // Matching known fields with omitted output_tokens recover cleanly without treating omitted cache fields as zero.
  const matchPartial={type:'PLANNER_RESPONSE',step_index:1,created_at:at(1),model:'gemini-4-neon',input_tokens:11};
  ag(83,[full]);ag(83,[matchPartial],true);
  const r3=run(['--ag',uid(83)]);
  assert.equal(r3.ok,true);assert.equal(r3.totals.requests,1);assert.equal(r3.totals.raw,43);
  // Two partial records: an empty sibling cannot erase a conflicting known field before DB recovery.
  const emptyPartial={type:'PLANNER_RESPONSE',step_index:2,created_at:at(2),model:'gemini-4-neon'};
  const dbConflictPartial={...emptyPartial,input_tokens:10000};
  ag(84,[dbConflictPartial]);ag(84,[emptyPartial],true);mkDB(84,2,2,'db-c1');
  const r4=run(['--ag',uid(84)],1);
  assert.equal(r4.ok,false);assert(r4.warnings.some(w=>w.includes('dbConflict')));
  assert.equal(r4.sessions[0].source.dbRecovered||0,0);
  // Matching partial record against DB still recovers cleanly.
  ag(85,[{...emptyPartial,input_tokens:11}]);mkDB(85,2,2,'db-ok');
  const r5=run(['--ag',uid(85)]);
  assert.equal(r5.ok,true);assert.equal(r5.totals.requests,1);assert.equal(r5.sessions[0].source.dbRecovered,1);
  // Two partial records disagreeing with each other.
  ag(86,[{...emptyPartial,input_tokens:11}]);ag(86,[{...emptyPartial,input_tokens:10000}],true);
  const r6=run(['--ag',uid(86)],1);
  assert.equal(r6.ok,false);assert(r6.warnings.some(w=>w.includes('mirrorConflict')));
  // Invalid partial field values and compact-type mismatch.
  ag(87,[{...emptyPartial,input_tokens:-5}]);
  assert(run(['--ag',uid(87)],1).warnings.some(w=>w.includes('invalidUsage')));
  ag(88,[full]);ag(88,[{...matchPartial,type:'CHECKPOINT'}],true);
  assert(run(['--ag',uid(88)],1).warnings.some(w=>w.includes('mirrorConflict')));
  // Two disagreeing partial records with DB produce identical order-independent results (both rejected, raw 0).
  ag(89,[{...emptyPartial,input_tokens:11}]);ag(89,[{...emptyPartial,input_tokens:10000}],true);mkDB(89,2,2,'db-ord1');
  const ro1=run(['--ag',uid(89)],1);
  ag(93,[{...emptyPartial,input_tokens:10000}]);ag(93,[{...emptyPartial,input_tokens:11}],true);mkDB(93,2,2,'db-ord2');
  const ro2=run(['--ag',uid(93)],1);
  assert.equal(ro1.totals.raw,0);assert.equal(ro2.totals.raw,0);
  assert.equal(ro1.totals.requests,0);assert.equal(ro2.totals.requests,0);
  assert.deepEqual(ro1.warnings.map(w=>w.replace(uid(89),'ID')),ro2.warnings.map(w=>w.replace(uid(93),'ID')));
  assert(ro1.warnings.some(w=>w.includes('mirrorConflict')));
  assert(!ro1.warnings.some(w=>w.includes('dbConflict')));
  // Partial record preserves thinking split onto full mirror and catches thinkingConflict against DB.
  const noThink={...full,step_index:2,created_at:at(2)};delete noThink.thinking_tokens;
  const thinkPart={type:'PLANNER_RESPONSE',step_index:2,created_at:at(2),model:'gemini-4-neon',thinking_tokens:4};
  ag(94,[noThink]);ag(94,[thinkPart],true);
  const rt1=run(['--ag',uid(94)]);
  assert.equal(rt1.ok,true);assert.equal(rt1.totals.thinking,4);
  ag(95,[noThink]);ag(95,[thinkPart],true);mkDB(95,2,2,'db-think');
  const rt2=run(['--ag',uid(95)],1);
  assert.equal(rt2.ok,false);assert(rt2.warnings.some(w=>w.includes('thinkingConflict')));
});

test('P1-04: unattributed Codex records under turn filtering emit warnings without being charged',()=>{
  const t1=uid(91),t2=uid(92);
  const keep=rec('resp-t1',usage(20),2);keep.payload.turn_id=t1;
  const other=rec('resp-t2',usage(50),3);other.payload.turn_id=t2;
  const orphan=rec('resp-orphan',usage(10000),4);
  const outside=rec('resp-outside',usage(9000),9);
  roll(90,[keep,other,orphan,outside]);
  // Flat turn filter: orphan inside window warns and is excluded; other turn and outside-window orphan stay quiet.
  const flat=run(['--codex',uid(90),'--turn',t1,'--to',at(6)],1);
  assert.equal(flat.ok,false);assert.equal(flat.totals.requests,1);assert.equal(flat.totals.raw,25);
  assert(flat.warnings.some(w=>w.includes('unattributedTurn')));
  assert.equal(flat.warnings.filter(w=>w.includes('unattributedTurn')).length,1);
  // Narrow window excluding orphan succeeds cleanly.
  const clean=run(['--codex',uid(90),'--turn',t1,'--to',at(3)]);
  assert.equal(clean.ok,true);assert.equal(clean.totals.raw,25);
  // Grouped turn filter also warns on in-window unattributed records without charging them.
  const gf=groupFile([{name:'rev',role:'review',codex:[uid(90)],turn:[t1],from:at(1),to:at(6)}]);
  const grouped=run(gf,1);
  assert.equal(grouped.ok,false);assert.equal(grouped.totals.raw,25);
  assert(grouped.warnings.some(w=>w.includes('unattributedTurn')));
  // P1-04-R1: mixed-case valid Turn UUIDs (and root_turn_id) normalize to lowercase; malformed IDs stay unattributed.
  const lower=uid(96),upper=lower.toUpperCase();
  const a=rec('case-lo',usage(20),2);a.payload.turn_id=lower;
  const b=rec('case-hi',usage(10003),3);b.payload.turn_id=upper;
  const c=rec('root-hi',usage(100),4);c.payload.root_turn_id=upper;
  const bad1=rec('bad-ws',usage(50),5);bad1.payload.turn_id='   ';
  const bad2=rec('bad-str',usage(60),6);bad2.payload.turn_id='not-a-uuid';
  roll(97,[a,b,c]);
  const normFlat=run(['--codex',uid(97),'--turn',lower]);
  assert.equal(normFlat.ok,true);assert.equal(normFlat.totals.requests,3);assert.equal(normFlat.totals.raw,10138);
  const normGrp=run(groupFile([{name:'rev2',role:'review',codex:[uid(97)],turn:[upper],from:at(1),to:at(6)}]));
  assert.equal(normGrp.ok,true);assert.equal(normGrp.totals.requests,3);assert.equal(normGrp.totals.raw,10138);
  roll(98,[a,bad1,bad2]);
  const badRes=run(['--codex',uid(98),'--turn',lower],1);
  assert.equal(badRes.ok,false);assert.equal(badRes.totals.requests,1);
  assert.equal(badRes.warnings.filter(w=>w.includes('unattributedTurn')).length,2);
});

