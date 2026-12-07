import test from 'node:test';
import assert from 'node:assert/strict';
import { actorAdapters, drainActorRun, runnerIdentity } from '../src/actor-worker.mjs';

const hash = 'a'.repeat(64);
function fixture() {
  const run={id:'run',client_slug:'fixture',item_id:'TEST-1',content_version:1,
    council_id:'council',status:'WAITING_ACTOR',phase:'CONCEPT_COUNCIL',correction_round:0};
  const council={package_hash:hash};
  const item={content_version:1,council_id:'council'}, actions=[], history=[], calls=[];
  const add=(actor, action_type, phase, attempt=1)=>actions.push({
    id:'action-'+(actions.length+1),actor,action_type,phase,status:'PENDING',attempt,
    package_hash:phase==='CONCEPT_COUNCIL'?hash:null,payload:{fixture:true}
  });
  for(const actor of ['agency','director','auditor']) add(actor,'REVIEW_CONCEPT','CONCEPT_COUNCIL');
  const route=actor=>async p=>{
    assert.equal(p.binding.actor,actor);
    assert.match(p.mode,/no_schedule_no_publish/);
    calls.push(p.binding.action_id);
    const receipt={binding:p.binding,verdict:'PASS',result:{receipt_id:'fixture-'+p.binding.action_id,evidence:[{fixture:true}],score:94}};
    if (p.binding.action_type==='PRODUCE_LOCKED_CONCEPT') Object.assign(receipt.result,{content_hash:hash,destination_id:'fixture-account',
      final_package:{asset_ids:['asset-1']}});
    return receipt;
  };
  const args={runId:run.id,load:async()=>structuredClone({run,item,council,actions}),adapters:Object.fromEntries(
      ['agency','director','auditor'].map(actor=>[actor,route(actor)])),
    claim:async(_r,a)=>{Object.assign(actions.find(x=>x.id===a.id),{status:'CLAIMED',claimed_by:runnerIdentity});return true},
    complete:async(a,r)=>{
      const row=actions.find(x=>x.id===a.id);row.status='COMPLETED'; history.push([row.id,r.verdict]);
      if (r.verdict==='CORRECTIONS') {
        for(const x of actions) if(x.status==='PENDING') x.status='CANCELLED';
        run.phase='CONCEPT_REVISION';run.status='CORRECTIONS';add('director','REVISE_CONCEPT','CONCEPT_REVISION');return;
      }
      if (a.action_type==='REVISE_CONCEPT') {
        run.phase='CONCEPT_COUNCIL';run.status='WAITING_ACTOR';run.correction_round++;
        for(const actor of ['agency','director','auditor']) add(actor,'REVIEW_CONCEPT','CONCEPT_COUNCIL',2);
        return;
      }
      if (actions.some(x=>x.phase===run.phase&&x.status==='PENDING')) return;
      if(run.phase==='CONCEPT_COUNCIL'){run.phase='PRODUCTION';add('director','PRODUCE_LOCKED_CONCEPT',run.phase,run.correction_round+1);}
      else if(run.phase==='PRODUCTION'){
        Object.assign(run,{phase:'FINAL_REVIEW',content_hash:hash,destination_id:'fixture-account'});
        for(const actor of ['agency','director','auditor']) add(actor,'REVIEW_FINAL_PACKAGE',run.phase,run.correction_round+1);
      } else run.status='USER_APPROVAL_REQUIRED';
    }};
  return {run,item,council,actions,history,args,calls};
}

