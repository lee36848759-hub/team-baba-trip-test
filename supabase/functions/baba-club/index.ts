import postgres from 'npm:postgres@3.4.5';
import { dispatch, retry, transient } from './operations.mjs';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 2, idle_timeout: 20, connect_timeout: 4, max_lifetime: 300 });
const headers = {
  'Access-Control-Allow-Origin': 'https://lee36848759-hub.github.io',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'no-store'
};
function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers });
}
async function checkMember(authorization: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(Deno.env.get('SUPABASE_URL') + '/auth/v1/user', {
        headers: {authorization, apikey: Deno.env.get('SUPABASE_ANON_KEY')!},
        signal: AbortSignal.timeout(5000)
      });
      if (response.ok) {
        const {id} = await response.json();
        if (typeof id === 'string' && id) return {id};
      } else {
        await response.body?.cancel();
        if (response.status === 401 || response.status === 403) return {status: 401};
        if (response.status < 500) break;
      }
    } catch { /* Retry only the read-only identity check. */ }
    if (!attempt) await new Promise(resolve => setTimeout(resolve, 350));
  }
  return {status: 503};
}
const gameMaintenance = false;
const gamePaused = () => reply({error:'바바 대물낚시 점검 중입니다. 점검이 끝나면 다시 접속해 주세요.'},503);
Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, {headers});
  if (req.method !== 'POST') return reply({},405);
  try {
    if (new URL(req.url).pathname.endsWith('/redeem-game-ticket')) {
      if (gameMaintenance) return gamePaused();
      const {ticket} = await req.json().catch(()=>({}));
      if(typeof ticket!=='string'||!/^club1_[0-9a-f]{64}$/.test(ticket)) return reply({},401);
      // No replay after an ambiguous commit. Redemption is strictly single-use.
      const [member]=await sql`
        with redeemed as (
          delete from baba_migration.game_launch_tickets
          where ticket_hash=sha256(convert_to(${ticket},'UTF8')) and expires_at>now()
          returning member_id
        )
        select m.id,m.payload->>'nickname' as nickname,(m.payload->>'role'='admin') as "canResetQuota"
        from redeemed join baba_migration.club_rows m on m.bucket='Members' and m.id=redeemed.member_id
        where m.payload->>'status'='active'`;
      return member ? reply(member) : reply({},401);
    }
    const authorization=req.headers.get('authorization') || '';
    if (!authorization.startsWith('Bearer ')) return reply({error:'카카오 로그인이 필요합니다.'},401);
    const member=await checkMember(authorization);
    if (!member.id) {
      if (member.status === 401) return reply({error:'카카오 로그인이 필요합니다.'},401);
      return reply({error:'회원 확인 서버 연결이 지연되고 있어. 잠시 후 데이터 새로고침을 눌러 줘.'},503);
    }
    const {action,args,requestId}=await req.json();
    if (gameMaintenance && action==='babaGameLaunch') return gamePaused();
    if(typeof action!=='string'||!Array.isArray(args)||args.length>8) return reply({},400);
    const [identity]=await retry(()=>sql`select provider_id from auth.identities
      where provider='kakao' and user_id=${member.id}::uuid`);
    if(!identity || !/^\d+$/.test(identity.provider_id)) throw Error('카카오 계정 연결을 확인해 주세요.');
    const result=await dispatch(sql,identity.provider_id,action,args,requestId);
    return reply({result:result??null});
  } catch(error) {
    const e=error as {code?:string,message?:string};
    if(e.code && e.code!=='P0001'){
      console.error('[BABA_DB]',e.code);
      if(transient(e.code))return reply({error:'서버 연결이 지연되고 있습니다. 새로고침 후 신청 내역을 확인해 주세요.'},503);
      return reply({error:'데이터를 처리하지 못했습니다. 잠시 후 다시 확인해 주세요.'},500);
    }
    return reply({error:e.message||'요청을 확인해 주세요.'},400);
  }
});
