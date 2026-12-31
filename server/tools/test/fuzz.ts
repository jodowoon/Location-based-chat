// 아무 값이나 넣어 보기. 모든 실시간 이벤트와 웹 경로에 엉뚱한 값을 넣어, 서버가 죽거나 멈추거나 "처리하지 못한 오류"가 나는지 본다.
// 거절하는 것은 맞다. 다만 이유를 아는 거절이어야 한다.
import fs from 'node:fs';
import { JPEG, base, check, connect, join, joinAdmin, newPhone, sleep, talk, type Client, type Stage } from './harness';

const HERE = { lat: 37.5665, lng: 126.978 };
const UNKNOWN = '요청을 처리하지 못했어요';

/** 서버 코드에 적힌 이벤트 이름을 모두 모은다. 새로 만든 이벤트가 검사에서 빠지지 않게 */
const eventsInCode = () => {
  const files = ['server/app', 'server/app/features'].flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith('.ts')).map((f) => `${d}/${f}`));
  const names = files.flatMap((f) => [...fs.readFileSync(f, 'utf8').matchAll(/(?:handle\(socket, |listen\(socket, |socket\.on\(|admin\()'([a-z:]+)'/g)].map((m) => m[1]));
  return [...new Set(names)];
};

const deep = (n: number) => {
  let v: any = 1;
  for (let i = 0; i < n; i++) v = i % 2 ? [v] : { a: v };
  return v;
};
/** 어디에나 넣어 볼 값들 */
const ODD: unknown[] = [
  null, true, false, 0, -1, 1.5, 1e308, -1e308, 2 ** 53, 2 ** 63, 2 ** 31, '', ' ', '0', '-1', 'null', 'NaN', 'x'.repeat(50_000), '가'.repeat(3000),
  '\u0000', 'a\u0000b', '\ud800', '\u202e뒤집기', "' OR 1=1 --", '%', '_', '../../etc/passwd', '{{7*7}}', '<img src=x onerror=1>', '__proto__', 'constructor',
  [], [null], [[]], Array(3000).fill('커피'), {}, { a: 1 }, { length: 1e9 }, { toString: 1 }, { $gt: '' }, JSON.parse('{"__proto__":{"isAdmin":true}}'), deep(400), Buffer.from('abc'), Buffer.alloc(100_000),
];

export async function fuzz(stage: Stage) {
  const { peek } = stage;
  const a = await join('가람');
  const b = await join('나래');
  const roomId = await talk(a, b);
  const msg = (await a.ask('msg:send', { roomId, body: '기준이 되는 글' })).message;
  const gid = (await a.ask('group:create', { ...HERE, title: '시청 산책' })).room.id;
  await b.ask('group:join', { roomId: gid, ...HERE });
  const adm = await joinAdmin();

  // 이벤트마다 제대로 된 부탁 하나. 여기서 한 칸씩 엉뚱한 값으로 바꿔 본다
  const good: Record<string, Record<string, unknown>> = {
    'user:get': { id: b.id },
    'profile:update': { nickname: '가람', bio: '소개', tags: ['커피'], status: '산책', notify: { preview: true, quiet: { on: true, from: 1320, to: 420, tz: 'Asia/Seoul' } }, visibility: 'all', avatar: null },
    'push:subscribe': { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'x'.repeat(87), auth: 'y'.repeat(22) } },
    'push:unsubscribe': { endpoint: 'https://fcm.googleapis.com/fcm/send/x' },
    'device:remove': { id: 'x', others: false },
    'pin:check': { pin: '000000' },
    'pin:remove': { current: '000000' },
    'room:open': { peerId: b.id },
    'room:history': { roomId, before: msg.id, limit: 10 },
    'room:mute': { roomId, muted: true },
    'room:leave': { roomId: 'nope' },
    'msg:send': { roomId, body: '안녕', kind: 'text', clientId: 'abcdefgh1234', replyTo: msg.id, data: JPEG, sec: 3 },
    'msg:delete': { id: 999_999 },
    'msg:react': { id: msg.id, emoji: '❤️' },
    'msg:read': { roomId },
    'group:create': { ...HERE, title: '' },
    'group:join': { roomId: gid, ...HERE },
    'group:kick': { roomId: gid, userId: 'nope' },
    'group:members': { roomId: gid },
    'group:nearby': { ...HERE },
    'people:nearby': { ...HERE, tags: ['커피'] },
    'friend:request': { userId: b.id },
    'friend:accept': { userId: b.id },
    'friend:cancel': { userId: b.id },
    'friend:decline': { userId: b.id },
    'friend:remove': { userId: 'nope' },
    block: { userId: 'nope' },
    unblock: { userId: 'nope' },
    report: { userId: b.id, reason: 'abuse', detail: '내용', roomId },
    'call:invite': { peerId: 'nope', kind: 'audio' },
    'call:accept': { callId: 'nope' },
    'call:reject': { callId: 'nope' },
    'call:end': { callId: 'nope' },
    'call:resume': { callId: 'nope' },
    'call:signal': { callId: 'nope', data: { type: 'offer', sdp: 'x' } },
    'consent:agree': { agree: { terms: true, privacy: true, location: true, age14: true }, birthDate: '1995-05-05' },
    typing: { roomId },
    'app:visible': { visible: true },
    'loc:update': { ...HERE },
    'map:view': { s: 37.5, w: 126.9, n: 37.6, e: 127, zoom: 15, tags: ['커피'] },
    'admin:report': { id: 1 },
    'admin:reports': { open: true, before: 1 },
    'admin:resolve': { id: 1, action: 'none', note: '' },
    'admin:photos': { before: 1 },
    'admin:photo': { id: 1, action: 'ok' },
    'admin:users': { q: '가' },
    'admin:suspend': { userId: 'nope', days: 1, reason: '' },
    'admin:word': { word: '', on: true },
    'admin:words': {},
    'admin:errors': { before: 1 },
    'admin:logs': { before: 1 },
    'msg:forward': { id: 1, roomIds: [roomId] },
    'msg:translate': { id: 1, to: 'ko' },
    'poll:vote': { id: 1, choices: [0] },
    'poll:close': { id: 1 },
    'group:notice': { roomId, id: 1 },
    'admin:appeals': { open: true },
    'admin:appeal': { id: 1, accept: false, answer: '답' },
    'admin:block-evidence': { id: 1 },
    'admin:transparency': {},
    'totp:begin': { pin: '000000' },
    'totp:confirm': { code: '000000' },
    'totp:remove': { pin: '000000' },
    'passkey:list': {},
    'passkey:options': { pin: '000000' },
    'passkey:add': { pin: '000000', id: 'x', publicKey: 'x', clientData: 'x', authData: 'x', name: '기기' },
    'passkey:remove': { pin: '000000', id: 'x' },
    'loc:views': {},
    'e2e:register': { pub: 'x' },
    'e2e:keys': { roomId },
  };
  const missing = eventsInCode().filter((e) => !(e in good) && !['disconnect', 'account:delete', 'device:list', 'pin:set', 'pin:undo', 'pin:keep', 'loc:stop', 'admin:stats', 'admin:service'].includes(e));
  check('서버가 받는 이벤트를 빠짐없이 두드려 본다', !missing.length, missing);

  const pids = async () => (await peek.all<{ pid: number }>('SELECT pid FROM worker_stats ORDER BY pid')).map((r) => r.pid).join();
  await sleep(5500);
  const alive = await pids();
  const bad: string[] = [];
  let blocked = 0;
  const label = (v: unknown) => (Buffer.isBuffer(v) ? `Buffer(${v.length})` : (JSON.stringify(v) ?? String(v)).slice(0, 60));

  for (const [event, args] of Object.entries(good)) {
    const who: Client = event.startsWith('admin:') ? adm : a;
    const tries: unknown[] = [...ODD, ...Object.keys(args).flatMap((k) => ODD.map((v) => ({ ...args, [k]: v })))];
    for (let i = 0; i < tries.length; i += 60) {
      await peek.run('UPDATE users SET pin_tries = 0, pin_locked_until = 0');
      const part = tries.slice(i, i + 60);
      const quiet = ['typing', 'app:visible', 'loc:update', 'map:view', 'call:signal'].includes(event);
      const got = await Promise.all(
        part.map((v) => (quiet ? (who.socket.emit(event, v), { ok: true }) : who.socket.timeout(8000).emitWithAck(event, v).catch((e: Error) => ({ ok: false, error: `응답 없음 ${e.message}` })))),
      );
      got.forEach((r: any, n) => {
        if (/너무 많아요|너무 빠르게|너무 자주/.test(r?.error ?? '')) blocked++;
        if (r?.error === UNKNOWN || /^응답 없음/.test(r?.error ?? '')) bad.push(`${event} ← ${label(part[n])}: ${r.error}`);
      });
    }
  }
  check('엉뚱한 값을 넣어도 모두 이유를 알고 거절한다', !bad.length, bad.slice(0, 40));
  check('횟수 제한에 가리지 않고 안쪽까지 닿았다', blocked < 20, blocked);
  // 되돌림 함수가 없거나 인자가 여럿이어도
  for (const event of Object.keys(good)) (a.socket.emit(event), a.socket.emit(event, 1, 2, 3), a.socket.emit(event, null));
  await sleep(1000);

  const web: string[] = [];
  let from = 0;
  const hit = async (name: string, url: string, init: RequestInit = {}) => {
    // 부탁마다 다른 주소에서 온 것으로 꾸민다. 그러지 않으면 횟수 제한에 걸려 안쪽까지 들어가지 못한다
    const headers = { ...(init.headers as object), 'X-Forwarded-For': `198.51.${(++from >> 8) & 255}.${from & 255}` };
    const res = await fetch(base() + url, { signal: AbortSignal.timeout(8000), ...init, headers }).catch((e) => ({ status: `멈춤 ${e.message}` }) as any);
    if (typeof res.status !== 'number' || res.status >= 500) web.push(`${name} → ${res.status}`);
  };
  for (const p of ['request', 'verify', 'pin', 'pin-reset', 'signup', 'logout']) {
    const base0: Record<string, unknown> = { phone: newPhone(), code: '000000', ticket: 'x', pin: '000000', nickname: '이름', birthDate: '1995-05-05', agree: {} };
    for (const v of ODD) await hit(`auth/${p} ← ${label(v)}`, `/api/auth/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) });
    const field = { request: 'phone', verify: 'code', pin: 'pin', signup: 'nickname' }[p] ?? 'ticket';
    for (const k of [field, 'ticket']) for (const v of ODD) await hit(`auth/${p}.${k} ← ${label(v)}`, `/api/auth/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...base0, [k]: v }) });
    await hit(`auth/${p} 깨진 JSON`, `/api/auth/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":' });
  }
  const mine = { headers: { Authorization: `Bearer ${a.token}` } };
  for (const u of ['/uploads/', '/uploads/%00', '/uploads/..%2f..%2fsecret.key', '/uploads/chat/%2e%2e/%2e%2e/app.db', '/uploads/chat/%E0%A4%A', '/%', '/%00', '/api/geocode', '/api/geocode?q[]=a&q[]=b', '/api/geocode?q[a]=1', '/api/none', `/uploads/chat/${'a'.repeat(5000)}`, '/install?x=%', '/?room=%00', '/secret.key', '/data/app.db', '/.env']) await hit(u, u, mine);
  for (const v of ODD) await hit(`client-error ← ${label(v)}`, '/api/client-error', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: v, stack: v, screen: v }) });
  check('웹 경로에 엉뚱한 값을 넣어도 서버 오류(5xx)가 나지 않는다', !web.length, web.slice(0, 40));

  await sleep(5500);
  check('그러는 동안 작업 프로세스가 하나도 죽지 않는다', (await pids()) === alive, { alive, now: await pids() });
  const c = await join('다솔');
  check('그 뒤에도 가입하고 대화할 수 있다', !!(await talk(c, await connect(b.token, b.id))));
  check('엉뚱한 값으로 운영자가 되거나 남의 정보가 바뀌지 않는다', (await a.ask('admin:stats')).ok === false && ({} as any).isAdmin === undefined && (await peek.get('SELECT nickname FROM users WHERE id = $1', b.id)).nickname === '나래');
}
