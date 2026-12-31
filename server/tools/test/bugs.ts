// 한 번 났던 문제가 다시 나지 않는지 본다. 저마다 실제로 있었던 버그나 허점이다.
import fs from 'node:fs';
import path from 'node:path';
import { io } from 'socket.io-client';
import { AGREE, JPEG, PG, base, befriend, check, connect, file, join, joinAdmin, newPhone, openPushService, post, register, runTool, sleep, talk, until, type Client, type Stage } from './harness';

const HERE = { lat: 35.8242, lng: 127.148 };
const PHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1';

/** 휴대폰처럼 접속한다 */
async function onPhone(token: string) {
  const s = io(base(), { auth: { token }, extraHeaders: { 'User-Agent': PHONE_UA }, transports: ['websocket'], forceNew: true });
  await new Promise((r) => s.once('init', r));
  return s;
}
const unread = async (token: string, id: string, roomId: string) => {
  const c = await connect(token, id);
  const n = c.init.rooms.find((r) => r.id === roomId)?.unread;
  c.socket.close();
  return n;
};
const spotOf = (viewer: Client, id: string) => {
  let at: [number, number] | null = null;
  for (const d of viewer.seen('map:delta')) {
    if (d.reset) at = null;
    for (const u of d.up) if (u.id === id) at = [u.lat, u.lng];
    for (let i = 0; i < (d.mv?.length ?? 0); i += 3) if (d.mv[i] === id) at = [d.mv[i + 1], d.mv[i + 2]];
    if (d.rm.includes(id)) at = null;
  }
  return at;
};

