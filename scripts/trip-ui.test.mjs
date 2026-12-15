// node --test scripts/trip-ui.test.mjs
// Execute the actual inline app with local fixtures only, without OAuth or network access.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import vm from 'node:vm';

const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const app=html.split('<script>')[1].split('</script>')[0];
new vm.Script(app);
const source=app.slice(0,app.indexOf('startClub().catch('));
function frontend(answer){
  const elements=new Map(), requests=[], storage=new Map();
  const element=id=>{
    if(id==='detailCreatorCancellations'||id==='shareTrip')return null;
    if(!elements.has(id))elements.set(id,{
      classList:{add(){},remove(){},toggle(){}},style:{},dataset:{},
      hidden:id==='rankingPreviewPanel',setAttribute(name,value){this[name]=value;},
      querySelectorAll:()=>[],addEventListener(){},focus(){this.focused=true;},value:''
    });
    return elements.get(id);
  };
  const context=vm.createContext({
    BABA:{url:'https://fixture.invalid', key:'fixture'}, crypto, AbortController,
    document:{body:element('body'),getElementById:element,querySelectorAll:()=>[]},
    sessionStorage:{getItem:key=>storage.get(key),removeItem:key=>storage.delete(key)},
    window:{scrollY:123,scrollTo({top}){this.scrollY=top;}},
    setTimeout:(fn,ms)=>setTimeout(fn,ms).unref(),clearTimeout,
    session:{user:{id:'u1'},access_token:'test-token'},
    fetch:async(url,options)=>{
      const payload=JSON.parse(options.body);
      requests.push(payload);
      const result=await answer(payload);
      return {ok:true,json:async()=>({result})};
    }
  });
  const run=script=>vm.runInContext(script,context);
  run(source);
  run("token='u1'; clubClient={auth:{getSession:async()=>({data:{session}})}}");
  const call=(action,...args)=>context.call(action,'u1',...args);
  return {run,call,element,requests,storage};
}
function snapshot(){
  return {
    profile:{id:'member',nickname:'나',role:'member',status:'active'},
    todayKst:'2026-01-01',rankingYear:2026,
    rankingTop:[{nickname:'출조왕',rank:1,count:7}],myRanking:{rank:14,count:2},
    trips:[
      {id:'t1',title:'올해 출조',date:'2026-05-05',status:'open',creatorId:'other',capacity:10},
      {id:'t2',title:'지난해 출조',date:'2025-05-05',status:'closed'},
      {id:'t3',title:'삭제된 출조',date:'2026-05-06',status:'deleted'}
    ],
    regs:[
      {id:'a',tripId:'t1',memberId:'other',status:'pending'},
      {id:'b',tripId:'t1',memberId:'member',status:'cancelled'},
      {id:'c',tripId:'t1',memberId:'member',status:'confirmed'},
      {id:'d',tripId:'t2',memberId:'member',status:'confirmed'},
      {id:'e',tripId:'t3',memberId:'member',status:'waitlist'}
    ]
  };
}

