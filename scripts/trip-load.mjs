// Node 24+  —  node scripts/trip-load.mjs
// Local HTTP, synthetic identities and in-memory transactions only. No live
// credentials, external calls, database writes, push or timing assumptions.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { runClub } from '../supabase/functions/baba-club/club.js';

const N = 50;
const applicants = Array.from({length:N}, (_,i)=>i+1);
const mkTrip = (id,capacity)=>({
  id, date:'2099-12-01', endDate:'2099-12-01', capacity, status:'open',
  title:'Test '+id, creatorId:'m299', creatorNickname:'U299', boat:'Fixture',
});
const fixture = trips => ({
  Members:Array.from({length:300},(_,i)=>({
    id:'m'+i, kakaoId:String(900000+i), nickname:'U'+i,
    role:i===0?'admin':'member', status:i===298?'pending':i===297?'inactive':'active',
  })),
  Trips:trips, Registrations:[], Transfers:[], Payments:[], Sessions:[], Audit:[],
});
const occupied=reg=>['pending','confirmed','cancel_requested'].includes(reg.status);
const seats=rows=>rows.reduce((sum,row)=>sum+Number(row.seats),0);
const storeCount=(tables,tripId,status)=>tables.Registrations.filter(r=>r.tripId===tripId && r.status===status);
const verify=(tables)=>{
  const ids=new Set(tables.Registrations.map(r=>r.id));
  assert.equal(ids.size,tables.Registrations.length);
  for (const reg of tables.Registrations) {
    assert.equal(reg.seats>0,true);
    assert.ok(tables.Members.some(m=>m.id===reg.memberId && m.nickname===reg.displayName));
    assert.ok(tables.Trips.some(t=>t.id===reg.tripId));
  }
  for (const t of tables.Trips) {
    const held=seats(tables.Registrations.filter(r=>r.tripId===t.id && occupied(r)));
    assert.ok(held<=t.capacity,'capacity exceeded on '+t.id);
  }
  const inserted=tables.Audit.filter(a=>a.action==='REGISTER').map(a=>a.entityId);
  assert.equal(new Set(inserted).size,inserted.length);
  assert.ok(inserted.every(id=>ids.has(id)));
};

// A waitable mutex allows deterministic overlap without timing sleeps.
function mutexes() {
  const queues=new Map();
  return async function locked(key,task) {
    const next=Promise.withResolvers();
    const previous=queues.get(key);
    queues.set(key,next.promise);
    try {
      await previous;
      return await task();
    } finally {
      if(queues.get(key)===next.promise) queues.delete(key);
      next.resolve();
    }
  };
}

// Global member changes conflict with every trip write. Independent trip
// writers may overlap one another, and ordinary reads need no lock.
function membershipGate(){
  let exclusive=Promise.resolve();
  const writing=new Set();
  return async function transaction(global,task){
    const prior=exclusive;
    const gate=Promise.withResolvers();
    if(global){
      exclusive=gate.promise;
      const existing=[...writing];
      await Promise.all([prior,...existing]);
    }else{
      writing.add(gate.promise);
      await prior;
    }
    try {return await task();}
    finally {writing.delete(gate.promise);gate.resolve();}
  };
}

