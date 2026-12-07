import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const db=await PGlite.create();
for (const f of (await readdir('migrations')).sort()){
  const sql=await readFile('migrations/'+f,'utf8');
  await db.exec(sql.replace(/CREATE EXTENSION IF NOT EXISTS "?pgcrypto"?;/gi,''));
}
const port=Number(process.env.FIXTURE_DB_PORT ?? 15439);
const socket=new PGLiteSocketServer({db,port,host:'127.0.0.1',maxConnections:8});
await socket.start();
process.env.DATABASE_URL='postgresql://postgres:unused@127.0.0.1:'+port+'/postgres';
process.env.SUPPLY_SCHEDULER_ENABLED='false';

const calls=[];
const server=createServer({key:await readFile('fixture.key'),cert:await readFile('fixture.crt')},async(req,res)=>{
  const chunks=[];for await(const c of req) chunks.push(c);
  const p=JSON.parse(Buffer.concat(chunks)),b=p.binding;
  assert.equal(req.headers.authorization,'Bearer fixture-'+b.actor);
  assert.equal(req.headers['idempotency-key'],b.action_id);
  assert.equal(p.mode,'production_only_no_schedule_no_publish');
  calls.push(b);
  const result={receipt_id:'fixture-'+b.action_id,evidence:[{fixture:true}],score:96,client_profile_revision:1};
  if(b.action_type==='PRODUCE_LOCKED_CONCEPT') Object.assign(result,{content_hash:'f'.repeat(64),destination_id:'fixture-instagram',final_package:{asset_ids:['fixture-local-asset']}});
  if(b.action_type==='REVISE_CONCEPT') result.concept_package={hook:'corrected'};
  const corrections=b.actor==='auditor'&&b.action_type==='REVIEW_CONCEPT'&&p.payload.concept_package.hook==='original';
  if(corrections) result.corrections=['use a concrete hook'];
  res.setHeader('content-type','application/json');res.end(JSON.stringify({binding:b,verdict:corrections?'CORRECTIONS':'PASS',result}));
});
server.listen(0,'127.0.0.1');await once(server,'listening');
for(const actor of ['AGENCY','DIRECTOR','AUDITOR']){
  process.env['ONEFORALL_ACTOR_'+actor+'_URL']='https://127.0.0.1:'+server.address().port+'/'+actor.toLowerCase();
  process.env['ONEFORALL_ACTOR_'+actor+'_TOKEN']='fixture-'+actor.toLowerCase();
}
const m=await import('./src/isolated-server.js');
try {
  const profile=(await m.upsertClientProfile({client_slug:'fixture',client_name:'Isolated fixture',updated_by:'fixture'})).profile;
  const item=await m.createContent({client_slug:'fixture',item_id:'FIXTURE-001',format:'carousel',title:'Synthetic staging piece'});
  await m.openCreativeCouncil({client_slug:'fixture',content_id:item.id,item_id:item.item_id,content_version:1,client_profile_revision:profile.revision,concept_package:{hook:'original'}});
  const first=await m.startAutomaticOrchestration({client_slug:'fixture',item_id:item.item_id,content_version:1});
  process.env.ONEFORALL_ACTOR_PILOT_RUN_IDS=first.run.id;
  m.startActorWorker();
  let snap;
  for(let i=0;i<80;i++){
    snap=await m.getAutomaticRunSnapshot(first.run.id);
    if(['USER_APPROVAL_REQUIRED','BLOCKED'].includes(snap.run.status)) break;
    await wait(150);
  }
  console.log(JSON.stringify({status:snap.run.status,round:snap.run.correction_round,actions:snap.actions.map(a=>[a.actor,a.action_type,a.status]),scheduled:snap.item.scheduled_at,published:snap.item.published_at,adapterCalls:calls.length}));
  assert.equal(snap.run.status,'USER_APPROVAL_REQUIRED');
  assert.equal(snap.run.correction_round,1);
  assert.equal(calls.length,11);
  assert.equal(new Set(calls.map(a=>a.action_id)).size,11);
  assert.ok(!snap.item.published_at&&!snap.item.scheduled_at);
} finally {
  await m.pool.end(); server.close(); await socket.stop(); await db.close();
}
