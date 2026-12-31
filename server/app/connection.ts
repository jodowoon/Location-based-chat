// 연결 하나의 처음과 끝: 누구인지 확인하고, 첫 화면에 필요한 것을 주고, 끊기면 뒤처리를 한다.
import * as auth from '../auth';
import { CALL_RELAY_ONLY, MAP_TILES, MAX_SOCKETS_PER_USER, TTL_MS, WORKER_SLOT } from '../config';
import * as db from '../db';
import * as presence from '../presence';
import * as push from '../push';
import * as translate from '../translate';
import type { InitPayload, Me } from '../../shared/types';
import { dropCaches, enqueue, handle, hasLocalSocket, io, loadCaches, localSockets, notifyPeers, refused, sessionRoom, userRoom, type S } from './io';
import { tokenOf } from './guard';
import * as map from './map';
import { deviceName, requireAgreement, requireBirthDate, sha256 } from './validate';
import * as admin from './features/admin';
import * as calls from './features/calls';
import * as friends from './features/friends';
import * as groups from './features/groups';
import * as profile from './features/profile';
import * as rooms from './features/rooms';
import { inMaintenance, service } from './service';

/** 약관 동의 전에는 내 정보만 준다 */
async function buildInit(uid: string, gated: boolean): Promise<InitPayload> {
  const base: InitPayload = {
    me: (await db.getMe(uid))!,
    rooms: [],
    friends: [],
    requestsIn: [],
    requestsOut: [],
    blocked: [],
    online: [],
    serverTime: Date.now(),
    ttlMs: TTL_MS,
    iceServers: [],
    relayOnly: CALL_RELAY_ONLY,
    pushKey: push.publicKey,
    mapTiles: MAP_TILES,
    translate: translate.enabled,
    service: service(),
    ringing: null,
  };
  if (gated) return base;
  const [roomList, friendList, requestsIn, requestsOut, blocked, online, ringing] = await Promise.all([
    db.listRooms(uid), db.listFriends(uid), db.listRequestsIn(uid), db.listRequestsOut(uid), db.listBlocked(uid), db.listOnlineFor(uid), db.calls.ringingFor(uid),
  ]);
  const caller = ringing ? await db.getPublicUser(ringing.from_id) : null;
  return {
    ...base,
    rooms: roomList,
    friends: friendList,
    requestsIn,
    requestsOut,
    blocked,
    online,
    iceServers: calls.iceServersFor(uid),
    ringing: ringing && caller ? { callId: ringing.id, from: caller, kind: ringing.kind } : null,
  };
}

io.use(async (socket, next) => {
  try {
    const given = socket.handshake.auth?.token; // 도구와 검사가 쓰는 길. 브라우저는 쿠키로 온다
    const token = tokenOf(socket.request) ?? (typeof given === 'string' ? given : null);
    const session = token ? await db.getSession(sha256(token)) : null;
    if (!session) {
      refused(socket.request);
      return next(new Error('unauthorized'));
    }
    const { me, sessionId, suspended, pinAt, since } = session;
    if (suspended) {
      const err = new Error('suspended') as Error & { data?: unknown };
      err.data = { suspended: { ...suspended, appealTicket: auth.appealTicket(me.id) } };
      return next(err);
    }
    if (inMaintenance() && !me.isAdmin) {
      const err = new Error('maintenance') as Error & { data?: unknown };
      err.data = { service: service() };
      return next(err);
    }
    if ((await db.online.countOf(me.id)) >= MAX_SOCKETS_PER_USER) return next(new Error('too_many'));
    Object.assign(socket.data, {
      uid: me.id,
      admin: me.isAdmin,
      minor: me.minor,
      guarded: me.guarded,
      name: me.nickname,
      sessionId,
      gated: me.needsConsent || me.needsBirthDate,
      ready: false,
      queue: Promise.resolve(),
      waiting: 0,
      view: null,
      viewDirty: false,
      mode: 'none',
      sent: new Map(),
      lastLocAt: 0,
      locLogId: 0,
      locOn: false,
      pinAt,
      since,
      phone: /Mobi|Android|iPhone|iPad/.test(socket.handshake.headers['user-agent'] ?? ''),
    });
    next();
  } catch (e) {
    console.error('[connect]', e);
    next(new Error('server_error'));
  }
});

