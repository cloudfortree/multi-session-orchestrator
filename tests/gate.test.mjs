import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test,after} from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'supervise-'));
after(()=>fs.rmSync(dir,{force:true,recursive:true}));
const cli=fileURLToPath(new URL('../scripts/gate.mjs',import.meta.url));
const template=JSON.parse(fs.readFileSync(new URL('../references/supervision.md',import.meta.url),'utf8').split('```json')[1].split('```')[0]);
const card={...template,authorized:true,owner:'test-worker',callback:'report completion or blockers to test-supervisor via test channel',
  deadline:new Date(Date.now()+3600_000).toISOString()};
const counters=['sameFailure','reworkRounds','reviews','rechecks','staleRounds'];
// Only budget-specific tests opt into these legacy fixtures.
const example={
  step:{
    limits:{requests:10,raw:1000000,baseUsd:1,wallMinutes:10},
    used:{requests:1,raw:100000,baseUsd:.1,wallMinutes:1},
    reserve:{requests:2,raw:200000,baseUsd:.2,wallMinutes:2}
  },
  stage:{
    limits:{requests:50,raw:5000000,baseUsd:5,wallMinutes:40},
    used:{requests:10,raw:800000,baseUsd:1,wallMinutes:5},
    reserve:{requests:2,raw:200000,baseUsd:.2,wallMinutes:2}
  }
};
const file=path.join(dir,'card.json');
function run(c,status=0,cmd='check'){
  fs.writeFileSync(file,JSON.stringify({...card,...c}));
  const r=spawnSync(process.execPath,[cli,cmd,'--card',file,'--interval','1'],{timeout:4000,encoding:'utf8'});
  assert.equal(r.status,status,r.stderr+r.stdout);
  return r.stdout?JSON.parse(r.stdout):r.stderr;
}
const blocked=(c,key)=>assert(run(c,1).reasons.includes(key),key);
// Exercise the real watcher. Publish each complete snapshot between one-second samples.
async function watchFrames(name,frames,status=2){
  const live=path.join(dir,'watch-'+name+'.json');
  function write(patch,state){
    const health={timeoutSeconds:60,lastProgress:new Date().toISOString(),state};
    if(typeof patch==='function')patch=patch();
    fs.writeFileSync(live+'.tmp',JSON.stringify({...card,action:'monitor',health,...patch}));
    fs.renameSync(live+'.tmp',live);
  }
  write(frames[0],'running');
  const child=spawn(process.execPath,[cli,'watch','--card',live,'--interval','1'],{timeout:8000});
  const closed=once(child,'close');
  let out='',err='';
  child.stderr.on('data',d=>{err+=d;});
  child.stdout.on('data',d=>{out+=d;});
  for(let i=1;i<frames.length;i++){
    await wait(i===1?500:1000);
    write(frames[i],i===frames.length-1?'done':'running');
  }
  const [code]=await closed;
  assert.equal(code,status,name+' '+err+out);
  return out?JSON.parse(out):err;
}
const binding=({report,scopeDigest,meteredThrough,baseline})=>({report,scopeDigest,meteredThrough,...(baseline!==undefined?{baseline}:{})});
function acceptance(file){
  return {action:'accept',kind:'decision',role:'supervisor',reviewer:'reviewer',receipt:'terminal-1',completed:true,batch:'sample-1',revision:'a1',files:[file],
    feedbackSynced:true,versionBound:true,directProof:true,allRequiredPassed:true,independent:true,
    releaseAuthorized:true,contested:false,userVisible:true,positive:'source',negative:'empty',discriminates:true};
}
function budget(base,n){
  const b=structuredClone(base);
  b.used.requests=n;
  for(const k of Object.keys(b.reserve)) b.reserve[k]=0;
  return b;
}
test('documented dispatch needs a reason and real admission checks, no numeric budget',()=>{
  for(const key of ['step','stage','policy','impact','evidenceGap','whyNow',...counters])assert(!Object.hasOwn(template,key));
  blocked(template,'outsideAuthority');
  blocked({...template,authorized:true},'noWakeup');
  assert(card.reason.trim());
  const result=run({});
  assert(result.ok&&result.allowNextAction);
  assert.equal(result.budgetStatus,'ok');
  assert.deepEqual(result.levels,{});
  assert.deepEqual(result.events,[]);
  for(const reason of [undefined,'  ',false,{}])assert.match(run({reason},2),/reason/);
  assert.match(run({scope:''},2),/scope/);
  blocked({alreadyCovered:true},'evidenceAlreadyCoversOrUnknown');
  blocked({callback:''},'noWakeup');
  blocked({deadline:'2001-01-01T00:00:00Z'},'noWakeup');
  blocked({authorized:false},'outsideAuthority');
});
test('only explicitly synchronous supervisor lookups can omit dispatch callbacks',()=>{
  const local={role:'supervisor',kind:'lookup',readOnly:true,small:true,independent:true,async:false,
    callback:undefined,deadline:undefined};
  assert(run(local).allowNextAction);
  for(const async of [undefined,true])blocked({...local,async},'noWakeup');
  for(const async of ['false',null,0])assert.match(run({...local,async},2),/async/);
  for(const k of ['readOnly','small','independent'])
    for(const value of [false,undefined,'true'])blocked({...local,[k]:value},'delegate');
  blocked({...local,authorized:false},'outsideAuthority');
  blocked({...local,policy:{lookup:{maxRounds:0}},rounds:1},'handoff');
  for(const kind of ['lookup','diagnosis','execution'])blocked({...local,role:'worker',kind},'noWakeup');
  blocked({...local,action:'review',kind:'review'},'noWakeup');
  blocked({...local,action:'recheck',kind:'review',reviews:1,delta:'new evidence'},'noWakeup');
  for(const kind of ['diagnosis','execution'])blocked({...local,kind},'delegate');
  for(const runScope of ['case','group','full']){
    const testRequest={...local,runScope,caseId:'sample',invalidated:'changed contract',fullReason:'integration'};
    blocked(testRequest,'delegate');
    blocked({...testRequest,async:true,callback:card.callback,deadline:card.deadline},'delegate');
    assert(run({...testRequest,role:'worker',kind:'execution',callback:card.callback,deadline:card.deadline}).ok);
  }
  blocked({...local,action:'suite',runScope:'case',caseId:'sample'},'actionKindMismatch');
  blocked({...local,action:'retry',runScope:'case',caseId:'sample',sameFailure:0},'actionKindMismatch');
});
test('complete legacy rationale still works with or without budgets',()=>{
  const legacy={reason:undefined,impact:'wrong amount',evidenceGap:'missing comparison',whyNow:'next batch'};
  assert(run(legacy).ok);
  assert(run({...legacy,...example}).ok);
  for(const key of ['impact','evidenceGap','whyNow'])assert.match(run({...legacy,[key]:''},2),/reason/);
  assert(run({reason:'a new sample contradicts the prior result',impact:'risk'}).ok);
});
test('lookup retains role checks and applies only named thresholds to the proposed totals',()=>{
  blocked({role:'supervisor',readOnly:true},'delegate');
  const lookupCard={role:'supervisor',kind:'lookup',readOnly:true,small:true,independent:true};
  assert(run(lookupCard).ok);
  assert(run({...lookupCard,rounds:2,policy:{lookup:{maxRounds:2}}}).ok);
  for(const [k,threshold] of [['rounds','maxRounds'],['images','maxImages'],['input','maxInput']]){
    assert.match(run({...lookupCard,policy:{lookup:{[threshold]:1}}},2),new RegExp(k));
    assert.match(run({...lookupCard,[k]:-1},2),new RegExp(k));
  }
  const small={...lookupCard,rounds:5,images:4,input:220000};
  for(const policy of [undefined,{}, {lookup:{}}, {lookup:{maxRounds:5}}, {lookup:{maxImages:4}}, {lookup:{maxInput:220001}}])
    assert(run({...small,policy}).allowNextAction);
  for(const k of ['readOnly','small','independent'])blocked({...small,[k]:false},'delegate');
  for(const lookup of [{maxRounds:4},{maxImages:3},{maxInput:220000},{maxImages:0}])
    blocked({...small,policy:{lookup}},'handoff');
  const policy={lookup:{maxRounds:3,maxImages:2,maxInput:150000}};
  const atLimit={...small,rounds:3,images:2,input:149999,policy};
  assert(run(atLimit).ok);
  for(const patch of [{images:3},{rounds:4},{input:150000}])blocked({...atLimit,...patch},'handoff');
});
test('each layer and dimension works independently, record alone never blocks',()=>{
  const step={limits:{wallMinutes:20},used:{wallMinutes:3},reserve:{wallMinutes:1}};
  const stage={limits:{requests:4},used:{requests:2},reserve:{requests:2}};
  const policy={budgetLevels:{record:.5}};
  assert.deepEqual(run({step}).levels,{step:{wallMinutes:.15}});
  assert.deepEqual(run({stage}).levels,{stage:{requests:.5}});
  const r=run({step,stage,policy});
  assert(r.allowNextAction);
  assert.deepEqual(r.events,['record']);
  assert.deepEqual(r.levels,{step:{wallMinutes:.15},stage:{requests:.5}});
  blocked({stage:{...stage,reserve:{requests:3}}},'stage.requests.exhausted');
  blocked({stage:{...stage,hardLimits:{requests:3}},policy:{stageMultiplier:2}},'stage.requests.exhausted');
  blocked({step:{...step,used:{wallMinutes:20}}},'step.wallMinutes.exhausted');
  const extra={limits:{builds:2},used:{builds:1},reserve:{builds:1}};
  assert.deepEqual(run({step:extra}).levels,{step:{builds:.5}});
  blocked({step:{...extra,reserve:{builds:2}}},'step.builds.exhausted');
});
test('invalid or incomplete budget inputs and policies cannot silently disable checks',()=>{
  const step={limits:{requests:3},used:{requests:1},reserve:{requests:1}};
  assert(run({policy:{budgetLevels:{}}}).ok);
  assert.match(run({policy:{budgetLevels:{record:.5}}},2),/budgetLevels/);
  assert.match(run({step,policy:{stageMultiplier:1}},2),/stageMultiplier/);
  for(const value of [null,[],{},false,{limits:{}},{...step,limits:null},{...step,limits:{requests:0}},
    {...step,limits:{requests:'3'}},{...step,limits:{' ':1}},{...step,reserve:undefined},{...step,reserve:null},
    {...step,reserve:{}},{...step,reserve:{requests:-1}},{...step,reserve:{requests:1,raw:2}},
    {...step,used:undefined},{...step,used:{requests:null}},{...step,used:{requests:'1'}},
    {...step,report:''},{...step,scopeDigest:'no-report'},{...step,previousReport:'unbound'},
    {...step,hardLimits:{requests:2}},{...step,limts:{raw:1}}]){
    assert.match(run({step:value},2),/step/);
  }
  assert.match(run({stage:{...step,hardLimits:{raw:1}}},2),/hardLimits/);
});
test('declared limits and reservations always apply, intermediate gates are opt-in',()=>{
  const c=n=>({step:budget(example.step,n),policy:{budgetLevels:{record:.5,verifyEvidence:.7,closeOnly:.8,reportRisks:.9}}});
  for(const policy of [undefined,{}, {budgetLevels:{}}]){
    assert.deepEqual(run({step:budget(example.step,9),policy}).events,[]);
    const exhausted=run({step:budget(example.step,10),policy},1);
    assert.deepEqual(exhausted.events,['freezeDispatch']);
    assert.deepEqual(exhausted.reasons,['step.requests.exhausted']);
    assert.equal(exhausted.allowNextAction,false);
  }
  assert.deepEqual(run(c(5)).events,['record']);
  blocked(c(7),'missingProgressEvidence');
  blocked({...c(8),proof:'sample'},'scopeFrozen');
  blocked({...c(9),proof:'sample',closeOnly:true},'riskReportRequired');
  blocked({...c(10),proof:'sample',closeOnly:true,risks:'one pending'},'step.requests.exhausted');
  const stage=budget(example.stage,49);
  stage.reserve.requests=1;
  assert.equal(run({stage}).levels.stage.requests,.98);
  stage.reserve.requests=2;
  blocked({stage},'stage.requests.exhausted');
  blocked({stage:budget(example.stage,50)},'stage.requests.exhausted');
  const policy={stageMultiplier:1.3};
  assert.equal(run({stage,policy}).levels.stage.requests,Number((49/65).toFixed(5)));
  blocked({stage:budget(example.stage,65),policy},'stage.requests.exhausted');
  const b=budget(example.stage,64);b.reserve.requests=2;
  blocked({stage:b,policy},'stage.requests.exhausted');
});
test('decimal equality allows exact reservations and triggers actual usage at the chosen boundary',()=>{
  const step=budget(example.step,1);
  step.limits.baseUsd=.3;
  step.used.baseUsd=.1;
  step.reserve.baseUsd=.2;
  assert(run({step}).ok);
  step.reserve.baseUsd=.2000000000000001;
  blocked({step},'step.baseUsd.exhausted');
  step.reserve.baseUsd=0;
  step.limits.baseUsd=.4;
  step.used.baseUsd=.3;
  blocked({step,policy:{budgetLevels:{verifyEvidence:.75}}},'missingProgressEvidence');
  const stage=budget(example.stage,114);
  stage.limits.requests=100;
  stage.reserve.requests=1;
  const policy={stageMultiplier:1.15};
  assert(run({stage,policy}).ok);
  stage.used.requests=115;
  assert.deepEqual(run({stage,policy},1).events,['freezeDispatch']);
  const large=budget(example.stage,1);
  large.limits.raw=1e12;
  large.used.raw=1e12-1;
  large.reserve.raw=1;
  assert(run({stage:large}).levels.stage.raw<1);
});
test('only relevant history is required, supplied counters are always checked',()=>{
  const review={action:'review',kind:'review'};
  const recheck={...review,action:'recheck',delta:'changed input'};
  const suite={action:'suite',kind:'execution',runScope:'case',caseId:'example'};
  const monitor={action:'monitor',health:{state:'done',lastProgress:new Date().toISOString(),timeoutSeconds:60}};
  const all={maxSameFailure:2,maxStaleRounds:2,maxReviews:0,maxRechecks:0,maxReworkRounds:0};
  assert(run(suite).ok);
  assert(run({...monitor,policy:all}).ok);
  assert(run({...review,policy:{maxRechecks:0}}).ok);
  assert(run({...recheck,reviews:1,policy:{maxReviews:0}}).ok);
  assert(run(Object.fromEntries(counters.map(k=>[k,0]))).ok);
  for(const k of counters){
    for(const bad of [null,-1,1.1,'0'])assert.match(run({...monitor,[k]:bad},2),new RegExp(k));
  }
  for(const [patch,field] of [
    [{...suite,action:'retry'},'sameFailure'],[{error:'previous failure'},'sameFailure'],
    [{policy:{maxSameFailure:1}},'sameFailure'],[{...suite,policy:{minimalReproAt:2}},'sameFailure'],
    [{policy:{maxStaleRounds:1}},'staleRounds'],[{rework:true,policy:{maxReworkRounds:0}},'reworkRounds'],
    [{...review,policy:{maxReviews:0}},'reviews'],[{...review,rechecks:1},'reviews'],
    [recheck,'reviews'],[{...recheck,reviews:1,policy:{maxRechecks:0}},'rechecks']
  ])assert.match(run(patch,2),new RegExp(field));
});
test('history follows the action consuming a quota, including simultaneous policies',()=>{
  const lookup={role:'supervisor',kind:'lookup',readOnly:true,independent:true,small:true,async:false};
  const policy={minimalReproAt:1,maxReworkRounds:0,maxReviews:0,maxRechecks:0};
  for(const task of [lookup,{kind:'diagnosis'}])assert(run({...task,policy}).allowNextAction);
  assert(run({kind:'execution',policy,sameFailure:0}).allowNextAction);
  assert.match(run({kind:'execution',policy},2),/sameFailure/);
  assert.match(run({...lookup,policy:{maxSameFailure:1}},2),/sameFailure/);
  assert.match(run({...lookup,policy:{maxStaleRounds:1}},2),/staleRounds/);
  for(const rework of ['true',1,null])assert.match(run({rework,policy,reworkRounds:1},2),/rework/);
  const testCase={policy,caseId:'item',runScope:'case',kind:'execution'};
  for(const action of ['dispatch','retry','suite']){
    assert.match(run({...testCase,action},2),/sameFailure/);
    assert.match(run({...testCase,action,sameFailure:0},2),/reworkRounds/);
    blocked({...testCase,action,sameFailure:0,reworkRounds:0},'reworkLimit');
  }
});
test('failure history, escalation and minimal reproduction are independent choices',()=>{
  blocked({staleRounds:2,policy:{maxStaleRounds:2}},'arbitrate');
  blocked({action:'retry',sameFailure:1},'needReproduction');
  const c={action:'retry',kind:'execution',error:'wrong index',changedVariable:'fixture',caseId:'parse',
    runScope:'group',invalidated:'parser',sameFailure:4,staleRounds:3,reworkRounds:2};
  for(const policy of [undefined,{}, {maxSameFailure:5},{maxStaleRounds:4},{maxReworkRounds:3},{lookup:{maxInput:1}}])
    assert(run({...c,policy}).ok);
  for(const policy of [{maxSameFailure:4},{maxStaleRounds:3}])blocked({...c,policy},'arbitrate');
  const policy={minimalReproAt:4};
  assert(run({...c,policy,sameFailure:3}).ok);
  blocked({...c,policy,minimalRepro:true},'targetOnly');
  blocked({...c,policy,runScope:'case'},'minimalReproductionOnly');
  assert(run({...c,policy,runScope:'case',minimalRepro:true}).ok);
  assert.deepEqual(run({...c,policy:{...policy,maxSameFailure:4}},1).reasons,['arbitrate']);
});
test('same-name replacement breaks evidence seal, direct counterexample blocks acceptance',()=>{
  const f=path.join(dir,'sample.bin');
  fs.writeFileSync(f,'before');
  const c=acceptance('sample.bin');
  blocked({...c,completed:false},'unsealedOrChanged');
  c.digest=run(c,0,'seal').digest;
  assert(run(c).ok);
  const atCap=run({...c,stage:budget(example.stage,50),policy:{maxSameFailure:1},sameFailure:1});
  assert.equal(atCap.budgetStatus,'exhausted');
  assert.equal(atCap.allowNextAction,false);
  assert.deepEqual(atCap.events,['freezeDispatch']);
  blocked({...c,reviewer:card.owner},'independentReceiptRequired');
  blocked({...c,negative:''},'missingBlackBoxEvidence');
  // The original terms and the production identity are fixed before review.
  for(const key of ['stageId','id','batchId','batch','criterionId','criterion','scope','revision','owner','receipt'])
    blocked({...c,[key]:'different'},'unsealedOrChanged');
  blocked({...c,userVisible:false},'unsealedOrChanged');
  const exact={...c,userVisible:false,positive:undefined,negative:undefined,discriminates:undefined};
  exact.digest=run(exact,0,'seal').digest;
  assert(run(exact).ok);
  blocked({...exact,directProof:false},'directProof');
  assert.match(run({...exact,userVisible:undefined},2,'seal'),/userVisible/);
  blocked({...c,negative:' '+c.positive+' '},'missingBlackBoxEvidence');
  assert(run({...c,positive:'sample.bin#valid',negative:'sample.bin#empty'}).ok);
  // G4: a missing planned observation cannot be hidden by shrinking the actual set.
  const plan=[1,2,3],seen=new Set([1,3]);
  blocked({...c,allRequiredPassed:plan.every(i=>seen.has(i))},'allRequiredPassed');
  blocked({...c,contested:true},'unresolvedFeedback');
  fs.writeFileSync(f,'edited');
  blocked(c,'unsealedOrChanged');
});
test('seal and check validate the same acceptance terms and require review of legacy digests',()=>{
  const name='receipt.txt';
  fs.writeFileSync(path.join(dir,name),'proof');
  const c={...card,...acceptance(name)};
  const old=createHash('sha256').update(JSON.stringify([c.stageId,c.id,c.batchId,c.batch,c.criterionId,c.revision,c.owner,c.receipt]))
    .update(JSON.stringify([name,5])).update('proof').digest('hex');
  blocked({...c,digest:old},'unsealedOrChanged');
  c.digest=run(c,0,'seal').digest;
  assert(run(c).ok);
  for(const k of ['criterion','scope','userVisible']){
    for(const v of [undefined,null,'   ',k==='userVisible'?'false':true,[]]){
      for(const cmd of ['seal','check'])assert.match(run({...c,[k]:v},2,cmd),new RegExp(k));
    }
  }
  assert.match(run({...c,batch:null},2,'seal'),/batch/);
  const withoutBatch={...c,batch:undefined};
  assert.equal(run(withoutBatch,0,'seal').digest,run({...c,batch:c.batchId},0,'seal').digest);
});
test('terminal receipt handling is limited to valid monitoring actions',()=>{
  const health={timeoutSeconds:60,lastProgress:new Date().toISOString(),state:'done'};
  const monitor={action:'monitor',health};
  for(const patch of [{kind:'review'},{role:'supervisor'},{authorized:false}]){
    const r=run({...monitor,...patch},1,'watch');
    assert.equal(r.ok,false);
    assert.equal(r.allowNextAction,false);
    assert(!r.events.includes('terminalReceiptOnly'));
  }
  const running={...monitor,health:{...health,state:'running'}};
  blocked({...running,deadline:[card.deadline]},'deadline');
});
test('watch returns on stale progress, terminal and failed jobs, never controls them',async()=>{
  const c={action:'monitor',health:{timeoutSeconds:60,lastProgress:'2020-01-01T00:00:00Z',state:'running'}};
  assert(run(c,1,'watch').reasons.includes('noProgress'));
  c.health.state='failed';assert(run(c,1,'watch').reasons.includes('jobFailed'));
  c.health.state='done';assert.equal(run(c,0,'watch').state,'done');
  const step={limits:{requests:10},used:{requests:1}};
  assert.match(await watchFrames('drop',[{step},{}]),/dropped step/);
});
test('watch holds the latest identity, limits, multiplier and cumulative meters through completion',async()=>{
  const layer=(n,cap=10)=>({limits:{requests:cap},used:{requests:n}});
  const step=layer(4);
  const stage={...layer(4),hardLimits:{requests:12}};
  const base={step,stage};
  const cases=[
    ['job-id',base,{...base,id:'other'},/changed id/],
    ['stage-id',base,{...base,stageId:'other'},/stageId/],
    ['batch-id',base,{...base,batchId:'other'},/batchId/],
    ['owner',base,{...base,owner:'other'},/changed owner/],
    ['criterion',base,{...base,criterionId:'other'},/changed criterionId/],
    ['kind',base,{...base,kind:'execution'},/changed kind/],
    ['step-cap',base,{...base,step:layer(11,100)},/raised step\.limits\.requests/],
    ['stage-cap',base,{...base,stage:layer(5,11)},/raised stage\.limits\.requests/],
    ['hard-cap',base,{...base,stage:{...stage,hardLimits:{requests:20}}},/raised stage\.hardLimits/],
    ['multiplier',{...base,policy:{stageMultiplier:.8}},base,/stageMultiplier/],
    ['spent',base,{...base,step:layer(1)},/decreased step\.used\.requests/],
    ['stage-spent',base,{...base,stage:{...stage,used:{requests:2}}},/decreased stage\.used/]
  ];
  for(const [name,first,last,pattern] of cases)
    assert.match(await watchFrames(name,[first,last]),pattern);
  assert.match(await watchFrames('retighten',[{},base,{...base,step:layer(5,8)},base]),/raised step\.limits/);
  const done=await watchFrames('tighter',[base,{step:layer(5,9),stage:{...layer(6,8),hardLimits:{requests:9}},
    policy:{stageMultiplier:.75}}],0);
  assert.equal(done.jobState,'done');
  assert.equal(done.budgetStatus,'exhausted');
  assert.equal(done.allowNextAction,false);
});
test('watch preserves each opted-in response across new, tightened and terminal snapshots',async()=>{
  const level=(budgetLevels,n=1)=>({step:{limits:{requests:10},used:{requests:n}},policy:{budgetLevels}});
  const original=level({record:.4,closeOnly:.8,reportRisks:.7});
  const tighter=level({record:.3,verifyEvidence:.4,closeOnly:.7,reportRisks:.7},2);
  const final={...level(tighter.policy.budgetLevels,8),proof:'report',closeOnly:true,risks:'rollout pending'};
  const r=await watchFrames('responses',[{},original,tighter,final],0);
  assert.deepEqual(r.events,['record','verifyEvidence','closeOnly','reportRisks','terminalReceiptOnly']);
  assert.equal(r.allowNextAction,false);
  for(const key of ['record','closeOnly','reportRisks','verifyEvidence']){
    const changed={...tighter.policy.budgetLevels};
    if(key==='closeOnly'||key==='record')changed[key]+=.05;
    else delete changed[key];
    assert.match(await watchFrames('change-'+key,[original,tighter,level(changed,3)]),new RegExp('budgetLevels\\.'+key));
  }
});
test('watch distinguishes optional measurements from active limits and keeps their high water marks',async()=>{
  const base={limits:{requests:10},used:{requests:1}};
  const extras={...base,used:{requests:1,wallMinutes:3}};
  const expanded={...base,limits:{requests:10,builds:5},used:{requests:1,builds:2},hardLimits:{builds:4}};
  assert.equal((await watchFrames('gaps',[{stage:extras},{stage:base}],0)).budgetStatus,'ok');
  const lowered={...extras,used:{requests:2,wallMinutes:1}};
  assert.match(await watchFrames('resume-used',[{stage:extras},{stage:base},{stage:lowered}]),/stage\.used\.wallMinutes/);
  assert.match(await watchFrames('limit-drop',[{stage:base},{stage:expanded},{stage:base}]),/stage\.limits\.builds/);
  assert.match(await watchFrames('hard-drop',[{stage:expanded},{stage:{...expanded,hardLimits:{}}}]),/stage\.hardLimits\.builds/);
  const scaled={stage:base,policy:{stageMultiplier:1.25}};
  assert.equal((await watchFrames('drop-multiplier',[scaled,{stage:base}],0)).budgetStatus,'ok');
  assert.match(await watchFrames('raise-multiplier',[{stage:base},scaled]),/stageMultiplier/);
});
test('T01: a valid but older audit cannot lower the high-water mark or release reservations',async()=>{
  const id='00000011-0000-4000-8000-000000000000',logs=path.join(dir,id,'.system_generated/logs');
  fs.mkdirSync(logs,{recursive:true});
  fs.writeFileSync(path.join(logs,'transcript.jsonl'),JSON.stringify({type:'PLANNER_RESPONSE',step_index:1,
    created_at:'2026-01-01T00:00:00Z',model:'gemini-4-neon',input_tokens:50000,output_tokens:12})+'\n');
  const file=path.join(dir,'cost.json');
  const audit=spawnSync(process.execPath,[path.join(path.dirname(cli),'audit-cost.mjs'),'--brain',dir,
    '--ag',id,'--stage-id',card.stageId,'--job-id',card.id,'--output',file],{encoding:'utf8'});
  assert.equal(audit.status,0,audit.stderr);
  const report=JSON.parse(fs.readFileSync(file));
  const step={...budget(example.step,0),report:'cost.json',scopeDigest:report.scopeDigest,meteredThrough:report.meteredThrough,baseline:true};
  Object.assign(step.used,{raw:0,baseUsd:0});
  const bound=binding(step);
  assert.deepEqual(run({step:bound}).levels,{});
  assert.match(run({step:bound,policy:{budgetLevels:{record:.8}}},2),/budgetLevels/);
  blocked({step:{...bound,scopeDigest:'0'.repeat(64)}},'step.scopeMismatch');
  blocked({step:{...bound,meteredThrough:undefined}},'step.staleCutoff');
  blocked({step:{...bound,meteredThrough:0}},'step.staleCutoff');
  // Continuation without baseline:true or previousReport must require source history, even on single-source partial used.
  const refresh={...binding({report:step.report,scopeDigest:step.scopeDigest,meteredThrough:'2025-12-31T23:00:00Z'})};
  blocked({step:refresh},'step.sourceHistoryRequired');
  blocked({step:{...refresh,used:{requests:1}}},'step.sourceHistoryRequired');
  blocked({step:{...refresh,baseline:true}},'step.staleCutoff');
  blocked({step:{...bound,used:{requests:1}}},'step.sourceHistoryRequired');
  assert.match(run({step:{...bound,previousReport:'cost.json'}},2),/baseline/);
  // Single-source partial used with advancing cutoff and regressed raw must be caught via previousReport.
  const priorFile=path.join(dir,'cost-prior.json');
  fs.writeFileSync(path.join(logs,'transcript.jsonl'),JSON.stringify({type:'PLANNER_RESPONSE',step_index:1,
    created_at:'2026-01-01T00:00:00Z',model:'gemini-4-neon',input_tokens:4000,output_tokens:12})+'\n');
  assert.equal(spawnSync(process.execPath,[path.join(path.dirname(cli),'audit-cost.mjs'),'--brain',dir,
    '--ag',id,'--stage-id',card.stageId,'--job-id',card.id,'--output',priorFile],{encoding:'utf8'}).status,0);
  const nextFile=path.join(dir,'cost-regressed.json');
  fs.writeFileSync(path.join(logs,'transcript.jsonl'),JSON.stringify({type:'PLANNER_RESPONSE',step_index:1,
    created_at:'2026-01-01T00:00:05Z',model:'gemini-4-neon',input_tokens:1500,output_tokens:12})+'\n');
  assert.equal(spawnSync(process.execPath,[path.join(path.dirname(cli),'audit-cost.mjs'),'--brain',dir,
    '--ag',id,'--stage-id',card.stageId,'--job-id',card.id,'--output',nextFile],{encoding:'utf8'}).status,0);
  const priorRep=JSON.parse(fs.readFileSync(priorFile));
  const regStep={report:'cost-regressed.json',scopeDigest:priorRep.scopeDigest,meteredThrough:priorRep.meteredThrough,used:{requests:1}};
  blocked({step:regStep},'step.sourceHistoryRequired');
  blocked({step:{...regStep,previousReport:'cost-prior.json'}},'step.sourceRegression');
  blocked({step:{...regStep,previousReport:'cost-regressed.json'}},'step.sourceHistoryMismatch');
  // Watch must refuse reusing baseline:true on a new report/cutoff after frame 1 bound a baseline.
  const nextRep=JSON.parse(fs.readFileSync(nextFile));
  const initial={report:'cost-prior.json',scopeDigest:priorRep.scopeDigest,meteredThrough:priorRep.meteredThrough,baseline:true};
  const wRes=await watchFrames('baseline',[{step:initial},{step:{...initial,report:'cost-regressed.json',meteredThrough:nextRep.meteredThrough}}],0);
  assert.equal(wRes.budgetStatus,'reconcile');
  assert(wRes.reasons.includes('step.sourceHistoryRequired'));
  assert.match(await watchFrames('mid-bind',[{},{step:initial},{}]),/dropped step/);
  // A newly bound report may replace a manual meter only at or above its last value.
  const limits={requests:5};
  const manual=n=>({step:{limits,used:{requests:n}}});
  const native={step:{limits,...initial}};
  assert.match(await watchFrames('handoff',[manual(2),native]),/decreased step\.used\.requests/);
  assert.equal((await watchFrames('equal',[manual(1),native],0)).budgetStatus,'ok');
  blocked({step:{...bound,used:{apiUsd:report.totals.apiUsd+1}}},'step.usageRegression');
  const capped={...bound,limits:{requests:2},reserve:{requests:1}};
  assert.deepEqual(run({step:capped}).levels,{step:{requests:.5}});
  blocked({step:{...capped,reserve:{requests:2}}},'step.requests.exhausted');
  assert.match(run({step:{...capped,reserve:undefined}},2),/reserve/);
  assert.match(run({step:{...bound,limits:{wallMinutes:1},reserve:{wallMinutes:0}}},2),/used.wallMinutes/);
  const accept=acceptance('accepted.txt');
  fs.writeFileSync(path.join(dir,'accepted.txt'),'final data');
  accept.digest=run(accept,0,'seal').digest;
  assert(run({...accept,step:bound}).ok);
  const receipt=run({...accept,step:{...bound,limits:{requests:1}}});
  assert.equal(receipt.budgetStatus,'exhausted');
  assert.equal(receipt.allowNextAction,false);
  blocked({...accept,step:{...bound,scopeDigest:'broken'}},'step.scopeMismatch');
  blocked({...accept,step:{...bound,used:{requests:2}}},'step.usageRegression');
  assert.equal(run({step}).levels.step.requests,.1);
  blocked({id:'other',step},'step.scopeMismatch');
  blocked({step:{...step,meteredThrough:'2026-01-02T00:00:00Z'}},'step.staleCutoff');
  step.used.requests=10;step.reserve.requests=1;
  const result=run({step},1);
  assert(result.reasons.includes('step.usageRegression'));
  assert.equal(result.budgetStatus,'reconcile');
  assert.equal(result.levels.step.requests,1);
  assert.equal(result.allowNextAction,false);
  step.used.requests=0;step.reserve.requests=10;
  blocked({step},'step.requests.exhausted');
  fs.writeFileSync(file,JSON.stringify({...report,scope:{...report.scope,sources:['other']}}));
  blocked({step},'step.scopeMismatch');
  fs.writeFileSync(file,JSON.stringify({...report,ok:false}));
  blocked({step},'step.incompleteAudit');
  const rejected=run({step:capped},1);
  assert.equal(rejected.budgetStatus,'reconcile');
  assert.equal(rejected.allowNextAction,false);
  assert.equal(rejected.levels.step.requests,undefined);
  blocked({...accept,step:bound},'step.incompleteAudit');
  const terminal=run({action:'monitor',step:bound,health:{state:'done',lastProgress:'2026-01-01T00:00:00Z',timeoutSeconds:60}},0,'watch');
  assert.equal(terminal.budgetStatus,'reconcile');
  assert.equal(terminal.allowNextAction,false);
});

