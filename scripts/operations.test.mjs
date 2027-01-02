import test from 'node:test';
import assert from 'node:assert/strict';
import {dispatch,applyRules} from '../supabase/functions/baba-club/operations.mjs';
import {runClub} from '../supabase/functions/baba-club/club.js';
import {plan} from '../supabase/functions/baba-club/plan.mjs';

const seed=()=>({
  Members:[{id:'m',kakaoId:'11',nickname:'테스트',status:'active',role:'admin'},
    {id:'n',kakaoId:'12',nickname:'일반회원',status:'active',role:'member'}],
  Trips:[],Registrations:[],Payments:[],Sessions:[],Transfers:[],Audit:[]
});
const draft={date:'2099-05-01',capacity:4,title:'테스트',fee:0,port:{source:'manual',name:'항구'}};

test('read-only snapshot does not begin a transaction or take a row lock',async()=>{
  const source=seed(), calls=[];
  const sql=async (stmt,...args)=>{
    calls.push([stmt.join('?'),args]);
    return [{doc:structuredClone(source)}];
  };
  const read=await dispatch(sql,'11','data',[]);
  assert.equal(read.profile.role,'admin');
  assert.deepEqual(read.rankingTop,[]);
  assert.equal(calls.length,1);
  assert.ok(calls[0][0].includes('club_snapshot'));
  assert.deepEqual(calls[0][1],['data','11',null]);
});

test('new and returning applicants emit a member and one audit without touching other lists',async()=>{
  for(const first of [true,false]){
    const s=seed();
    if(!first)s.Members[1].status='inactive';
    const {delta}=await applyRules(s,first?'13':'12','babaQuickStart',[]);
    assert.deepEqual(Object.keys(delta),['Members','Audit']);
    assert.equal(delta.Members.length,1);
    assert.equal(delta.Members[0].status,'pending');
    assert.equal(delta.Audit.length,1);
    const {delta:replayed}=await applyRules(s,first?'13':'12','babaQuickStart',[]);
    assert.deepEqual(replayed,{});
  }
});

test('only modified trip, registration and transfer rows are saved in the original order',async()=>{
  const s=seed();
  const {delta:created,result:trip}=await applyRules(s,'11','createTrip',[draft]);
  assert.equal(created.Trips[0].id,trip);
  assert.equal(created.Registrations[0].tripId,trip);
  assert.equal(created.Audit.length,2);
  const reg=created.Registrations[0].id;
  const {delta:asked,result:transfer}=await applyRules(s,'11','requestTransfer',[reg,'n','',1]);
  assert.deepEqual(Object.keys(asked),['Transfers','Audit']);
  assert.equal(asked.Transfers[0].registrationId,reg);
  assert.equal(plan('decideTransfer',[transfer,true]).bucket,'Transfers');
  const {delta:approved}=await applyRules(s,'11','decideTransfer',[transfer,true]);
  assert.equal(approved.Transfers[0].status,'approved');
  assert.deepEqual(approved.Registrations.map(r=>r.status),['cancelled','confirmed']);
  assert.equal(approved.Registrations[1].memberId,'n');
  assert.equal(approved.Audit.length,2);
  const {delta:changed}=await applyRules(s,'11','changeTrip',[trip,{notes:'새 공지'}]);
  assert.deepEqual(Object.keys(changed),['Trips','Audit']);
  await assert.rejects(()=>applyRules(s,'12','changeTrip',[trip,{notes:'수정'}]),/본인이 등록/);
});

test('role change revokes only target sessions',async()=>{
  const s=seed();
  s.Sessions=[{tokenHash:'a',memberId:'n'},{tokenHash:'b',memberId:'m'}];
  const {delta}=await applyRules(s,'11','changeMemberRole',['n','staff']);
  assert.deepEqual(delta.deletedSessions,['a']);
  assert.deepEqual(delta.Members.map(m=>m.role),['staff']);
});

test('a lost response reuses a single registration receipt and does not repeat a business rejection',async()=>{
  const calls=[];
  const sql=async (stmt,...args)=>{
    assert.match(stmt[0],/register_once/);
    calls.push(args);
    if(calls.length===1)throw Object.assign(Error(),{code:'CONNECTION_CLOSED'});
    return [{response:{pendingSeats:1}}];
  };
  assert.deepEqual(await dispatch(sql,'12','register',['t',1]),{pendingSeats:1});
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],calls[1]);
  let tries=0;
  const rejected=async()=>{tries++;throw Object.assign(Error('정원'),{code:'P0001'});};
  await assert.rejects(()=>dispatch(rejected,'12','register',['t',1]),/정원/);
  assert.equal(tries,1);
});

test('a late transaction sees the committed receipt, first request changes just one registration',async()=>{
  const s=seed();
  await runClub(s,'11','createTrip',[draft]);
  await runClub(s,'12','register',[s.Trips[0].id,1]);
  const id=s.Registrations[1].id, key=crypto.randomUUID();
  let receipt=null, saves=0;
  const sql=async (stmt,...args)=>{
    const query=stmt.join('?');
    if(query.includes('start_club_write')){
      assert.equal(args[1],key);
      assert.equal(args[3],false);
      return [{previous:receipt}];
    }
    if(query.includes('for update')){
      assert.deepEqual(args,['Registrations',id]);
      return [{id:s.Trips[0].id}];
    }
    if(query.includes('club_snapshot')){
      assert.deepEqual(args,['trip','11',s.Trips[0].id]);
      return [{doc:structuredClone(s)}];
    }
    if(query.includes('save_club_delta')){
      saves++;
      assert.deepEqual(args[2].Registrations.map(r=>[r.id,r.status]),[[id,'confirmed']]);
      return [];
    }
    if(query.includes('update baba_migration.club_requests')){
      receipt={value:args[0]};
      return [];
    }
    throw Error(query);
  };
  sql.json=x=>x;
  sql.begin=fn=>fn(sql);
  const first=await dispatch(sql,'11','approve',[id],key);
  const second=await dispatch(sql,'11','approve',[id],key);
  assert.equal(first,second);
  assert.equal(saves,1);
});

test('pending member may set own nickname without approving membership or modifying any other person',async()=>{
  const s=seed();
  const n=s.Members[1];
  n.status='pending'; n.nickname='가입대기_fixture';
  const previousAdmin=structuredClone(s.Members[0]);
  await assert.rejects(()=>applyRules(structuredClone(s),'12','setBabaNickname',['테스트']),/이미 사용/);
  await assert.rejects(()=>applyRules(structuredClone(s),'12','setBabaNickname',['가']),/2~20자/);
  const {result,delta}=await applyRules(s,'12','setBabaNickname',['홍길동82']);
  assert.equal(result,true);
  assert.deepEqual(Object.keys(delta),['Members','Audit']);
  assert.equal(delta.Members.length,1);
  assert.equal(delta.Members[0].id,'n');
  assert.equal(delta.Members[0].nickname,'홍길동82');
  assert.equal(delta.Members[0].status,'pending');
  assert.equal(delta.Members[0].role,'member');
  assert.deepEqual(s.Members[0],previousAdmin);
  const pendingList=await runClub(s,'11','pendingKakaoMembers',[]);
  assert.equal(pendingList.length,1);
  assert.equal(pendingList[0].id,'n');
  assert.equal(pendingList[0].nickname,'홍길동82');
  assert.equal(n.status,'pending');
  await assert.rejects(()=>applyRules(s,'12','decideKakaoMember',['n',true]),/권한|운영진/);
  assert.equal(n.status,'pending');
});
