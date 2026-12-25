// 서버 규칙을 화면 없이 확인한다: npm test
// 임시 폴더에 서버를 띄우고(24시간을 6초로 줄여서, 작업 프로세스 셋으로) 사용자들이 실제로 주고받게 한다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import Database from 'better-sqlite3';
import { io, type Socket } from 'socket.io-client';
import type { InitPayload, MapDelta, Room } from '../../shared/types';

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const TTL = 6000;
const ADMIN_PHONE = '01077770000';
const METRICS = 'metrics-test-token';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'locchat-test-'));

const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HTTPS_PORT: '0',
    DATA_DIR: dataDir,
    TTL_MS: String(TTL),
    PURGE_INTERVAL_MS: '300',
    NODE_ENV: 'test',
    WORKERS: '3',
    ADMIN_PHONES: ADMIN_PHONE,
    METRICS_TOKEN: METRICS,
    BACKUP_HOUR: '-1',
    QUIET: '1',
    NODE_TLS_REJECT_UNAUTHORIZED: '0', // 아래의 가짜 푸시 서비스(자체 서명)에 보낼 수 있게 — 시험에서만
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) passed++;
  else failures.push(`${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`);
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function post(pathname: string, body: unknown) {
  const res = await fetch(BASE + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const AGREE = { terms: true, privacy: true, location: true, age14: true };
const CONSENT = { birthDate: '1995-05-05', agree: AGREE };
/** 오늘 기준으로 만 n세가 되는 생일(어제가 생일) */
function birthFor(age: number) {
  const k = new Date(Date.now() + 9 * 3600_000 - 86_400_000);
  return `${k.getUTCFullYear() - age}-${String(k.getUTCMonth() + 1).padStart(2, '0')}-${String(k.getUTCDate()).padStart(2, '0')}`;
}

let phoneSeq = 0;
const newPhone = () => `010${10000000 + ++phoneSeq}`;

/** 휴대폰 인증을 거쳐 가입(또는 로그인)한다. 시험 모드라 인증번호가 응답에 실려 온다 */
async function register(nickname: string, phone = newPhone(), birthDate = CONSENT.birthDate) {
  const sent = await post('/api/auth/request', { phone });
  const verified = await post('/api/auth/verify', { phone, code: sent.body.devCode });
  if (verified.body.token) return verified.body as { token: string; me: { id: string; phoneTail: string } };
  const signed = await post('/api/auth/signup', { ticket: verified.body.ticket, nickname, agree: AGREE, birthDate });
  return signed.body as { token: string; me: { id: string; phoneTail: string } };
}

interface Client {
  id: string;
  token: string;
  socket: Socket;
  init: InitPayload;
  events: { name: string; data: any }[];
  ask: (event: string, data?: unknown) => Promise<any>;
  waitFor: (name: string, ms?: number) => Promise<any>;
  seen: (name: string) => any[];
}

async function connect(token: string, id: string): Promise<Client> {
  const socket = io(BASE, { auth: { token }, transports: ['websocket'], forceNew: true });
  const events: Client['events'] = [];
  socket.onAny((name, data) => events.push({ name, data }));
  const init = await new Promise<InitPayload>((resolve, reject) => {
    socket.once('init', resolve);
    socket.once('connect_error', reject);
  });
  const taken = new Map<string, number>();
  const seen = (name: string) => events.filter((e) => e.name === name).map((e) => e.data);
  return {
    id,
    token,
    socket,
    init,
    events,
    seen,
    ask: (event, data = {}) => socket.timeout(3000).emitWithAck(event, data),
    // 아직 꺼내 보지 않은 알림 가운데 가장 오래된 것을 돌려준다 (먼저 도착해 있어도 놓치지 않는다)
    async waitFor(name, ms = 3000) {
      const start = Date.now();
      const at = taken.get(name) ?? 0;
      while (Date.now() - start < ms) {
        const all = seen(name);
        if (all.length > at) {
          taken.set(name, at + 1);
          return all[at];
        }
        await sleep(20);
      }
      return null;
    },
  };
}

/** 조건에 맞는 알림이 올 때까지 기다린다 */
async function until(c: Client, name: string, match: (d: any) => boolean, ms = 3000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const hit = c.seen(name).find(match);
    if (hit) return hit;
    await sleep(20);
  }
  return null;
}

async function run() {
  await new Promise<void>((resolve) => server.stdout.on('data', (b) => String(b).includes('http://') && resolve()));

  console.log('휴대폰 인증');
  check('휴대폰 번호가 아니면 거절', (await post('/api/auth/request', { phone: '02-123-4567' })).status === 400);
  const phoneA = '010-1234-5678';
  const sent = await post('/api/auth/request', { phone: phoneA });
  check('인증번호를 요청하면 6자리가 발급된다', sent.status === 200 && /^\d{6}$/.test(sent.body.devCode), sent.body);
  check('곧바로 다시 요청하면 잠시 기다리게 한다', (await post('/api/auth/request', { phone: '+82 10 1234 5678' })).status === 429);
  const wrongCode = sent.body.devCode === '000000' ? '111111' : '000000';
  const wrong = await post('/api/auth/verify', { phone: phoneA, code: wrongCode });
  check('틀린 인증번호는 거절', wrong.status === 400 && !wrong.body.token && !wrong.body.ticket);
  const verified = await post('/api/auth/verify', { phone: phoneA, code: sent.body.devCode });
  check('처음 온 번호는 닉네임을 정하러 간다', verified.status === 200 && !!verified.body.ticket && !verified.body.token);
  check('한 번 쓴 인증번호는 다시 쓸 수 없다', (await post('/api/auth/verify', { phone: phoneA, code: sent.body.devCode })).status === 400);
  check('빈 닉네임으로는 가입할 수 없다', (await post('/api/auth/signup', { ticket: verified.body.ticket, nickname: ' ', ...CONSENT })).status === 400);
  const noAgree = await post('/api/auth/signup', { ticket: verified.body.ticket, nickname: '가람', birthDate: '1995-05-05', agree: { ...AGREE, location: false } });
  check('필수 약관 가운데 하나라도 빠지면 가입할 수 없다', noAgree.status === 400 && !noAgree.body.token, noAgree.body);
  const noBirth = await post('/api/auth/signup', { ticket: verified.body.ticket, nickname: '가람', agree: AGREE, birthDate: '2001-02-30' });
  check('없는 날짜는 생년월일로 받지 않는다', noBirth.status === 400 && noBirth.body.code !== 'underage', noBirth.body);
  const badName = await post('/api/auth/signup', { ticket: verified.body.ticket, nickname: '씨.발', ...CONSENT });
  check('부적절한 말이 든 닉네임은 받지 않는다', badName.status === 400, badName.body);
  const kid = await post('/api/auth/signup', { ticket: verified.body.ticket, nickname: '어린이', agree: AGREE, birthDate: birthFor(13) });
  check('만 14세 미만은 가입할 수 없다', kid.status === 400 && kid.body.code === 'underage' && !kid.body.token, kid.body);
  check('만 14세 미만으로 확인되면 쓰던 표도 사라진다', (await post('/api/auth/signup', { ticket: verified.body.ticket, nickname: '어린이', ...CONSENT })).status === 400);
  const exact = await register('열네살', undefined, birthFor(14));
  check('만 14세가 된 날부터는 가입할 수 있다', !!exact.token);
  const v2 = await post('/api/auth/verify', { phone: '01099990000', code: (await post('/api/auth/request', { phone: '01099990000' })).body.devCode });
  const signed = await post('/api/auth/signup', { ticket: v2.body.ticket, nickname: '가람', ...CONSENT });
  check('닉네임을 정하면 가입이 끝난다', signed.status === 200 && !!signed.body.token && signed.body.me.phoneTail === '0000', signed.body);
  check('가입에 쓴 표는 다시 쓸 수 없다', (await post('/api/auth/signup', { ticket: v2.body.ticket, nickname: '또', ...CONSENT })).status === 400);
  const ra = signed.body as { token: string; me: { id: string } };

  const locked = newPhone();
  const lockCode = (await post('/api/auth/request', { phone: locked })).body.devCode;
  const miss = lockCode === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) await post('/api/auth/verify', { phone: locked, code: miss });
  check('다섯 번 틀리면 맞는 번호도 받지 않는다', (await post('/api/auth/verify', { phone: locked, code: lockCode })).status === 429);

  console.log('가입과 접속');
  const rb = await register('나래');
  check('가입하면 열쇠를 받는다', !!ra.token && !!rb.token);
  const rejected = await new Promise<boolean>((resolve) => {
    const s = io(BASE, { auth: { token: 'nope' }, transports: ['websocket'], forceNew: true });
    s.once('connect_error', () => (s.close(), resolve(true)));
    s.once('connect', () => (s.close(), resolve(false)));
  });
  check('열쇠가 틀리면 접속 거절', rejected);

  const a = await connect(ra.token, ra.me.id);
  const b = await connect(rb.token, rb.me.id);
  check('접속하면 처음 상태를 받는다', a.init.me.id === a.id && a.init.rooms.length === 0 && a.init.ttlMs === TTL);
  check('가입할 때 동의했으므로 다시 묻지 않는다', a.init.me.needsConsent === false && a.init.me.needsBirthDate === false && a.init.me.isAdmin === false);
  const seenWorkers = new Set<number>();
  for (let i = 0; i < 12; i++) seenWorkers.add(((await (await fetch(`${BASE}/healthz`)).json()) as any).worker);
  check('요청을 여러 작업 프로세스가 나눠 받는다', seenWorkers.size >= 2, [...seenWorkers]);

  console.log('지도');
  a.socket.emit('loc:update', { lat: 37.5665, lng: 126.978 });
  b.socket.emit('loc:update', { lat: 37.567, lng: 126.979 });
  await sleep(450); // 다른 프로세스에 붙은 사람의 위치는 0.2초마다 묶여서 전해진다
  a.socket.emit('map:view', { s: 37.55, w: 126.96, n: 37.58, e: 127.0, zoom: 15 });
  const d1 = (await a.waitFor('map:delta')) as MapDelta;
  check('확대하면 근처 사람이 프로필과 함께 보인다', d1?.up.length === 1 && d1.up[0].id === b.id && d1.up[0].p?.nickname === '나래', d1);
  check('나 자신은 목록에 없다', !d1?.up.some((u) => u.id === a.id));

  await sleep(450);
  b.socket.emit('loc:update', { lat: 37.5672, lng: 126.9792 });
  const d2 = (await a.waitFor('map:delta', 2500)) as MapDelta;
  check(
    '상대가 움직이면 바뀐 위치만 짧게 온다(프로필은 다시 오지 않는다)',
    d2?.up.length === 0 && d2.mv?.length === 3 && d2.mv[0] === b.id && d2.mv[1] === 37.5672 && d2.mv[2] === 126.9792,
    d2,
  );

  a.socket.emit('map:view', { s: 33, w: 124, n: 39, e: 132, zoom: 7 });
  const c1 = await a.waitFor('map:clusters');
  check('축소하면 사람 수 묶음만 온다', c1?.clusters.length === 1 && c1.clusters[0][2] === 1, c1);

  a.socket.emit('map:view', { s: 35.0, w: 129.0, n: 35.2, e: 129.2, zoom: 15 });
  const d3 = (await a.waitFor('map:delta')) as MapDelta;
  check('다른 지역으로 옮기면 그 지역만 본다', d3?.reset === true && d3.up.length === 0, d3);

  console.log('대화방과 친구 조건');
  const opened = await a.ask('room:open', { peerId: b.id });
  const roomId: string = opened.room?.id;
  check('대화하기를 누르면 방이 생긴다', opened.ok && !!roomId && opened.room.canFriend === false);
  const again = await a.ask('room:open', { peerId: b.id });
  check('같은 상대에게는 방이 하나', again.room?.id === roomId);

  const early = await a.ask('friend:request', { userId: b.id });
  check('대화가 오가기 전에는 친구 추가가 막힌다', early.ok === false, early);

  const s1 = await a.ask('msg:send', { roomId, body: '안녕하세요!' });
  const got = await b.waitFor('msg:new');
  check('보낸 대화가 상대에게 바로 간다', s1.ok && got?.message.body === '안녕하세요!' && got.room.unread === 1, got);
  const oneSided = await b.ask('friend:request', { userId: a.id });
  check('한쪽만 말한 상태에서도 아직 막힌다', oneSided.ok === false);

  check('글 대화는 종류가 text 로 온다', got?.message.kind === 'text');
  const s2 = await b.ask('msg:send', { roomId, body: '반가워요' });
  check('서로 한 번씩 말하면 친구 추가가 열린다', s2.room?.canFriend === true);
  const outsider = await register('다솜');
  const c = await connect(outsider.token, outsider.me.id);
  const peek = await c.ask('room:history', { roomId });
  const inject = await c.ask('msg:send', { roomId, body: '끼어들기' });
  check('남의 대화방은 읽지도 쓰지도 못한다', peek.ok === false && inject.ok === false);

  await b.ask('msg:read', { roomId });
  const read = await a.waitFor('msg:read');
  check('읽으면 상대에게 읽음이 간다', read?.roomId === roomId);

  const req = await a.ask('friend:request', { userId: b.id });
  const reqIn = await b.waitFor('friend:request');
  check('친구 요청이 상대에게 간다', req.state === 'sent' && reqIn?.from.id === a.id);
  await b.ask('friend:accept', { userId: a.id });
  const added = await a.waitFor('friend:added');
  check('수락하면 서로 친구가 된다', added?.friend.id === b.id);

  console.log('통화');
  const inv = await a.ask('call:invite', { peerId: b.id, kind: 'video' });
  const incoming = await b.waitFor('call:incoming');
  check('전화를 걸면 상대에게 벨이 울린다', inv.ok && incoming?.callId === inv.callId && incoming.kind === 'video');
  a.socket.emit('call:signal', { callId: inv.callId, data: { sdp: 'too-early' } });
  await sleep(250);
  check('수락 전에는 연결 정보가 전달되지 않는다', b.seen('call:signal').length === 0);
  await b.ask('call:accept', { callId: inv.callId });
  check('수락하면 건 사람에게 알려진다', !!(await a.waitFor('call:accepted')));
  a.socket.emit('call:signal', { callId: inv.callId, data: { sdp: 'offer' } });
  const sig = await b.waitFor('call:signal');
  check('수락한 뒤에는 연결 정보가 오간다', sig?.data.sdp === 'offer');
  await b.ask('call:end', { callId: inv.callId });
  check('끊으면 상대도 끝난다', (await a.waitFor('call:closed'))?.reason === 'ended');
  const logEnded = await until(a, 'msg:new', (d) => d.message.kind === 'call');
  const ended = logEnded ? JSON.parse(logEnded.message.body) : null;
  check('통화가 끝나면 대화방에 통화 기록이 남는다', ended?.result === 'ended' && ended.kind === 'video' && ended.sec >= 1 && logEnded.message.senderId === a.id, ended);

  const inv2 = await a.ask('call:invite', { peerId: b.id, kind: 'audio' });
  await b.ask('call:reject', { callId: inv2.callId });
  check('거절하면 연결되지 않는다', (await a.waitFor('call:closed'))?.reason === 'rejected');
  check('거절한 전화도 기록된다', !!(await until(b, 'msg:new', (d) => d.message.kind === 'call' && JSON.parse(d.message.body).result === 'rejected')));
  const inv3 = await a.ask('call:invite', { peerId: b.id, kind: 'audio' });
  await a.ask('call:end', { callId: inv3.callId });
  const missed = await until(b, 'msg:new', (d) => d.message.kind === 'call' && JSON.parse(d.message.body).result === 'missed');
  check('받기 전에 끊긴 전화는 받는 쪽에 부재중으로 남고 안 읽음으로 센다', !!missed && missed.room.unread >= 1, missed);
  check('통화 기록만으로는 친구 추가 조건이 채워지지 않는다(이미 대화했으므로 그대로 열려 있다)', missed?.room.canFriend === true);

  console.log('대화를 나눈 뒤에만 통화');
  const rx = await register('보리');
  const ry = await register('수수');
  const rz = await register('기장');
  const x = await connect(rx.token, rx.me.id);
  const y = await connect(ry.token, ry.me.id);
  const z = await connect(rz.token, rz.me.id);
  const noChat = await x.ask('call:invite', { peerId: y.id, kind: 'audio' });
  check('대화한 적 없는 사람에게는 전화를 걸 수 없다', noChat.ok === false && noChat.code === 'chat_first', noChat);
  const xy = await x.ask('room:open', { peerId: y.id });
  const emptyRoom = await x.ask('call:invite', { peerId: y.id, kind: 'video' });
  check('대화방만 열고 말을 하지 않았으면 걸 수 없다', emptyRoom.ok === false && emptyRoom.code === 'chat_first');
  await x.ask('msg:send', { roomId: xy.room.id, body: '안녕하세요' });
  const oneWay = await x.ask('call:invite', { peerId: y.id, kind: 'audio' });
  const oneWayBack = await y.ask('call:invite', { peerId: x.id, kind: 'audio' });
  check('한쪽만 말한 상태에서는 어느 쪽도 걸 수 없다', oneWay.code === 'chat_first' && oneWayBack.code === 'chat_first', { oneWay, oneWayBack });
  await sleep(150);
  check('막힌 전화는 상대에게 벨이 울리지 않는다', y.seen('call:incoming').length === 0 && x.seen('call:incoming').length === 0);
  await y.ask('msg:send', { roomId: xy.room.id, body: '네 안녕하세요' });
  const zy = await z.ask('room:open', { peerId: y.id });
  await z.ask('msg:send', { roomId: zy.room.id, body: '저도 안녕하세요' });
  await y.ask('msg:send', { roomId: zy.room.id, body: '반가워요' });
  const talked = await x.ask('call:invite', { peerId: y.id, kind: 'audio' });
  const talkedRing = await y.waitFor('call:incoming');
  check('서로 한 번씩 말한 뒤에는 친구가 아니어도 전화를 걸 수 있다', talked.ok === true && talkedRing?.callId === talked.callId, talked);
  const busy = await z.ask('call:invite', { peerId: y.id, kind: 'audio' });
  check('통화 중인 상대에게는 걸 수 없다', busy.ok === false && /다른 통화/.test(busy.error ?? ''), busy);
  await x.ask('call:end', { callId: talked.callId });
  await x.ask('room:leave', { roomId: xy.room.id });
  const afterLeave = await x.ask('call:invite', { peerId: y.id, kind: 'audio' });
  check('대화방이 없어지면 다시 대화해야 걸 수 있다', afterLeave.ok === false && afterLeave.code === 'chat_first', afterLeave);
  for (const s of [x, y, z]) s.socket.close();

  console.log('사진과 부적절한 말');
  const jpeg = `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(900)]).toString('base64')}`;
  const sentPhoto = await a.ask('msg:send', { roomId, kind: 'image', data: jpeg });
  const gotPhoto = await until(b, 'msg:new', (d) => d.message.kind === 'image');
  const photoUrl: string = sentPhoto.message?.body ?? '';
  const photoRes = photoUrl ? await fetch(BASE + photoUrl) : null;
  check('사진을 보내면 상대가 바로 받아 볼 수 있다', sentPhoto.ok && gotPhoto?.message.body === photoUrl && photoRes?.status === 200 && photoRes.headers.get('content-type') === 'image/jpeg', sentPhoto);
  const fakeImg = await a.ask('msg:send', { roomId, kind: 'image', data: `data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}` });
  check('사진인 척하는 다른 파일은 받지 않는다', fakeImg.ok === false);
  const bigImg = await a.ask('msg:send', { roomId, kind: 'image', data: `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(490_000)]).toString('base64')}` });
  check('너무 큰 사진은 받지 않는다', bigImg.ok === false);
  const rude = await a.ask('msg:send', { roomId, body: '이런 씨 발 진짜' });
  check('대화 속 부적절한 말은 가려져 전달된다', rude.ok && rude.message.body === '이런 ＊＊＊ 진짜', rude.message?.body);
  const fine = await a.ask('msg:send', { roomId, body: '여기가 시발점이에요' });
  check('멀쩡한 낱말은 가리지 않는다', fine.message?.body === '여기가 시발점이에요', fine.message?.body);
  check('부적절한 말이 든 소개는 저장되지 않는다', (await a.ask('profile:update', { bio: 'ㅅㅂ 심심해' })).ok === false);

  console.log('프로필');
  const longBio = await a.ask('profile:update', { bio: '가'.repeat(31) });
  const okBio = await a.ask('profile:update', { bio: '가'.repeat(30) });
  check('소개는 30자까지', longBio.ok === false && okBio.ok === true && okBio.me.bio.length === 30);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const photo = await a.ask('profile:update', { avatar: png });
  const served = photo.me?.avatar ? await fetch(BASE + photo.me.avatar) : null;
  check('사진을 올리면 바로 내려받을 수 있다', served?.status === 200 && served.headers.get('content-type') === 'image/png');
  check('프로필이 바뀌면 대화 상대에게 알려진다', !!(await until(b, 'user:update', (d) => d.user.avatar === photo.me.avatar)));

  console.log('차단');
  await c.ask('room:open', { peerId: a.id });
  await a.ask('block', { userId: c.id });
  const blockedOpen = await c.ask('room:open', { peerId: a.id });
  const blockedCall = await c.ask('call:invite', { peerId: a.id, kind: 'audio' });
  check('차단하면 대화도 통화도 걸 수 없다', blockedOpen.ok === false && blockedCall.ok === false);
  c.socket.emit('loc:update', { lat: 37.5668, lng: 126.9785 });
  await sleep(450);
  a.socket.emit('map:view', { s: 37.55, w: 126.96, n: 37.58, e: 127.0, zoom: 15 });
  const d4 = (await a.waitFor('map:delta')) as MapDelta;
  check('차단한 사람은 지도에 보이지 않는다', !!d4 && !d4.up.some((u) => u.id === c.id), d4);

  console.log('24시간 규칙 (시험에서는 6초)');
  const before = await a.ask('room:history', { roomId });
  check('지우기 전에는 대화가 남아 있다', before.messages?.length === 8, before.messages?.length);
  const gone = await until(a, 'room:deleted', (d) => d.roomId === roomId, TTL + 2500);
  check('시간이 지나면 대화방이 지워진다', gone?.roomId === roomId && gone.expired === true, gone);
  const after = await a.ask('room:history', { roomId });
  check('지워진 방의 대화는 더 읽을 수 없다', after.ok === false);
  await sleep(300);
  check('대화와 함께 사진 파일도 지워진다', (await fetch(BASE + photoUrl)).status === 404);

  a.socket.close();
  const a2 = await connect(a.token, a.id);
  check('다시 접속해도 대화방은 없다', a2.init.rooms.length === 0, a2.init.rooms.map((r: Room) => r.id));
  check('친구는 그대로 남아 있다', a2.init.friends.length === 1 && a2.init.friends[0].id === b.id);
  const reopened = await a2.ask('room:open', { peerId: b.id });
  check('친구와 다시 대화하면 새 방으로 시작한다', reopened.ok && reopened.room.id !== roomId && reopened.room.lastMessage === null);

  console.log('계정 삭제');
  await a2.ask('account:delete');
  check('탈퇴하면 상대의 친구 목록에서도 빠진다', (await b.waitFor('user:gone'))?.userId === a.id);
  const b2 = await connect(b.token, b.id);
  check('탈퇴한 사람과의 기록이 남지 않는다', b2.init.friends.length === 0 && b2.init.rooms.length === 0);

  for (const x of [a2, b, b2]) x.socket.close();

  console.log('다시 로그인과 로그아웃');
  const phoneD = newPhone();
  const rd = await register('라온', phoneD);
  const rd2 = await register('다른이름', phoneD);
  check('같은 번호로 다시 인증하면 같은 계정으로 들어온다', rd2.me.id === rd.me.id && rd2.token !== rd.token);
  const dev1 = await connect(rd.token, rd.me.id);
  const dev2 = await connect(rd2.token, rd.me.id);
  check('두 기기에서 함께 쓸 수 있다', dev1.init.me.id === dev2.init.me.id);
  await dev1.ask('auth:logout', {});
  await sleep(200);
  const relogin = await new Promise<boolean>((resolve) => {
    const s = io(BASE, { auth: { token: rd.token }, transports: ['websocket'], forceNew: true });
    s.once('connect_error', () => (s.close(), resolve(false)));
    s.once('connect', () => (s.close(), resolve(true)));
  });
  check('로그아웃한 기기의 열쇠는 더 쓸 수 없다', relogin === false && dev1.socket.disconnected);
  check('다른 기기의 로그인은 그대로다', dev2.socket.connected);

  console.log('푸시 알림');
  const { generate } = await import('selfsigned');
  const pems = await generate([{ name: 'commonName', value: 'localhost' }], { algorithm: 'sha256' });
  const pushed: { path: string; headers: Record<string, any>; size: number }[] = [];
  const fakePush = https
    .createServer({ key: pems.private, cert: pems.cert }, (req, res) => {
      let size = 0;
      req.on('data', (chunk) => (size += chunk.length));
      req.on('end', () => {
        pushed.push({ path: req.url ?? '', headers: req.headers, size });
        res.statusCode = req.url?.startsWith('/gone') ? 410 : 201;
        res.end();
      });
    })
    .listen(3998);
  const subFor = (pathname: string) => {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
      endpoint: `https://127.0.0.1:3998${pathname}`,
      keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
    };
  };
  check('서버가 알림 구독용 공개 열쇠를 준다', typeof dev2.init.pushKey === 'string' && dev2.init.pushKey.length > 60);
  check('엉뚱한 구독 정보는 받지 않는다', (await dev2.ask('push:subscribe', { endpoint: 'http://x', keys: {} })).ok === false);
  check('알림을 켜면 구독이 저장된다', (await dev2.ask('push:subscribe', subFor('/device-1'))).ok === true);
  await dev2.ask('push:subscribe', subFor('/gone-device'));

  const talk = await c.ask('room:open', { peerId: rd.me.id });
  await c.ask('msg:send', { roomId: talk.room.id, body: '보고 있을 때' });
  await sleep(400);
  check('앱을 보고 있을 때는 푸시를 보내지 않는다', pushed.length === 0, pushed.length);

  dev2.socket.emit('app:visible', { visible: false });
  await sleep(100);
  await c.ask('msg:send', { roomId: talk.room.id, body: '화면을 내렸을 때' });
  await sleep(600);
  const hit = pushed.find((x) => x.path === '/device-1');
  check('앱이 화면에 없으면 새 대화를 푸시로 알린다', !!hit && hit.size > 0, pushed.map((x) => x.path));
  check('푸시는 서버 열쇠로 서명되고 대화방별로 묶인다', /^vapid /i.test(String(hit?.headers.authorization)) && !!hit?.headers.topic && hit?.headers.ttl === '3600', hit?.headers);

  dev2.socket.close();
  await sleep(200);
  pushed.length = 0;
  await c.ask('msg:send', { roomId: talk.room.id, body: '앱을 껐을 때' });
  await sleep(600);
  check('앱을 완전히 꺼도 푸시가 간다', pushed.some((x) => x.path === '/device-1'));
  check('알림이 꺼진 기기(410)는 구독에서 지워진다', !pushed.some((x) => x.path === '/gone-device'), pushed.map((x) => x.path));

  const dev3 = await connect(rd2.token, rd.me.id);
  dev3.socket.emit('app:visible', { visible: false });
  await dev3.ask('push:unsubscribe', { endpoint: 'https://127.0.0.1:3998/device-1' });
  pushed.length = 0;
  await c.ask('msg:send', { roomId: talk.room.id, body: '알림을 끈 뒤' });
  await sleep(500);
  check('알림을 끄면 더 보내지 않는다', pushed.length === 0, pushed.map((x) => x.path));

  console.log('전화와 친구 요청 알림');
  const re = await register('마루');
  const e1 = await connect(re.token, re.me.id);
  await e1.ask('push:subscribe', subFor('/device-e'));
  const roomCE = (await c.ask('room:open', { peerId: re.me.id })).room.id;
  await c.ask('msg:send', { roomId: roomCE, body: '안녕' });
  await e1.ask('msg:send', { roomId: roomCE, body: '네 안녕하세요' });
  e1.socket.close();
  await sleep(250);
  pushed.length = 0;
  await c.ask('friend:request', { userId: re.me.id });
  await sleep(500);
  check('앱을 보지 않을 때 친구 요청이 오면 푸시로 알린다', pushed.filter((x) => x.path === '/device-e').length === 1, pushed.map((x) => x.path));
  pushed.length = 0;
  const offCall = await c.ask('call:invite', { peerId: re.me.id, kind: 'audio' });
  await sleep(500);
  const ring = pushed.find((x) => x.path === '/device-e');
  check('접속해 있지 않아도 알림을 켠 상대에게는 전화를 걸 수 있고 푸시로 벨이 울린다', offCall.ok === true && ring?.headers.ttl === '35', { offCall, ttl: ring?.headers.ttl });
  const e2 = await connect(re.token, re.me.id);
  check('알림을 눌러 들어오면 울리고 있는 전화를 바로 받을 수 있다', e2.init.ringing?.callId === offCall.callId && e2.init.ringing?.from.id === c.id, e2.init.ringing);
  e2.socket.emit('app:visible', { visible: false });
  await sleep(100);
  pushed.length = 0;
  await c.ask('call:end', { callId: offCall.callId });
  await sleep(500);
  check('받지 못한 전화는 부재중 알림으로 바뀐다', pushed.some((x) => x.path === '/device-e'), pushed.map((x) => x.path));
  const noPush = await register('바다');
  const np = await connect(noPush.token, noPush.me.id);
  const roomCN = (await c.ask('room:open', { peerId: np.id })).room.id;
  await c.ask('msg:send', { roomId: roomCN, body: '안녕' });
  await np.ask('msg:send', { roomId: roomCN, body: '네' });
  np.socket.close();
  await sleep(250);
  const unreachable = await c.ask('call:invite', { peerId: np.id, kind: 'audio' });
  check('접속도 알림도 없는 상대에게는 전화를 걸 수 없다', unreachable.ok === false && /접속해 있지 않아요/.test(unreachable.error ?? ''), unreachable);

  console.log('신고와 운영자');
  check('운영자가 아니면 운영자 기능을 쓸 수 없다', (await c.ask('admin:stats')).ok === false && (await c.ask('admin:reports')).ok === false);
  await c.ask('msg:send', { roomId: roomCE, kind: 'image', data: jpeg });
  check('사유 없이는 신고할 수 없다', (await e2.ask('report', { userId: c.id, reason: 'nope' })).ok === false);
  const reported = await e2.ask('report', { userId: c.id, reason: 'abuse', detail: '계속 욕을 해요' });
  check('상대를 신고할 수 있다', reported.ok === true, reported);
  check('같은 상대를 처리 전에 또 신고할 수는 없다', (await e2.ask('report', { userId: c.id, reason: 'spam' })).ok === false);

  const radmin = await register('운영자', ADMIN_PHONE);
  const adm = await connect(radmin.token, radmin.me.id);
  check('운영자 번호로 들어오면 운영자로 표시된다', adm.init.me.isAdmin === true);
  const st = await adm.ask('admin:stats');
  check('운영 현황을 볼 수 있다(프로세스 셋의 상태 포함)', st.ok && st.stats.users >= 6 && st.stats.online >= 3 && st.stats.workers.length === 3 && st.stats.openReports === 1, st.stats);
  const list = await adm.ask('admin:reports', { open: true });
  const detail = await adm.ask('admin:report', { id: list.reports?.[0]?.id });
  const ev = detail.report?.evidence ?? [];
  const evImg = ev.find((m: any) => m.kind === 'image');
  check('신고에는 그때의 대화가 붙어 있다', list.reports?.length === 1 && detail.report?.targetId === c.id && ev.some((m: any) => m.body === '안녕') && detail.report.target?.reports === 1, detail.report);
  check('신고에 붙은 사진은 따로 보관된다', !!evImg && evImg.body.startsWith('/uploads/reports/') && (await fetch(BASE + evImg.body)).status === 200, evImg);

  const pq = await adm.ask('admin:photos');
  check('새로 올라온 프로필 사진이 검수 목록에 뜬다', pq.ok && Array.isArray(pq.photos));
  const cPhoto = await c.ask('profile:update', { avatar: png });
  const pq2 = await adm.ask('admin:photos');
  const item = pq2.photos?.find((x: any) => x.userId === c.id);
  await adm.ask('admin:photo', { id: item?.id, ok: false });
  const lowered = await until(c, 'me:update', (d) => d.me.avatar === null);
  check('운영자가 사진을 내리면 프로필에서 빠지고 본인에게 알린다', !!item && !!lowered && !!(await until(c, 'notice', () => true)) && (await fetch(BASE + cPhoto.me.avatar)).status === 404);

  const w1 = await adm.ask('admin:word', { word: '바보멍청이' });
  await sleep(300);
  const masked = await e2.ask('msg:send', { roomId: roomCE, body: '바보멍청이 같으니' });
  check('운영자가 넣은 금지어는 모든 프로세스에서 곧바로 가려진다', w1.ok && masked.message?.body === '＊＊＊＊＊ 같으니', masked.message?.body);
  await adm.ask('admin:word', { word: '바보멍청이', remove: true });

  await adm.ask('admin:resolve', { id: list.reports[0].id, action: 'suspend7', note: '확인함' });
  const kicked = await until(c, 'suspended', () => true);
  await sleep(400);
  check('정지하면 접속 중인 사람은 사유와 함께 끊긴다', kicked?.reason === '욕설·괴롭힘' && kicked.until > Date.now() && c.socket.disconnected, kicked);
  const refused = await new Promise<any>((resolve) => {
    const s = io(BASE, { auth: { token: c.token }, transports: ['websocket'], forceNew: true });
    s.once('connect_error', (err: any) => (s.close(), resolve(err)));
    s.once('connect', () => (s.close(), resolve(null)));
  });
  check('정지 기간에는 다시 접속할 수 없다', refused?.message === 'suspended' && refused.data?.suspended?.until === kicked?.until, refused?.message);
  const users = await adm.ask('admin:users', { q: '다솜' });
  check('운영자가 사용자를 찾아 정지 상태를 볼 수 있다', users.users?.[0]?.id === c.id && users.users[0].suspendedUntil > Date.now(), users.users);
  check('처리한 신고는 열린 목록에서 빠진다', (await adm.ask('admin:reports', { open: true })).reports.length === 0 && (await adm.ask('admin:reports', { open: false })).reports.length === 1);
  await adm.ask('admin:suspend', { userId: c.id, days: 0 });
  const c2 = await connect(c.token, c.id);
  check('정지를 풀면 다시 쓸 수 있다', c2.init.me.id === c.id);

  console.log('약관 동의 기록과 재동의');
  const dbFile = path.join(dataDir, 'app.db');
  const peek2 = new Database(dbFile);
  const consents = peek2.prepare('SELECT doc, version FROM consents WHERE user_id = ?').all(re.me.id) as { doc: string }[];
  check('가입할 때의 동의가 문서별로 기록된다', consents.length === 4 && ['age14', 'location', 'privacy', 'terms'].every((d) => consents.some((x) => x.doc === d)), consents);
  const phoneCol = peek2.prepare('SELECT phone_hash, phone_tail, birth_date FROM users WHERE id = ?').get(re.me.id) as any;
  check('휴대폰 번호 원문은 저장하지 않는다', /^[0-9a-f]{64}$/.test(phoneCol.phone_hash) && phoneCol.phone_tail.length === 4 && phoneCol.birth_date === CONSENT.birthDate);
  const locRows = peek2.prepare('SELECT COUNT(*) AS c, SUM(ended_at IS NOT NULL) AS closed FROM location_logs').get() as any;
  check('위치를 수집한 사실(누가·언제부터·언제까지)이 자동으로 기록된다', locRows.c >= 3 && locRows.closed >= 1, locRows);
  // 약관이 바뀐 상황을 만든다: 예전 판에 동의한 사람
  peek2.prepare("UPDATE users SET consent_version = 'old', birth_date = NULL WHERE id = ?").run(re.me.id);
  e2.socket.close();
  await sleep(150);
  const e3 = await connect(re.token, re.me.id);
  check('약관이 바뀌면 다음 접속 때 다시 동의를 받는다', e3.init.me.needsConsent === true && e3.init.me.needsBirthDate === true && e3.init.rooms.length === 0);
  const gatedSend = await e3.ask('msg:send', { roomId: roomCE, body: '동의 전' });
  check('동의하기 전에는 대화를 보낼 수 없다', gatedSend.ok === false && gatedSend.code === 'consent', gatedSend);
  check('만 14세 미만 생년월일로는 동의를 마칠 수 없다', (await e3.ask('consent:agree', { agree: AGREE, birthDate: birthFor(10) })).code === 'underage');
  const agreed = await e3.ask('consent:agree', { agree: AGREE, birthDate: '1990-01-01' });
  check('동의하면 곧바로 이어서 쓸 수 있다', agreed.ok && agreed.init.me.needsConsent === false && agreed.init.rooms.length === 1 && (await e3.ask('msg:send', { roomId: roomCE, body: '동의 후' })).ok === true, agreed.error);
  peek2.close();

  console.log('감시와 백업');
  check('암호 없이는 서버 수치를 볼 수 없다', (await fetch(`${BASE}/metrics`)).status === 404);
  const metrics = await (await fetch(`${BASE}/metrics`, { headers: { Authorization: `Bearer ${METRICS}` } })).text();
  check('암호가 있으면 접속자·프로세스 상태 수치를 준다', /gyeot_users_online \d+/.test(metrics) && /gyeot_worker_event_loop_lag_ms\{worker="2"\}/.test(metrics), metrics.slice(0, 200));
  const page = await fetch(`${BASE}/`);
  check('보안 머리말을 함께 보낸다', page.headers.get('x-content-type-options') === 'nosniff' && String(page.headers.get('content-security-policy')).includes("frame-ancestors 'none'"));
  const backupRun = await new Promise<number | null>((resolve) =>
    spawn(process.execPath, ['--import', 'tsx', 'server/tools/backup.ts'], { env: { ...process.env, DATA_DIR: dataDir }, stdio: 'ignore' }).on('exit', resolve),
  );
  const backupRoot = path.join(dataDir, 'backups');
  const dated = fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot).filter((n) => /^\d{4}-/.test(n)) : [];
  const copy = dated[0] ? new Database(path.join(backupRoot, dated[0], 'app.db'), { readonly: true }) : null;
  const copied = copy ? (copy.prepare('SELECT COUNT(*) AS c FROM users').get() as any).c : 0;
  copy?.close();
  check('서버를 멈추지 않고 백업할 수 있다(DB·열쇠 포함)', backupRun === 0 && copied >= 6 && fs.existsSync(path.join(backupRoot, dated[0] ?? '', 'secret.key')) && fs.existsSync(path.join(backupRoot, dated[0] ?? '', 'vapid.json')), { backupRun, copied });
  check('백업하는 동안에도 접속 상태가 지워지지 않는다', (await adm.ask('admin:stats')).stats.online >= 3);

  console.log('프로세스 하나가 죽었을 때');
  const peek3 = new Database(dbFile, { readonly: true });
  const oldSocketId = e3.socket.id; // 끊긴 뒤 저절로 다시 붙으면 번호가 바뀐다
  const victim = peek3.prepare('SELECT o.worker, w.pid FROM online o JOIN worker_stats w ON w.slot = o.worker WHERE o.socket_id = ?').get(oldSocketId) as any;
  // e3 와 대화한 사람(c2)이 e3 의 접속 종료를 알게 되는지 본다
  const offBefore = c2.seen('user:online').length;
  process.kill(victim.pid, 'SIGKILL');
  const off = await until(c2, 'user:online', (d) => d.id === re.me.id && d.on === false, 5000);
  const c2Dropped = c2.socket.disconnected;
  check('죽은 프로세스에 붙어 있던 사람의 접속 종료가 상대에게 알려진다', c2Dropped || !!off, { offBefore, c2Dropped });
  await sleep(2500);
  const left = (peek3.prepare('SELECT COUNT(*) AS c FROM online WHERE socket_id = ?').get(oldSocketId) as any).c;
  const alive = peek3.prepare('SELECT COUNT(*) AS c FROM worker_stats WHERE at > ?').get(Date.now() - 8000) as any;
  peek3.close();
  check('죽은 프로세스의 접속 기록이 정리되고 프로세스는 다시 뜬다', left === 0 && alive.c === 3, { left, alive: alive.c });
  const e4 = await connect(re.token, re.me.id);
  const afterCrash = await e4.ask('msg:send', { roomId: roomCE, body: '다시 연결됨' });
  check('끊긴 사람은 다시 접속해 그대로 이어서 쓸 수 있다', afterCrash.ok === true && e4.init.rooms.length === 1, afterCrash);

  fakePush.close();
  for (const x of [c, c2, dev1, dev3, e3, e4, adm]) x.socket.close();
}

run()
  .catch((e) => failures.push(`실행 중 오류: ${e?.stack ?? e}`))
  .finally(() => {
    server.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
    console.log(`\n통과 ${passed}개, 실패 ${failures.length}개`);
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exit(failures.length ? 1 : 0);
  });
