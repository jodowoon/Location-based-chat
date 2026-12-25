// 서버를 직접 다루는 사람만 할 수 있는 일. 화면에는 없다.
//   npm run admin -- code              운영자가 2단계 비밀번호를 처음 정할 때 넣는 번호를 본다
//   npm run admin -- unlock <번호>      2단계 비밀번호를 없애고 모든 기기를 로그아웃시킨다 (계정을 빼앗긴 사람을 본인 확인한 뒤에)
//   npm run admin -- unban <번호>       탈퇴한 번호에 걸린 이용 정지를 푼다 (가입해 있는 사람은 운영자 화면에서 푼다)
import * as auth from '../auth';
import * as db from '../db';

const [what, phone] = process.argv.slice(2);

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
} else {
  console.error('쓰는 법: npm run admin -- code | npm run admin -- unlock <휴대폰 번호> | npm run admin -- unban <휴대폰 번호>');
  process.exit(1);
}
process.exit(0);
