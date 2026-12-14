-- Preserve every original JSON row and its relative order. Only the trusted
-- server connects as the owner. No RPC or table is exposed to browser roles.
set local lock_timeout = '4s';
create table baba_migration.club_rows (
  bucket text not null check(bucket in ('Members','Trips','Registrations','Transfers','Payments','Audit','Sessions')),
  id text not null check(id <> ''),
  ord bigint generated always as identity,
  trip_id text,
  payload jsonb not null check(jsonb_typeof(payload)='object'),
  primary key(bucket,id),
  check(bucket in ('Audit','Sessions') or (payload->>'id' is not distinct from id)),
  check(bucket not in ('Trips','Registrations','Transfers','Payments') or trip_id is not null)
);
create index club_by_trip on baba_migration.club_rows(bucket,trip_id,ord);
create unique index club_kakao on baba_migration.club_rows((payload->>'kakaoId')) where bucket='Members';
create table baba_migration.club_requests(
  actor text not null, request_id uuid not null, signature text not null,
  result jsonb, created_at timestamptz not null default now(), primary key(actor,request_id)
);
create index club_request_age on baba_migration.club_requests(created_at);
alter table baba_migration.club_rows enable row level security;
alter table baba_migration.club_requests enable row level security;
revoke all on baba_migration.club_rows,baba_migration.club_requests from public,anon,authenticated;

create function baba_migration.club_snapshot(p_mode text,p_actor text,p_trip text)
returns jsonb language sql stable security invoker set search_path='' as $$
  select '{"Members":[],"Trips":[],"Registrations":[],"Transfers":[],"Payments":[],"Sessions":[],"Audit":[]}'::jsonb
    || coalesce(jsonb_object_agg(bucket,items),'{}'::jsonb)
  from (
    select bucket,jsonb_agg(payload order by ord) as items
    from baba_migration.club_rows
    where p_mode='full'
      or (bucket='Members' and (p_mode<>'self' or payload->>'kakaoId'=p_actor))
      or (bucket='Sessions' and p_mode in ('status','members'))
      or (bucket='Trips' and p_mode in ('data','ranking','archive'))
      or (bucket='Registrations' and p_mode in ('data','ranking','status'))
      or (bucket='Transfers' and p_mode in ('data','status'))
      or (bucket='Audit' and p_mode='data' and payload->>'action'='CREATE_TRIP')
      or (p_mode='trip' and trip_id=p_trip and (bucket in ('Trips','Registrations','Transfers')
          or (bucket='Audit' and payload->>'action'='CREATE_TRIP')))
    group by bucket
  ) scoped
$$;
revoke all on function baba_migration.club_snapshot(text,text,text) from public,anon,authenticated;

-- BEGIN ENQUEUE
-- Pass the before/after documents for the changed trip (or just Members
-- for a membership edit). One call per mutation, in the same transaction.
create or replace function baba_migration.enqueue_club_changes(before_doc jsonb, after_doc jsonb)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if not exists(select 1 from baba_migration.push_devices) then return; end if;

  -- Only compare memberships if both snapshots include them. Notifications
  -- for new and returning pending applicants go to active staff and admins.
  if before_doc ? 'Members' and after_doc ? 'Members'
     and before_doc->'Members' is distinct from after_doc->'Members' then
    with members as materialized (
      select m->>'id' as id, m->>'role' as role, m->>'status' as status,
        coalesce(nullif(m->>'nickname',''),'회원') as nickname
      from jsonb_array_elements(after_doc->'Members') m
    ), applicants as (
      select m.nickname from members m
      where m.status='pending' and not exists (
        select 1 from jsonb_array_elements(before_doc->'Members') o
        where o->>'id'=m.id and o->>'status'='pending'
      )
    ), staff as (
      select d.id from baba_migration.push_devices d join members m on d.member_id=m.id
      where m.status='active' and m.role in ('admin','staff')
    )
    insert into baba_migration.push_jobs(device_id, trip_id, title, body)
    select d.id, null, '팀바바 가입 신청', a.nickname || ' · 가입 승인 대기'
      from applicants a cross join staff d;
  end if;

  if before_doc->'Registrations' is not distinct from after_doc->'Registrations'
     and before_doc->'Transfers' is not distinct from after_doc->'Transfers' then return; end if;

  -- Only process the supplied registration and transfer rows. Resolve a
  -- creator once per affected trip, then match active registered devices.
  with regs as materialized (
    select r->>'id' as id, r->>'tripId' as trip, r
    from jsonb_array_elements(after_doc->'Registrations') r
  ), changes as (
    select regs.trip,
      coalesce(nullif(r->>'displayName',''),'회원') || ' · ' || coalesce(r->>'seats','1') || '명 · ' ||
      case r->>'status' when 'pending' then '승인 대기' when 'waitlist' then '자리 대기'
           when 'confirmed' then '확정' when 'cancel_requested' then '취소 요청'
           when 'cancelled' then '취소' else '신청 변경' end as detail
    from regs left join jsonb_array_elements(before_doc->'Registrations') o on o->>'id'=regs.id
    where (r->'status',r->'seats',r->'memberId') is distinct from (o->'status',o->'seats',o->'memberId')
    union all
    select regs.trip,
      case tr->>'status' when 'approved' then '양도 완료' when 'requested' then '양도 요청' else '양도 처리' end
    from jsonb_array_elements(after_doc->'Transfers') tr join regs on regs.id=tr->>'registrationId'
    left join jsonb_array_elements(before_doc->'Transfers') orig on orig->>'id'=tr->>'id'
    where tr->'status' is distinct from orig->'status'
  ), summaries as (
    select trip, left(string_agg(distinct detail,' / ' order by detail),240) as body
    from changes group by trip
  ), messages as materialized (
    select s.trip, t->>'title' as title, s.body, baba_migration.trip_creator(t,after_doc) as creator
    from summaries s join jsonb_array_elements(after_doc->'Trips') t
    on t->>'id'=s.trip and t->>'status'<>'deleted'
  ), active_devices as (
    select d.id, d.member_id, m->>'role' as role
    from baba_migration.push_devices d join jsonb_array_elements(after_doc->'Members') m
    on m->>'id'=d.member_id and m->>'status'='active'
  )
  insert into baba_migration.push_jobs(device_id,trip_id,title,body)
  select d.id, msg.trip, msg.title, msg.body from messages msg
  join active_devices d on d.role in ('admin','staff') or d.member_id=msg.creator;