// HTTP harness. The server must receive the entire burst before any handler
// can proceed. This prevents a sequential test from looking concurrent.
async function harness(execute) {
  const metrics={peakConcurrentRequests:0, requests:0};
  let active=0;
  const gates=new Map(), host='127.0.0.1';
  const server=createServer(async(req,res)=>{
    const reply=(status,body)=>{
      res.writeHead(status,{'content-type':'application/json'});
      res.end(JSON.stringify(body));
    };
    active++;
    metrics.peakConcurrentRequests=Math.max(active,metrics.peakConcurrentRequests);
    metrics.requests++;
    try {
      const buffers=[];
      for await(const part of req) buffers.push(part);
      const {user,action,args,gate}=JSON.parse(Buffer.concat(buffers));
      if(gate) {
        const batch=gates.get(gate);
        if(--batch.left===0) batch.signal.resolve();
        await batch.signal.promise;
      }
      const value=await execute(user,action,args);
      reply(200,{value});
    } catch(e) {
      reply(400,{error:e.message});
    } finally {active--;}
  });
  server.listen(0,host);
  await once(server,'listening');
  const url='http://'+host+':'+server.address().port+'/';
  async function submit([user,action,...args],gate) {
    const response=await fetch(url,{method:'POST',body:JSON.stringify({user,action,args,gate}),
      signal:AbortSignal.timeout(15000),redirect:'error'});
    const body=await response.json();
    return {code:response.status,...body};
  }
  async function batch(requests) {
    const id=crypto.randomUUID(), signal=Promise.withResolvers();
    const guard=setTimeout(()=>signal.reject(Error('concurrency barrier timeout')),12000);
    gates.set(id,{left:requests.length,signal});
    try {
      return await Promise.all(requests.map(request=>submit(request,id)));
    } finally {
      clearTimeout(guard);gates.delete(id);
    }
  }
  return {metrics,batch,one:(...args)=>submit(args),close:()=>{server.close();server.closeAllConnections();}};
}
const expectOk=r=>{assert.equal(r.code,200,r.error);return r.value;};
const denied=(r,pattern)=>{assert.equal(r.code,400);assert.match(r.error,pattern);};
const winners=(rows,pattern)=>{
  assert.equal(rows.filter(r=>r.code===200).length,1);
  for (const r of rows) if(r.code!==200) denied(r,pattern);
};

