// 실시간 연결의 바탕: 연결 만들기, 요청 처리 틀, 사람마다 들고 있는 것(차단·친구·공개 범위), 자주 쓰는 확인.
import type { IncomingMessage } from 'node:http';
import { Server, type Socket } from 'socket.io';
import { createAdapter } from '../bus';
import { NO_LIMITS } from '../config';
import * as db from '../db';
import type { MapView, PublicUser, Visibility } from '../../shared/types';
import { clientIp, counter, hostOk, isLoopback, isPlainLan, originOk } from './guard';
import { AuthError } from '../auth';
import { AppError, dropNul } from './validate';

export interface SocketData {
  uid: string;
  /** 운영자인가 (점검 중에도 들어올 수 있다) */
  admin: boolean;
  /** 청소년 보호 대상인가 */
  minor: boolean;
  /** 보호자의 요청으로 제한이 걸려 있다 */
  guarded: boolean;
  name: string;
  sessionId: string;
  /** 약관 동의(또는 생년월일)가 아직 없어 동의 화면에 묶여 있다 */
  gated: boolean;
  /** 차단·친구 목록까지 읽어 와서 지도를 보내도 된다 */
  ready: boolean;
  /** 이 연결이 부탁한 일들. 한 줄로 세워 차례로 한다 — 먼저 보낸 메시지가 늦게 올라가지 않게 */
  queue: Promise<void>;
  waiting: number;
  view: MapView | null;
  viewDirty: boolean;
  mode: 'none' | 'users' | 'clusters';
  /** 이 화면에 이미 보낸 사람들: id → [위도, 경도, 접속 여부, 프로필 판] */
  sent: Map<string, [number, number, boolean, number]>;
  lastLocAt: number;
  /** 위치정보 수집 사실 기록의 줄 번호 */
  locLogId: number;
  /** 위치 수집 기록을 열어 두었는가 (기록 번호는 묶음이 적힌 뒤에 생긴다) */
  locOn: boolean;
  /** 이 기기에서 2단계 비밀번호를 확인한 시각 (운영자 화면에 쓴다) */
  pinAt: number;
  /** 이 기기가 로그인한 시각 */
  since: number;
  /** 휴대폰인가. 위치는 들고 다니는 기기의 것을 먼저 믿는다 */
  phone: boolean;
  /** 잇는 중인 인증 앱의 비밀값 (코드를 한 번 맞혀야 저장한다) */
  totpPending?: string;
  /** 만드는 중인 패스키에 준 일회용 값 */
  passkeyChallenge?: string;
}

export type S = Socket<any, any, any, SocketData>;

/** 1분 동안 한 주소에서 새로 잇는 수와, 로그인되지 않은 채 두드린 수 */
const knocks = counter(60_000);
const MAX_KNOCKS = 300;
const MAX_REFUSED = 40;
export const refused = (req: IncomingMessage) => void knocks.add(`no:${clientIp(req)}`);

export const io = new Server<any, any, any, SocketData>({
  allowRequest: (req, done) => {
    const ip = clientIp(req);
    const busy = !isLoopback(req) && (knocks.add(ip) > MAX_KNOCKS || knocks.of(`no:${ip}`) > MAX_REFUSED);
    done(null, hostOk(req) && originOk(req) && !isPlainLan(req) && !busy);
  },
  // 웹소켓만 쓴다: 요청마다 다른 프로세스로 가도 되므로 프로세스를 늘리기 쉽고, 연결당 부담도 가장 작다
  transports: ['websocket'],
  maxHttpBufferSize: 700_000,
  pingInterval: 20_000,
  pingTimeout: 15_000,
  perMessageDeflate: false,
  adapter: createAdapter(),
});

export const userRoom = (uid: string) => `u:${uid}`;
export const sessionRoom = (sessionId: string) => `s:${sessionId}`;
export const toUser = (uid: string) => io.to(userRoom(uid));