end $$;
revoke all on function baba_migration.enqueue_club_changes(jsonb,jsonb) from public,anon,authenticated;
-- END ENQUEUE
-- Called by the private, authenticated writer after the shared membership gate
-- and request receipt check. No browser role can invoke this function.
create or replace function baba_migration.register_trip(p_actor text,p_trip text,p_seats int)
returns jsonb language plpgsql volatile security invoker
set search_path='' set timezone='UTC' as $$
declare
  t jsonb;
  m jsonb;
  at_time timestamptz;
  restricted_until text;
  cap int;
  filled bigint;
  waiting boolean;
  blocked boolean;
  pending_count int;
  wait_count int;
  n int;
  state_name text;
  stamp text;
  reg_key text;
  reg jsonb;
  inserted jsonb := '[]'::jsonb;
  legacy jsonb := '[]'::jsonb;
  recipients jsonb;
  before_doc jsonb;
begin
  -- Every mutation of the same departure locks this row first. A distinct
  -- query *after* acquiring the lock sees the preceding committed registrations.
  select payload into t from baba_migration.club_rows
    where bucket='Trips' and id=p_trip for update;
  at_time := clock_timestamp();
  begin
    select payload into strict m from baba_migration.club_rows
      where bucket='Members' and payload->>'kakaoId'=p_actor;
  exception
    when no_data_found then raise exception '회원 상태를 확인해 주세요.';
    when too_many_rows then raise exception '회원 식별값이 중복되었습니다.';
  end;
  if m->>'status' is null or m->>'status' not in ('active','pending') then
    raise exception '회원 상태를 확인해 주세요.';
  end if;
  if m->>'status'<>'active' then raise exception '운영진 가입 승인 후 이용할 수 있습니다.'; end if;
  restricted_until := nullif(btrim(m->>'restrictedUntil'),'');
  if restricted_until is not null and restricted_until::timestamptz > at_time then
    raise exception '출조 제한 기간입니다.';
  end if;
  if t->>'status' is distinct from 'open' then raise exception '신청할 수 없는 일정입니다.'; end if;
  if left(coalesce(t->>'date',''),10)<to_char(at_time at time zone 'Asia/Seoul','YYYY-MM-DD') then
    raise exception '이미 시작한 출조는 새로 신청할 수 없습니다.';
  end if;
  cap := coalesce(nullif(t->>'capacity','')::int,0);
  if p_seats is null or p_seats<1 or p_seats>cap then
    raise exception '신청 인원은 1명부터 모집 정원(%명)까지입니다.',cap;
  end if;

  select coalesce(sum(coalesce(nullif(payload->>'seats','')::int,1))
           filter(where payload->>'status' in ('confirmed','pending','cancel_requested')),0),
         coalesce(bool_or(payload->>'status'='waitlist'),false),
         coalesce(bool_or(payload->>'memberId'=m->>'id'
           and payload->>'status' in ('pending','waitlist','cancel_requested')),false)
    into filled, waiting, blocked
    from baba_migration.club_rows where bucket='Registrations' and trip_id=p_trip;
  if blocked then
    raise exception '승인 대기, 대기 또는 취소 승인 대기 중인 신청이 있습니다. 해당 신청 처리 후 추가 신청해 주세요.';
  end if;
  pending_count := case when waiting then 0 else least(p_seats,greatest(0,cap-filled)) end;
  wait_count := p_seats-pending_count;
  stamp := to_char(at_time at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

  -- Identity ord values preserve approval-before-waitlist order on a split.
  foreach state_name in array array['pending','waitlist'] loop
    n := case when state_name='pending' then pending_count else wait_count end;
    continue when n<=0;
    reg_key := gen_random_uuid()::text;
    reg := jsonb_build_object('id',reg_key,'tripId',p_trip,'memberId',m->'id',
      'displayName',coalesce(m->>'nickname',''),'seats',n,'status',state_name,
      'createdAt',stamp,'updatedAt',stamp,'legacyNote','');
    insert into baba_migration.club_rows(bucket,id,trip_id,payload)
      values ('Registrations',reg_key,p_trip,reg),
             ('Audit',gen_random_uuid()::text,p_trip,jsonb_build_object('timestamp',stamp,
               'actorId',m->'id','action','REGISTER','entity','Registrations',
               'entityId',reg_key,'detail',state_name||' '||n||'명'));
    inserted := inserted || jsonb_build_array(reg);
  end loop;

  -- Compare just the inserted rows. The one enqueue call handles a split
  -- registration as one notification per eligible device.
  if coalesce(t->>'creatorId','')='' then
    select coalesce(jsonb_agg(payload order by ord),'[]'::jsonb) into legacy
      from baba_migration.club_rows
      where bucket='Audit' and payload->>'action'='CREATE_TRIP'
        and payload->>'entity'='Trips' and payload->>'entityId'=p_trip;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'status','active','role',payload->>'role') order by ord),'[]'::jsonb)
    into recipients from baba_migration.club_rows
    where bucket='Members' and payload->>'status'='active'
      and (payload->>'role' in ('admin','staff') or id=coalesce(nullif(t->>'creatorId',''),legacy -> -1 ->> 'actorId'));
  before_doc := jsonb_build_object('Members',recipients,'Trips',jsonb_build_array(t),
    'Registrations','[]'::jsonb,'Transfers','[]'::jsonb,'Audit',legacy);
  perform baba_migration.enqueue_club_changes(before_doc,jsonb_set(before_doc,'{Registrations}',inserted));

  return jsonb_build_object('status',case when pending_count>0 then 'pending' else 'waitlist' end,
    'pendingSeats',pending_count,'waitlistSeats',wait_count);
