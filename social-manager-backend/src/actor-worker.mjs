const actors = ['agency','director','auditor'];
const active = new Set(['RUNNING','WAITING_ACTOR','CORRECTIONS']);
const actions = {CONCEPT_COUNCIL:'REVIEW_CONCEPT',CONCEPT_REVISION:'REVISE_CONCEPT',
  PRODUCTION:'PRODUCE_LOCKED_CONCEPT',FINAL_REVIEW:'REVIEW_FINAL_PACKAGE',
  FINAL_CORRECTION:'CORRECT_FINAL_PACKAGE'};
export const runnerIdentity = 'Oneforall Social Manager actor worker v1';

function binding(run, action) {
  return {run_id:run.id,action_id:action.id,actor:action.actor,action_type:action.action_type,
    phase:action.phase,client_slug:run.client_slug,item_id:run.item_id,content_version:run.content_version,
    council_id:run.council_id,package_hash:action.package_hash ?? null,
    content_hash:run.content_hash ?? null,destination_id:run.destination_id ?? null};
}
const nonempty = x => typeof x === 'string' && x.trim().length > 0;
const sha = x => typeof x === 'string' && /^[a-f0-9]{64}$/i.test(x);
function assertReceipt(receipt, target) {
  if (!receipt || !Object.entries(target).every(([key,value]) => receipt.binding?.[key] === value))
    throw new Error('ACTOR_RECEIPT_BINDING_MISMATCH');
  const {verdict,result} = receipt;
  if (!['PASS','CORRECTIONS','BLOCKED'].includes(verdict) || !result || !nonempty(result.receipt_id)
    || !Array.isArray(result.evidence) || !result.evidence.length)
    throw new Error('ACTOR_RECEIPT_EVIDENCE_REQUIRED');
  if (verdict === 'CORRECTIONS' && (!Array.isArray(result.corrections) || !result.corrections.length))
    throw new Error('ACTOR_RECEIPT_CORRECTIONS_REQUIRED');
  if (verdict === 'BLOCKED' && !['code','reason','required_remediation'].every(k => nonempty(result.blocker?.[k])))
    throw new Error('ACTOR_RECEIPT_BLOCKER_REQUIRED');
  if (target.action_type === 'REVIEW_FINAL_PACKAGE' && target.actor === 'auditor' &&
      verdict === 'PASS' && (!Number.isFinite(result.score) || result.score < 90 || result.score > 100))
    throw new Error('ACTOR_AUDIT_SCORE_BELOW_90');
  if (verdict !== 'BLOCKED' && ['REVISE_CONCEPT','PRODUCE_LOCKED_CONCEPT','CORRECT_FINAL_PACKAGE'].includes(target.action_type)) {
    if (verdict !== 'PASS') throw new Error('DIRECTOR_ACTION_REQUIRES_RESULT_OR_BLOCKER');
    if (target.action_type === 'REVISE_CONCEPT' && !result.concept_package)
      throw new Error('DIRECTOR_REVISED_CONCEPT_REQUIRED');
    if (target.action_type !== 'REVISE_CONCEPT' && (!sha(result.content_hash) || !nonempty(result.destination_id)
        || !Array.isArray(result.final_package?.asset_ids) || !result.final_package.asset_ids.length
        || !result.final_package.asset_ids.every(nonempty)
        || (target.destination_id && result.destination_id !== target.destination_id)
        || (target.action_type === 'CORRECT_FINAL_PACKAGE' && (!Number.isInteger(result.content_version)
          || result.content_version <= target.content_version || result.content_hash === target.content_hash))))
      throw new Error('DIRECTOR_PERSISTED_EXACT_PACKAGE_REQUIRED');
  }
  return {verdict, result:{...result, execution_binding:target}};
}

export function actorAdapters(env, request = fetch) {
  const adapters = {};
  for (const actor of actors) {
    const prefix = 'ONEFORALL_ACTOR_' + actor.toUpperCase();
    const raw = env[prefix+'_URL'], token = env[prefix+'_TOKEN'];
    if (!raw && !token) continue;
    if (!raw || !token) throw new Error('ACTOR_ADAPTER_INCOMPLETE_'+actor);
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      throw new Error('ACTOR_ADAPTER_INVALID_URL_'+actor);
    adapters[actor] = async (payload) => {
      const response = await request(url.href,{method:'POST',redirect:'error',signal:AbortSignal.timeout(90000),
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,
          'Idempotency-Key':payload.binding.action_id},body:JSON.stringify(payload)});
      if (!response.ok) throw new Error('ACTOR_ADAPTER_HTTP_'+response.status);
      return response.json();
    };
  }
  return adapters;
}

export async function drainActorRun({runId,load,claim,complete,adapters,stepLimit=12}) {
  for (let count=0;count<stepLimit;count++) {
    const snapshot = await load(runId), {run} = snapshot;
    if (snapshot.item?.content_version !== run.content_version) return {status:'STALE_RUN',count};
    if (!run.council_id || snapshot.item.council_id !== run.council_id) return {status:'STALE_COUNCIL',count};
    if (!active.has(run.status)) return {status:run.status,count};
    const eligible = snapshot.actions.filter(a => a.phase === run.phase && a.action_type === actions[run.phase]
      && a.attempt === run.correction_round+1 && ['PENDING','CLAIMED'].includes(a.status));
    // Never race a claim owned by a different worker or skip past a missing actor.
    const action = eligible.find(a => a.status === 'CLAIMED') ?? eligible[0];
    if (!action) return {status:'NO_ACTION',count};
    if (action.status === 'CLAIMED' && action.claimed_by !== runnerIdentity)
      return {status:'CLAIM_OWNED_ELSEWHERE',actor:action.actor,count};
    if (action.package_hash && snapshot.council?.package_hash !== action.package_hash)
      return {status:'STALE_COUNCIL_PACKAGE',count};
    if (!adapters[action.actor]) return {status:'ACTOR_ADAPTER_MISSING',actor:action.actor,count};
    if (action.status === 'PENDING' && !(await claim(run,action))) return {status:'CLAIM_CHANGED',count};
    const target = binding(run,action);
    const receipt = assertReceipt(await adapters[action.actor]({
      binding:target,payload:action.payload,mode:'production_only_no_schedule_no_publish',
      client_profile_revision:snapshot.council?.client_profile_revision ?? null
    }),target);
    // A human/manual tool could advance the queue while the actor is working.
    const current = await load(runId);
    const same = current.actions.find(a => a.id === action.id);
    if (!same || same.status !== 'CLAIMED' || same.claimed_by !== runnerIdentity ||
      !active.has(current.run.status) || current.run.phase !== same.phase ||
      current.item?.content_version !== current.run.content_version ||
      current.item.council_id !== current.run.council_id ||
      (same.package_hash && current.council?.package_hash !== same.package_hash) ||
      !Object.entries(target).every(([key,value]) => binding(current.run,same)[key] === value))
      return {status:'STALE_ACTOR_RESULT',count};
    await complete(same,receipt);
  }
  return {status:'STEP_LIMIT',count:stepLimit};
}
