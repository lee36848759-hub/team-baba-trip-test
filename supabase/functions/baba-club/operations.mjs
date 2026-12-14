import {createHash} from 'node:crypto';
import {plan} from './plan.mjs';
import {runClub} from './club.js';

export function transient(code=''){
  return /^(?:57P0[123]|08[0-9A-Z]{3}|40001|40P01|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|CONNECTION_\w+|CONNECT_TIMEOUT)$/.test(code);
}
export async function retry(work){
  for(let i=0;;i++){
    try{return await work();}
    catch(e){
      if(i>=2||!transient(e.code))throw e;
      await new Promise(resolve=>setTimeout(resolve,180*(i+1)+Math.random()*130));
    }
  }
}

// The business rules modify rows in place, append audits and can revoke
// sessions. A scoped snapshot never contains unrelated payments or audit logs.
export async function applyRules(tables,actor,action,args,checked){
  const original=structuredClone(tables);
  const result=await runClub(tables,actor,action,args,{checked,locked:true})??null;
  const delta={};
  for(const bucket of ['Members','Trips','Registrations','Transfers']){
    const rows=tables[bucket], old=original[bucket];
    if(rows.length<old.length)throw Error('기록을 다시 확인해 주세요.');
    const changed=rows.filter((row,i)=>{
      if(i>=old.length)return true;
      if(old[i].id!==row.id)throw Error('기록 순서를 다시 확인해 주세요.');
      return JSON.stringify(row)!==JSON.stringify(old[i]);
    });
    if(changed.length)delta[bucket]=changed;
  }
  if(tables.Audit.length>original.Audit.length)delta.Audit=tables.Audit.slice(original.Audit.length);
  if(tables.Sessions.length!==original.Sessions.length){
    const remaining=new Set(tables.Sessions.map(s=>s.tokenHash));
    delta.deletedSessions=original.Sessions.map(s=>s.tokenHash).filter(id=>!remaining.has(id));
  }
  return {result,delta};
}

async function snapshot(sql,mode,actor,trip=null){
  const [row]=await sql`select baba_migration.club_snapshot(${mode},${actor},${trip}) as doc`;
  return row.doc;
}

async function save(tx,tables,actor,mode,trip,action,args,checked){
  const {delta,result}=await applyRules(tables,actor,action,args,checked);
  if(Object.keys(delta).length)
    await tx`select baba_migration.save_club_delta(${mode},${trip},${tx.json(delta)})`;
  return result;
}

async function readClub(sql,actor,spec,action,args){
  let tables=await snapshot(sql,spec.mode,actor);
  if(action==='data'||action==='babaQuickStart'){
    const member=tables.Members.find(m=>String(m.kakaoId)===actor);
    if(!member||['deleted','inactive'].includes(member.status)){
      // Simultaneous first logins may both miss; recheck under the membership
      // gate and create a single pending member and a single audit entry.
      await sql.begin(async tx=>{
        await tx`select baba_migration.start_club_write(${actor},null,null,true)`;
        await save(tx,await snapshot(tx,'members',actor),actor,'members',null,'babaQuickStart',[]);
      });
      tables=await snapshot(sql,spec.mode,actor);
      if(!tables.Members.some(m=>String(m.kakaoId)===actor&&['active','pending'].includes(m.status)))
        throw Error('회원 상태를 확인해 주세요.');
    }
  }
  return await runClub(tables,actor,action,args);
}

async function launch(sql,actor){
  const ticket='club1_'+(crypto.randomUUID()+crypto.randomUUID()).replaceAll('-','');
  const [issued]=await retry(()=>sql`
    with expired as (
      delete from baba_migration.game_launch_tickets where expires_at<=now()
    )
    insert into baba_migration.game_launch_tickets(ticket_hash,member_id,expires_at)
    select sha256(convert_to(${ticket},'UTF8')),id,now()+interval '5 minutes'
    from baba_migration.club_rows where bucket='Members' and payload->>'kakaoId'=${actor}
      and payload->>'status'='active'
    on conflict(ticket_hash) do update set member_id=excluded.member_id returning member_id`);
  if(!issued)throw Error('운영진 가입 승인 후 이용할 수 있습니다.');
  return {url:'https://lee36848759-hub.github.io/baba-fishing-game/#launch='+ticket};
}

export async function dispatch(sql,actor,action,args,requestId){
  const spec=plan(action,args);
  if(spec.kind==='ticket')return await launch(sql,actor);
  if(spec.kind==='read')return await retry(()=>readClub(sql,actor,spec,action,args));
  // Legacy clients without IDs still have one stable key across internal retries.
  const key=requestId??crypto.randomUUID();
  if(typeof key!=='string'||!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(key))throw Error('요청 번호를 확인해 주세요.');
  const sig=createHash('sha256').update(JSON.stringify([action,args])).digest('hex');
  if(action==='register'){
    const count=Number(args[1]);
    const seats=Number.isInteger(count)&&count>0&&count<=2147483647?count:null;
    const [row]=await retry(()=>sql`select baba_migration.register_once(${actor},${spec.id},${seats},${key},${sig}) as response`);
    return row.response;
  }
  const checked=new Map();
  const port=action==='createTrip'?args[0]?.port:action==='changeTrip'?args[1]?.port:null;
  if(port?.source==='kakao'||port?.source==='address'){
    // Discard the preview and recheck permissions, capacity and all state under
    // the lock. The only value reused is a validated Kakao place.
    const preview=await retry(()=>snapshot(sql,spec.mode,actor,spec.id));
    await runClub(preview,actor,action,args,{checked});
  }
  return await retry(()=>sql.begin(async tx=>{
    const [receipt]=await tx`select baba_migration.start_club_write(${actor},${key},${sig},${spec.kind==='global'}) as previous`;
    if(receipt.previous)return receipt.previous.value;
    let trip=null;
    if(spec.kind==='trip'){
      const [locked]=await tx`select id from baba_migration.club_rows
        where bucket='Trips' and id=(select trip_id from baba_migration.club_rows
          where bucket=${spec.bucket} and id=${spec.id}) for update`;
      if(!locked)throw Error('신청 또는 일정을 다시 확인해 주세요.');
      trip=locked.id;
    }
    const tables=await snapshot(tx,spec.mode,actor,trip);
    const result=await save(tx,tables,actor,spec.kind==='create'?'create':spec.mode,trip,action,args,checked);
    await tx`update baba_migration.club_requests set result=coalesce(${tx.json(result)}::jsonb,'null'::jsonb)
      where actor=${actor} and request_id=${key}`;
    return result;
  }));
}