test('in-flight reads share an exact request, never a settled success or failure',async()=>{
  let fail=true;
  const {call,requests}=frontend(({args})=>{if(fail)throw Error('offline');return args[0]});
  const burst=Array.from({length:50},()=>call('getBabaRankingByYear',2026));
  assert.ok((await Promise.allSettled(burst)).every(x=>x.reason.message==='offline'));
  assert.equal(requests.length,1);
  fail=false;
  assert.deepEqual(await Promise.all([2026,2025,2026].map(y=>call('getBabaRankingByYear',y))),[2026,2025,2026]);
  assert.equal(requests.length,3);
  await call('getBabaRankingByYear',2026);
  assert.equal(requests.length,4);
});
test('mutations are independent UUID requests, never retried, and invalidate older data',async()=>{
  const first=Promise.withResolvers();
  let reads=0;
  const {call,requests}=frontend(({action})=>{
    if(action==='data')return ++reads===1?first.promise:'new';
    if(action==='cancel')throw Error('unavailable');
  });
  const old=call('data');
  await Promise.all([call('register','t1',1),call('register','t1',1)]);
  await assert.rejects(call('cancel','a'),/unavailable/);
  assert.equal(await call('data'),'new');
  first.resolve('old');
  await assert.rejects(old,/최근/);
  assert.deepEqual(requests.map(r=>r.action),['data','register','register','cancel','data']);
  assert.deepEqual(requests[0],{action:'data',args:[]});
  const writes=requests.slice(1,4);
  assert.equal(new Set(writes.map(r=>r.requestId)).size,3);
  for(const r of writes)assert.match(r.requestId,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
});
test('a changed account cannot reuse another member’s session or pending response',async()=>{
  const first=Promise.withResolvers();
  const {call,requests,run}=frontend(()=>requests.length===1?first.promise:'second');
  const old=call('data');
  await nextTurn();
  run("token='u2'");
  await assert.rejects(call('data'),/로그인/);
  await assert.rejects(run("call('data',token)"),/로그인/);
  run("session.user.id='u2'");
  assert.equal(await run("call('data',token)"),'second');
  first.resolve('private');
  await assert.rejects(old,/로그인/);
  assert.equal(requests.length,2);
});
test('the home ranking list opens and closes in place, preserving the selected year',async()=>{
  const {run,element,requests}=frontend(({action})=>action==='data'?snapshot():{
    top:[{rank:1,nickname:'이전 순위',count:4}],myRanking:{rank:3,count:2}
  });
  await run('refresh()');
  assert.deepEqual(requests,[{action:'data',args:[]}]);
  const toggle=html.match(/<button\b[^>]*id="rankingPreviewToggle"[^>]*onclick="([^"]+)"/);
  assert.ok(toggle);
  assert.match(html,/id="stats"[\s\S]*id="rankingPreview"[\s\S]*<nav class="tabs">/);
  assert.equal(element('rankingPreviewPanel').hidden,true);
  assert.doesNotMatch(element('view').innerHTML,/TOP 10/);
  assert.match(element('view').innerHTML,/내 신청: 확정/);
  assert.doesNotMatch(element('view').innerHTML,/지난해 출조|삭제된 출조/);
  assert.match(element('stats').innerHTML,/data-kpi="mine"><b>1<.*data-kpi="waitlist"><b>0</);
  const toggleRanking=()=>run(toggle[1]);
  toggleRanking();
  assert.equal(element('rankingPreviewPanel').hidden,false);
  assert.equal(element('rankingPreviewToggle')['aria-expanded'],'true');
  assert.match(element('rankingPreviewTitle').textContent,/2026년 출조왕 TOP 10/);
  assert.match(element('rankingPreviewResults').innerHTML,/출조왕/);
  assert.match(element('rankingPreviewMine').textContent,/14위/);
  assert.equal(run('active'),'trips');
  assert.equal(requests.length,1);
  await run('renderRankingPreview(2025)');
  assert.equal(requests.length,2);
  assert.deepEqual(requests[1],{action:'getBabaRankingByYear',args:[2025]});
  assert.match(element('rankingPreviewResults').innerHTML,/이전 순위/);
  assert.match(element('rankingPreviewMine').textContent,/3위/);
  toggleRanking();
  assert.equal(element('rankingPreviewPanel').hidden,true);
  assert.equal(element('rankingPreviewToggle')['aria-expanded'],'false');
  toggleRanking();
  assert.equal(element('rankingPreviewYear').value,'2025');
  assert.equal(requests.length,2);
  run('openRanking(rankingPreviewYear)');
  assert.equal(element('rankingHeading').focused,true);
  assert.match(element('view').innerHTML,/2025년 TOP 10.*이전 순위.*3위/);
  await run('reloadBabaData()');
  await nextTurn();
  assert.deepEqual(requests.slice(2),requests.slice(0,2));
});
test('pending approval, role changes and shared detail/back navigation survive refresh',async()=>{
  let result=snapshot();
  result.profile.status='pending';
  result.regs=[];
  const {run,element,storage}=frontend(()=>result);
  storage.set('baba-shared-trip','t1');
  await run('refresh()');
  assert.equal(element('tab-mine').style.display,'none');
  assert.equal(element('role').textContent,'가입 승인 대기');
  assert.equal(run('babaScreen.id'),'t1');
  assert.ok(!storage.has('baba-shared-trip'));
  result=snapshot();
  result.profile.role='admin';
  await run('reloadBabaData()');
  assert.equal(run('babaScreen.id'),'t1');
  assert.equal(element('role').textContent,'최고관리자');
  assert.equal(element('tab-admin').style.display,'');
  run('window.scrollY=0;goBabaBack()');
  assert.equal(run('window.scrollY'),123);
  result=snapshot();
  await run("active='admin';reloadBabaData()");
  assert.equal(run('active'),'trips');
  assert.equal(element('tab-admin').style.display,'none');
  assert.equal(element('tab-mine').style.display,'');
});
test('a late failed refresh cannot replace a newer view or force a logout',async()=>{
  const pending=Promise.withResolvers();
  let reads=0;
  const {run,call,element}=frontend(({action})=>{
    if(action==='data')return ++reads===1?pending.promise:snapshot();
  });
  const old=run('refresh()');
  await call('approve','a');
  await run('refresh()');
  pending.reject(Error('로그인이 필요합니다.'));
  await old;
  assert.equal(run('token'),'u1');
  assert.match(element('view').innerHTML,/올해 출조/);
});