io.on('connection', (socket: S) => {
  const { uid, sessionId } = socket.data;
  db.later(async (c) => {
    await db.online.add(c, socket.id, uid, WORKER_SLOT);
    await db.sessions.touch(c, sessionId, deviceName(socket.handshake.headers['user-agent']));
  });
  const first = !hasLocalSocket(uid);
  socket.join([userRoom(uid), sessionRoom(sessionId)]);

  // 첫 화면 자료를 줄의 맨 앞에 세운다. 접속하자마자 온 부탁은 이것이 끝난 뒤에 차례로 처리된다
  enqueue(socket, () => greet(socket, first));

  for (const feature of [map, rooms, groups, friends, profile, calls, admin]) feature.bind(socket);

  // 약관 동의 (약관이 바뀌었거나, 동의 절차가 생기기 전에 가입한 사람)
  handle(socket, 'consent:agree', async (d) => {
    const me = (await db.getMe(uid))!;
    requireAgreement(d.agree);
    await db.recordConsent(uid, me.needsBirthDate ? requireBirthDate(d.birthDate) : null);
    // 생년월일을 이제 받았다면 청소년 구분도 이때 정해진다
    const minor = await db.minorOf(uid);
    for (const s of await io.in(userRoom(uid)).fetchSockets()) s.data.minor = minor;
    // 같은 계정의 다른 기기도 함께 풀어 준다
    io.in(userRoom(uid)).emit('consent:done', {});
    io.serverSideEmit('ungate', uid);
    await ungate(uid);
    return { init: await buildInit(uid, false) };
  });

  socket.on('disconnect', () => {
    calls.onSocketGone(socket.id).catch((e) => console.error('[call]', e));
    map.endLocLog(socket);
    if (!hasLocalSocket(uid)) dropCaches(uid);
    // 접속 기록은 모아서 지우고, 지워진 뒤에 "이제 아무 기기도 접속해 있지 않은지" 본다
    db.later(
      async (c) => {
        await db.online.remove(c, socket.id);
        await db.sessions.touch(c, sessionId);
      },
      () => (hasLocalSocket(uid) ? undefined : announceGone(uid)),
    );
  });
});

async function greet(socket: S, first: boolean) {
  const { uid, gated } = socket.data;
  const me = await db.getMe(uid);
  if (!me) {
    socket.disconnect(true);
    return;
  }
  await loadCaches(uid, me.visibility);
  const cameOnline = first && !gated && !(await db.online.hasOther(uid, socket.id));
  const init = await buildInit(uid, gated);
  if (!socket.connected) return;
  socket.emit('init', init);
  socket.data.ready = true;
  await pendingNews(socket, me);
  map.pushMap(socket); // 먼저 와 있던 지도 화면이 있으면 지금 채운다
  if (cameOnline) {
    presence.setOnline(uid, true);
    await notifyPeers(uid, 'user:online', { id: uid, on: true });
  }
}

/** 접속해 있지 않은 동안 생긴, 꼭 알아야 하는 일 */
async function pendingNews(socket: S, me: Me) {
  const warning = await db.notices.get(me.id);
  if (warning) {
    // 화면이 받았다고 답한 뒤에야 지운다
    socket.timeout(10_000).emit('notice', { text: warning, keep: true }, (failed: unknown) => {
      if (!failed) db.notices.set(me.id, null).catch((e) => console.error('[notice]', e));
    });
  }
  if (me.pinResetAt) {
    const when = new Intl.DateTimeFormat('ko-KR', { timeZone: me.notify.quiet.tz, month: 'long', day: 'numeric' }).format(me.pinResetAt);
    socket.emit('notice', { text: `${when}에 2단계 비밀번호가 풀려요. 누군가 초기화를 부탁했어요. 본인이 아니면 '2단계 비밀번호'에서 취소하세요.`, security: true });
  }
}

/** 어느 기기로도 접속해 있지 않게 됐으면 알린다 */
export async function announceGone(uid: string) {
  if (await db.online.has(uid)) return;
  presence.setOnline(uid, false);
  await notifyPeers(uid, 'user:online', { id: uid, on: false });
}

/** 약관 동의가 끝난 계정의, 이 프로세스에 붙은 연결을 풀어 준다 */
async function ungate(uid: string) {
  for (const s of localSockets(uid)) s.data.gated = false;
  if (!hasLocalSocket(uid)) return;
  presence.setOnline(uid, true);
  await notifyPeers(uid, 'user:online', { id: uid, on: true });
}
io.on('ungate', (uid: string) => {
  ungate(uid).catch((e) => console.error('[ungate]', e));
});