async function exercise(makeAdapter) {
  const db=fixture([mkTrip('A',20),mkTrip('D',6),mkTrip('split',4),
    ...Array.from({length:10},(_,i)=>mkTrip('T'+i,3))]);
  const adapter=makeAdapter(db);
  const api=await harness(adapter.execute);
  try {
    const first=await api.batch([
      ...applicants.map(i=>[i,'register','A',1]),
      ...applicants.map(i=>[i+50,'data',true]),
    ]);
    const replies=first.slice(0,N).map(expectOk);
    assert.equal(replies.filter(r=>r.status==='pending').length,20);
    assert.equal(replies.filter(r=>r.status==='waitlist').length,30);
    for (const [i,r] of first.slice(N).entries()) {
      const snapshot=expectOk(r);
      assert.equal(snapshot.profile.id,'m'+(i+51));
      const trip=snapshot.trips.find(t=>t.id==='A');
      const regs=snapshot.regs.filter(reg=>reg.tripId==='A');
      assert.equal(trip.filled,seats(regs.filter(occupied)));
      assert.equal(trip.waiting,regs.filter(x=>x.status==='waitlist').length);
      assert.ok(trip.filled<=20);
      if(trip.waiting) assert.equal(trip.filled,20);
    }
    assert.equal(api.metrics.peakConcurrentRequests,2*N);
    verify(db);
    const pending=storeCount(db,'A','pending'), waiting=storeCount(db,'A','waitlist');
    assert.equal(pending.length,20);assert.equal(waiting.length,30);
    assert.equal(new Set([...pending,...waiting].map(x=>x.memberId)).size,N);
    // The authoritative order is commit order under the per-trip lock.
    const snapshot=expectOk(await api.one(101,'data',true));
    const queue=snapshot.regs.filter(x=>x.tripId==='A'&&x.status==='waitlist').sort((a,b)=>a.queueOrder-b.queueOrder);
    assert.deepEqual(queue.map(r=>r.id),waiting.map(r=>r.id));
    assert.equal(expectOk(await api.one(298,'data',true)).regs.length,0);
    denied(await api.one(298,'register','A',1),/승인/);
    denied(await api.one(102,'approve',pending[0].id),/권한/);
    // Approve all twenty as the ordinary trip creator.
    (await api.batch(pending.map(r=>[299,'approve',r.id]))).forEach(expectOk);
    assert.equal(storeCount(db,'A','confirmed').length,20);
    const userFor=row=>Number(row.memberId.slice(1));
    const src=pending[0];
    denied(await api.one(userFor(src),'requestTransfer',src.id,waiting[1].memberId,'',1),/1순위/);
    const tx=expectOk(await api.one(userFor(src),'requestTransfer',src.id,waiting[0].memberId,'',1));
    winners(await api.batch([[0,'decideTransfer',tx,true],[0,'decideTransfer',tx,true]]),/대기 중인 양도 요청/);
    assert.equal(storeCount(db,'A','confirmed').length,20);
    assert.equal(storeCount(db,'A','waitlist')[0].id,waiting[1].id);
    const cancel=pending[1];
    expectOk(await api.one(userFor(cancel),'requestMyCancellation',cancel.id));
    denied(await api.one(299,'promoteWaitlist',waiting[1].id),/빈자리/);
    winners(await api.batch([[0,'decideCancellation',cancel.id,true],[299,'decideCancellation',cancel.id,true]]),/취소 요청/);
    denied(await api.one(299,'promoteWaitlist',waiting[2].id),/앞선/);
    winners(await api.batch([[0,'promoteWaitlist',waiting[1].id],[299,'promoteWaitlist',waiting[1].id]]),/대기 상태/);
    assert.equal(storeCount(db,'A','confirmed').length,20);
    assert.deepEqual(storeCount(db,'A','waitlist').map(x=>x.id),waiting.slice(2).map(x=>x.id));
    verify(db);

    const parallel=await api.batch(applicants.map(i=>[i,'register','T'+((i-1)%10),1]));
    parallel.forEach(expectOk);
    for(let t=0;t<10;t++){
      const p=storeCount(db,'T'+t,'pending'),w=storeCount(db,'T'+t,'waitlist');
      assert.equal(p.length,3);assert.equal(w.length,2);
      assert.ok([...p,...w].every(r=>(userFor(r)-1)%10===t));
    }
    verify(db);
    winners(await api.batch(applicants.map(()=>[150,'register','D',1])),/승인 대기/);
    assert.equal(db.Registrations.filter(r=>r.tripId==='D').length,1);
    // Multi-seat request crosses the capacity boundary and preserves FIFO
    // when a vacancy is smaller than the first waitlisted party.
    expectOk(await api.one(210,'register','split',2));
    expectOk(await api.one(211,'register','split',1));
    const split=expectOk(await api.one(212,'register','split',3));
    assert.equal(split.pendingSeats,1);assert.equal(split.waitlistSeats,2);
    expectOk(await api.one(213,'register','split',1));
    const [front,back]=storeCount(db,'split','waitlist');
    const toCancel=storeCount(db,'split','pending').find(r=>r.memberId==='m211');
    expectOk(await api.one(211,'cancel',toCancel.id));
    expectOk(await api.one(299,'promoteWaitlist',front.id));
    const remaining=storeCount(db,'split','waitlist');
    assert.deepEqual(remaining.map(r=>[r.id,r.seats]),[[front.id,1],[back.id,1]]);
    assert.equal(seats(db.Registrations.filter(r=>r.tripId==='split'&&occupied(r))),4);
    verify(db);
    assert.equal(db.Audit.filter(r=>r.action==='REGISTER').length,106);
    // First login is the exceptional read that can create/reactivate a member.
    const signups=await api.batch(applicants.map(i=>[i%2?300:297,'babaQuickStart']));
    for(const r of signups) assert.equal(expectOk(r).profile.status,'pending');
    assert.equal(db.Members.filter(x=>x.kakaoId==='900300').length,1);
    assert.equal(db.Audit.filter(r=>r.action==='KAKAO_SIGNUP').length,1);
    assert.equal(db.Audit.filter(r=>r.action==='KAKAO_REAPPLY').length,1);
    denied(await api.one(300,'register','D',1),/승인/);
    // Whichever operation wins the race, a deactivated member cannot be booked.
    const race=await api.batch([[0,'manageMemberStatus','m151','deactivate'],[151,'register','D',1]]);
    winners(race,/진행 중인 출조|회원 상태/);
    const active=db.Members.find(x=>x.id==='m151').status==='active';
    assert.equal(db.Registrations.some(r=>r.memberId==='m151'&&occupied(r)),active);
    verify(db);
    return {...api.metrics,...adapter.metrics, cases:{
      sameTrip:{applicants:N,pending:20,waitlist:30,parallelReaders:N},
      distinctTrips:{applicants:N,trips:10,pending:30,waitlist:20},
      simultaneousDuplicates:{requests:N,accepted:1},
      duplicateDecisions:['transfer','cancellation','promotion'],
      splitSeatPriority:true, preservedQueue:true, approvals:20,
      concurrentFirstLogins:{requests:50,newMembers:1,reapplied:1}, memberRegistrationRace:true,
    }};
  } finally {api.close();}
}