/** 여러 사람에게 한 번에. 아무도 없으면 보내지 않는다 (받을 곳을 비워 두면 모두에게 가 버린다) */
export function emitTo(uids: string[], event: string, payload: unknown): void {
  if (uids.length) io.to(uids.map(userRoom)).emit(event, payload);
}

export const hasLocalSocket = (uid: string) => (io.sockets.adapter.rooms.get(userRoom(uid))?.size ?? 0) > 0;

/** 이 프로세스에 붙은 그 사람의 연결들 */
export function* localSockets(uid: string): Generator<S> {
  for (const id of io.sockets.adapter.rooms.get(userRoom(uid)) ?? []) {
    const s = io.sockets.sockets.get(id) as S | undefined;
    if (s) yield s;
  }
}

/** 로그인을 지운 기기를 곧바로 내보낸다. tell: 화면에 "다른 기기에서 로그아웃시켰다"고 알린다 */
export function kickSessions(ids: string[], tell = true): void {
  if (!ids.length) return;
  const rooms = ids.map(sessionRoom);
  if (tell) io.in(rooms).emit('session:ended', {});
  setTimeout(() => io.in(rooms).disconnectSockets(true), 100);
}

// ───────── 사람마다 들고 있는 것 (이 프로세스에 접속해 있는 동안만)

/** 서로 보이지 않아야 하는 사람들(차단한 쪽과 당한 쪽 모두) */
export const hiddenOf = new Map<string, Set<string>>();
/** 친구들. "친구에게만" 공개한 사람을 볼 수 있는지 가린다 */
export const friendsOf = new Map<string, Set<string>>();
/** 내 위치를 누구에게 보일지 */
export const visibilityOf = new Map<string, Visibility>();

export async function loadCaches(uid: string, visibility?: Visibility): Promise<void> {
  const [hidden, friends] = await Promise.all([db.listHiddenIds(uid), db.listFriendIds(uid)]);
  if (!hasLocalSocket(uid)) return; // 읽는 사이에 나갔다
  hiddenOf.set(uid, new Set(hidden));
  friendsOf.set(uid, new Set(friends));
  // 공개 범위는 바뀔 때마다 따로 알려 온다(setVisibility). 늦게 읽은 옛 값이 그것을 덮으면 안 된다
  if (visibility && !visibilityOf.has(uid)) visibilityOf.set(uid, visibility);
}

export function dropCaches(uid: string): void {
  hiddenOf.delete(uid);
  friendsOf.delete(uid);
  visibilityOf.delete(uid);
}

/** 차단·친구 관계가 바뀐 사람을 모든 프로세스가 다시 읽게 한다 */
export async function refreshUsers(ids: string[]): Promise<void> {
  io.serverSideEmit('refresh', ids);
  await reloadLocal(ids);
}

const reloadLocal = (ids: string[]) => Promise.all(ids.filter(hasLocalSocket).map((id) => loadCaches(id)));
io.on('refresh', (ids: string[]) => {
  reloadLocal(ids).catch((e) => console.error('[refresh]', e));
});

/** 접속해 있는 친구·대화 상대에게 한 번에 알린다. 접속 여부는 알아도 되는 사이에게만 */
export async function notifyPeers(uid: string, event: 'user:online' | 'user:update', payload: unknown): Promise<void> {
  emitTo(await (event === 'user:online' ? db.listWatchers(uid) : db.listOnlinePeerIds(uid)), event, payload);
}

// ───────── 요청 처리

/** 약관에 동의하기 전에도 할 수 있는 일 */
const OPEN_EVENTS = new Set(['consent:agree', 'account:delete', 'push:unsubscribe']);
const MAX_WAITING = 200;

/** 이 연결의 일을 한 줄로 세운다 */
export function enqueue(socket: S, job: () => Promise<void>): void {
  socket.data.waiting++;
  socket.data.queue = socket.data.queue.then(job).catch((e) => console.error('[queue]', e)).finally(() => void socket.data.waiting--);
}

/**
 * 답이 필요 없는 잦은 소식(위치, 지도 화면, 입력 중)을 받는다. 무엇이 들어와도 프로세스가 죽지 않게 여기서 오류를 막는다 —
 * 그냥 socket.on 으로 받으면 한 사람이 보낸 이상한 값 하나가 그 프로세스에 붙은 모두를 끊어 버린다.
 */