test('dispatches all seven actor steps, stops for owner and resumes without duplicates',async()=>{
  const f=fixture();
  assert.deepEqual(await drainActorRun(f.args),{status:'USER_APPROVAL_REQUIRED',count:7});
  assert.deepEqual(await drainActorRun(f.args),{status:'USER_APPROVAL_REQUIRED',count:0});
  assert.equal(new Set(f.calls).size,7);
});
test('corrections invoke Director and then run a new council',async()=>{
  const f=fixture(), agency=f.args.adapters.agency, director=f.args.adapters.director;
  f.args.adapters.agency=async p=>{const r=await agency(p);if(p.binding.action_id==='action-1'){r.verdict='CORRECTIONS';r.result.corrections=['change'];}return r};
  f.args.adapters.director=async p=>{const r=await director(p);if(p.binding.action_type==='REVISE_CONCEPT')r.result.concept_package={updated:true};return r};
  assert.equal((await drainActorRun(f.args)).status,'USER_APPROVAL_REQUIRED');
  assert.equal(f.run.correction_round,1);assert.equal(new Set(f.calls).size,f.calls.length);
});
test('missing actor adapter leaves its action pending',async()=>{
  const f=fixture(); delete f.args.adapters.agency;
  assert.equal((await drainActorRun(f.args)).status,'ACTOR_ADAPTER_MISSING');assert.equal(f.actions[0].status,'PENDING');
});
test('a lost response resumes the same idempotency key without advancing',async()=>{
  const f=fixture(), agency=f.args.adapters.agency;
  f.args.adapters.agency=async p=>{f.calls.push(p.binding.action_id);throw new Error('timeout')};
  await assert.rejects(drainActorRun(f.args),/timeout/);assert.deepEqual(f.history,[]);
  f.args.adapters.agency=agency;
  assert.equal((await drainActorRun(f.args)).status,'USER_APPROVAL_REQUIRED');
  assert.equal(f.calls[0],f.calls[1]);assert.equal(f.history.length,7);
});
test('refuses an actor answer with a different item version',async()=>{
  const f=fixture(), agency=f.args.adapters.agency;
  f.args.adapters.agency=async p=>{const r=await agency(p);r.binding={...p.binding,content_version:2};return r};
  await assert.rejects(drainActorRun(f.args),/BINDING_MISMATCH/);assert.deepEqual(f.history,[]);
});
test('auditor score under 90 cannot reach the owner gate',async()=>{
  const f=fixture(), auditor=f.args.adapters.auditor;
  f.args.adapters.auditor=async p=>{const r=await auditor(p);r.result.score=89;return r};
  await assert.rejects(drainActorRun(f.args),/SCORE_BELOW_90/);assert.equal(f.history.length,6);
});
test('does not claim a superseded run',async()=>{
  const f=fixture();f.item.content_version=2;
  assert.equal((await drainActorRun(f.args)).status,'STALE_RUN');assert.equal(f.calls.length,0);
});
test('sends a stable idempotency header and fails closed on insecure adapter URL',async()=>{
  assert.throws(()=>actorAdapters({ONEFORALL_ACTOR_AGENCY_URL:'http://localhost',ONEFORALL_ACTOR_AGENCY_TOKEN:'fixture'}),/INVALID_URL/);
  const a=actorAdapters({ONEFORALL_ACTOR_AGENCY_URL:'https://agency.invalid/pilot',ONEFORALL_ACTOR_AGENCY_TOKEN:'fixture'},
    async(url,req)=>{assert.equal(url,'https://agency.invalid/pilot');assert.equal(req.headers['Idempotency-Key'],'action-1');
      assert.equal(req.redirect,'error');return {ok:true,json:async()=>({fixture:true})}});
  assert.deepEqual(await a.agency({binding:{action_id:'action-1'}}),{fixture:true});
});

test('a superseded council at the same content version never invokes an actor',async()=>{
  const f=fixture(); f.item.council_id='new-council';
  assert.equal((await drainActorRun(f.args)).status,'STALE_COUNCIL');
  assert.equal(f.calls.length,0);assert.equal(f.actions[0].status,'PENDING');
});
test('a council changed during actor execution cannot store the old receipt',async()=>{
  const f=fixture(), agency=f.args.adapters.agency;
  f.args.adapters.agency=async p=>{const r=await agency(p);f.item.council_id='new-council';return r};
  assert.equal((await drainActorRun(f.args)).status,'STALE_ACTOR_RESULT');
  assert.equal(f.history.length,0);assert.equal(f.calls.length,1);
});

test('does not execute an outdated package even if its council ID is unchanged',async()=>{
  const f=fixture();f.council.package_hash='b'.repeat(64);
  assert.equal((await drainActorRun(f.args)).status,'STALE_COUNCIL_PACKAGE');
  assert.equal(f.calls.length,0);
});
test('does not save a receipt if the package changes during execution',async()=>{
  const f=fixture(),agency=f.args.adapters.agency;
  f.args.adapters.agency=async p=>{const r=await agency(p);f.council.package_hash='b'.repeat(64);return r};
  assert.equal((await drainActorRun(f.args)).status,'STALE_ACTOR_RESULT');
  assert.equal(f.history.length,0);
});