end $$;
revoke all on function baba_migration.register_trip(text,text,int) from public,anon,authenticated;

-- Membership/whole-club changes are rare exclusive writers. Trip transactions
-- may run side by side. Reads never wait on this gate or on a trip row.
create function baba_migration.start_club_write(p_actor text,p_request uuid,p_sig text,p_global boolean)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare saved baba_migration.club_requests%rowtype;
begin
  if p_global then perform pg_advisory_xact_lock(723941,1);
  else perform pg_advisory_xact_lock_shared(723941,1); end if;
  if p_request is null then return null; end if;
  delete from baba_migration.club_requests where ctid in
    (select ctid from baba_migration.club_requests where created_at < now()-interval '24 hours'
     order by created_at limit 16 for update skip locked);
  insert into baba_migration.club_requests(actor,request_id,signature)
    values(p_actor,p_request,p_sig) on conflict do nothing;
  if found then return null; end if;
  select * into strict saved from baba_migration.club_requests
    where actor=p_actor and request_id=p_request for update;
  if saved.signature<>p_sig or saved.result is null then raise exception '요청을 다시 확인해 주세요.'; end if;
  return jsonb_build_object('value',saved.result);
end $$;
revoke all on function baba_migration.start_club_write(text,uuid,text,boolean) from public,anon,authenticated;

create function baba_migration.register_once(p_actor text,p_trip text,p_seats integer,p_request uuid,p_sig text)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare previous jsonb; response jsonb;
begin
  previous := baba_migration.start_club_write(p_actor,p_request,p_sig,false);
  if previous is not null then return previous->'value'; end if;
  response := baba_migration.register_trip(p_actor,p_trip,p_seats);
  update baba_migration.club_requests set result=response where actor=p_actor and request_id=p_request;
  return response;
end $$;
revoke all on function baba_migration.register_once(text,text,integer,uuid,text) from public,anon,authenticated;

-- The Edge function sends only changed rows, under the same transaction
-- that validated permissions and locked the target. Audit is append only.
create function baba_migration.save_club_delta(p_mode text,p_trip text,p_delta jsonb)
returns void language plpgsql volatile security invoker set search_path='' as $$
declare
  before_doc jsonb;
  k text; item jsonb; row_id text; target text;
  notify_mode text := case when p_mode in ('trip','create') then 'trip'
                           when p_mode in ('status','members') then 'members' end;