export function listen(socket: S, event: string, fn: (data: any) => unknown): void {
  const failed = (e: unknown) => {
    if (!tooFast(socket.data.uid, 'odd', 3, 60_000)) console.error(`[${event}]`, e);
  };
  socket.on(event, (data: unknown = {}) => {
    if (socket.data.gated || typeof data !== 'object' || data === null) return;
    try {
      void Promise.resolve(fn(dropNul(data))).catch(failed);
    } catch (e) {
      failed(e);
    }
  });
}

/** 답을 돌려주는 부탁을 받는다. 한 연결의 부탁은 온 차례대로 하나씩 처리한다 */
export function handle(socket: S, event: string, fn: (data: any) => unknown): void {
  socket.on(event, (data: unknown, ack?: (res: unknown) => void) => {
    const reply = typeof ack === 'function' ? ack : () => undefined;
    if (socket.data.waiting >= MAX_WAITING || tooFast(socket.data.uid, 'any', 400, 10_000)) {
      reply({ ok: false, error: '요청이 너무 많아요. 잠시만요' });
      return;
    }
    enqueue(socket, async () => {
      try {
        if (socket.data.gated && !OPEN_EVENTS.has(event)) throw new AppError('약관에 먼저 동의해 주세요', 'consent');
        const result = await fn(dropNul(data ?? {}));
        reply({ ok: true, ...((result as object) ?? {}) });
      } catch (e) {
        const known = e instanceof AppError || e instanceof AuthError;
        if (!known) console.error(`[${event}]`, e);
        reply({ ok: false, error: known ? e.message : '요청을 처리하지 못했어요', ...(known && e.code ? { code: e.code } : {}) });
      }
    });
  });
}

// 최근에 한 일의 시각들. 연결이 아니라 사람에게 매어 둔다 — 끊었다 다시 붙는 것으로 비켜 갈 수 없게
const recent = new Map<string, { times: number[]; windowMs: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [key, r] of recent) if (now - (r.times.at(-1) ?? 0) > r.windowMs) recent.delete(key);
}, 60_000).unref();

/** 정해진 시간 안에 max 번을 넘었으면 true. 넘지 않았으면 이번 것을 센다 */
export function tooFast(uid: string, key: string, max: number, windowMs: number): boolean {
  if (NO_LIMITS) return false;
  const id = `${uid}:${key}`;
  const now = Date.now();
  const r = recent.get(id) ?? recent.set(id, { times: [], windowMs }).get(id)!;
  while (r.times.length && now - r.times[0] >= windowMs) r.times.shift();
  if (r.times.length >= max) return true;
  r.times.push(now);
  return false;
}

export function limit(socket: S, key: string, max: number, windowMs: number, message: string): void {
  if (tooFast(socket.data.uid, key, max, windowMs)) throw new AppError(message);
}

export async function requireUser(id: unknown): Promise<PublicUser> {
  const u = typeof id === 'string' ? await db.getPublicUser(id) : null;
  if (!u) throw new AppError('사용자를 찾을 수 없어요');
  return u;
}

export async function requireRoom(roomId: unknown, uid: string): Promise<db.RoomInfo> {
  const r = typeof roomId === 'string' ? await db.getRoomInfo(roomId) : null;
  if (!r || !r.members.includes(uid)) throw new AppError('사라진 대화방이에요');
  return r;
}

export const peerOf = (r: db.RoomInfo, uid: string) => r.members.find((id) => id !== uid) ?? uid;

/** 이 방에서 uid 의 말을 볼 사람들 (차단한 사이는 단체방에서도 서로 보이지 않는다) */
export const audience = (r: db.RoomInfo, uid: string) => r.members.filter((id) => id !== uid && !hiddenOf.get(uid)?.has(id));

/** 운영 현황에 적을, 이 프로세스가 처리한 메시지 수 */
export const counters = { messages: 0 };