test('watch distinguishes repeated reports, legitimate refreshes and changed history',async()=>{
  const id='00000042-0000-4000-8000-000000000000';
  const logs=path.join(dir,id,'.system_generated/logs');
  fs.mkdirSync(logs,{recursive:true});
  const log=path.join(logs,'transcript.jsonl');
  const tool=(name,...args)=>{
    const r=spawnSync(process.execPath,[path.join(path.dirname(cli),name+'.mjs'),...args],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    return JSON.parse(r.stdout);
  };
  const records=[];
  function audit(index){
    // Distinct native records can share a cutoff while an open window grows.
    records.push(JSON.stringify({type:'PLANNER_RESPONSE',step_index:index,created_at:'2026-01-01T00:00:00Z',
      model:'gemini-4-neon',input_tokens:500,output_tokens:4}));
    fs.writeFileSync(log,records.join('\n')+'\n');
    const report=path.join(dir,'bound-'+index+'.json');
    tool('audit-cost','--brain',dir,'--ag',id,'--stage-id',card.stageId,'--job-id',card.id,'--output',report);
    const {scopeDigest,meteredThrough}=JSON.parse(fs.readFileSync(report));
    return {report,scopeDigest,meteredThrough,baseline:true};
  }
  const a=audit(1),b=audit(2),c=audit(3);
  assert.equal(a.meteredThrough,c.meteredThrough);
  const advance=(next,prev)=>({step:{...next,baseline:undefined,previousReport:prev.report,meteredThrough:prev.meteredThrough}});
  const first={step:a},second=advance(b,a),third=advance(c,b);
  const alias=path.join(dir,'alias.json');
  fs.linkSync(b.report,alias);
  const aliases=[alias,'./bound-2.json',path.join(dir,'bound-2.json')];
  if(process.platform==='win32')aliases.push('BOUND-2.JSON');
  for(const previousReport of aliases)
    blocked({step:{...second.step,previousReport}},'step.sourceHistoryMismatch');
  const malformed=path.join(dir,'bad-timestamps.json');
  for(const field of ['first','last','meteredThrough']){
    const copy=JSON.parse(fs.readFileSync(a.report));
    const target=field==='meteredThrough'?copy:copy.sessions[0];
    target[field]=[target[field]];
    fs.writeFileSync(malformed,JSON.stringify(copy));
    blocked({step:{...second.step,previousReport:malformed}},'step.sourceHistoryMismatch');
    blocked({step:{...a,report:malformed}},field==='meteredThrough'?'step.staleCutoff':'step.incompleteAudit');
  }
  const done=await watchFrames('chain',[first,first,second,second,third],0);
  assert.equal(done.budgetStatus,'ok');
  assert.equal(done.allowNextAction,false);
  // A sampler can miss an intermediate report. Its predecessor must still cover the last observed one.
  assert.equal((await watchFrames('skipped',[first,third],0)).budgetStatus,'ok');
  for(const [name,frames,issue] of [
    ['reset',[second,{step:b}],'sourceHistoryRequired'],
    ['stale-prior',[second,advance(c,a)],'sourceHistoryMismatch'],
    ['self',[first,advance(b,b)],'sourceHistoryMismatch']
  ]){
    const r=await watchFrames(name,frames,0);
    assert.equal(r.budgetStatus,'reconcile',name);
    assert(r.reasons.includes('step.'+issue));
    assert.equal(r.allowNextAction,false);
  }
  const samePath=path.join(dir,'same-cutoff.json');
  fs.copyFileSync(a.report,samePath);
  const stable={step:{...a,report:samePath}};
  const replaced=await watchFrames('same-path',[stable,()=>{fs.copyFileSync(b.report,samePath);return stable;}],0);
  assert.equal(replaced.budgetStatus,'reconcile');
  assert(replaced.reasons.includes('step.sourceHistoryRequired'));
  const decreased=await watchFrames('same-path-down',[stable,()=>{fs.copyFileSync(a.report,samePath);return stable;}],0);
  assert(decreased.reasons.includes('step.sourceRegression'));
  const manual={step:{limits:{requests:5},used:{requests:2}}};
  assert.match(await watchFrames('unbind',[{},first,manual]),/dropped step\.report/);
  // A projection of this very session can contain pending input. It is never a native usage report.
  fs.appendFileSync(log,'{"type":"USER_INPUT"');
  const view=tool('inspect-sessions','inspect','--offline','--brain-dir',dir,'--id',id);
  assert(view.ok&&view.cursor.partialTailPending&&!view.dataSources.liveRpc);
  assert.equal(view.cursor.nextByte,Buffer.byteLength(records.join('\n')+'\n'));
  const projected=path.join(dir,'view.json');
  fs.writeFileSync(projected,JSON.stringify(view));
  blocked({step:{...a,report:projected}},'step.incompleteAudit');
});

test('T02: review cannot be relabeled retry and action/kind mismatches are refused',()=>{
  blocked({action:'retry',kind:'review',sameFailure:0,reviews:1,rechecks:1,caseId:'x',runScope:'case'},'actionKindMismatch');
  blocked({action:'review',kind:'execution'},'actionKindMismatch');
  assert(run({action:'review',kind:'review'}).ok);
});
test('T03: limit reruns across cases, require an explicit full scope and async wakeup',()=>{
  const c={action:'suite',kind:'execution',caseId:'local',sameFailure:1,changedVariable:'input',
    error:'invalid key',invalidated:'one field',runScope:'full',reworkRounds:0,policy:{maxReworkRounds:1}};
  blocked(c,'fullReasonRequired');
  assert(run({...c,invalidated:'shared parser',fullReason:'shared-dependency'}).ok);
  assert(run({...c,invalidated:'all snapshots expired',fullReason:'user requested fresh coverage'}).ok);
  blocked({...c,fullReason:'   '},'fullReasonRequired');
  blocked({...c,invalidated:'',fullReason:'integration'},'targetOnly');
  blocked({...c,runScope:'case',caseId:'different',reworkRounds:1},'reworkLimit');
  blocked({...c,action:'retry',sameFailure:0,runScope:'case',reworkRounds:1},'reworkLimit');
  for(const action of ['retry','suite']){
    const a={...c,action,runScope:'case',async:true};
    blocked({...a,callback:''},'noWakeup');
    blocked({...a,deadline:'2001-01-01T00:00:00Z'},'noWakeup');
    assert(run({...a,async:false,callback:'',deadline:''}).ok);
  }
});
test('T04: session hard limits apply before stage exhaustion',()=>{
  const step=structuredClone(example.step);
  Object.assign(step.limits,{sessionWallMinutes:60,sessionBaseUsd:10});
  Object.assign(step.used,{sessionWallMinutes:59,sessionBaseUsd:9.99});
  Object.assign(step.reserve,{sessionWallMinutes:4,sessionBaseUsd:.10});
  const r=run({step,stage:example.stage,proof:'log',closeOnly:true,risks:'pending'},1);
  for(const dimension of ['sessionWallMinutes','sessionBaseUsd'])assert(r.reasons.includes('step.'+dimension+'.exhausted'));
  assert(r.levels.stage.requests<1);
});
test('price columns can differ between layers and every declared dimension remains binding',()=>{
  const step=structuredClone(example.step),stage=structuredClone(example.stage);
  for(const data of [step,stage]){
    for(const row of [data.limits,data.used,data.reserve])row.apiUsd=row.baseUsd;
  }
  for(const row of [stage.limits,stage.used,stage.reserve])delete row.baseUsd;
  assert.equal(run({step,stage}).levels.stage.apiUsd,.2);
  assert.equal(run({step:example.step,stage}).levels.stage.apiUsd,.2);
  step.used.baseUsd=step.limits.baseUsd;
  blocked({step,stage},'step.baseUsd.exhausted');
  step.used.baseUsd=0;
  stage.used.apiUsd=stage.limits.apiUsd;
  blocked({step,stage},'stage.apiUsd.exhausted');
});
test('T05: completion is collected once even if no further work is allowed',()=>{
  for(const [requests,status] of [[6,'ok'],[8,'blocked'],[10,'exhausted']]){
    const r=run({action:'monitor',step:budget(example.step,requests),policy:{budgetLevels:{closeOnly:.8}},health:{state:'done',
      lastProgress:'2026-01-01T00:00:00Z',timeoutSeconds:300}},0,'watch');
    assert.equal(r.jobState,'done');assert.equal(r.ok,true);
    assert.equal(r.allowNextAction,false);
    assert.equal(r.budgetStatus,status);
    assert(r.events.includes('terminalReceiptOnly'));
  }
});
test('read-only check accepts a single card on stdin',()=>{
  const r=spawnSync(process.execPath,[cli,'check','--card','-'],{input:JSON.stringify(card),encoding:'utf8',timeout:4000});
  assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).allowNextAction,true);
});

