// Emit an isolated, rollback-only SQL exercise. No push workers or real devices.
// node scripts/push-fixture.mjs [path-to-migration] | psql -X -v ON_ERROR_STOP=1
import {readFileSync, readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
const migrations = fileURLToPath(new URL('../supabase/migrations/',import.meta.url));
const read = name=>readFileSync(name,'utf8');
const original = read(join(migrations,'202611270002_trip_push.sql'));
const creator=original.match(/create function baba_migration\.trip_creator\([\s\S]+?\$\$;/)[0];
const block=/^\s*-- BEGIN ENQUEUE\s*$([\s\S]+?)^\s*-- END ENQUEUE\s*$/mi;
const source=process.argv[2] ? read(process.argv[2]) : readdirSync(migrations)
  .filter(n=>n.endsWith('.sql')).sort().reverse().map(n=>read(join(migrations,n))).find(sql=>block.test(sql));
if(!source)throw Error('Missing migration with BEGIN ENQUEUE and END ENQUEUE markers');
const body=source.match(block)?.[1] ?? source;
const enqueue=body.match(/create or replace function baba_migration\.enqueue_club_changes\([\s\S]+?\$\$;/i)[0];
const worker=read(new URL('../supabase/functions/baba-trip-push/index.ts',import.meta.url));
const batch=worker.match(/const jobs=await sql`(with batch[\s\S]*?)`;/)[1];

const sql = `begin;
set local search_path=pg_temp,pg_catalog;
create temporary table push_devices(id int primary key,member_id text,subscription jsonb default '{}');
create temporary table push_jobs(
  id int generated always as identity primary key,device_id int,
  trip_id text,title text,body text,due timestamptz default now(),attempts int default 0
);
create temporary table club_rows(bucket text,id text,ord bigint,payload jsonb);
${creator}
${enqueue}
insert into pg_temp.push_devices(id,member_id) values (1,'a'),(2,'s'),(3,'c'),(4,'x'),(5,'b');
do $exercise$
declare
  base jsonb := '{
    "Members":[{"id":"a","status":"active","role":"admin"},
               {"id":"s","status":"active","role":"staff"},
               {"id":"c","status":"active","role":"member"},
               {"id":"x","status":"deleted","role":"admin"},
               {"id":"b","status":"active","role":"member"}],
    "Trips":[{"id":"t","title":"Test","creatorId":"c","status":"open"},
             {"id":"audit","title":"Test2","status":"closed"},
             {"id":"gone","title":"Test3","status":"deleted"},
             {"id":"staff","creatorId":"a","title":"Test4","status":"open"}],
    "Audit":[{"action":"CREATE_TRIP","entity":"Trips","entityId":"audit","actorId":"b"},
             {"action":"CREATE_TRIP","entity":"Trips","entityId":"audit","actorId":"c"}],
    "Transfers":[], "Registrations":[] }';
  doc jsonb;
  changed jsonb;
begin
  insert into pg_temp.club_rows
  select k,obj->>'id',n,obj from jsonb_each(base) as src(k,v),jsonb_array_elements(v) with ordinality e(obj,n)
  where k in ('Members','Trips','Audit');
  doc:=jsonb_set(base,'{Registrations}',
    '[{"tripId":"t","id":"r1","status":"pending","seats":1,"displayName":"테스트"},
      {"tripId":"audit","id":"r2","status":"waitlist","seats":1},
      {"tripId":"gone","id":"r3","status":"confirmed","seats":1},
      {"tripId":"staff","id":"r4","status":"confirmed","seats":1}]');
  perform pg_temp.enqueue_club_changes(base,doc);
  perform pg_temp.enqueue_club_changes(doc,doc);
  if (select count(*) from pg_temp.push_jobs)<>8
    or exists(select from pg_temp.push_jobs where device_id>3 or trip_id='gone')
    or exists(select from pg_temp.push_jobs group by device_id,trip_id having count(*)>1)
  then raise exception 'recipient, duplicate or deleted trip mismatch'; end if;
  changed:=jsonb_set(doc,'{Transfers}','[{"id":"f","registrationId":"r1","status":"requested"}]');
  perform pg_temp.enqueue_club_changes(doc,changed);
  if (select count(*) from pg_temp.push_jobs where body='양도 요청')<>3
  then raise exception 'transfer';end if;
  doc:=jsonb_set(changed,'{Registrations,0,status}','"cancel_requested"');
  perform pg_temp.enqueue_club_changes(changed,doc);
  if (select count(*) from pg_temp.push_jobs where body like '%취소 요청')<>3
  then raise exception 'cancellation';end if;
  changed:=jsonb_set(base,'{Members,3,status}','"pending"');
  perform pg_temp.enqueue_club_changes(jsonb_build_object('Members',base->'Members'),
    jsonb_build_object('Members',changed->'Members'));
  if (select count(*) from pg_temp.push_jobs where trip_id is null and device_id in (1,2))<>2
    or (select count(*) from pg_temp.push_jobs)<>16 then raise exception 'membership';end if;
  update pg_temp.club_rows set payload=jsonb_set(payload,'{status}','"deleted"')
    where bucket='Members' and id='s';
end $exercise$;
create temporary table claimed_jobs as
${batch};
create temporary table second_claim as
${batch};
do $assert$
begin
  if (select count(*) from pg_temp.claimed_jobs)<>16
    or (select count(*) from pg_temp.claimed_jobs where eligible)<>10
    or exists(select from pg_temp.claimed_jobs where eligible is distinct from (device_id<>2))
    or exists(select from pg_temp.second_claim) then raise exception 'eligibility or retry'; end if;
end $assert$;
select count(*) as queued, count(*) filter(where eligible) as eligible,
 (select count(*) from pg_temp.second_claim) as duplicates from pg_temp.claimed_jobs;
rollback;
`.replaceAll('baba_migration.','pg_temp.');
const statements=sql.replace(/--[^\n]*/g,'').split(';').map(cmd=>cmd.trim());
const allowed=/^(?:create\s+temporary\s+table\s+\w+\b|create\s+(?:or\s+replace\s+)?function\s+pg_temp\.\w+\s*\()/i;
if(!sql.startsWith('begin;') || !sql.endsWith('rollback;\n') ||
   /\b(baba_migration|public|net|auth|cron)\s*\.|\b(commit|execute|truncate|drop|delete|copy|grant|revoke|alter)\b/i.test(sql) ||
   /\b(?:insert into|update(?! skip locked))\s+(?!pg_temp\.)/i.test(sql) ||
   statements.some(cmd=>/^create\s/i.test(cmd) && !allowed.test(cmd)))throw Error('Fixture must be isolated.');
process.stdout.write(sql);
