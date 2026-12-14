// node scripts/register-fixture.mjs | psql -X -v ON_ERROR_STOP=1
// Uses only temp tables and a no-op notification sink, never a live dataset.
import {readFileSync,readdirSync} from 'node:fs';
const migrations=new URL('../supabase/migrations/',import.meta.url);
const read=path=>readFileSync(path,'utf8');
const sql=process.argv[2]?read(process.argv[2]):readdirSync(migrations)
 .filter(n=>n.endsWith('.sql')).sort().reverse().map(n=>read(new URL(n,migrations))).find(s=>s.includes('function baba_migration.register_once('));
const part=(start,end)=>{
 const i=sql.indexOf(start),j=sql.indexOf(end,i);
 if(i<0||j<0) throw Error('Missing migration section');
 return sql.slice(i,j);
};
const tabledefs=part('create table baba_migration.club_rows','alter table baba_migration.club_rows')
 .replaceAll('create table baba_migration.','create temporary table ');
const functions=(part('create function baba_migration.club_snapshot','-- BEGIN ENQUEUE')+
 part('create or replace function baba_migration.register_trip','-- Cut over only'))
 .replace(/^revoke .*$/gm,'');
const cases=read(new URL('./register-cases.sql',import.meta.url));
const summary=cases.lastIndexOf('\nselect count(*) filter');
if(summary<0)throw Error('Missing fixture summary');
const test=`begin;
set local search_path=pg_temp,pg_catalog;
${tabledefs}
create function pg_temp.enqueue_club_changes(jsonb,jsonb) returns void language plpgsql as $$ begin return; end $$;
${functions}
${cases.slice(0,summary)}
do $test$
declare a jsonb; b jsonb; k uuid:=gen_random_uuid();
begin
 perform pg_temp.save_club_delta('create',null,'{"Trips":[{"id":"extra","date":"2099-02-01","capacity":3,"status":"open"}],"Registrations":[{"id":"first","memberId":"m1","tripId":"extra","seats":1,"status":"confirmed"}]}'::jsonb);
 a:=pg_temp.register_once('11002','extra',2,k,'same');
 b:=pg_temp.register_once('11002','extra',2,k,'same');
 if a is distinct from b or a->>'pendingSeats'<>'2' or jsonb_array_length(pg_temp.club_snapshot('trip',null,'extra')->'Registrations')<>2 then
  raise exception 'receipt check failed'; end if;
 begin
   perform pg_temp.register_once('11002','extra',1,k,'other');
   raise exception 'signature mismatch accepted' using errcode='XX000';
 exception when sqlstate 'P0001' then if sqlerrm not like '요청%' then raise; end if;
 end;
 perform pg_temp.save_club_delta('trip','extra','{"Registrations":[{"id":"first","memberId":"m1","tripId":"extra","seats":1,"status":"cancelled"}],"Transfers":[{"id":"tr1","registrationId":"first","status":"requested"}]}'::jsonb);
 if pg_temp.club_snapshot('trip',null,'extra')#>>'{Registrations,0,status}'<>'cancelled'
    or pg_temp.club_snapshot('trip',null,'extra')#>>'{Transfers,0,id}' is distinct from 'tr1' then
    raise exception 'delta order or linkage'; end if;
end $test$;
${cases.slice(summary)}
rollback;`.replaceAll('baba_migration.','pg_temp.');
if(/baba_migration|public\./i.test(test)) throw Error('Unexpected schema');
console.log(test);
