// 뚫으려는 사람의 눈으로 본다: 새어 나간 DB 파일, 다른 사이트에서 보낸 요청, 훔친 문자, 짐작하기, 안쪽 망 두드리기, 위치 긁어모으기.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { io } from 'socket.io-client';
import { lanIps } from '../../cert';
import { REACTIONS } from '../../../shared/types';
import { ADMIN_PHONE, ADMIN_PIN, AGREE, JPEG, METRICS, PG, WORKERS, base, check, connect, file, join, joinAdmin, newPhone, post, register, runTool, sleep, talk, tryConnect, until, type Client, type Stage } from './harness';

const HERE = { lat: 37.5665, lng: 126.978 };

/** Host 머리글까지 마음대로 정해서 보낸다 (fetch 로는 할 수 없다) */
const raw = (url: string, opts: https.RequestOptions = {}, body?: string) =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; bytes: Buffer }>((resolve, reject) => {
    const req = (url.startsWith('https') ? https : http).request(url, { agent: false, ...opts }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(parts).toString(), bytes: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    req.end(body);
  });

/** 머리글을 붙여 실시간 연결을 해 본다. 이어지면 true */
const canJoin = (extraHeaders: Record<string, string>, auth: object = {}) =>
  new Promise<boolean>((resolve) => {
    const s = io(base(), { auth, extraHeaders, transports: ['websocket'], forceNew: true, reconnection: false });
    s.once('init', () => (s.close(), resolve(true)));
    s.once('connect_error', () => (s.close(), resolve(false)));
  });

/** 문자 인증까지 마친 상태로 */
async function verified(phone: string, headers: Record<string, string> = {}) {
  const sent = await post('/api/auth/request', { phone });
  return post('/api/auth/verify', { phone, code: sent.body.devCode, requestId: sent.body.requestId }, headers);
}

export async function security(stage: Stage, httpsPort: number) {
  const { peek } = stage;
  const a = await join('가람');
  const b = await join('나래');
  const c = await join('다솔');
  const roomId = await talk(a, b);

  console.log('자료가 통째로 새어 나갔을 때');
  const secret = '비밀이야기-열두시에만나';
  const said = await a.ask('msg:send', { roomId, body: secret });
  const pic = await a.ask('msg:send', { roomId, kind: 'image', data: JPEG });
  const row = await peek.get('SELECT body, file_key FROM messages WHERE id = $1', said.message.id);
  const picRow = await peek.get('SELECT body, file_key FROM messages WHERE id = $1', pic.message.id);
  check('대화는 잠긴 채로 저장된다', said.message.body === secret && /^v1\.[\w-]+$/.test(row.body), row.body);
  check('사진 주소도 잠기고 알아볼 수 없는 값으로만 찾는다', picRow.body.startsWith('v1.') && /^[0-9a-f]{64}$/.test(picRow.file_key), picRow);
  check('생년월일도 잠긴 채로 저장된다', (await peek.get('SELECT birth_date FROM users WHERE id = $1', a.id)).birth_date.startsWith('v1.'));
  if (!PG) {
    const bytes = ['app.db', 'app.db-wal'].map((n) => fs.readFileSync(path.join(stage.dirs[0], n)));
    check('DB 파일을 통째로 뒤져도 대화가 나오지 않는다', bytes.every((x) => !x.includes(secret) && !x.includes('안녕하세요')));
    const loose = fs.readdirSync(stage.dirs[0]).filter((n) => fs.statSync(path.join(stage.dirs[0], n)).mode & 0o077);
    check('자료 폴더는 이 컴퓨터의 다른 계정이 읽을 수 없다', !loose.length && !(fs.statSync(stage.dirs[0]).mode & 0o077), loose);
    const stored = fs.readFileSync(path.join(stage.dirs[0], pic.message.body));
    check('대화 사진 파일도 잠긴 채로 저장된다', stored.subarray(0, 7).toString() === 'GYEOTF1' && !stored.includes('JFIF'));
  }
  const got = Buffer.from(await (await file(pic.message.body, b.token)).arrayBuffer());
  check('받는 사람에게는 풀려서 가고, 찍은 곳 정보는 지워져 있다', got.includes('JFIF') && got.subarray(-2).toString('hex') === 'ffd9' && !got.includes('GPS') && !got.includes('comment-secret'));
  check('남의 사진은 열 수 없고 로그인하지 않아도 마찬가지다', (await file(pic.message.body, c.token)).status === 404 && (await file(pic.message.body)).status === 401);
  const other = await talk(b, c);
  const moved = await b.ask('msg:send', { roomId: other, body: '원래 글' });
  await peek.run('UPDATE messages SET body = $1 WHERE id = $2', row.body, moved.message.id);
  const seen = (await c.ask('room:history', { roomId: other })).messages.at(-1);
  check('잠긴 글을 다른 방에 옮겨 붙여도 풀리지 않는다', seen.kind === 'deleted' && seen.body === '', seen);

  console.log('다른 사이트에서 보낸 요청');
  const evil = { Origin: 'https://evil.example.com' };
  check('다른 사이트의 화면이 보낸 요청은 받지 않는다', (await post('/api/auth/request', { phone: newPhone() }, evil)).status === 403 && (await post('/api/auth/logout', {}, { Origin: 'null' })).status === 403);
  check('다른 사이트의 화면은 실시간 연결도 할 수 없다', !(await canJoin(evil, { token: a.token })) && (await canJoin({ Origin: base() }, { token: a.token })) === (stage.dirs.length === 1));
  const local = base();
  check('모르는 이름으로 부르면 답하지 않는다', (await raw(`${local}/`, { headers: { Host: 'evil.example.com' } })).status === 421 && (await raw(`${local}/`, { headers: { Host: '192.168.0.1.evil.com' } })).status === 421);
  const page = await raw(`${local}/`);
  const policy = String(page.headers['content-security-policy']);
  check('화면은 자기 서버하고만 통신하고 다른 곳의 코드를 불러오지 않는다', /connect-src 'self' ws:\/\/127\.0\.0\.1:\d+;/.test(policy) && !/script-src[^;]*unsafe/.test(policy) && page.headers['x-frame-options'] === 'DENY', policy);
  check('수치는 주소에 적은 암호로는 볼 수 없다', (await raw(`${local}/metrics?token=${METRICS}`)).status !== 200);
  check('장소 검색은 로그인한 사람만 쓸 수 있다', (await raw(`${local}/api/geocode?q=x`)).status === 401);

  console.log('로그인 열쇠');
  const phone = newPhone();
  const mine = await register('라라', phone);
  const web = { Origin: local };
  const sent = await fetch(`${local}/api/auth/request`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...web }, body: JSON.stringify({ phone }) }).then((r) => r.json());
  const login = await fetch(`${local}/api/auth/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...web }, body: JSON.stringify({ phone, code: sent.devCode, requestId: sent.requestId }) });
  const cookie = login.headers.get('set-cookie') ?? '';
  const loginBody = await login.json();
  check('브라우저에는 화면의 코드가 읽을 수 없는 쿠키로만 열쇠를 준다', loginBody.me?.id === mine.me.id && !('token' in loginBody) && /^gyeot=[0-9a-f]{64};.*HttpOnly;.*SameSite=Strict/.test(cookie), { cookie, loginBody });
  const jar = { Cookie: cookie.split(';')[0] };
  check('쿠키로 접속할 수 있다', await canJoin(jar));
  const out = await post('/api/auth/logout', {}, jar);
  check('로그아웃하면 그 쿠키는 더 쓸 수 없다', out.status === 200 && !(await canJoin(jar)) && (await tryConnect(mine.token)) === null);
  check('시험 모드의 인증번호는 인터넷을 거쳐 온 사람에게 주지 않는다', (await post('/api/auth/request', { phone: newPhone() }, { 'X-Forwarded-For': '203.0.113.9' })).status === 403);

  console.log('문자 인증이 뚫렸을 때 (2단계 비밀번호)');
  const me = await connect(mine.token, mine.me.id);
  check('짐작하기 쉬운 숫자는 쓸 수 없다', (await Promise.all(['111111', '123456', '987654', '121212', '123123', '12345'].map((pin) => me.ask('pin:set', { pin })))).every((r) => !r.ok));
  const set = await me.ask('pin:set', { pin: '730518' });
  check('비밀번호를 정하면 켜진 것으로 보이고, 숫자는 저장되지 않는다', set.ok && set.me.hasPin === true && !(await peek.get('SELECT pin_hash FROM users WHERE id = $1', me.id)).pin_hash.includes('730518'), set);
  const half = (await verified(phone)).body;
  check('문자 인증만으로는 들어오지 못한다', !!half.pinTicket && !half.token && !half.me, half);
  check('비밀번호 표로 가입을 마칠 수도, 가입 표로 비밀번호를 물을 수도 없다', (await post('/api/auth/signup', { ticket: half.pinTicket, nickname: '몰래', agree: AGREE, birthDate: '1995-05-05' })).status !== 200 && (await post('/api/auth/pin', { ticket: (await verified(newPhone())).body.ticket, pin: '730518' })).status !== 200);
  const ok = await post('/api/auth/pin', { ticket: half.pinTicket, pin: '730518' });
  check('비밀번호까지 맞으면 들어온다', ok.status === 200 && ok.body.me?.id === me.id, ok.body);
  check('새 기기로 들어오면 쓰던 기기에 알린다', !!(await until(me, 'notice', (d) => d.security && /새 기기/.test(d.text))));
  check('지금 비밀번호를 모르면 바꾸거나 없앨 수 없다', (await me.ask('pin:set', { pin: '849201', current: '000000' })).ok === false && (await me.ask('pin:remove', {})).ok === false);
  await me.ask('pin:set', { pin: '730518', current: '730518' });
  await peek.run('DELETE FROM auth_sends');
  const guess = (await verified(phone)).body.pinTicket;
  const codes: string[] = [];
  for (let i = 0; i < 5; i++) codes.push((await post('/api/auth/pin', { ticket: guess, pin: `90210${i}` })).body.code);
  const late = await post('/api/auth/pin', { ticket: guess, pin: '730518' });
  check('다섯 번 틀리면 맞는 번호를 넣어도 한 시간 동안 열리지 않는다', codes.join() === 'pin_wrong,pin_wrong,pin_wrong,pin_wrong,pin_locked' && late.body.code === 'pin_locked', { codes, late: late.body });
  const reset = await post('/api/auth/pin-reset', { ticket: guess });
  check('초기화는 7일 뒤에 풀리고 본인에게 알린다', reset.body.resetAt > Date.now() + 6.9 * 86_400_000 && !!(await until(me, 'notice', (d) => /초기화/.test(d.text))), reset.body);
  await peek.run('UPDATE users SET pin_reset_at = $1 WHERE id = $2', Date.now() - 1, me.id);
  await peek.run('DELETE FROM auth_sends');
  check('기다린 시간이 지나면 문자 인증만으로 들어온다', !!(await verified(phone)).body.token);

  console.log('문자를 가로챈 사람이 계정을 통째로 차지하려는 것');
  await peek.run('DELETE FROM auth_sends');
  const owned = newPhone();
  const o1 = await register('주인', owned);
  const owner = await connect(o1.token, o1.me.id);
  await sleep(20);
  const t1 = (await verified(owned)).body;
  const thief = await connect(t1.token, o1.me.id);
  const kick = await thief.ask('device:remove', { others: true });
  check('방금 들어온 기기는 먼저 쓰던 기기를 내보낼 수 없다', kick.ok === false && kick.code === 'new_device' && owner.socket.connected, kick);
  await thief.ask('pin:set', { pin: '730518' });
  check('비밀번호가 새로 생기면 먼저 쓰던 기기에 알린다', !!(await until(owner, 'notice', (d) => d.security && /정했어요/.test(d.text))) && !thief.seen('notice').some((d) => /정했어요/.test(d.text)));
  check('비밀번호를 정해도 바로는 내보낼 수 없고, 정한 기기는 물리기를 쓸 수 없다', (await thief.ask('device:remove', { others: true })).ok === false && (await thief.ask('pin:undo')).ok === false);
  await post('/api/auth/pin-reset', { ticket: (await verified(owned)).body.pinTicket });
  await thief.ask('pin:check', { pin: '730518' });
  check('비밀번호를 다시 맞히는 것으로는 초기화 예약을 풀 수 없다', !!(await peek.get('SELECT pin_reset_at AS x FROM users WHERE id = $1', owner.id)).x);
  const undo = await owner.ask('pin:undo');
  await sleep(400);
  check('먼저 쓰던 기기는 남이 정한 비밀번호를 물리고 그 기기를 내보낼 수 있다', undo.ok && undo.me.hasPin === false && thief.socket.disconnected && owner.socket.connected && !!(await tryConnect(t1.token)), undo);
  await owner.ask('pin:set', { pin: '730518' });
  const unlock = await runTool(stage, 'admin.ts', ['unlock', owned]);
  check('본인 확인을 마친 계정은 서버에서 풀어 줄 수 있다', unlock.code === 0 && !!(await tryConnect(o1.token)) && !!(await verified(owned)).body.token, unlock.out);

  console.log('운영자 계정이 뚫렸을 때');
  const raider = await register('운영자', ADMIN_PHONE);
  const early = await connect(raider.token, raider.me.id);
  const noCode = [await early.ask('pin:set', { pin: '730518' }), await early.ask('pin:set', { pin: '730518', setup: '00000000' })];
  check('서버에서만 볼 수 있는 번호 없이는 운영자의 비밀번호를 정할 수 없다', noCode.every((r) => r.code === 'setup_code') && (await early.ask('admin:reports', {})).ok === false, noCode);
  const adm = await joinAdmin();
  await a.ask('report', { userId: b.id, reason: 'abuse', detail: '신고에적은내용', roomId });
  const rep = (await adm.ask('admin:reports', { open: true })).reports.find((r: any) => r.targetId === b.id);
  const full = (await adm.ask('admin:report', { id: rep.id })).report;
  const repRow = await peek.get('SELECT detail, evidence FROM reports WHERE id = $1', rep.id);
  check('신고 내용과 붙은 대화도 잠긴 채로 저장되고 운영자에게만 풀린다', repRow.detail.startsWith('v1.') && repRow.evidence.startsWith('v1.') && full.detail === '신고에적은내용' && full.evidence.some((m: any) => m.body === '네 안녕하세요'), repRow);
  const logs = (await adm.ask('admin:logs')).logs;
  check('운영자가 신고를 열어 본 것이 기록에 남는다', logs.some((l: any) => l.action === '신고 열람' && l.target === '나래'), logs);
  const adm2Login = await verified('01077770000');
  check('운영자 번호의 문자를 가로채도 2단계 비밀번호에서 막힌다', !!adm2Login.body.pinTicket && !adm2Login.body.token, adm2Login.body);
  await peek.run('UPDATE sessions SET pin_at = 0');
  const again = await connect(adm.token, adm.id);
  const shut = await again.ask('admin:reports', { open: true });
  check('비밀번호를 확인한 지 오래된 기기에서는 운영자 화면이 닫힌다', shut.ok === false && shut.code === 'pin_needed', shut);
  await again.ask('pin:check', { pin: ADMIN_PIN });
  check('다시 확인하면 열린다', (await again.ask('admin:reports', { open: true })).ok === true);
  const pad = (await post('/api/auth/pin', { ticket: adm2Login.body.pinTicket, pin: ADMIN_PIN })).body;
  const second = await connect(pad.token, adm.id);
  const before = await second.ask('admin:reports', { open: true });
  await again.ask('pin:set', { pin: ADMIN_PIN, current: ADMIN_PIN });
  await sleep(300);
  const after = await second.ask('admin:reports', { open: true });
  check('비밀번호를 바꾸면 다른 기기에서 예전에 확인한 것은 무효가 된다', before.ok === true && after.code === 'pin_needed' && (await again.ask('admin:reports', { open: true })).ok === true, after);
  second.socket.close();

  console.log('서버를 도구로 쓰려는 것');
  const keys = { p256dh: crypto.randomBytes(65).toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
  const targets = ['https://169.254.169.254/latest/meta-data', 'https://192.168.0.1/admin/panel', 'https://127.0.0.1:22/xxxxxxxxxx', 'https://fcm.googleapis.com.evil.com/send', 'https://a@fcm.googleapis.com/fcm/send', 'https://fcm.googleapis.com:8443/fcm/send', 'http://fcm.googleapis.com/fcm/send'];
  const subs = await Promise.all(targets.map((endpoint) => a.ask('push:subscribe', { endpoint, keys })));
  check('푸시 서비스가 아닌 주소로는 알림을 보내게 할 수 없다', subs.every((r) => !r.ok), subs);
  check('진짜 푸시 서비스의 주소는 받는다', (await Promise.all(['https://fcm.googleapis.com/fcm/send/abc', 'https://web.push.apple.com/QabcDEF'].map((endpoint) => a.ask('push:subscribe', { endpoint, keys })))).every((r) => r.ok));
  await peek.run('DELETE FROM push_subs');

  console.log('단체방에서 볼 수 없는 말을 캐내려는 것');
  const spot = { lat: 37.5665, lng: 126.978 };
  const gid = (await a.ask('group:create', { ...spot, title: '시청 산책' })).room.id;
  const old = (await a.ask('msg:send', { roomId: gid, body: '들어오기전비밀' })).message;
  await sleep(20);
  await b.ask('group:join', { roomId: gid, ...spot });
  await c.ask('group:join', { roomId: gid, ...spot });
  const dig = await b.ask('msg:send', { roomId: gid, body: '뭐라고 했어요?', replyTo: old.id });
  check('들어오기 전의 말은 답장으로도 볼 수 없다', dig.ok && !dig.message.replyTo, dig);
  check('들어오기 전의 말에는 공감할 수 없다', (await b.ask('msg:react', { id: old.id, emoji: REACTIONS[0] })).ok === false);
  const re = await a.ask('msg:send', { roomId: gid, body: '아까 그거요', replyTo: old.id });
  const live = await until(b, 'msg:new', (d) => d.message.id === re.message.id);
  const past = (await b.ask('room:history', { roomId: gid })).messages.find((m: any) => m.id === re.message.id);
  check('남이 인용해도 나중에 들어온 사람에게는 비어서 간다', re.message.replyTo.body === '들어오기전비밀' && live.message.replyTo.body === '' && live.patch.lastMessage.replyTo.body === '' && past.replyTo.body === '', { live, past });
  await b.ask('block', { userId: c.id });
  const hush = (await c.ask('msg:send', { roomId: gid, body: '차단한사람의말' })).message;
  const peekHush = await b.ask('msg:send', { roomId: gid, body: '뭐라고요', replyTo: hush.id });
  const seenLast = (await connect(b.token, b.id)).init.rooms.find((r) => r.id === gid)!;
  check('차단한 사이의 말은 답장으로도 목록 미리보기로도 보이지 않는다', !peekHush.message.replyTo && !JSON.stringify(seenLast).includes('차단한사람의말'), seenLast);

  console.log('위치와 접속 기록을 모으려는 것');
  b.socket.emit('loc:update', HERE);
  await b.ask('profile:update', { visibility: 'none' });
  const stranger = await join('마루');
  const peeked = await stranger.ask('user:get', { id: b.id });
  check('위치를 감춘 사람이 접속 중인지 낯선 사람은 알 수 없다', peeked.ok && peeked.online === false && peeked.lastSeenAt === null, peeked);
  const opened = await stranger.ask('room:open', { peerId: b.id });
  check('대화방을 혼자 열어 보는 것으로도 알 수 없다', opened.ok && opened.online === false && (await stranger.ask('user:get', { id: b.id })).online === false, opened);
  await b.ask('profile:update', { bio: '새 소개' });
  const b2 = await connect(b.token, b.id);
  check('그 방이 있어도 들고 나는 것이 전해지지 않는다', !stranger.seen('user:online').some((d) => d.id === b.id) && !(await connect(stranger.token, stranger.id)).init.online.includes(b.id));
  b2.socket.close();
  await b.ask('msg:send', { roomId: opened.room.id, body: '누구세요' });
  check('상대가 먼저 말을 건네면 그때부터 보인다', !!(await until(stranger, 'user:online', (d) => d.id === b.id && d.on)) && (await stranger.ask('user:get', { id: b.id })).online === true);
  await b.ask('block', { userId: stranger.id });
  check('나를 차단한 사람의 프로필은 열 수 없다', (await stranger.ask('user:get', { id: b.id })).ok === false);
  const sweep = async (x: Client) => {
    // 앞 화면과 조금씩 겹치게 민다
    for (let i = 0; i < 30; i++) x.socket.emit('map:view', { s: 33 + i * 0.15, w: 126, n: 33.2 + i * 0.15, e: 126.4, zoom: 15 });
    await sleep(500);
    return x.seen('notice').some((d) => /너무 빠르게/.test(d.text));
  };
  check('조금씩 겹치게 밀며 훑어도 멈춘다', await sweep(stranger));
  check('막힌 사람은 내 주변 목록으로도 새 지역을 볼 수 없다', (await stranger.ask('people:nearby', { lat: 35.1, lng: 129 })).ok === false);
  const twin = await connect(stranger.token, stranger.id);
  await sleep(200);
  check('연결을 하나 더 열어도 한도는 그대로다', (await twin.ask('people:nearby', { lat: 35.1, lng: 129 })).ok === false);
  twin.socket.close();
  const near = await join('바다');
  for (let i = 0; i < 80; i++) near.socket.emit('map:view', { s: 37.55 + i * 0.001, w: 126.96, n: 37.58 + i * 0.001, e: 127, zoom: 15 });
  await sleep(400);
  check('보던 곳 근처를 밀고 당기는 것은 막지 않는다', !near.seen('notice').some((d) => /너무 빠르게/.test(d.text)));

  if (httpsPort) await onLan(httpsPort, new URL(local).port);

  console.log('마구 짐작하기');
  let blocked = 0;
  for (let i = 0; i < 45; i++) {
    const p = newPhone();
    const { requestId } = (await post('/api/auth/request', { phone: p })).body;
    if ((await post('/api/auth/verify', { phone: p, code: '000000', requestId })).status === 429) blocked++;
  }
  check('한곳에서 여러 번호의 인증번호를 마구 맞춰 보면 막는다', blocked > 0 && blocked < 10, blocked);
  let refused = 0;
  for (let i = 0; i < 240 * WORKERS * stage.dirs.length + 300 && !refused; i += 50) {
    const rs = await Promise.all(Array.from({ length: 50 }, () => fetch(`${base()}/api/geocode?q=x`, { headers: { Connection: 'close' } }).then((r) => r.status)));
    refused += rs.filter((s) => s === 429).length;
  }
  check('한곳에서 요청을 쏟아 내면 막는다', refused > 0);

  for (const x of [a, b, c, me, adm, again, stranger, near]) x.socket.close();
}

/** 같은 와이파이의 휴대폰에서 들어왔을 때 */
async function onLan(httpsPort: number, httpPort: string) {
  const ip = lanIps()[0];
  if (!ip) return console.log('  (와이파이에 이어져 있지 않아 휴대폰 접속은 확인하지 못했습니다)');
  console.log('같은 와이파이의 휴대폰');
  const plain = `http://${ip}:${httpPort}`;
  const safe = `https://${ip}:${httpsPort}`;
  const first = await raw(`${plain}/`);
  check('암호화되지 않은 주소로 들어오면 설치 안내로 보낸다', first.status === 302 && first.headers.location === '/install');
  const guide = await raw(`${plain}/install`);
  check('설치 안내에 인증서와 보안 주소, 대조할 지문이 있다', guide.status === 200 && guide.text.includes('/gyeot-ca.crt') && guide.text.includes(safe) && /([0-9A-F]{2}[: ]){31}[0-9A-F]{2}/.test(guide.text), guide.text.slice(-900));
  const asked = await raw(`${plain}/api/auth/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, JSON.stringify({ phone: newPhone() }));
  check('암호화되지 않은 주소로는 인증번호도 대화도 오가지 않는다', asked.status === 403 && !(await new Promise((r) => {
    const s = io(plain, { transports: ['websocket'], reconnection: false, forceNew: true });
    s.once('connect_error', () => (s.close(), r(false)));
    s.once('connect', () => (s.close(), r(true)));
  })));
  const der = (await raw(`${plain}/gyeot-ca.crt`)).bytes;
  const ca = new crypto.X509Certificate(der);
  const trusted = await raw(`${safe}/`, { ca: ca.toString(), rejectUnauthorized: true }).then((r) => r.status, (e) => String(e));
  check('인증서를 설치한 기기는 경고 없이 접속한다', trusted === 200, trusted);
  check('설치하지 않은 기기는 믿지 않는다', /self|issuer|verify/i.test(await raw(`${safe}/`, { rejectUnauthorized: true }).then(() => 'ok', (e) => String(e))));
  const phone = newPhone();
  const hdr = { 'Content-Type': 'application/json', Origin: safe };
  const call = (p: string, body: object) => raw(safe + p, { method: 'POST', headers: hdr, ca: ca.toString() }, JSON.stringify(body));
  const { devCode: code, requestId } = JSON.parse((await call('/api/auth/request', { phone })).text);
  const { ticket } = JSON.parse((await call('/api/auth/verify', { phone, code, requestId })).text);
  const up = await call('/api/auth/signup', { ticket, nickname: '휴대폰', agree: AGREE, birthDate: '1995-05-05' });
  check('보안 주소의 쿠키는 그 주소의 https 에서만 쓰인다', /^__Host-gyeot=\w+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/.test(String(up.headers['set-cookie']?.[0])), up.headers['set-cookie']);
}
