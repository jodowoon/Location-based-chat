// 보안 기능: 인증 앱, 패스키, 내 위치가 보인 기록, 주의 표시, 비밀 메시지.
import crypto from 'node:crypto';
import { io } from 'socket.io-client';
import { checkTotp, totpAt, totpStep } from '../../second';
import { base, check, connect, join, newPhone, openPushService, post, register, sleep, talk, until, type Client, type Stage } from './harness';

const HERE = { lat: 37.5665, lng: 126.978 };
const VIEW = { s: 37.55, w: 126.96, n: 37.58, e: 127.0, zoom: 15 };
const ORIGIN = 'https://gyeot.test';
const PIN = '739154';
const sha256 = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest();

/** 문자 인증까지 마친다. 2단계가 있으면 표를, 없으면 로그인 열쇠를 받는다 */
async function smsLogin(phone: string) {
  const sent = await post('/api/auth/request', { phone });
  return (await post('/api/auth/verify', { phone, code: sent.body.devCode, requestId: sent.body.requestId })).body;
}

/** 브라우저처럼 Origin 을 붙여 잇는다 (패스키는 주소에 묶인다) */
async function connectFrom(token: string, id: string, origin: string): Promise<Client> {
  const socket = io(base(), { auth: { token }, extraHeaders: { Origin: origin }, transports: ['websocket'], forceNew: true });
  await new Promise((resolve, reject) => {
    socket.once('init', resolve);
    socket.once('connect_error', reject);
  });
  return { id, token, socket, ask: (event: string, data: unknown = {}) => socket.timeout(5000).emitWithAck(event, data) } as Client;
}

/** 흉내 낸 인증기: 열쇠를 만들고, 브라우저가 서버에 건네는 것과 같은 꼴로 서명한다 */
function authenticator(rpId = 'gyeot.test') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const credId = crypto.randomBytes(20);
  const id = credId.toString('base64url');
  let counter = 0;
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const client = (type: string, challenge: string, origin: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    id,
    create(challenge: string, o: { origin?: string; flags?: number } = {}) {
      const authData = Buffer.concat([sha256(rpId), Buffer.from([o.flags ?? 0x45]), u32(0), Buffer.alloc(16), Buffer.from([0, credId.length]), credId, Buffer.from('a0', 'hex')]);
      return {
        id,
        clientData: client('webauthn.create', challenge, o.origin ?? ORIGIN).toString('base64url'),
        authData: authData.toString('base64url'),
        publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        alg: -7,
      };
    },
    get(challenge: string, o: { origin?: string; flags?: number; counter?: number; type?: string } = {}) {
      counter = o.counter ?? counter + 1;
      const authData = Buffer.concat([sha256(rpId), Buffer.from([o.flags ?? 0x05]), u32(counter)]);
      const clientData = client(o.type ?? 'webauthn.get', challenge, o.origin ?? ORIGIN);
      const signature = crypto.sign('sha256', Buffer.concat([authData, sha256(clientData)]), privateKey);
      return { id, clientData: clientData.toString('base64url'), authData: authData.toString('base64url'), signature: signature.toString('base64url') };
    },
  };
}

