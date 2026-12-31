// 서버를 직접 다루는 사람만 할 수 있는 일. 화면에는 없다.
//   npm run admin -- code              운영자가 2단계 비밀번호를 처음 정할 때 넣는 번호를 본다
//   npm run admin -- unlock <번호>      2단계 비밀번호를 없애고 모든 기기를 로그아웃시킨다 (계정을 빼앗긴 사람을 본인 확인한 뒤에)
//   npm run admin -- unban <번호>       탈퇴한 번호에 걸린 이용 정지를 푼다 (가입해 있는 사람은 운영자 화면에서 푼다)
//   npm run admin -- guard <번호> on|off   보호자의 요청으로 청소년 계정에 제한을 걸거나 푼다 (위치는 친구에게만, 낯선 사람과 새 대화 불가)
//   npm run admin -- agency <기관> <근거> <제공|거절> [범위]   수사기관 등의 자료 요청을 기록한다 (투명성 보고에 숫자로 실린다)
import * as auth from '../auth';
import * as db from '../db';

const [what, phone, ...rest] = process.argv.slice(2);

if (what === 'code') console.log(`운영자 설정 번호: ${auth.adminCode()}  (오늘과 내일까지)`);
else if (what === 'unlock' && phone) {
  const clean = auth.normalizePhone(phone);
  const id = clean && (await db.getUserIdByPhone(auth.hashPhone(clean)));
  if (!id) {
    console.error('그 번호로 가입한 사람이 없습니다');
    process.exit(1);
  }
  await db.pins.set(id, null);
  const gone = await db.sessions.remove(id, (await db.sessions.list(id, '')).map((s) => s.id));
  console.log(`2단계 비밀번호를 없애고 기기 ${gone.length}대를 로그아웃시켰습니다. 이어져 있던 연결은 1분 안에 끊깁니다`);
} else if (what === 'unban' && phone) {
  const clean = auth.normalizePhone(phone);
  const n = clean ? await db.phoneBans.remove(auth.hashPhone(clean)) : 0;
  console.log(n ? '이용 정지를 풀었습니다. 다시 가입할 수 있습니다' : '그 번호에 걸린 이용 정지가 없습니다');
} else if (what === 'guard' && phone && ['on', 'off'].includes(rest[0])) {
  const clean = auth.normalizePhone(phone);
  const id = clean && (await db.getUserIdByPhone(auth.hashPhone(clean)));
  if (!id) {
    console.error('그 번호로 가입한 사람이 없습니다');
    process.exit(1);
  }
  await db.setGuarded(id, rest[0] === 'on');
  console.log(rest[0] === 'on' ? '제한을 걸었습니다. 위치는 친구에게만 보이고, 친구가 아닌 사람과 새 대화를 열 수 없습니다. 다음에 접속할 때부터 적용됩니다' : '제한을 풀었습니다');
} else if (what === 'agency' && phone && rest[0] && ['제공', '거절'].includes(rest[1])) {
  await db.agency.add({ agency: phone.slice(0, 60), basis: rest[0].slice(0, 120), result: rest[1] === '제공' ? 'provided' : 'refused', scope: (rest[2] ?? '').slice(0, 200) });
  console.log('기록했습니다. 투명성 보고(/transparency)의 이번 달 숫자에 더해집니다');
} else {
  console.error('쓰는 법: npm run admin -- code | unlock <번호> | unban <번호> | guard <번호> on|off | agency <기관> <근거> <제공|거절> [범위]');
  process.exit(1);
}
process.exit(0);