export async function bugs(stage: Stage) {
  const { peek } = stage;
  const [a, b, c] = await Promise.all([join('하나'), join('두리'), join('세찬')]);
  const roomAB = await talk(a, b);

  console.log('멀쩡한 말과 금지어');
  /** 친구가 아닌 사람에게 보내 본다. 막히면 null */
  const said = async (body: string) => ((await a.ask('msg:send', { roomId: roomAB, body })).message?.body ?? null) as string | null;
  for (const text of ['다시 발표할게요', '혹시 발 아파요?', '어디야? 동네야?', '병 신고했어', '기존 나무', '동시발생', '생존나이']) check(`"${text}" 는 그대로 간다`, (await said(text)) === text);
  for (const text of ['씨발', '씨.발', '시1발', '시 발', '씨\u200b발', '이 병신아', '씨발'.normalize('NFD')]) check(`${JSON.stringify(text)} 는 막는다`, (await said(text)) === null);

  console.log('남인 척하는 이름');
  const rename = (nickname: string) => a.ask('profile:update', { nickname });
  check('"곁 보안 알림" 같은 이름은 쓸 수 없다', !(await rename('곁 보안 알림')).ok && !(await rename('운 영.자')).ok && !(await rename('관리자')).ok);
  check('보이지 않는 글자는 이름에서 뺀다', (await rename('하\u202e나\u200b')).me?.nickname === '하나' && !(await rename('\u3164\u200b')).ok);
  check('이어 붙인 이모티콘은 그대로 둔다', (await rename('👨‍👩‍👧 가족')).me?.nickname === '👨‍👩‍👧 가족');
  await rename('하나');

  console.log('인증번호');
  const victim = newPhone();
  const mine = (await post('/api/auth/request', { phone: victim })).body;
  for (let i = 0; i < 6; i++) await post('/api/auth/verify', { phone: victim, code: '000000', requestId: 'A'.repeat(22) });
  check('부탁한 화면이 아니면 맞는 번호도 통하지 않는다', (await post('/api/auth/verify', { phone: victim, code: mine.devCode })).status === 400);
  check('남이 여러 번 틀려도 내 인증번호는 살아 있다', !!(await post('/api/auth/verify', { phone: victim, code: mine.devCode, requestId: mine.requestId })).body.ticket);

  console.log('읽음');
  await b.ask('msg:read', { roomId: roomAB });
  await sleep(100);
  await a.ask('msg:send', { roomId: roomAB, body: '봤어?' });
  await b.ask('msg:send', { roomId: roomAB, body: '끊긴 동안 써 둔 글' });
  check('글을 보냈다고 못 본 글이 읽음이 되지 않는다', (await unread(b.token, b.id, roomAB)) === 1);
  const ring = await a.ask('call:invite', { peerId: b.id, kind: 'audio' });
  await b.ask('call:accept', { callId: ring.callId });
  await b.ask('call:end', { callId: ring.callId });
  await sleep(150);
  check('통화를 끝내도 못 본 글은 그대로 남는다', (await unread(b.token, b.id, roomAB)) === 2);
  await b.ask('msg:read', { roomId: roomAB });
  await sleep(100);
  const ring2 = await a.ask('call:invite', { peerId: b.id, kind: 'audio' });
  const accepted = await b.ask('call:accept', { callId: ring2.callId });
  await b.ask('call:end', { callId: ring2.callId });
  await sleep(150);
  check('방금 끝낸 통화는 안 읽은 대화로 세지 않는다', (await unread(b.token, b.id, roomAB)) === 0);
  check('통화할 때마다 중계 서버 암호를 새로 준다', !!accepted.iceServers?.some((s: { credential?: string }) => s.credential));

  console.log('통화');
  let barred = 0;
  for (let i = 0; i < 8; i++) {
    const r = await a.ask('call:invite', { peerId: b.id, kind: 'audio' });
    if (r.ok) await a.ask('call:end', { callId: r.callId });
    else barred++;
  }
  check('걸고 끊기를 되풀이하면 막는다', barred > 0, barred);
  const [x, y] = await Promise.all([join('엑스'), join('와이')]);
  const roomXY = await talk(x, y);
  const live = await x.ask('call:invite', { peerId: y.id, kind: 'audio' });
  await y.ask('call:accept', { callId: live.callId });
  await peek.run("UPDATE calls SET from_socket = 'gone-1', to_socket = 'gone-2' WHERE id = $1", live.callId); // 끊긴 것을 아무도 처리하지 못했다
  let freed = false;
  for (let i = 0; i < 40 && !freed; i++) {
    await sleep(250);
    freed = !(await peek.get('SELECT 1 AS x FROM calls WHERE id = $1', live.callId));
  }
  check('주인을 잃은 통화도 정리되어 다시 걸 수 있다', freed && (await x.ask('call:invite', { peerId: y.id, kind: 'audio' })).ok === true);

  console.log('지도');
  await b.ask('profile:update', { visibility: 'all' });
  b.socket.emit('loc:update', HERE);
  await sleep(400);
  const tight = (d: number) => ({ s: HERE.lat - d, n: HERE.lat + d, w: HERE.lng - d, e: HERE.lng + d, zoom: 12 });
  c.socket.emit('map:view', tight(0.0004));
  const { clusters } = (await c.waitFor('map:clusters'))!;
  const off = clusters[0] ? Math.max(Math.abs(clusters[0][0] - HERE.lat), Math.abs(clusters[0][1] - HERE.lng)) : -1;
  check('축소한 척 좁게 들여다봐도 한 사람의 정확한 자리는 나오지 않는다', clusters.length === 1 && off > 1e-5 && off < 0.006 && Math.abs(clusters[0][0] / 0.0025 - Math.round(clusters[0][0] / 0.0025)) < 1e-6, clusters);

  c.socket.emit('map:view', { s: 35.8, w: 127.1, n: 35.85, e: 127.2, zoom: 15 });
  const phone = await onPhone(b.token);
  phone.emit('loc:update', { lat: 35.83, lng: 127.15 });
  await sleep(1300);
  b.socket.emit('loc:update', HERE);
  await sleep(1300);
  check('휴대폰이 위치를 알려 오는 동안 집 컴퓨터의 위치로 덮어쓰지 않는다', spotOf(c, b.id)?.[0] === 35.83, spotOf(c, b.id));
  phone.emit('loc:stop');
  b.socket.emit('loc:stop');
  await sleep(1500);
  check('위치 권한을 끄면 지도에서 곧바로 내려간다', spotOf(c, b.id) === null, spotOf(c, b.id));
  phone.close();
  const moving = await connect(b.token, b.id);
  moving.socket.emit('loc:update', HERE);
  await sleep(1300);
  const shown = spotOf(c, b.id) !== null;
  moving.socket.close();
  const resumed = await connect(b.token, b.id);
  resumed.socket.emit('loc:stop');
  await sleep(1500);
  check('끊겼다 다시 이어진 직후에 권한을 꺼도 내려간다', shown && spotOf(c, b.id) === null, [shown, spotOf(c, b.id)]);
  resumed.socket.close();

  console.log('프로필을 두 기기에서 함께 고칠 때');
  const pc = await connect(b.token, b.id);
  await Promise.all([pc.ask('profile:update', { avatar: JPEG }), b.ask('profile:update', { visibility: 'none' })]);
  const after = await peek.get<{ visibility: string; avatar: string | null }>('SELECT visibility, avatar FROM users WHERE id = $1', b.id);
  check('비공개로 바꾼 것이 되돌아가지 않는다', after?.visibility === 'none' && !!after.avatar, after);
  pc.socket.close();

  console.log('탈퇴');
  const phoneD = newPhone();
  const d1 = await register('주인', phoneD);
  const d2 = await register('주인', phoneD);
  const thief = await connect(d2.token, d2.me.id);
  const refused = await thief.ask('account:delete');
  check('방금 들어온 기기로는 계정을 지울 수 없다', !refused.ok && refused.code === 'new_device', refused);
  const owner = await connect(d1.token, d1.me.id);
  await owner.ask('pin:set', { pin: '739154' });
  check('2단계 비밀번호를 정했으면 맞혀야 탈퇴할 수 있다', (await owner.ask('account:delete')).code === 'pin_needed' && !(await owner.ask('account:delete', { pin: '000000' })).ok && (await owner.ask('account:delete', { pin: '739154' })).ok);
  owner.socket.close();
  thief.socket.close();

  console.log('비밀번호 초기화를 부탁받은 주인');
  const phoneP = newPhone();
  const p1 = await register('핀주인', phoneP);
  const p = await connect(p1.token, p1.me.id);
  await p.ask('pin:set', { pin: '739154' });
  p.socket.close();
  const again = (await post('/api/auth/request', { phone: phoneP })).body;
  const { pinTicket } = (await post('/api/auth/verify', { phone: phoneP, code: again.devCode, requestId: again.requestId })).body;
  await post('/api/auth/pin-reset', { ticket: pinTicket });
  const back = await connect(p1.token, p1.me.id);
  check('다음에 접속하면 알려 준다', !!back.init.me.pinResetAt && !!(await until(back, 'notice', (n) => n.security && /풀려요/.test(n.text))));
  check('바로 취소할 수 있다', (await back.ask('pin:keep')).me?.pinResetAt === null);
  back.socket.close();

  console.log('운영자의 조치');
  const adm = await joinAdmin();
  const openId = async (targetId: string) => (await peek.get<{ id: string }>("SELECT id FROM reports WHERE target_id = $1 AND status = 'open' ORDER BY created_at LIMIT 1", targetId))!.id;
  const phoneM = newPhone();
  const bad = await connect(...((r) => [r.token, r.me.id] as const)(await register('말썽', phoneM)));
  await a.ask('report', { userId: bad.id, reason: 'abuse' });
  await c.ask('report', { userId: bad.id, reason: 'abuse' });
  await x.ask('report', { userId: bad.id, reason: 'abuse' });
  bad.socket.close();
  await sleep(300);
  await adm.ask('admin:resolve', { id: await openId(bad.id), action: 'warn' });
  const bad2 = await connect(bad.token, bad.id);
  check('접속해 있지 않을 때 준 경고도 다음에 들어오면 뜬다', !!(await until(bad2, 'notice', (n) => n.keep && /경고/.test(n.text))));
  bad2.socket.close();
  await adm.ask('admin:resolve', { id: await openId(bad.id), action: 'ban' });
  await adm.ask('admin:resolve', { id: await openId(bad.id), action: 'suspend7' });
  const until1 = (await peek.get<{ suspended_until: number }>('SELECT suspended_until FROM users WHERE id = $1', bad.id))!.suspended_until;
  check('영구 정지가 다른 신고 때문에 7일로 줄지 않는다', until1 > Date.now() + 365 * 86_400_000, until1);

  const phoneR = newPhone();
  const runner = await connect(...((r) => [r.token, r.me.id] as const)(await register('도망', phoneR)));
  await a.ask('report', { userId: runner.id, reason: 'abuse' });
  await runner.ask('account:delete');
  await adm.ask('admin:resolve', { id: await openId(runner.id), action: 'ban' });
  const rejoin = async () => {
    const s = (await post('/api/auth/request', { phone: phoneR })).body;
    const v = (await post('/api/auth/verify', { phone: phoneR, code: s.devCode, requestId: s.requestId })).body;
    return post('/api/auth/signup', { ticket: v.ticket, nickname: '새이름', agree: AGREE, birthDate: '1995-05-05' });
  };
  const denied = await rejoin();
  check('신고당한 뒤 탈퇴하고 다시 가입해도 정지를 피할 수 없다', denied.status === 403 && !!denied.body.suspended, denied.body);
  await runTool(stage, 'admin.ts', ['unban', phoneR]);
  check('서버를 다루는 사람은 그 번호를 풀어 줄 수 있다', !!(await rejoin()).body.token);
  for (const word of ['constructor', '__proto__']) await adm.ask('admin:word', { word });
  check('어떤 말을 금지어로 넣어도 거르기가 망가지지 않는다', (await said('씨발')) === null && (await said('constructor')) === null);

  console.log('알림');
  const push = await openPushService(3998);
  const [m, n] = await Promise.all([join('모아'), join('나래')]);
  const roomMN = await befriend(m, n);
  await n.ask('push:subscribe', push.subFor('/old-phone'));
  n.socket.close();
  await sleep(300);
  await m.ask('msg:send', { roomId: roomMN, body: '첫 글' });
  await sleep(500);
  const before = push.pushed.length;
  await peek.run('UPDATE sessions SET last_seen_at = 1 WHERE user_id = $1', n.id);
  await m.ask('msg:send', { roomId: roomMN, body: '비밀 이야기' });
  await sleep(500);
  check('로그인이 끝난 기기에는 대화 알림이 가지 않는다', before === 1 && push.pushed.length === 1, [before, push.pushed.length]);
  push.close();

  console.log('남은 파일');
  if (!PG) {
    const dir = path.join(stage.dirs[0], 'uploads', 'chat');
    const url = (await x.ask('msg:send', { roomId: roomXY, kind: 'image', data: JPEG })).message.body as string;
    fs.writeFileSync(path.join(dir, 'lonely-file-1234567890.jpg'), 'x');
    await sleep(2500);
    check('어느 대화에도 없는 사진은 지우고, 대화에 있는 사진은 둔다', !fs.existsSync(path.join(dir, 'lonely-file-1234567890.jpg')) && (await file(url, x.token)).status === 200);
  }

  console.log('엉뚱한 웹 요청');
  const broken = await fetch(`${base()}/api/auth/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"phone":' });
  const text = await broken.text();
  check('깨진 요청에 서버의 폴더나 호출 내역을 보여 주지 않는다', broken.status === 400 && !/node_modules|Users|at /.test(text), text);

  // 프로세스가 끝날 때(새 판을 올릴 때) 화면이 스스로 다시 붙는지. 맨 끝에 한다
  const why = new Promise<string>((r) => a.socket.once('disconnect', r));
  stage.servers.forEach((s) => s.kill());
  check('서버를 껐다 켜면 화면이 스스로 다시 붙을 수 있게 끊는다', /transport/.test(await why), await why);
  for (const s of [a, b, c, x, y, m, adm]) s.socket.close();
}