export async function sec2({ peek }: Stage) {
  console.log('인증 앱');
  check('표준(RFC 6238) 시험값과 같은 코드를 만든다', totpAt('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Math.floor(59 / 30)) === '287082' && totpAt('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Math.floor(1111111109 / 30)) === '081804');
  const phone = newPhone();
  const acc = await register('인증가', phone);
  const a = await connect(acc.token, acc.me.id);
  check('2단계 비밀번호 없이는 인증 앱을 이을 수 없다', (await a.ask('totp:begin', { current: PIN })).code === 'pin_first');
  await a.ask('pin:set', { pin: PIN });
  check('지금 비밀번호가 틀리면 시작하지 못한다', (await a.ask('totp:begin', { current: '111112' })).ok === false);
  const begun = await a.ask('totp:begin', { current: PIN });
  check('비밀값과 인증 앱에 넣을 주소를 받는다', /^[A-Z2-7]{32}$/.test(begun.secret ?? '') && String(begun.uri).startsWith('otpauth://totp/') && begun.uri.includes(begun.secret), begun);
  check('코드를 맞히기 전에는 켜지지 않는다', (await a.ask('totp:confirm', { code: '000000' })).ok === false && (await peek.get<{ totp_secret: string | null }>('SELECT totp_secret FROM users WHERE id = $1', a.id))!.totp_secret === null);
  const now = totpStep();
  const on = await a.ask('totp:confirm', { code: totpAt(begun.secret, now) });
  check('앱의 코드를 맞히면 켜진다', on.me?.hasTotp === true, on);
  const row = await peek.get<{ totp_secret: string }>('SELECT totp_secret FROM users WHERE id = $1', a.id);
  check('비밀값은 잠겨서 저장된다', !!row?.totp_secret && !row.totp_secret.includes(begun.secret));

  const t1 = await smsLogin(phone);
  check('새 기기에서는 인증 앱으로 확인하라고 한다', !!t1.pinTicket && t1.methods?.totp === true && t1.methods.pin === false && !t1.token, t1);
  const byPin = await post('/api/auth/pin', { ticket: t1.pinTicket, pin: PIN });
  check('인증 앱을 이은 뒤에는 여섯 자리 비밀번호만으로 들어올 수 없다', byPin.status === 400 && byPin.body.code === 'strong_needed', byPin);
  check('틀린 코드는 받지 않는다', (await post('/api/auth/totp', { ticket: t1.pinTicket, code: '123456' })).body.code === 'pin_wrong');
  check('켤 때 쓴 코드를 다시 쓸 수 없다', (await post('/api/auth/totp', { ticket: t1.pinTicket, code: totpAt(begun.secret, now) })).body.code === 'pin_wrong');
  const next = totpAt(begun.secret, now + 1);
  const in1 = await post('/api/auth/totp', { ticket: t1.pinTicket, code: next });
  check('맞는 코드로 들어온다', in1.status === 200 && !!in1.body.token, in1);
  const t2 = await smsLogin(phone);
  check('한 번 쓴 코드는 다른 로그인에서 다시 쓸 수 없다', (await post('/api/auth/totp', { ticket: t2.pinTicket, code: next })).body.code === 'pin_wrong');
  check('한 번 쓴 표로는 다시 들어올 수 없다', (await post('/api/auth/totp', { ticket: t1.pinTicket, code: totpAt(begun.secret, now + 2) })).status === 400);
  check('앞뒤 한 칸 밖의 코드는 받지 않는다', checkTotp(begun.secret, totpAt(begun.secret, now + 5)) === null && checkTotp(begun.secret, totpAt(begun.secret, now - 1)) === now - 1);
  let locked = false;
  for (let i = 0; i < 6 && !locked; i++) locked = (await post('/api/auth/totp', { ticket: t2.pinTicket, code: '000001' })).body.code === 'pin_locked';
  check('잇달아 틀리면 잠긴다', locked);
  await peek.run('UPDATE users SET pin_tries = 0, pin_locked_until = 0 WHERE id = $1', a.id);
  check('인증 앱을 끊으려면 비밀번호가 맞아야 한다', (await a.ask('totp:remove', { current: '111112' })).ok === false && (await a.ask('totp:remove', { current: PIN })).me?.hasTotp === false);

  console.log('패스키');
  await peek.run('UPDATE users SET pin_tries = 0, pin_locked_until = 0 WHERE id = $1', a.id);
  check('숫자 주소로 연 화면에서는 패스키를 만들 수 없다', (await a.ask('passkey:options', { current: PIN })).code === 'passkey');
  const w = await connectFrom(acc.token, acc.me.id, ORIGIN);
  check('비밀번호가 틀리면 시작하지 못한다', (await w.ask('passkey:options', { current: '111112' })).ok === false);
  const key = authenticator();
  const o1 = await w.ask('passkey:options', { current: PIN });
  check('만들 때 쓸 일회용 값과 주소 이름을 받는다', o1.rpId === 'gyeot.test' && String(o1.challenge).length >= 40, o1);
  check('다른 사이트에서 만든 것은 받지 않는다', (await w.ask('passkey:add', { cred: key.create(o1.challenge, { origin: 'https://evil.test' }) })).ok === false);
  check('한 번 틀리면 일회용 값은 버려진다', (await w.ask('passkey:add', { cred: key.create(o1.challenge) })).ok === false);
  const o2 = await w.ask('passkey:options', { current: PIN });
  check('기기에서 본인 확인을 하지 않은 것은 받지 않는다', (await w.ask('passkey:add', { cred: key.create(o2.challenge, { flags: 0x41 }) })).ok === false);
  const o3 = await w.ask('passkey:options', { current: PIN });
  const added = await w.ask('passkey:add', { cred: key.create(o3.challenge), name: '내 휴대폰' });
  check('패스키를 등록한다', added.me?.passkeys === 1 && added.passkeys?.[0]?.name === '내 휴대폰', added);
  const o4 = await w.ask('passkey:options', { current: PIN });
  check('같은 패스키를 두 번 등록할 수 없다', o4.exclude?.includes(key.id) && (await w.ask('passkey:add', { cred: key.create(o4.challenge) })).ok === false);

  const from = { Origin: ORIGIN };
  const p1 = await smsLogin(phone);
  check('패스키가 있으면 패스키로 확인하라고 한다', p1.methods?.passkey === true && p1.methods.pin === false, p1);
  const lo = (await post('/api/auth/passkey/options', { ticket: p1.pinTicket }, from)).body;
  check('이 계정의 패스키 목록을 받는다', lo.allow?.includes(key.id) && lo.rpId === 'gyeot.test', lo);
  const tryKey = async (cred: object, ticket = p1.pinTicket) => post('/api/auth/passkey', { ticket, cred }, from);
  check('다른 사이트에서 한 서명은 받지 않는다', (await tryKey(key.get(lo.challenge, { origin: 'https://evil.test' }))).status === 400);
  check('다른 일회용 값에 한 서명은 받지 않는다', (await tryKey(key.get('x'.repeat(43)))).status === 400);
  check('만들 때의 서명을 로그인에 쓸 수 없다', (await tryKey(key.get(lo.challenge, { type: 'webauthn.create' }))).status === 400);
  check('본인 확인 없이 한 서명은 받지 않는다', (await tryKey(key.get(lo.challenge, { flags: 0x01 }))).status === 400);
  const other = authenticator();
  check('남의 열쇠로 한 서명은 받지 않는다', (await tryKey({ ...other.get(lo.challenge), id: key.id })).status === 400 && (await tryKey(other.get(lo.challenge))).status === 400);
  const good = key.get(lo.challenge, { counter: 5 });
  const tampered = { ...good, authData: Buffer.concat([Buffer.from(good.authData, 'base64url').subarray(0, 33), Buffer.from([0, 0, 0, 9])]).toString('base64url') };
  check('서명한 뒤 고친 것은 받지 않는다', (await tryKey(tampered)).status === 400);
  const in2 = await tryKey(good);
  const cookie = in2.status === 200 ? 'ok' : '';
  check('패스키로 들어온다', in2.status === 200 && !!in2.body.me && cookie === 'ok', in2);
  const p2 = await smsLogin(phone);
  const lo2 = (await post('/api/auth/passkey/options', { ticket: p2.pinTicket }, from)).body;
  check('로그인마다 일회용 값이 다르다', !!lo2.challenge && lo2.challenge !== lo.challenge, lo2);
  check('앞서 한 서명을 다시 쓸 수 없다', (await tryKey(good, p2.pinTicket)).status === 400);
  check('사용 횟수가 뒤로 간 열쇠(복제 의심)는 받지 않는다', (await tryKey(key.get(lo2.challenge, { counter: 3 }), p2.pinTicket)).status === 400);
  const in3 = await tryKey(key.get(lo2.challenge, { counter: 6 }), p2.pinTicket);
  check('횟수가 늘어난 서명은 받는다', in3.status === 200, in3);
  const stranger = await join('남');
  check('남의 패스키를 지울 수 없다', (await stranger.ask('passkey:remove', { id: key.id, current: PIN })).ok === false);
  await a.ask('totp:begin', { current: PIN }).then((b2) => a.ask('totp:confirm', { code: totpAt(b2.secret, totpStep()) }));
  const off = await a.ask('pin:remove', { current: PIN });
  const left = await peek.get<{ c: number }>('SELECT COUNT(*) AS c FROM passkeys WHERE user_id = $1', a.id);
  check('2단계 비밀번호를 없애면 인증 앱과 패스키도 함께 없어진다', off.me?.hasPin === false && off.me.hasTotp === false && off.me.passkeys === 0 && Number(left!.c) === 0, off.me);

  console.log('내 위치가 보인 기록');
  const owner = await join('보임가');
  const viewer = await join('보는나');
  const far = await join('먼다');
  owner.socket.emit('loc:update', HERE);
  viewer.socket.emit('loc:update', { lat: 37.5668, lng: 126.9783 });
  await sleep(400);
  viewer.socket.emit('map:view', VIEW);
  await until(viewer, 'map:delta', (d) => d.up?.some((u: any) => u.id === owner.id));
  await sleep(900);
  const mine = await owner.ask('loc:views');
  check('내 핀을 본 사람이 기록에 남는다', mine.views?.some((v: any) => v.viewer?.id === viewer.id), mine);
  check('내가 위치를 내보낸 시간도 함께 본다', mine.spans?.length === 1 && mine.spans[0].endedAt === null, mine.spans);
  check('보지 않은 사람은 기록에 없다', !mine.views.some((v: any) => v.viewer?.id === far.id));
  check('남의 기록은 볼 수 없다 (자기 것만 온다)', !(await far.ask('loc:views')).views.length);
  viewer.socket.emit('map:view', { ...VIEW, zoom: 16 });
  await sleep(900);
  const rows = await peek.get<{ c: number }>('SELECT COUNT(*) AS c FROM loc_views WHERE owner_id = $1 AND viewer_id = $2', owner.id, viewer.id);
  check('같은 사람은 하루에 한 번만 적는다', Number(rows!.c) === 1, rows);
  await viewer.ask('people:nearby', HERE);
  far.socket.emit('loc:update', HERE);
  await sleep(300);
  await far.ask('people:nearby', HERE);
  await sleep(900);
  check('주변 목록으로 본 것도 기록에 남는다', (await owner.ask('loc:views')).views.some((v: any) => v.viewer?.id === far.id));

  console.log('주의 표시');
  const target = await join('수상한이');
  const fresh = (await owner.ask('user:get', { id: target.id })).user;
  check('가입한 지 사흘이 안 된 사람은 새 계정이라고 알려 준다', fresh?.fresh === true && !fresh.caution, fresh);
  await peek.run('UPDATE users SET created_at = created_at - $1 WHERE id = $2', 4 * 86_400_000, target.id);
  check('사흘이 지나면 표시가 사라진다', (await owner.ask('user:get', { id: target.id })).user?.fresh === undefined);
  await owner.ask('report', { userId: target.id, reason: 'scam', detail: '돈을 빌려 달라고 해요' });
  await viewer.ask('report', { userId: target.id, reason: 'scam' });
  check('두 사람이 신고한 것으로는 표시가 붙지 않는다', (await owner.ask('user:get', { id: target.id })).user?.caution === undefined);
  await far.ask('report', { userId: target.id, reason: 'spam' });
  const flagged = (await stranger.ask('user:get', { id: target.id })).user;
  check('서로 다른 세 사람이 신고하면 주의 표시가 붙는다', flagged?.caution === true, flagged);
  check('몇 명이 신고했는지, 누가 했는지는 알려 주지 않는다', !JSON.stringify(flagged).includes(owner.id) && Object.keys(flagged).every((k) => !/report/i.test(k)));

  console.log('비밀 메시지');
  const x = await join('비밀가');
  const y = await join('비밀나');
  const z = await join('비밀다');
  const room = await talk(x, y);
  const pubOf = () => crypto.createECDH('prime256v1').generateKeys().toString('base64url');
  const xPub = pubOf();
  check('엉뚱한 열쇠는 받지 않는다', (await x.ask('e2e:register', { pub: 'abc' })).ok === false && (await x.ask('e2e:register', { pub: crypto.randomBytes(65).toString('base64url') })).ok === false);
  const xSid = (await x.ask('e2e:register', { pub: xPub })).sessionId;
  const env = (o: Record<string, unknown> = {}, to: Record<string, string> = {}) =>
    JSON.stringify({ v: 1, sid: xSid, spk: xPub, epk: pubOf(), iv: crypto.randomBytes(12).toString('base64url'), ct: crypto.randomBytes(48).toString('base64url'), to, ...o });
  const wrap = () => crypto.randomBytes(40).toString('base64url');
  check('상대가 열쇠를 올리기 전에는 보낼 수 없다', (await x.ask('msg:send', { roomId: room, kind: 'secret', body: env({}, { [xSid]: wrap() }) })).code === 'e2e_peer');
  const ySid = (await y.ask('e2e:register', { pub: pubOf() })).sessionId;
  const zSid = (await z.ask('e2e:register', { pub: pubOf() })).sessionId;
  const listed = await x.ask('e2e:keys', { roomId: room });
  check('그 방 두 사람의 기기 열쇠만 받는다', listed.keys?.length === 2 && listed.keys.every((k: any) => [x.id, y.id].includes(k.userId)) && listed.sessionId === xSid, listed);
  check('내가 없는 방의 열쇠는 받을 수 없다', (await z.ask('e2e:keys', { roomId: room })).ok === false);
  const both = { [xSid]: wrap(), [ySid]: wrap() };
  check('다른 기기인 척 보낼 수 없다', (await x.ask('msg:send', { roomId: room, kind: 'secret', body: env({ sid: ySid }, both) })).code === 'e2e');
  check('올려 둔 것과 다른 열쇠로 보낼 수 없다', (await x.ask('msg:send', { roomId: room, kind: 'secret', body: env({ spk: pubOf() }, both) })).code === 'e2e');
  check('방 밖 사람의 기기를 받는 이로 넣을 수 없다', (await x.ask('msg:send', { roomId: room, kind: 'secret', body: env({}, { ...both, [zSid]: wrap() }) })).code === 'e2e');
  check('모양이 다른 봉투는 받지 않는다', (await x.ask('msg:send', { roomId: room, kind: 'secret', body: '{"v":1}' })).code === 'e2e' && (await x.ask('msg:send', { roomId: room, kind: 'secret', body: 'x'.repeat(20000) })).code === 'e2e');
  const push = await openPushService(3989);
  await y.ask('push:subscribe', push.subFor('/secret'));
  y.socket.emit('app:visible', { visible: false });
  await sleep(200);
  const body = env({}, both);
  const sent = await x.ask('msg:send', { roomId: room, kind: 'secret', body });
  check('비밀 메시지를 보낸다', sent.message?.kind === 'secret' && JSON.parse(sent.message.body).ct === JSON.parse(body).ct, sent);
  const got = await until(y, 'msg:new', (d) => d.message.kind === 'secret');
  check('상대는 봉투 그대로 받는다', got?.message.body === sent.message.body);
  await sleep(500);
  const note = push.pushed.find((p) => p.path === '/secret');
  check('알림에는 내용이 실리지 않는다', !!note && note.body?.body === '비밀 메시지를 보냈어요', note?.body);
  push.close();
  check('서버는 비밀 메시지를 번역하지도 전달하지도 못한다', (await y.ask('msg:translate', { id: sent.message.id, to: 'ko' })).ok === false && (await y.ask('msg:forward', { id: sent.message.id, roomIds: [room] })).ok === false);
  const g = (await x.ask('group:create', { title: '비밀 시험', ...HERE })).room.id;
  check('단체방에서는 비밀 메시지를 보낼 수 없다', (await x.ask('msg:send', { roomId: g, kind: 'secret', body })).ok === false);
  check('보낸 사람이 지울 수 있다', (await x.ask('msg:delete', { id: sent.message.id })).ok === true);

  for (const c of [a, w, stranger, owner, viewer, far, target, x, y, z]) c.socket.close();
}