begin
  if p_mode='create' then
    p_trip := p_delta->'Trips'->0->>'id';
    if p_trip is null or exists(select from baba_migration.club_rows where bucket='Trips' and id=p_trip)
    then raise exception '일정 등록을 다시 시도해 주세요.'; end if;
  end if;
  if notify_mode is not null then before_doc := baba_migration.club_snapshot(notify_mode,null,p_trip); end if;
  foreach k in array array['Members','Trips','Registrations','Transfers','Audit'] loop
    for item in select value from jsonb_array_elements(p_delta->k) loop
      row_id := case when k='Audit' then gen_random_uuid()::text else item->>'id' end;
      target := case k when 'Trips' then row_id when 'Registrations' then item->>'tripId'
        when 'Transfers' then (select trip_id from baba_migration.club_rows
          where bucket='Registrations' and id=item->>'registrationId')
        when 'Audit' then p_trip end;
      if k<>'Audit' and not (
        (p_mode in ('trip','create') and k in ('Trips','Registrations','Transfers') and target is not distinct from p_trip)
        or (p_mode in ('members','status') and k='Members') or (p_mode='archive' and k='Trips')
      ) then raise exception 'Unexpected write scope'; end if;
      insert into baba_migration.club_rows as r(bucket,id,trip_id,payload) values(k,row_id,target,item)
      on conflict(bucket,id) do update set payload=excluded.payload
        where r.trip_id is not distinct from excluded.trip_id and k<>'Audit' and p_mode<>'create';
      if not found then raise exception 'Conflicting row'; end if;
    end loop;
  end loop;
  if p_mode in ('members','status') then
    delete from baba_migration.club_rows where bucket='Sessions'
      and id in (select jsonb_array_elements_text(p_delta->'deletedSessions'));
  end if;
  if notify_mode is not null then
    perform baba_migration.enqueue_club_changes(before_doc,baba_migration.club_snapshot(notify_mode,null,p_trip));
  end if;
end $$;
revoke all on function baba_migration.save_club_delta(text,text,jsonb) from public,anon,authenticated;

-- Cut over only after all functions are in place. The exclusive lock prevents
-- a legacy writer racing the snapshot. No INSERT into the job queue on import.
lock table baba_migration.club_state in access exclusive mode;
alter table baba_migration.club_state rename to club_state_before_split;
alter table baba_migration.club_state_before_split disable trigger trip_push_saved;
with source as materialized (
  select k as bucket, item as payload, pos
  from baba_migration.club_state_before_split s cross join lateral jsonb_each(s.tables) d(k,arr)
    cross join lateral jsonb_array_elements(arr) with ordinality e(item,pos)
  where s.singleton
)
insert into baba_migration.club_rows(bucket,id,trip_id,payload)
select s.bucket, case s.bucket when 'Audit' then gen_random_uuid()::text when 'Sessions' then s.payload->>'tokenHash'
  else s.payload->>'id' end,
  case s.bucket when 'Trips' then s.payload->>'id' when 'Registrations' then s.payload->>'tripId'
    when 'Transfers' then r.payload->>'tripId' when 'Payments' then r.payload->>'tripId'
    when 'Audit' then case when s.payload->>'entity'='Trips' then s.payload->>'entityId' end end,
  s.payload
from source s left join source r on r.bucket='Registrations' and r.payload->>'id'=s.payload->>'registrationId'
order by s.bucket,s.pos;
analyze baba_migration.club_rows;

-- Old readers can still read the full document while the worker rolls over.
create view baba_migration.club_state with (security_invoker=true) as
  select singleton,source_time,baba_migration.club_snapshot('full',null,null) as tables
  from baba_migration.club_state_before_split offset 0;
revoke all on baba_migration.club_state from public,anon,authenticated;
do $$
declare original jsonb;
begin
  select tables into strict original from baba_migration.club_state_before_split where singleton;
  if original is distinct from baba_migration.club_snapshot('full',null,null)
    then raise exception 'Migration aborted: row contents or ordering changed'; end if;
  if exists (select from baba_migration.club_rows r where r.bucket in ('Registrations','Transfers','Payments')
    and not exists(select from baba_migration.club_rows t where t.bucket='Trips' and t.id=r.trip_id))
    then raise exception 'Migration aborted: unresolved trip'; end if;
end $$;
create or replace function public.baba_share_cards()
returns table(id text,title text,starts text,ends text,capacity text)
language sql stable security definer set search_path='' as $$
  select payload->>'id',payload->>'title',payload->>'date',payload->>'endDate',payload->>'capacity'
  from baba_migration.club_rows where bucket='Trips' and payload->>'status' in ('open','closed')
  order by ord
$$;