test('G6: stage covers the job per source, previous source meters survive total growth',()=>{
  const ids=[1,2,3].map(i=>'0000000'+i+'-0000-4000-8000-000000000000');
  const log=(index,volumes)=>{
    const logs=path.join(dir,ids[index],'.system_generated/logs');
    fs.mkdirSync(logs,{recursive:true});
    fs.writeFileSync(path.join(logs,'transcript.jsonl'),volumes.map((input_tokens,i)=>JSON.stringify({
      type:'PLANNER_RESPONSE',step_index:i,created_at:'2026-02-01T00:00:0'+(i+index*2)+'Z',
      model:'gemini-4-neon',input_tokens,output_tokens:4})).join('\n')+'\n');
  };
  const audit=(name,which,job=false)=>{
    const target=path.join(dir,name+'.json');
    const r=spawnSync(process.execPath,[path.join(path.dirname(cli),'audit-cost.mjs'),'--brain',dir,'--ag',
      which.map(i=>ids[i]).join(','),'--stage-id',card.stageId,...(job?['--job-id',card.id]:[]),'--output',target],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    const report=JSON.parse(fs.readFileSync(target));
    return {...budget(job?example.step:example.stage,0),report:target,scopeDigest:report.scopeDigest,
      meteredThrough:report.meteredThrough,baseline:true,used:{raw:0,requests:0,baseUsd:0,wallMinutes:1}};
  };
  log(0,[1100]);log(1,[1200]);log(2,[90000]);
  const old=audit('old',[0,1]);
  log(0,[1100,99000]);
  const step=audit('single',[0],true),current=audit('both',[1,0]);
  assert.deepEqual(run({stage:binding(current)}).levels,{});
  assert.deepEqual(run({step:binding(step),stage:binding(current)}).levels,{});
  assert.match(run({stage:binding(current),policy:{stageMultiplier:1.2}},2),/stageMultiplier/);
  blocked({step:binding(step),stage:binding(old)},'stage.stepNotCovered');
  blocked({step:binding(step),stage:old},'stage.stepNotCovered');
  blocked({step,stage:binding(old)},'stage.stepNotCovered');
  const stale=run({step,stage:old},1);
  assert.equal(stale.budgetStatus,'reconcile');
  assert(stale.reasons.includes('stage.stepNotCovered'));
  assert.equal(stale.levels.stage.requests,0);
  blocked({step,stage:audit('unrelated',[1,2])},'stage.stepNotCovered');
  // The stage already includes the job. At most three requests, never five.
  assert.equal(run({step,stage:current}).levels.stage.requests,3/example.stage.limits.requests);
  const pin=(stage,prior)=>{
    const {raw,requests,baseUsd,apiUsd}=JSON.parse(fs.readFileSync(prior.report)).totals;
    const {baseline,...rest}=stage;
    return {...rest,previousReport:prior.report,meteredThrough:prior.meteredThrough,used:{raw,requests,baseUsd,apiUsd,wallMinutes:1}};
  };
  assert(run({step,stage:pin(current,old)}).ok);
  log(0,[1100]);log(1,[1200,140000]);
  const drift=pin(audit('growth',[0,1]),current);
  blocked({stage:drift},'stage.sourceRegression');
  blocked({stage:binding(drift)},'stage.sourceHistoryRequired');
  blocked({stage:{...binding(drift),previousReport:current.report}},'stage.sourceRegression');
  blocked({stage:{...binding(drift),used:drift.used}},'stage.sourceHistoryRequired');
  blocked({stage:{...drift,previousReport:undefined}},'stage.sourceHistoryRequired');
  blocked({stage:{...drift,previousReport:old.report}},'stage.sourceHistoryMismatch');
  blocked({step,stage:{...drift,previousReport:undefined,used:old.used}},'stage.stepNotCovered');
  // Multi-source report-only refresh with flat totals and identical cutoff where one source regresses.
  log(0,[4000]);log(1,[1000]);
  const flatPrior=audit('flat-prior',[0,1]);
  log(0,[1000]);log(1,[4000]);
  const flatNext=audit('flat-next',[0,1]);
  const flatCont={report:flatNext.report,scopeDigest:flatPrior.scopeDigest,meteredThrough:flatPrior.meteredThrough};
  blocked({stage:flatCont},'stage.sourceHistoryRequired');
  blocked({stage:{...flatCont,previousReport:flatPrior.report}},'stage.sourceRegression');
  blocked({stage:{...flatCont,previousReport:flatNext.report}},'stage.sourceHistoryMismatch');
  // Amount grows but the source loses its latest time, even with a later global cutoff.
  log(0,[1100,150000]);
  const moved=path.join(dir,ids[0],'.system_generated/logs/transcript.jsonl');
  fs.writeFileSync(moved,fs.readFileSync(moved,'utf8').replace('00:00:01Z','00:00:00.500Z'));
  blocked({stage:pin(audit('cutoff',[0,1]),current)},'stage.sourceRegression');
});

test('G6-R1: stage selection scope must cover step turns and grouped AG windows without gaps',()=>{
  const auditCli=path.join(path.dirname(cli),'audit-cost.mjs');
  const codexHome=path.join(dir,'codex-home'),sessDir=path.join(codexHome,'sessions/2026/02/01');
  fs.mkdirSync(sessDir,{recursive:true});
  const threadId='11111111-1111-4111-8111-111111111111';
  const turnA='aaaaaaaa-1111-4111-8111-111111111111';
  const turnB='bbbbbbbb-2222-4222-8222-222222222222';
  const turnC='cccccccc-3333-4333-8333-333333333333';
  const rec=(ts,turn,respId,input,cached,output)=>JSON.stringify({
    timestamp:ts,type:'token_usage_record',payload:{thread_id:threadId,turn_id:turn,
      response_id:respId,model:'gpt-6.2-sol',usage:{input_tokens:input,cached_input_tokens:cached,
      cache_write_input_tokens:0,output_tokens:output,reasoning_output_tokens:0,total_tokens:input+output}}
  });
  fs.writeFileSync(path.join(sessDir,`rollout-2026-02-01T10-00-00-${threadId}.jsonl`),[
    JSON.stringify({type:'session_meta',payload:{id:threadId}}),
    rec('2026-02-01T10:01:00Z',turnA,'resp-a',45000,0,1000),
    rec('2026-02-01T10:02:00Z',turnB,'resp-b',60000,0,1000),
    rec('2026-02-01T10:03:00Z',turnC,'resp-c',45000,0,1000),
  ].join('\n')+'\n');
  const runAudit=(name,args,job=false)=>{
    const target=path.join(dir,name+'.json');
    const r=spawnSync(process.execPath,[auditCli,...args,'--stage-id',card.stageId,...(job?['--job-id',card.id]:[]),'--output',target],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    const report=JSON.parse(fs.readFileSync(target));
    return {...budget(job?example.step:example.stage,0),report:target,scopeDigest:report.scopeDigest,
      meteredThrough:report.meteredThrough,baseline:true,used:{raw:0,requests:0,baseUsd:0,wallMinutes:1}};
  };
  const stepB=runAudit('step-b',['--home',codexHome,'--codex',threadId,'--turn',turnB],true);
  const stageAC=runAudit('stage-ac',['--home',codexHome,'--codex',threadId,'--turn',`${turnA},${turnC}`]);
  const stageABC=runAudit('stage-abc',['--home',codexHome,'--codex',threadId,'--turn',`${turnA},${turnB},${turnC}`]);
  const stageAll=runAudit('stage-all',['--home',codexHome,'--codex',threadId,'--from','2026-02-01T10:00:00Z']);
  blocked({step:binding(stepB),stage:binding(stageAC)},'stage.stepNotCovered');
  // A+C spans 10:01..10:03 and has more requests/cost than B, yet omits turn B.
  const omitted=run({step:stepB,stage:{...stageAC,hardLimits:{baseUsd:0.30},reserve:{raw:0,requests:0,baseUsd:0.02,wallMinutes:0}}},1);
  assert.equal(omitted.budgetStatus,'reconcile');
  assert(omitted.reasons.includes('stage.stepNotCovered'));
  // A+B+C and unrestricted time window both cover turn B; hard limit $0.30 now properly blocks $0.33.
  blocked({step:stepB,stage:{...stageABC,hardLimits:{baseUsd:0.30},reserve:{raw:0,requests:0,baseUsd:0.02,wallMinutes:0}}},'stage.baseUsd.exhausted');
  assert(run({step:stepB,stage:{...stageABC,hardLimits:{baseUsd:1},reserve:{raw:0,requests:0,baseUsd:0.02,wallMinutes:0}}}).ok);
  assert(run({step:stepB,stage:{...stageAll,hardLimits:{baseUsd:1},reserve:{raw:0,requests:0,baseUsd:0.02,wallMinutes:0}}}).ok);

  // User assumptions never change the gate's list price. A different price
  // book with a reused revision, however, cannot certify containment.
  const adjusted=runAudit('step-adjusted',['--home',codexHome,'--codex',threadId,'--turn',turnB,'--model-factor','gpt-6.2-sol=1/3'],true);
  assert.equal(adjusted.scopeDigest,stepB.scopeDigest);
  assert.deepEqual(run({step:adjusted,stage:stageABC}).levels,run({step:stepB,stage:stageABC}).levels);
  const rates=JSON.parse(fs.readFileSync(path.join(path.dirname(cli),'prices.json')));
  rates.models['gpt-6.2-sol'][0].rates[0]=3;
  const changed=path.join(dir,'other-prices.json');
  fs.writeFileSync(changed,JSON.stringify(rates));
  const wrong=runAudit('stage-wrong-price',['--home',codexHome,'--codex',threadId,'--prices',changed]);
  blocked({step:stepB,stage:wrong},'stage.stepNotCovered');
  blocked({step:binding(stepB),stage:binding(wrong)},'stage.stepNotCovered');
  // Legacy reports missing scope.priceDigest or carrying an invalid non-SHA256 digest must be rejected.
  const forgeDigest=(src,val,name)=>{
    const obj=JSON.parse(fs.readFileSync(src.report,'utf8'));
    if(val===undefined)delete obj.scope.priceDigest;else obj.scope.priceDigest=val;
    obj.scopeDigest=createHash('sha256').update(JSON.stringify(obj.scope)).digest('hex');
    const out=path.join(dir,name+'.json');
    fs.writeFileSync(out,JSON.stringify(obj));
    return {...src,report:out,scopeDigest:obj.scopeDigest};
  };
  blocked({step:forgeDigest(stepB,undefined,'step-nodigest'),stage:forgeDigest(stageABC,undefined,'stage-nodigest')},'step.scopeMismatch');
  blocked({step:forgeDigest(stepB,'not-a-sha256','step-baddigest'),stage:forgeDigest(stageABC,'not-a-sha256','stage-baddigest')},'step.scopeMismatch');

  // AG split group windows leaving a middle gap must not cover a step inside the gap.
  const agId='22222222-2222-4222-8222-222222222222';
  const agLogs=path.join(dir,agId,'.system_generated/logs');
  fs.mkdirSync(agLogs,{recursive:true});
  fs.writeFileSync(path.join(agLogs,'transcript.jsonl'),[
    {type:'PLANNER_RESPONSE',step_index:0,created_at:'2026-02-01T10:01:00Z',model:'gemini-4-neon',input_tokens:15000,output_tokens:100},
    {type:'PLANNER_RESPONSE',step_index:1,created_at:'2026-02-01T10:02:00Z',model:'gemini-4-neon',input_tokens:20000,output_tokens:100},
    {type:'PLANNER_RESPONSE',step_index:2,created_at:'2026-02-01T10:03:00Z',model:'gemini-4-neon',input_tokens:15000,output_tokens:100},
  ].map(x=>JSON.stringify(x)).join('\n')+'\n');
  const writeManifest=(name,obj)=>{const p=path.join(dir,name+'.manifest.json');fs.writeFileSync(p,JSON.stringify(obj));return p;};
  const stepMid=runAudit('ag-step-mid',['--brain',dir,'--ag',agId,'--from','2026-02-01T10:01:30Z','--to','2026-02-01T10:02:30Z'],true);
  const gapManifest=writeManifest('ag-gap',{groups:[
    {name:'early',role:'work',ag:[agId],from:'2026-02-01T10:00:00Z',to:'2026-02-01T10:01:30Z'},
    {name:'late',role:'work',ag:[agId],from:'2026-02-01T10:02:30Z',to:'2026-02-01T10:04:00Z'},
  ]});
  const contiguousManifest=writeManifest('ag-contiguous',{groups:[
    {name:'early',role:'work',ag:[agId],from:'2026-02-01T10:00:00Z',to:'2026-02-01T10:02:00Z'},
    {name:'late',role:'work',ag:[agId],from:'2026-02-01T10:02:00Z',to:'2026-02-01T10:04:00Z'},
  ]});
  const stageGap=runAudit('ag-stage-gap',['--brain',dir,'--manifest',gapManifest]);
  const stageContiguous=runAudit('ag-stage-contiguous',['--brain',dir,'--manifest',contiguousManifest]);
  blocked({step:binding(stepMid),stage:binding(stageGap)},'stage.stepNotCovered');
  assert(run({step:binding(stepMid),stage:binding(stageContiguous)}).ok);
  const gapRes=run({step:stepMid,stage:{...stageGap,hardLimits:{baseUsd:0.12},reserve:{raw:0,requests:0,baseUsd:0.01,wallMinutes:0}}},1);
  assert.equal(gapRes.budgetStatus,'reconcile');
  assert(gapRes.reasons.includes('stage.stepNotCovered'));
  blocked({step:stepMid,stage:{...stageContiguous,hardLimits:{baseUsd:0.12},reserve:{raw:0,requests:0,baseUsd:0.01,wallMinutes:0}}},'stage.baseUsd.exhausted');
  assert(run({step:stepMid,stage:{...stageContiguous,hardLimits:{baseUsd:1},reserve:{raw:0,requests:0,baseUsd:0.01,wallMinutes:0}}}).ok);

  // P1-01: open-ended grouped windows where a source is empty in one slice must not fail self-coverage or full coverage.
  const agA='33333333-3333-4333-8333-333333333333',agB='44444444-4444-4444-8444-444444444444';
  for(const [id,ts] of [[agA,'2026-02-01T00:00:01Z'],[agB,'2026-02-01T00:00:04Z']]){
    const p=path.join(dir,id,'.system_generated/logs');fs.mkdirSync(p,{recursive:true});
    fs.writeFileSync(path.join(p,'transcript.jsonl'),JSON.stringify({type:'PLANNER_RESPONSE',step_index:0,created_at:ts,model:'gemini-4-neon',input_tokens:1000,output_tokens:50})+'\n');
  }
  const openManifest=writeManifest('ag-open-groups',{groups:[
    {name:'early',role:'work',ag:[agA,agB],to:'2026-02-01T00:00:03Z'},
    {name:'late',role:'work',ag:[agA,agB],from:'2026-02-01T00:00:03Z'},
  ]});
  const openGapManifest=writeManifest('ag-open-gap',{groups:[
    {name:'early',role:'work',ag:[agA,agB],to:'2026-02-01T00:00:02Z'},
    {name:'late',role:'work',ag:[agA,agB],from:'2026-02-01T00:00:03Z'},
  ]});
  const openStep=runAudit('ag-open-step',['--brain',dir,'--manifest',openManifest],true);
  const openStageSame=runAudit('ag-open-stage-same',['--brain',dir,'--manifest',openManifest]);
  const openStageAll=runAudit('ag-open-stage-all',['--brain',dir,'--ag',`${agA},${agB}`]);
  const openStageGap=runAudit('ag-open-stage-gap',['--brain',dir,'--manifest',openGapManifest]);
  assert(run({step:binding(openStep),stage:binding(openStageSame)}).ok);
  assert(run({step:binding(openStep),stage:binding(openStageAll)}).ok);
  blocked({step:binding(openStep),stage:binding(openStageGap)},'stage.stepNotCovered');
});

test('P1-03: deadline and health.lastProgress require valid ISO calendar timestamps with timezone',()=>{
  for(const bad of ['2099','2099-02-31T00:00:00Z','2099-01-01T04:00:00','2099-01-01T24:00:00Z','2099-01-01T04:00:00+25:00']){
    blocked({deadline:bad},'noWakeup');
    blocked({action:'monitor',deadline:bad,health:{state:'running',timeoutSeconds:60,lastProgress:new Date().toISOString()}},'deadline');
  }
  assert(run({deadline:'2099-01-01T04:00:00+08:00'}).ok);
  assert(run({deadline:'2099-01-01T04:00Z'}).ok);
  assert(run({deadline:'2099-01-01T04:00:00.1234567Z'}).ok);
  for(const bad of ['2020','2020-02-31T00:00:00Z','2020-01-01T00:00:00']){
    assert.match(run({action:'monitor',health:{state:'done',timeoutSeconds:60,lastProgress:bad}},2),/health\.lastProgress/);
  }
  assert(run({action:'monitor',health:{state:'done',timeoutSeconds:60,lastProgress:'2026-01-01T08:00:00+08:00'}}).ok);
  assert(run({action:'monitor',health:{state:'done',timeoutSeconds:60,lastProgress:'2026-01-01T08:00:00.3791546Z'}}).ok);
  // Strict calendar parsing also rejects invalid dates inside previousReport / session bounds.
  const prevObj=JSON.parse(fs.readFileSync(path.join(dir,'ag-open-step.json'),'utf8'));
  const badPrev=path.join(dir,'bad-prev-date.json');
  prevObj.sessions[0].first='2026-02-31T00:00:00Z';
  fs.writeFileSync(badPrev,JSON.stringify(prevObj));
  blocked({step:{...binding(JSON.parse(JSON.stringify({report:path.join(dir,'ag-open-step.json'),
    scopeDigest:prevObj.scopeDigest,meteredThrough:prevObj.meteredThrough}))),previousReport:badPrev}},'step.sourceHistoryMismatch');
});

test('G7: hard ceilings tighten the stage baseline, projected custom dimensions apply across actions',()=>{
  const stage=structuredClone(example.stage);
  stage.limits.baseUsd=18;stage.used.baseUsd=18.1;
  blocked({stage},'stage.baseUsd.exhausted');
  const c={stage,policy:{stageMultiplier:1.3}};
  assert(run(c).ok);
  stage.hardLimits={baseUsd:18};
  blocked(c,'stage.baseUsd.exhausted');
  stage.used.baseUsd=17.9;
  blocked(c,'stage.baseUsd.exhausted');
  stage.hardLimits.baseUsd=40;stage.used.baseUsd=23.5;
  blocked(c,'stage.baseUsd.exhausted');
  for(const invalid of [{baseUSD:18},{baseUsd:0},{baseUsd:'18'},null,[]]){
    assert.match(run({...c,stage:{...stage,hardLimits:invalid}},2),/hardLimits/);
  }
  const step=structuredClone(example.step);
  Object.assign(step.limits,{input:40000,rounds:3,images:2});
  Object.assign(step.used,{input:1000,rounds:1,images:1});
  Object.assign(step.reserve,{input:39000,rounds:2,images:1});
  const review={action:'review',kind:'review',role:'supervisor',step};
  assert(run(review).ok);
  Object.assign(step.reserve,{input:39001,rounds:3,images:2});
  const r=run(review,1);
  for(const k of ['input','rounds','images'])assert(r.reasons.includes('step.'+k+'.exhausted'));
});
test('G8: dispatch, suite and retry share scope and rework limits',()=>{
  const c={kind:'execution',caseId:'parse',runScope:'full',invalidated:'parser',fullReason:'integration',
    sameFailure:2,reworkRounds:0,minimalRepro:true,error:'wrong index',changedVariable:'one',policy:{minimalReproAt:2,maxReworkRounds:1}};
  for(const action of ['dispatch','suite','retry']){
    const attempt={...c,action};
    blocked(attempt,'targetOnly');
    blocked({...attempt,runScope:'group'},'targetOnly');
    assert(run({...attempt,runScope:'case'}).ok);
    for(const sameFailure of [0,2])blocked({...attempt,sameFailure,runScope:'case',reworkRounds:1},'reworkLimit');
  }
  blocked({...c,runScope:'other'},'invalidRunScope');
  blocked({...c,runScope:undefined},'invalidRunScope');
  blocked({...c,sameFailure:0,fullReason:''},'fullReasonRequired');
  blocked({rework:true,reworkRounds:0,policy:{maxReworkRounds:0}},'reworkLimit');
  assert(run({reworkRounds:0,policy:{maxReworkRounds:0}}).ok);
  blocked({...c,runScope:undefined,policy:{maxReworkRounds:0}},'reworkLimit');
});
test('G9: combined policies use the requested reproduction and arbitration points',()=>{
  const retry={action:'retry',kind:'execution',caseId:'parse',runScope:'case',error:'err',changedVariable:'var',sameFailure:3,reworkRounds:2,staleRounds:2,minimalRepro:true};
  const policy={maxSameFailure:4,minimalReproAt:3,maxReworkRounds:3,maxStaleRounds:3};
  assert(run({...retry,policy}).ok);
  blocked({...retry,policy,minimalRepro:false},'minimalReproductionOnly');
  assert(run({...retry,sameFailure:2,minimalRepro:false,policy}).ok);
  blocked({...retry,policy,sameFailure:4},'arbitrate');
  blocked({...retry,policy,reworkRounds:3},'reworkLimit');
});
test('review and recheck quotas are independent, a recheck still requires a review and delta',()=>{
  const review={action:'review',kind:'review',reviews:2,rechecks:2};
  const recheck={...review,action:'recheck',delta:'changed key'};
  assert(run(review).ok);
  assert(run(recheck).ok);
  blocked({...recheck,reviews:0},'recheckScope');
  blocked({...recheck,delta:' '},'recheckScope');
  blocked({...review,reviews:0},'reviewLimit');
  blocked({...review,reviews:0,rechecks:0,policy:{maxReviews:0}},'reviewLimit');
  blocked({...recheck,rechecks:0,policy:{maxRechecks:0}},'recheckScope');
  const policy={maxReviews:2,maxRechecks:2};
  blocked({...review,policy},'reviewLimit');
  blocked({...recheck,policy},'recheckScope');
  assert(run({...review,reviews:1,policy}).ok);
  assert(run({...recheck,rechecks:1,policy}).ok);
});
test('work stoppage does not prevent observation or independent review',()=>{
  const history={sameFailure:4,staleRounds:3,policy:{minimalReproAt:2,maxSameFailure:3,maxStaleRounds:2}};
  blocked(history,'arbitrate');
  assert(run({...history,action:'review',kind:'review'}).ok);
  const result=run({...history,action:'monitor',alreadyCovered:true,
    health:{state:'running',lastProgress:new Date().toISOString(),timeoutSeconds:60}});
  assert.equal(result.allowNextAction,false);
  assert.deepEqual(result.reasons,[]);
});
test('stage scaling and selected budget events do not imply other thresholds',()=>{
  blocked({stage:budget(example.stage,50),policy:{stageMultiplier:1}},'stage.requests.exhausted');
  blocked({stage:budget(example.stage,45),policy:{stageMultiplier:.9}},'stage.requests.exhausted');
  assert(run({stage:budget(example.stage,66),policy:{stageMultiplier:1.5}}).ok);
  blocked({step:budget(example.step,10),stage:example.stage,policy:{stageMultiplier:2}},'step.requests.exhausted');
  const partial={policy:{budgetLevels:{closeOnly:.95}}};
  assert.deepEqual(run({...partial,step:budget(example.step,9)}).events,[]);
  const high=run({...partial,stage:budget(example.stage,48)},1);
  assert.deepEqual(high.reasons,['scopeFrozen']);
  assert.deepEqual(high.events,['closeOnly']);
  assert.deepEqual(run({step:budget(example.step,8),risks:'pending',
    policy:{budgetLevels:{reportRisks:.8,record:.6}}}).events,['record','reportRisks']);
  const customLevels={record:0.4,verifyEvidence:0.6,closeOnly:0.85,reportRisks:0.95};
  assert.deepEqual(run({step:budget(example.step,4),policy:{budgetLevels:customLevels}}).events,['record']);
  blocked({step:budget(example.step,6),policy:{budgetLevels:customLevels}},'missingProgressEvidence');
  assert(run({step:budget(example.step,8),proof:'sample',policy:{budgetLevels:customLevels}}).ok);
  const reordered={reportRisks:0.7,closeOnly:0.85};
  blocked({step:budget(example.step,7),policy:{budgetLevels:reordered}},'riskReportRequired');
  assert.deepEqual(run({step:budget(example.step,7),risks:'pending',policy:{budgetLevels:reordered}}).events,['reportRisks']);
  blocked({step:budget(example.step,9),risks:'pending',policy:{budgetLevels:reordered}},'scopeFrozen');
  assert.deepEqual(run({step:budget(example.step,9),risks:'pending',closeOnly:true,policy:{budgetLevels:reordered}}).events,['closeOnly','reportRisks']);
  const tied={record:0.7,verifyEvidence:0.7};
  blocked({step:budget(example.step,7),policy:{budgetLevels:tied}},'missingProgressEvidence');
  assert.deepEqual(run({step:budget(example.step,7),proof:'sample',policy:{budgetLevels:tied}}).events,['record','verifyEvidence']);
});
test('malformed policy and contradictory explicit levels fail with an actionable error',()=>{
  for(const bad of [
    null, [], {unknownKey:1}, {lookup:null}, {lookup:{maxRound:5}}, {lookup:{maxInput:0}}, {lookup:{maxRounds:-1}},
    {maxSameFailure:2,minimalReproAt:3}, {minimalReproAt:0}, {maxStaleRounds:0}, {stageMultiplier:0}, {stageMultiplier:1e308},
    {maxReworkRounds:1.1}, {maxReviews:'1'}, {maxRechecks:-1}, {budgetLevels:[]}, {budgetLevels:{typo:.6}},
    {budgetLevels:{record:0}}, {budgetLevels:{reportRisks:1}}
  ]) assert.match(run({stage:example.stage,policy:bad},2),/policy/);
});
