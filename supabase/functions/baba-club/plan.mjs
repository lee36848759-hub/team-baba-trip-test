// Only explicit actions can enter a write path. data/quickStart re-check a
// pending signup in the membership transaction when no live member is found.
const people = new Set(['babaQuickStart','searchDeparturePorts','searchTransferMembers',
  'searchManagedMembers','pendingKakaoMembers','listDeletedMembers','listManagedMembers','listBabaMemberRoster']);
const ranking = new Set(['getBabaRankingByYear','searchBabaRanking']);
const byTrip = new Set(['register','changeTrip','deleteTripSafely']);
const byRegistration = new Set(['approve','decideCancellation','promoteWaitlist','creatorCancelRegistration',
  'changeRegistrationSeats','requestTransfer','requestMyCancellation','cancel']);
const membership = new Set(['changeMemberRole','manageMemberStatus','setBabaNickname','decideKakaoMember']);
export function plan(action,args=[]) {
  if (people.has(action)) return {kind:'read',mode:action==='babaQuickStart'||action==='searchDeparturePorts'?'self':'members'};
  if (ranking.has(action) || action==='cancellationRequests') return {kind:'read',mode:'ranking'};
  if (action==='data'||action==='transferRequests') return {kind:'read',mode:'data'};
  if (action==='babaGameLaunch') return {kind:'ticket'};
  if (action==='createTrip') return {kind:'create',mode:'members'};
  if (membership.has(action)||action==='archiveAllTrips')
    return {kind:'global',mode:action==='manageMemberStatus'?'status':action==='archiveAllTrips'?'archive':'members'};
  const bucket=byTrip.has(action)?'Trips':byRegistration.has(action)?'Registrations':action==='decideTransfer'?'Transfers':'';
  if (!bucket) throw Error('지원하지 않는 작업입니다.');
  const id=String(args[0]??'');
  if(!id||id.length>180||typeof args[0]!=='string') throw Error('신청 또는 일정을 다시 확인해 주세요.');
  return {kind:'trip',bucket,id,mode:'trip'};
}
