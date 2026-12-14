-- Run in a transaction with the schema changed to pg_temp throughout,
-- a temporary club_rows table and a local mock enqueue_club_changes.
do $check$
declare
  today date := (clock_timestamp() at time zone 'Asia/Seoul')::date;
  i int;
  result jsonb;
  expected jsonb;
  item record;
begin
  if not exists(select 1 from pg_class where oid='baba_migration.club_rows'::regclass and relpersistence='t')
    or exists(select from baba_migration.club_rows) then
    raise exception 'Requires an empty temporary club_rows table';
  end if;
  insert into baba_migration.club_rows(bucket,id,payload)
    select 'Members','m'||n,jsonb_build_object('id','m'||n,'kakaoId',(11000+n)::text,
      'nickname','회원'||n,'role',case when n=50 then 'staff' else 'member' end,
      'status',case n when 51 then 'pending' when 52 then 'inactive' else 'active' end,
      'restrictedUntil',case when n=53 then '2999-01-01T00:00:00Z' else '' end)
    from generate_series(1,53) n;
  insert into baba_migration.club_rows(bucket,id,trip_id,payload)
    select 'Trips',tid,tid,jsonb_build_object('id',tid,'creatorId','m49','title',tid,
       'capacity',capacity,'date',to_char(sail_date,'YYYY-MM-DD'),'status',state)
    from (values ('rush',20,today+1,'open'),('split',4,today,'open'),
      ('past',4,today-1,'open'),('closed',4,today+1,'closed')) v(tid,capacity,sail_date,state);

  for i in 1..50 loop
    result := baba_migration.register_trip((11000+i)::text,'rush',1);
    expected := case when i<=20 then '{"status":"pending","pendingSeats":1,"waitlistSeats":0}'::jsonb
      else '{"status":"waitlist","pendingSeats":0,"waitlistSeats":1}'::jsonb end;
    if result is distinct from expected then raise exception 'Bad registration %: %',i,result; end if;
  end loop;
  if (select count(*) from baba_migration.club_rows where bucket='Registrations')<>50
    or (select count(*) from baba_migration.club_rows where bucket='Audit')<>50
    or (select count(distinct payload->>'entityId') from baba_migration.club_rows where bucket='Audit')<>50
    or exists(
      select from (select id,payload r,row_number() over(order by ord) n
                   from baba_migration.club_rows where bucket='Registrations') regs
      left join baba_migration.club_rows a on a.bucket='Audit' and a.payload->>'entityId'=regs.id
      where not (r @> jsonb_build_object('id',regs.id,'tripId','rush','memberId','m'||n,
        'seats',1,'displayName','회원'||n,'status',case when n<=20 then 'pending' else 'waitlist' end,'legacyNote',''))
        or a.payload is null or a.payload ? 'id' or a.trip_id is distinct from 'rush'
        or not (a.payload @> jsonb_build_object('action','REGISTER','entity','Registrations','actorId','m'||n,
          'timestamp',r->'createdAt','detail',(r->>'status')||' 1명'))
    ) then raise exception 'Queue, row or audit mismatch'; end if;

  insert into baba_migration.club_rows(bucket,id,trip_id,payload)
    select 'Registrations',rid,'split',jsonb_build_object('id',rid,'tripId','split','memberId',mid,'status',state,'seats',1)
    from (values ('r1','m1','confirmed'),('r2','m2','cancel_requested'),('r3','m3','cancelled')) v(rid,mid,state);
  result := baba_migration.register_trip('11001','split',3);
  if result is distinct from '{"status":"pending","pendingSeats":2,"waitlistSeats":1}'::jsonb
    or (select array_agg(payload->>'status' order by ord) from baba_migration.club_rows
        where bucket='Registrations' and trip_id='split' and id not in ('r1','r2','r3'))
       is distinct from array['pending','waitlist'] then
    raise exception 'Incorrect split: %',result;
  end if;
  update baba_migration.club_rows set payload=jsonb_set(payload,'{status}','"cancelled"')
     where bucket='Registrations' and id='r1';
  result := baba_migration.register_trip('11003','split',1);
  if result is distinct from '{"status":"waitlist","pendingSeats":0,"waitlistSeats":1}'::jsonb then
    raise exception 'Queue bypass: %',result;
  end if;
  for item in select * from (values
      ('11001','rush',1,'승인 대기,%'),('11021','rush',1,'승인 대기,%'),('11002','split',1,'승인 대기,%'),
      ('11051','split',1,'운영진 가입 승인%'),('11052','split',1,'회원 상태%'),('11053','split',1,'출조 제한%'),
      ('99999','split',1,'회원 상태%'),('11004','split',0,'신청 인원%'),('11004','split',5,'신청 인원%'),
      ('11004','past',1,'이미 시작한%'),('11004','closed',1,'신청할 수 없는%'),('11004','missing',1,'신청할 수 없는%')
    ) v(actor,tid,seats,msg)
  loop
    begin
      perform baba_migration.register_trip(item.actor,item.tid,item.seats);
      raise exception 'Should be rejected: %',item using errcode='XX000';
    exception when sqlstate 'P0001' then
      if sqlerrm not like item.msg then raise; end if;
    end;
  end loop;
  if (select count(*) from baba_migration.club_rows where bucket='Audit')<>53 then
    raise exception 'Unexpected audit count after negative tests';
  end if;
end $check$;

select count(*) filter(where bucket='Registrations' and payload->>'status'='pending') pending,
       count(*) filter(where bucket='Registrations' and payload->>'status'='waitlist') waitlist,
       count(*) filter(where bucket='Audit') audits
  from baba_migration.club_rows where trip_id='rush';