// Use the same action classifier and business functions as the Edge handler.
// The only simulated pieces are member authentication and PostgreSQL storage.
function adapt(db,plan,{baseline=false}={}) {
  const metrics={peakParallelWrites:0,lockFreeReads:0,readsDuringWrite:0};
  const busy=new Set(),locked=mutexes(),membership=membershipGate();
  function resolve({bucket,id}) {
    if(bucket==='Trips') return db.Trips.find(t=>t.id===id)?.id;
    const registrationId=bucket==='Transfers'?db.Transfers.find(t=>t.id===id)?.registrationId:id;
    if(bucket==='Registrations'||bucket==='Transfers') {
      return db.Registrations.find(r=>r.id===registrationId)?.tripId;
    }
    throw Error('unknown write scope');
  }
  function slice(trip) {
    const regs=db.Registrations.filter(r=>r.tripId===trip);
    const ids=new Set(regs.map(r=>r.id));
    return structuredClone({
      Members:db.Members,Trips:db.Trips.filter(t=>t.id===trip),Registrations:regs,
      Transfers:db.Transfers.filter(t=>ids.has(t.registrationId)),Audit:[],Sessions:[],Payments:[],
    });
  }
  function merge(tables){
    for(const bucket of ['Trips','Registrations','Transfers']){
      for(const row of tables[bucket]){
        const old=db[bucket].findIndex(r=>r.id===row.id);
        if(old<0) db[bucket].push(row);
        else db[bucket][old]=row;
      }
    }
    db.Audit.push(...tables.Audit);
  }
  async function execute(user,action,args){
    const key=String(900000+user);
    const task=plan(action,args);
    const userState=db.Members.find(x=>x.kakaoId===key);
    const signup=['babaQuickStart','data'].includes(action)&&!['active','pending'].includes(userState?.status);
    if(!baseline&&task.kind==='read'&&!signup){
      // Let concurrent writes enter their critical sections before the reads.
      await yieldLoop();
      metrics.lockFreeReads++;
      if(busy.size) metrics.readsDuringWrite++;
      const snapshot=structuredClone(db);
      const before=structuredClone(snapshot);
      const result=await runClub(snapshot,key,action,args);
      assert.deepEqual(snapshot,before,'fixture reads must not mutate permitted members');
      return result;
    }
    const global=baseline||signup||task.kind==='global';
    if(!global) assert.equal(task.kind,'trip');
    const trip=global?'global':resolve(task);
    assert.ok(trip,'a trip must be identified before taking its lock');
    return membership(global,()=>locked(trip,async()=>{
      assert.ok(!busy.has(trip));
      busy.add(trip);
      metrics.peakParallelWrites=Math.max(metrics.peakParallelWrites,busy.size);
      try {
        const snapshot=global?structuredClone(db):slice(trip);
        const result=await runClub(snapshot,key,action,args);
        // Keep the lock over one event-loop turn so unrelated requests can
        // run without random sleeps or reliance on hardware speed.
        await yieldLoop();
        if(global) Object.assign(db,snapshot);
        else merge(snapshot);
        return result;
      } finally {busy.delete(trip);}
    }));
  }
  return {execute,metrics};
}

async function main(){
  const {plan}=await import('../supabase/functions/baba-club/plan.mjs');
  // Keep stdout JSON-only, including when runClub emits its diagnostic logs.
  const logger=console.log;
  let before,after;
  try {
    console.log=()=>{};
    before=await exercise(db=>adapt(db,plan,{baseline:true}));
    after=await exercise(db=>adapt(db,plan));
  } finally {console.log=logger;}
  assert.deepEqual(after.cases,before.cases);
  assert.equal(before.peakParallelWrites,1);
  assert.equal(after.peakParallelWrites,10);
  assert.ok(after.lockFreeReads>=52);
  assert.equal(after.readsDuringWrite,N);
  console.log(JSON.stringify({
    scope:'Loopback HTTP, real action planner and runClub, synthetic identities and simulated transactions. Not a production latency measurement.',
    initialMembers:300,baselinePeakLockedScopes:before.peakParallelWrites,...after,
  },null,2));
}
await main();
