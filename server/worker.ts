// 작업 프로세스. 접속을 받아 실제 일을 한다. 같은 것이 여러 개 떠서 코어를 나눠 쓰고,
// 서로 맞춰야 하는 것은 DB(접속 상태·통화)와 프로세스 간 전달(실시간 이벤트·위치)로 맞춘다.
import express from 'express';
import compression from 'compression';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Server, type Socket } from 'socket.io';
import { createAdapter } from './bus';
import {
  CALL_RING_MS,
  DATA_DIR,
  DIST_DIR,
  HTTPS_PORT,
  LOCATION_LOG_KEEP_MS,
  MAP_MAX_USERS,
  MAP_TICK_MS,
  MAP_TILES,
  MAX_SOCKETS_PER_USER,
  METRICS_TOKEN,
  OFFLINE_LINGER_MS,
  PORT,
  PURGE_INTERVAL_MS,
  REPORT_KEEP_MS,
  STUN_URLS,
  TRUST_PROXY,
  TTL_MS,
  TURN_CREDENTIAL,
  TURN_SECRET,
  TURN_URLS,
  TURN_USERNAME,
  TWA_PACKAGE,
  TWA_SHA256,
  UPLOAD_DIR,
  WORKER_SLOT,
} from './config';
import * as auth from './auth';
import * as db from './db';
import * as push from './push';
import * as presence from './presence';
import * as moderation from './moderation';
import { searchPlaces } from './geocode';
import {
  BIO_MAX,
  FOREVER,
  LEGAL_VERSION,
  MESSAGE_MAX,
  MIN_AGE,
  NICKNAME_MAX,
  PHOTO_MAX_BYTES,
  REPORT_REASONS,
  USERS_MIN_ZOOM,
  ageOf,
  type AdminAction,
  type AdminReport,
  type AdminStats,
  type CallKind,
  type CallLog,
  type Cluster,
  type IceServer,
  type InitPayload,
  type MapDelta,
  type MapView,
  type PublicUser,
} from '../shared/types';

const SLOT = WORKER_SLOT;
const startedAt = Date.now();

/** 사용자에게 그대로 보여 줘도 되는 오류 */
class AppError extends Error {
  constructor(message: string, public code?: string) {
    super(message);
  }
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const newId = () => crypto.randomBytes(12).toString('base64url');
const chars = (s: string) => [...s].length;

function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string') throw new AppError('입력값을 확인해 주세요');
  const s = v.replace(/\s+/g, ' ').trim();
  if (chars(s) > max) throw new AppError(`${max}자까지 쓸 수 있어요`);
  return s;
}

function cleanNickname(v: unknown): string {
  const s = cleanText(v, NICKNAME_MAX);
  if (!s) throw new AppError('닉네임을 입력해 주세요');
  if (moderation.contains(s)) throw new AppError('닉네임에 쓸 수 없는 말이 들어 있어요');
  return s;
}

function cleanBio(v: unknown): string {
  const s = cleanText(v, BIO_MAX);
  if (moderation.contains(s)) throw new AppError('소개에 쓸 수 없는 말이 들어 있어요');
  return s;
}

/** 약관 네 가지에 모두 동의했는지 */
function requireAgreement(agree: unknown): void {
  const a = (agree ?? {}) as Record<string, unknown>;
  if (!(a.terms === true && a.privacy === true && a.location === true && a.age14 === true)) {
    throw new AppError('필수 약관에 모두 동의해 주세요');
  }
}

/** 생년월일을 확인하고 돌려준다. 만 14세 미만이면 underage 오류 */
function requireBirthDate(v: unknown): string {
  const age = typeof v === 'string' ? ageOf(v) : null;
  if (age === null || age > 120) throw new AppError('생년월일을 확인해 주세요');
  if (age < MIN_AGE) throw new AppError(`만 ${MIN_AGE}세 미만은 이용할 수 없어요`, 'underage');
  return v as string;
}

// ───────── HTTP

const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY) app.set('trust proxy', TRUST_PROXY);
app.use(compression());
app.use(express.json({ limit: '32kb' }));

const tileOrigin = (() => {
  try {
    const u = new URL(MAP_TILES.url.replace('{s}', 'a').replace(/[{}]/g, ''));
    return MAP_TILES.url.includes('{s}') ? `${u.protocol}//*.${u.hostname.split('.').slice(1).join('.')}` : u.origin;
  } catch {
    return 'https:';
  }
})();
const CSP = [
  "default-src 'self'",
  `img-src 'self' data: blob: ${tileOrigin}`,
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self' ws: wss:",
  "media-src 'self' blob:",
  "worker-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
].join('; ');

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=(self)');
  next();
});

app.get('/healthz', (_req, res) => {
  try {
    db.db.prepare('SELECT 1').get();
    res.json({ ok: true, worker: SLOT });
  } catch {
    res.status(503).json({ ok: false, worker: SLOT });
  }
});

// 감시 도구(Prometheus 등)가 읽어 가는 수치. 암호(METRICS_TOKEN)를 정해 두었을 때만 열린다.
app.get('/metrics', (req, res) => {
  const given = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || String(req.query.token ?? '');
  if (!METRICS_TOKEN || given !== METRICS_TOKEN) {
    res.status(404).end();
    return;
  }
  const t = db.stats.totals();
  const lines = [
    `gyeot_users_total ${t.users}`,
    `gyeot_users_online ${t.online}`,
    `gyeot_sockets ${t.sockets}`,
    `gyeot_reports_open ${t.openReports}`,
    `gyeot_photos_pending ${t.pendingPhotos}`,
    `gyeot_messages_last_minute ${t.messagesLastMin}`,
  ];
  for (const w of db.stats.workers()) {
    lines.push(`gyeot_worker_sockets{worker="${w.slot}"} ${w.sockets}`);
    lines.push(`gyeot_worker_event_loop_lag_ms{worker="${w.slot}"} ${w.lag_ms}`);
    lines.push(`gyeot_worker_memory_mb{worker="${w.slot}"} ${w.rss_mb}`);
  }
  res.type('text/plain').send(`${lines.join('\n')}\n`);
});

// 플레이스토어용 앱(TWA)이 이 사이트의 주인임을 확인할 때 읽는 파일
app.get('/.well-known/assetlinks.json', (_req, res) => {
  if (!TWA_PACKAGE || !TWA_SHA256.length) {
    res.status(404).end();
    return;
  }
  res.json([
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: TWA_PACKAGE, sha256_cert_fingerprints: TWA_SHA256 },
    },
  ]);
});

// ── 휴대폰 번호로 가입·로그인: ① 인증번호 받기 → ② 확인 → (처음 온 번호면) ③ 약관 동의·생년월일·닉네임

class HttpError extends Error {
  constructor(message: string, public status: number, public extra: object = {}) {
    super(message);
  }
}

function authRoute(fn: (req: express.Request) => unknown | Promise<unknown>): express.RequestHandler {
  return async (req, res) => {
    try {
      res.json(await fn(req));
    } catch (e) {
      if (e instanceof auth.AuthError) res.status(e.status).json({ error: e.message });
      else if (e instanceof HttpError) res.status(e.status).json({ error: e.message, ...e.extra });
      else if (e instanceof AppError) res.status(400).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
      else {
        console.error('[auth]', e);
        res.status(500).json({ error: '요청을 처리하지 못했어요' });
      }
    }
  };
}

function startSession(userId: string) {
  const suspended = db.getSuspension(userId);
  if (suspended) throw new HttpError('이용이 제한된 계정이에요', 403, { suspended });
  const token = crypto.randomBytes(32).toString('hex');
  db.createSession(sha256(token), userId);
  return { token, me: db.getMe(userId)! };
}

app.post('/api/auth/request', authRoute((req) => auth.requestCode(req.body?.phone, req.ip ?? 'unknown')));

app.post(
  '/api/auth/verify',
  authRoute((req) => {
    const verified = auth.verifyCode(req.body?.phone, req.body?.code);
    const userId = db.getUserIdByPhone(verified.phoneHash);
    // 이미 가입한 번호면 바로 로그인, 처음이면 약관 동의와 닉네임을 받으러 간다
    return userId ? startSession(userId) : { ticket: auth.issueTicket(verified) };
  }),
);

app.post(
  '/api/auth/signup',
  authRoute((req) => {
    const verified = auth.peekTicket(req.body?.ticket);
    const existing = db.getUserIdByPhone(verified.phoneHash);
    if (existing) {
      // 표를 받은 뒤 같은 번호로 다른 기기에서 먼저 가입을 끝냈다면 그 계정으로 들어간다
      auth.redeemTicket(req.body?.ticket);
      return startSession(existing);
    }
    if (auth.isUnderageLocked(verified.phoneHash)) {
      throw new AppError(`만 ${MIN_AGE}세 미만은 이용할 수 없어요`, 'underage');
    }
    requireAgreement(req.body?.agree);
    let birthDate: string;
    try {
      birthDate = requireBirthDate(req.body?.birthDate);
    } catch (e) {
      if (e instanceof AppError && e.code === 'underage') {
        auth.redeemTicket(req.body?.ticket);
        auth.markUnderage(verified.phoneHash);
      }
      throw e;
    }
    const nickname = cleanNickname(req.body?.nickname);
    auth.redeemTicket(req.body?.ticket);
    const me = db.createUser({ id: newId(), nickname, birthDate, ...verified });
    return startSession(me.id);
  }),
);

app.get('/api/geocode', async (req, res) => {
  try {
    res.json({ places: await searchPlaces(String(req.query.q ?? '')) });
  } catch {
    res.status(502).json({ error: '지금은 검색할 수 없어요', places: [] });
  }
});

app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '30d', immutable: true, fallthrough: false, dotfiles: 'deny' }));
app.use(
  express.static(DIST_DIR, {
    index: false,
    setHeaders(res, file) {
      // 이름에 해시가 붙은 파일은 오래 기억해도 안전하다
      if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    },
  }),
);
app.use((req, res) => {
  const index = path.join(DIST_DIR, 'index.html');
  if (req.method !== 'GET' || !fs.existsSync(index)) {
    res.status(404).send('화면 파일이 없습니다. 먼저 npm run build 를 실행하세요.');
    return;
  }
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(index);
});

// ───────── 실시간 연결

interface SocketData {
  uid: string;
  tokenHash: string;
  /** 약관 동의(또는 생년월일)가 아직 없어 동의 화면에 묶여 있다 */
  gated: boolean;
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
  msgWindow: number[];
  photoWindow: number[];
}

type S = Socket<any, any, any, SocketData>;

const io = new Server<any, any, any, SocketData>({
  // 웹소켓만 쓴다: 요청마다 다른 프로세스로 가도 되므로 프로세스를 늘리기 쉽고, 연결당 부담도 가장 작다
  transports: ['websocket'],
  maxHttpBufferSize: 700_000,
  pingInterval: 20_000,
  pingTimeout: 15_000,
  perMessageDeflate: false,
  adapter: createAdapter(),
});

const room = (uid: string) => `u:${uid}`;
const toUser = (uid: string) => io.to(room(uid));
const hasLocalSocket = (uid: string) => (io.sockets.adapter.rooms.get(room(uid))?.size ?? 0) > 0;

/** 서로 보이지 않아야 하는 사람들(차단한 쪽과 당한 쪽 모두). 이 프로세스에 접속해 있는 동안만 들고 있는다 */
const hiddenOf = new Map<string, Set<string>>();
const shareOf = new Map<string, boolean>();

function loadCaches(uid: string) {
  const me = db.getMe(uid);
  if (!me) return;
  shareOf.set(uid, me.shareLocation);
  hiddenOf.set(uid, new Set(db.listHiddenIds(uid)));
}

/** 차단·위치 공유 설정이 바뀐 사람을 모든 프로세스가 다시 읽게 한다 */
function refreshUsers(ids: string[]) {
  for (const id of ids) if (hasLocalSocket(id)) loadCaches(id);
  io.serverSideEmit('refresh', ids);
}

/** 접속해 있는 친구·대화 상대에게 한 번에 알린다 */
function notifyPeers(uid: string, event: string, payload: unknown) {
  const ids = db.listOnlinePeerIds(uid);
  if (ids.length) io.to(ids.map(room)).emit(event, payload);
}

function iceServersFor(uid: string): IceServer[] {
  const list: IceServer[] = STUN_URLS.length ? [{ urls: STUN_URLS }] : [];
  if (!TURN_URLS.length) return list;
  if (TURN_SECRET) {
    // coturn 의 use-auth-secret 방식: 하루 동안만 쓸 수 있는 이름·암호
    const username = `${Math.floor(Date.now() / 1000) + 24 * 3600}:${uid}`;
    const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
    list.push({ urls: TURN_URLS, username, credential });
  } else if (TURN_USERNAME) list.push({ urls: TURN_URLS, username: TURN_USERNAME, credential: TURN_CREDENTIAL });
  return list;
}

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  const tokenHash = typeof token === 'string' ? sha256(token) : '';
  const me = tokenHash ? db.getMeByToken(tokenHash) : null;
  if (!me) return next(new Error('unauthorized'));
  const suspended = db.getSuspension(me.id);
  if (suspended) {
    const err = new Error('suspended') as Error & { data?: unknown };
    err.data = { suspended };
    return next(err);
  }
  if (db.online.countOf(me.id) >= MAX_SOCKETS_PER_USER) return next(new Error('too_many'));
  socket.data.uid = me.id;
  socket.data.tokenHash = tokenHash;
  socket.data.gated = me.needsConsent || me.needsBirthDate;
  socket.data.view = null;
  socket.data.viewDirty = false;
  socket.data.mode = 'none';
  socket.data.sent = new Map();
  socket.data.lastLocAt = 0;
  socket.data.locLogId = 0;
  socket.data.locOn = false;
  socket.data.msgWindow = [];
  socket.data.photoWindow = [];
  next();
});

/** 약관에 동의하기 전에도 할 수 있는 일 */
const OPEN_EVENTS = new Set(['consent:agree', 'auth:logout', 'account:delete', 'push:unsubscribe']);

function handle(socket: S, event: string, fn: (data: any) => unknown) {
  socket.on(event, async (data: unknown, ack?: (res: unknown) => void) => {
    try {
      if (socket.data.gated && !OPEN_EVENTS.has(event)) throw new AppError('약관에 먼저 동의해 주세요', 'consent');
      const result = await fn(data ?? {});
      if (typeof ack === 'function') ack({ ok: true, ...((result as object) ?? {}) });
    } catch (e) {
      const known = e instanceof AppError;
      if (!known) console.error(`[${event}]`, e);
      if (typeof ack === 'function') {
        ack({ ok: false, error: known ? e.message : '요청을 처리하지 못했어요', ...(known && e.code ? { code: e.code } : {}) });
      }
    }
  });
}

function requireUser(id: unknown): PublicUser {
  const u = typeof id === 'string' ? db.getPublicUser(id) : null;
  if (!u) throw new AppError('사용자를 찾을 수 없어요');
  return u;
}

function requireRoom(roomId: unknown, uid: string): db.RoomMembers {
  const r = typeof roomId === 'string' ? db.getRoomMembers(roomId) : null;
  if (!r || (r.a !== uid && r.b !== uid)) throw new AppError('사라진 대화방이에요');
  return r;
}

const peerOf = (r: db.RoomMembers, uid: string) => (r.a === uid ? r.b : r.a);

function buildInit(uid: string): InitPayload {
  const ringing = db.calls.ringingFor(uid);
  const caller = ringing ? db.getPublicUser(ringing.from_id) : null;
  return {
    me: db.getMe(uid)!,
    rooms: db.listRooms(uid),
    friends: db.listFriends(uid),
    requestsIn: db.listRequestsIn(uid),
    requestsOut: db.listRequestsOut(uid),
    blocked: db.listBlocked(uid),
    online: db.listOnlinePeerIds(uid),
    serverTime: Date.now(),
    ttlMs: TTL_MS,
    iceServers: iceServersFor(uid),
    pushKey: push.publicKey,
    mapTiles: MAP_TILES,
    ringing: ringing && caller ? { callId: ringing.id, from: caller, kind: ringing.kind } : null,
  };
}

/** 약관 동의 전에는 내 정보만 준다 */
function gatedInit(uid: string): InitPayload {
  return {
    me: db.getMe(uid)!,
    rooms: [],
    friends: [],
    requestsIn: [],
    requestsOut: [],
    blocked: [],
    online: [],
    serverTime: Date.now(),
    ttlMs: TTL_MS,
    iceServers: [],
    pushKey: push.publicKey,
    mapTiles: MAP_TILES,
    ringing: null,
  };
}

let messageCount = 0;

io.on('connection', (socket: S) => {
  const uid = socket.data.uid;
  const first = !hasLocalSocket(uid) && !db.online.has(uid);
  db.later(() => db.online.add(socket.id, uid, SLOT));
  socket.join(room(uid));
  loadCaches(uid);

  if (first && !socket.data.gated) {
    presence.setOnline(uid, true);
    notifyPeers(uid, 'user:online', { id: uid, on: true });
  }
  socket.emit('init', socket.data.gated ? gatedInit(uid) : buildInit(uid));

  // ── 약관 동의 (약관이 바뀌었거나, 동의 절차가 생기기 전에 가입한 사람)

  handle(socket, 'consent:agree', (d) => {
    const me = db.getMe(uid)!;
    requireAgreement(d.agree);
    const birthDate = me.needsBirthDate ? requireBirthDate(d.birthDate) : null;
    db.recordConsent(uid, birthDate);
    // 같은 계정의 다른 기기도 함께 풀어 준다
    io.in(room(uid)).emit('consent:done', {});
    io.serverSideEmit('ungate', uid);
    ungate(uid);
    return { init: buildInit(uid) };
  });

  // ── 위치와 지도

  socket.on('loc:update', (d: { lat?: unknown; lng?: unknown }) => {
    if (socket.data.gated) return;
    const now = Date.now();
    if (now - socket.data.lastLocAt < 400) return;
    // 소수 여섯 자리(약 10cm)면 충분하다. 자릿수를 줄이면 지도 갱신이 그만큼 가벼워진다
    const lat = Math.round(Number(d?.lat) * 1e6) / 1e6;
    const lng = Math.round(Number(d?.lng) * 1e6) / 1e6;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
    if (!shareOf.get(uid)) return;
    socket.data.lastLocAt = now;
    if (!socket.data.locOn) {
      socket.data.locOn = true;
      db.later(() => (socket.data.locLogId = db.locLog.start(uid)));
    }
    presence.setLocation(uid, lat, lng, presence.get(uid)?.p ?? db.getPublicUser(uid)!);
  });

  socket.on('map:view', (d: Partial<MapView>) => {
    if (socket.data.gated) return;
    const v = [d?.s, d?.w, d?.n, d?.e, d?.zoom].map(Number);
    if (v.some((x) => !Number.isFinite(x))) return;
    let [s, w, n, e] = v;
    s = Math.max(-90, s);
    n = Math.min(90, n);
    if (w > e || e - w >= 360) [w, e] = [-180, 180];
    socket.data.view = { s, w: Math.max(-180, w), n, e: Math.min(180, e), zoom: v[4] };
    socket.data.viewDirty = true;
    pushMap(socket); // 손가락을 뗀 순간 바로 보이게, 다음 박자를 기다리지 않는다
  });

  handle(socket, 'user:get', (d) => {
    const user = requireUser(d.id);
    const e = presence.get(user.id);
    return { user, online: db.online.has(user.id), lastSeenAt: e && !e.on ? e.at : null };
  });

  // ── 대화방과 대화

  handle(socket, 'room:open', (d) => {
    const peer = requireUser(d.peerId);
    if (peer.id === uid) throw new AppError('나에게는 대화를 걸 수 없어요');
    if (db.isBlockedEither(uid, peer.id)) throw new AppError('대화할 수 없는 상대예요');
    const r = db.openRoom(newId(), uid, peer.id);
    // 같은 계정의 다른 기기에도 방이 생기게
    socket.to(room(uid)).emit('room:upsert', { room: r });
    return { room: r, online: db.online.has(peer.id) };
  });

  handle(socket, 'room:history', (d) => {
    const r = requireRoom(d.roomId, uid);
    return { messages: db.listMessages(r.id) };
  });

  handle(socket, 'msg:send', async (d) => {
    const r = requireRoom(d.roomId, uid);
    const peer = peerOf(r, uid);
    if (db.isBlockedEither(uid, peer)) throw new AppError('대화할 수 없는 상대예요');

    const now = Date.now();
    const win = (socket.data.msgWindow = socket.data.msgWindow.filter((t) => now - t < 10_000));
    if (win.length >= 30) throw new AppError('너무 빠르게 보내고 있어요. 잠시만요');

    let kind: 'text' | 'image' = 'text';
    let body: string;
    if (d.kind === 'image') {
      const photos = (socket.data.photoWindow = socket.data.photoWindow.filter((t) => now - t < 60_000));
      if (photos.length >= 8) throw new AppError('사진을 너무 빠르게 보내고 있어요. 잠시만요');
      photos.push(now);
      kind = 'image';
      body = await saveChatPhoto(d.data);
    } else {
      body = typeof d.body === 'string' ? d.body.trim() : '';
      if (!body) throw new AppError('보낼 내용을 입력해 주세요');
      if (chars(body) > MESSAGE_MAX) throw new AppError(`한 번에 ${MESSAGE_MAX}자까지 보낼 수 있어요`);
      body = moderation.mask(body);
    }
    win.push(now);
    messageCount++;

    const message = db.addMessage(r, uid, kind, body);
    toUser(peer).emit('msg:new', { message, room: db.getRoom(r.id, peer) });
    const mine = db.getRoom(r.id, uid);
    socket.to(room(uid)).emit('msg:new', { message, room: mine });

    // 상대가 앱을 보고 있지 않으면 푸시 알림으로 알린다
    if (!db.online.watching(peer)) {
      const from = db.getPublicUser(uid)!;
      const text = kind === 'image' ? '사진을 보냈어요' : chars(body) > 80 ? `${[...body].slice(0, 80).join('')}…` : body;
      void push.pushToUser(
        peer,
        {
          title: from.nickname,
          body: text,
          tag: `room:${r.id}`,
          url: `/?room=${encodeURIComponent(r.id)}`,
          ...(from.avatar ? { icon: from.avatar } : {}),
        },
        { topic: push.topicOf(r.id) },
      );
    }
    return { message, room: mine };
  });

  handle(socket, 'msg:read', (d) => {
    const r = requireRoom(d.roomId, uid);
    const at = Date.now();
    db.later(() => db.markRead(r, uid, at));
    toUser(peerOf(r, uid)).emit('msg:read', { roomId: r.id, at });
    socket.to(room(uid)).emit('room:read', { roomId: r.id });
  });

  socket.on('typing', (d: { roomId?: unknown }) => {
    if (socket.data.gated) return;
    const r = typeof d?.roomId === 'string' ? db.getRoomMembers(d.roomId) : null;
    if (!r || (r.a !== uid && r.b !== uid)) return;
    toUser(peerOf(r, uid)).volatile.emit('typing', { roomId: r.id });
  });

  handle(socket, 'room:leave', (d) => {
    const r = requireRoom(d.roomId, uid);
    const images = db.latestMessages(r.id, 500).filter((m) => m.kind === 'image').map((m) => m.body);
    db.deleteRoom(r.id);
    for (const url of images) removeUpload(url);
    io.to([room(r.a), room(r.b)]).emit('room:deleted', { roomId: r.id });
  });

  // ── 친구

  handle(socket, 'friend:request', (d) => {
    const target = requireUser(d.userId);
    if (target.id === uid) throw new AppError('나를 친구로 추가할 수는 없어요');
    if (db.isBlockedEither(uid, target.id)) throw new AppError('친구로 추가할 수 없는 상대예요');
    if (db.isFriend(uid, target.id)) return { state: 'friends' };

    const r = db.getRoomBetween(uid, target.id);
    if (!r?.canFriend) throw new AppError('서로 한 번씩 대화를 나눈 뒤에 친구로 추가할 수 있어요');

    // 상대가 먼저 요청해 둔 상태라면 그대로 친구가 된다
    if (db.hasRequest(target.id, uid)) {
      becomeFriends(uid, target.id);
      return { state: 'friends' };
    }
    if (db.hasRequest(uid, target.id)) return { state: 'sent' };
    db.addRequest(uid, target.id);
    const from = db.getPublicUser(uid)!;
    toUser(target.id).emit('friend:request', { from });
    socket.to(room(uid)).emit('friend:sent', { userId: target.id });
    if (!db.online.watching(target.id)) {
      void push.pushToUser(target.id, {
        title: from.nickname,
        body: '친구 요청을 보냈어요',
        tag: `friend:${uid}`,
        url: '/?tab=friends',
        ...(from.avatar ? { icon: from.avatar } : {}),
      });
    }
    return { state: 'sent' };
  });

  handle(socket, 'friend:accept', (d) => {
    const from = requireUser(d.userId);
    if (!db.hasRequest(from.id, uid)) throw new AppError('이미 처리된 요청이에요');
    becomeFriends(uid, from.id);
    if (!db.online.watching(from.id)) {
      const me = db.getPublicUser(uid)!;
      void push.pushToUser(from.id, {
        title: me.nickname,
        body: '친구 요청을 받아들였어요',
        tag: `friend:${uid}`,
        url: '/?tab=friends',
        ...(me.avatar ? { icon: me.avatar } : {}),
      });
    }
  });

  handle(socket, 'friend:decline', (d) => {
    const from = requireUser(d.userId);
    db.removeRequest(from.id, uid);
    toUser(from.id).emit('friend:cleared', { userId: uid });
    toUser(uid).emit('friend:cleared', { userId: from.id });
  });

  handle(socket, 'friend:cancel', (d) => {
    const target = requireUser(d.userId);
    db.removeRequest(uid, target.id);
    toUser(target.id).emit('friend:cleared', { userId: uid });
    toUser(uid).emit('friend:cleared', { userId: target.id });
  });

  handle(socket, 'friend:remove', (d) => {
    const target = requireUser(d.userId);
    db.removeFriends(uid, target.id);
    toUser(target.id).emit('friend:removed', { userId: uid });
    toUser(uid).emit('friend:removed', { userId: target.id });
  });

  // ── 차단과 신고

  handle(socket, 'block', (d) => {
    const target = requireUser(d.userId);
    if (target.id === uid) throw new AppError('나를 차단할 수는 없어요');
    closeCallsBetween(uid, target.id);
    const roomId = db.block(uid, target.id);
    refreshUsers([uid, target.id]);
    for (const id of [uid, target.id]) {
      const other = id === uid ? target.id : uid;
      if (roomId) toUser(id).emit('room:deleted', { roomId });
      toUser(id).emit('friend:removed', { userId: other });
      toUser(id).emit('friend:cleared', { userId: other });
    }
    toUser(uid).emit('blocked:list', { blocked: db.listBlocked(uid) });
  });

  handle(socket, 'unblock', (d) => {
    const target = requireUser(d.userId);
    db.unblock(uid, target.id);
    refreshUsers([uid, target.id]);
    toUser(uid).emit('blocked:list', { blocked: db.listBlocked(uid) });
  });

  handle(socket, 'report', async (d) => {
    const target = requireUser(d.userId);
    if (target.id === uid) throw new AppError('나를 신고할 수는 없어요');
    const reason = typeof d.reason === 'string' && d.reason in REPORT_REASONS ? d.reason : null;
    if (!reason) throw new AppError('신고 사유를 골라 주세요');
    const detail = d.detail === undefined ? '' : cleanText(d.detail, 300);
    if (db.reports.hasOpen(uid, target.id)) throw new AppError('이미 신고한 상대예요. 운영자가 확인하고 있어요');
    if (db.reports.countBy(uid, Date.now() - 86_400_000) >= 10) throw new AppError('오늘은 더 신고할 수 없어요');

    // 대화는 24시간 뒤 사라지므로 지금의 대화를 신고에 붙여 둔다
    const id = newId();
    const r = db.getRoomBetween(uid, target.id);
    const evidence: db.ReportEvidence[] = [];
    for (const m of r ? db.latestMessages(r.id, 30) : []) {
      let body = m.body;
      if (m.kind === 'image') body = (await keepForReport(id, m.body)) ?? '';
      evidence.push({ senderId: m.senderId, kind: m.kind, body, createdAt: m.createdAt });
    }
    db.reports.add({
      id,
      reporterId: uid,
      targetId: target.id,
      reporterName: db.getPublicUser(uid)!.nickname,
      targetName: target.nickname,
      reason,
      detail,
      evidence,
    });
  });

  // ── 알림과 로그아웃

  socket.on('app:visible', (d: { visible?: unknown }) => {
    const visible = d?.visible !== false;
    db.later(() => db.online.setVisible(socket.id, visible));
  });

  handle(socket, 'push:subscribe', (d) => {
    const endpoint = typeof d.endpoint === 'string' ? d.endpoint : '';
    const p256dh = typeof d.keys?.p256dh === 'string' ? d.keys.p256dh : '';
    const authKey = typeof d.keys?.auth === 'string' ? d.keys.auth : '';
    const okUrl = /^https:\/\/[^\s]{10,1000}$/.test(endpoint);
    if (!okUrl || p256dh.length < 40 || p256dh.length > 200 || authKey.length < 10 || authKey.length > 100) {
      throw new AppError('알림을 켜지 못했어요');
    }
    db.savePushSub(uid, { endpoint, p256dh, auth: authKey });
  });

  handle(socket, 'push:unsubscribe', (d) => {
    if (typeof d.endpoint === 'string') db.deletePushSub(d.endpoint, uid);
  });

  handle(socket, 'auth:logout', (d) => {
    // 이 기기의 로그인과 알림만 지운다. 다른 기기는 그대로다.
    db.deleteSession(socket.data.tokenHash);
    if (typeof d.endpoint === 'string') db.deletePushSub(d.endpoint, uid);
    setTimeout(() => socket.disconnect(true), 50);
  });

  // ── 내 프로필

  handle(socket, 'profile:update', (d) => {
    const cur = db.getMe(uid)!;
    const next = { ...cur };
    if (d.nickname !== undefined) next.nickname = cleanNickname(d.nickname);
    if (d.bio !== undefined) next.bio = cleanBio(d.bio);
    if (d.shareLocation !== undefined) next.shareLocation = !!d.shareLocation;
    if (d.avatar === null) next.avatar = null;
    else if (typeof d.avatar === 'string') next.avatar = saveAvatar(uid, d.avatar);

    db.saveUser(next);
    if (next.avatar !== cur.avatar) {
      removeUpload(cur.avatar);
      if (next.avatar) db.photos.add(uid, next.avatar); // 운영자가 훑어볼 목록에 올린다
    }

    if (next.shareLocation !== cur.shareLocation) {
      refreshUsers([uid]);
      if (!next.shareLocation) {
        presence.remove(uid);
        io.in(room(uid)).emit('loc:stopped', {});
        io.serverSideEmit('loc:stop', uid);
        stopLocLog(uid);
      }
    }

    const pub: PublicUser = { id: uid, nickname: next.nickname, bio: next.bio, avatar: next.avatar };
    if (pub.nickname !== cur.nickname || pub.bio !== cur.bio || pub.avatar !== cur.avatar) {
      presence.setProfile(uid, pub);
      notifyPeers(uid, 'user:update', { user: pub });
    }
    socket.to(room(uid)).emit('me:update', { me: next });
    return { me: next };
  });

  handle(socket, 'account:delete', () => {
    const peers = db.listOnlinePeerIds(uid);
    const cur = db.getMe(uid);
    const images: string[] = [];
    for (const id of db.listRoomIds(uid)) {
      for (const m of db.latestMessages(id, 500)) if (m.kind === 'image') images.push(m.body);
    }
    closeCallsOf(uid);
    db.deleteUser(uid); // 대화방·대화·친구·요청·차단·동의 기록이 함께 지워진다
    removeUpload(cur?.avatar ?? null);
    for (const url of images) removeUpload(url);
    presence.remove(uid);
    if (peers.length) io.to(peers.map(room)).emit('user:gone', { userId: uid });
    setTimeout(() => io.in(room(uid)).disconnectSockets(true), 50);
  });

  // ── 통화. 상대가 수락하기 전에는 어떤 연결 정보도 오가지 않는다.

  handle(socket, 'call:invite', (d) => {
    const target = requireUser(d.peerId);
    const kind: CallKind = d.kind === 'video' ? 'video' : 'audio';
    if (target.id === uid) throw new AppError('나에게는 전화를 걸 수 없어요');
    if (db.isBlockedEither(uid, target.id)) throw new AppError('통화할 수 없는 상대예요');
    // 통화는 대화를 나눈 사이에서만: 지금 대화방에서 서로 한 번씩 말했거나, 이미 친구(친구는 그렇게 대화한 적이 있는 사이)
    if (!db.isFriend(uid, target.id) && !db.getRoomBetween(uid, target.id)?.canFriend) {
      throw new AppError('서로 대화를 나눈 뒤에 통화할 수 있어요', 'chat_first');
    }
    // 접속해 있지 않아도 알림을 켜 둔 상대라면 푸시로 벨을 울린다
    const reachable = db.online.has(target.id) || db.listPushSubs(target.id).length > 0;
    if (!reachable) throw new AppError('상대가 지금 접속해 있지 않아요');

    const id = newId();
    const busy = db.calls.create({ id, from: uid, to: target.id, kind, fromSocket: socket.id });
    if (busy) throw new AppError(busy === uid ? '이미 통화 중이에요' : '상대가 다른 통화를 하고 있어요');
    ringTimers.set(id, setTimeout(() => closeCall(id, 'timeout', true), CALL_RING_MS));

    const from = db.getPublicUser(uid)!;
    toUser(target.id).emit('call:incoming', { callId: id, from, kind });
    if (!db.online.watching(target.id)) {
      void push.pushToUser(
        target.id,
        {
          title: from.nickname,
          body: kind === 'video' ? '영상통화가 왔어요' : '음성통화가 왔어요',
          tag: callTag(uid),
          url: '/',
          call: true,
          ...(from.avatar ? { icon: from.avatar } : {}),
        },
        { ttl: Math.ceil(CALL_RING_MS / 1000) },
      );
    }
    return { callId: id };
  });

  handle(socket, 'call:accept', (d) => {
    const call = typeof d.callId === 'string' ? db.calls.get(d.callId) : undefined;
    if (!call || call.to_id !== uid || !db.calls.accept(call.id, socket.id)) throw new AppError('이미 끝난 통화예요');
    io.to(call.from_socket).emit('call:accepted', { callId: call.id });
    // 같은 계정의 다른 기기에서는 벨을 멈춘다
    socket.to(room(uid)).emit('call:closed', { callId: call.id, reason: 'elsewhere' });
  });

  handle(socket, 'call:reject', (d) => {
    const call = typeof d.callId === 'string' ? db.calls.get(d.callId) : undefined;
    if (call && call.to_id === uid) closeCall(call.id, 'rejected', true);
  });

  handle(socket, 'call:end', (d) => {
    const call = typeof d.callId === 'string' ? db.calls.get(d.callId) : undefined;
    if (!call || (call.from_id !== uid && call.to_id !== uid)) return;
    closeCall(call.id, call.state === 'ringing' && call.from_id === uid ? 'canceled' : 'ended');
  });

  socket.on('call:signal', (d: { callId?: string; data?: unknown }) => {
    const call = typeof d?.callId === 'string' ? db.calls.get(d.callId) : undefined;
    if (!call || call.state !== 'active') return; // 수락 전에는 중계하지 않는다
    const target = socket.id === call.from_socket ? call.to_socket : socket.id === call.to_socket ? call.from_socket : null;
    if (target) io.to(target).emit('call:signal', { callId: call.id, data: d.data });
  });

  // ── 운영자

  const admin = (event: string, fn: (data: any) => unknown) =>
    handle(socket, event, (d) => {
      if (!db.getMe(uid)?.isAdmin) throw new AppError('운영자만 할 수 있어요');
      return fn(d);
    });

  admin('admin:stats', (): { stats: AdminStats } => {
    const t = db.stats.totals();
    const now = Date.now();
    return {
      stats: {
        users: t.users,
        online: t.online,
        sockets: t.sockets,
        suspended: t.suspended,
        openReports: t.openReports,
        pendingPhotos: t.pendingPhotos,
        messagesPerMin: t.messagesLastMin,
        workers: db.stats.workers().map((w) => ({
          slot: w.slot,
          sockets: w.sockets,
          lagMs: w.lag_ms,
          rssMb: w.rss_mb,
          upSec: Math.round((now - w.started_at) / 1000),
        })),
      },
    };
  });

  admin('admin:reports', (d) => ({ reports: db.reports.list(d.open !== false).map(toAdminReport) }));

  admin('admin:report', (d) => {
    const r = typeof d.id === 'string' ? db.reports.get(d.id) : undefined;
    if (!r) throw new AppError('사라진 신고예요');
    return {
      report: { ...toAdminReport(r), evidence: JSON.parse(r.evidence), target: db.getAdminUser(r.target_id) } as AdminReport,
    };
  });

  admin('admin:resolve', (d) => {
    const r = typeof d.id === 'string' ? db.reports.get(d.id) : undefined;
    if (!r || r.status !== 'open') throw new AppError('이미 처리된 신고예요');
    const action: AdminAction = ['none', 'warn', 'suspend7', 'suspend30', 'ban'].includes(d.action) ? d.action : 'none';
    const note = d.note === undefined ? '' : cleanText(d.note, 200);
    const reason = REPORT_REASONS[r.reason as keyof typeof REPORT_REASONS] ?? '운영 기준 위반';
    if (!db.reports.resolve(r.id, action === 'none' ? 'dismissed' : 'resolved', action, note, uid)) {
      throw new AppError('이미 처리된 신고예요');
    }
    if (action === 'warn') toUser(r.target_id).emit('notice', { text: `운영 기준 위반(${reason})으로 경고를 받았어요. 반복되면 이용이 제한돼요.` });
    else if (action === 'suspend7') suspend(r.target_id, Date.now() + 7 * 86_400_000, reason);
    else if (action === 'suspend30') suspend(r.target_id, Date.now() + 30 * 86_400_000, reason);
    else if (action === 'ban') suspend(r.target_id, FOREVER, reason);
  });

  admin('admin:photos', () => ({
    photos: db.photos.pending().map((p) => ({ id: p.id, url: p.url, userId: p.user_id, nickname: p.nickname, createdAt: p.created_at })),
  }));

  admin('admin:photo', (d) => {
    const p = db.photos.get(Number(d.id));
    if (!p || p.status !== 'pending') throw new AppError('이미 처리된 사진이에요');
    if (d.ok) {
      db.photos.set(p.id, 'ok');
      return;
    }
    db.photos.set(p.id, 'removed');
    if (!db.photos.clearAvatar(p.user_id, p.url)) return; // 그 사이 본인이 바꿨다
    removeUpload(p.url);
    const pub = db.getPublicUser(p.user_id);
    if (!pub) return;
    presence.setProfile(pub.id, pub);
    notifyPeers(pub.id, 'user:update', { user: pub });
    toUser(pub.id).emit('me:update', { me: db.getMe(pub.id) });
    toUser(pub.id).emit('notice', { text: '프로필 사진이 운영 기준에 맞지 않아 내려졌어요.' });
  });

  admin('admin:users', (d) => ({ users: db.searchUsers(typeof d.q === 'string' ? d.q.slice(0, 40) : '') }));

  admin('admin:suspend', (d) => {
    const target = requireUser(d.userId);
    if (target.id === uid) throw new AppError('나를 정지할 수는 없어요');
    const days = Number(d.days);
    if (days === 0) db.setSuspension(target.id, 0, null);
    else if (days < 0) suspend(target.id, FOREVER, cleanText(d.reason ?? '', 100) || '운영 기준 위반');
    else if (Number.isFinite(days) && days <= 3650) {
      suspend(target.id, Date.now() + days * 86_400_000, cleanText(d.reason ?? '', 100) || '운영 기준 위반');
    } else throw new AppError('기간을 확인해 주세요');
    return { user: db.getAdminUser(target.id) };
  });

  admin('admin:words', () => ({ words: db.words.list() }));

  admin('admin:word', (d) => {
    const word = cleanText(d.word, 20).toLowerCase();
    if (chars(word) < 2) throw new AppError('두 글자 이상이어야 해요');
    if (d.remove) db.words.remove(word);
    else db.words.add(word);
    moderation.reload();
    io.serverSideEmit('words');
    return { words: db.words.list() };
  });

  socket.on('disconnect', () => {
    for (const call of db.calls.ofSocket(socket.id)) closeCall(call.id, 'ended');
    endLocLog(socket);
    if (!hasLocalSocket(uid)) {
      hiddenOf.delete(uid);
      shareOf.delete(uid);
    }
    // 접속 기록은 모아서 지우고, 지워진 뒤에 "이제 아무 기기도 접속해 있지 않은지" 본다
    db.later(
      () => db.online.remove(socket.id),
      () => {
        if (hasLocalSocket(uid) || db.online.has(uid)) return;
        presence.setOnline(uid, false);
        notifyPeers(uid, 'user:online', { id: uid, on: false });
      },
    );
  });
});

/** 약관 동의가 끝난 계정의, 이 프로세스에 붙은 연결을 풀어 준다 */
function ungate(uid: string) {
  for (const id of io.sockets.adapter.rooms.get(room(uid)) ?? []) {
    const s = io.sockets.sockets.get(id) as S | undefined;
    if (s) s.data.gated = false;
  }
  if (hasLocalSocket(uid)) {
    presence.setOnline(uid, true);
    notifyPeers(uid, 'user:online', { id: uid, on: true });
  }
}

function endLocLog(s: S) {
  if (!s.data.locOn) return;
  s.data.locOn = false;
  db.later(() => {
    if (s.data.locLogId) db.locLog.end(s.data.locLogId);
    s.data.locLogId = 0;
  });
}

/** 이 프로세스에 붙은 그 사람의 위치 수집 기록을 닫는다 */
function stopLocLog(uid: string) {
  for (const id of io.sockets.adapter.rooms.get(room(uid)) ?? []) {
    const s = io.sockets.sockets.get(id) as S | undefined;
    if (s) endLocLog(s);
  }
}

// 모아 둔 쓰기를 0.025초마다 한 번에 적는다
setInterval(db.flush, 25);

function becomeFriends(x: string, y: string) {
  const since = db.makeFriends(x, y);
  for (const [me, other] of [
    [x, y],
    [y, x],
  ]) {
    toUser(me).emit('friend:added', { friend: { ...db.getPublicUser(other)!, since }, online: db.online.has(other) });
  }
}

function toAdminReport(r: Omit<db.ReportRow, 'evidence'>): AdminReport {
  return {
    id: r.id,
    reporterId: r.reporter_id,
    reporterName: r.reporter_name,
    targetId: r.target_id,
    targetName: r.target_name,
    reason: r.reason as AdminReport['reason'],
    detail: r.detail,
    status: r.status,
    action: r.action,
    note: r.note,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  };
}

/** 이용 정지: 지금 접속해 있으면 알리고 끊는다. 정지 기간에는 로그인도 연결도 되지 않는다 */
function suspend(userId: string, until: number, reason: string) {
  db.setSuspension(userId, until, reason);
  closeCallsOf(userId);
  presence.remove(userId);
  io.in(room(userId)).emit('suspended', { until, reason });
  setTimeout(() => io.in(room(userId)).disconnectSockets(true), 150);
}

// ───────── 통화. 상태는 DB 에 있어 어느 프로세스에서든 이어받을 수 있다.

const ringTimers = new Map<string, NodeJS.Timeout>();
/** 건 사람마다 알림 하나: 울리는 알림을 '부재중 전화'가 덮어쓴다 */
const callTag = (fromId: string) => `call:${fromId}`;

function closeCall(id: string, reason: 'timeout' | 'rejected' | 'canceled' | 'ended', onlyIfRinging = false) {
  const timer = ringTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    ringTimers.delete(id);
  }
  // 지운 쪽만 줄을 돌려받으므로, 양쪽이 동시에 끊어도 뒤처리는 한 번만 일어난다
  const call = onlyIfRinging ? db.calls.endIfRinging(id) : db.calls.end(id);
  if (!call) return;
  const payload = { callId: call.id, reason };
  io.to(call.from_socket).emit('call:closed', payload);
  if (call.to_socket) io.to(call.to_socket).emit('call:closed', payload);
  else toUser(call.to_id).emit('call:closed', payload);
  logCall(call, reason);
}

/** 통화 기록을 두 사람의 대화방에 남긴다 (받지 못한 전화를 나중에 볼 수 있게) */
function logCall(call: db.CallRow, reason: string) {
  try {
    const from = db.getPublicUser(call.from_id);
    if (!from || !db.getPublicUser(call.to_id) || db.isBlockedEither(call.from_id, call.to_id)) return;
    const log: CallLog = {
      kind: call.kind,
      result: call.state === 'active' ? 'ended' : reason === 'rejected' ? 'rejected' : 'missed',
      sec: call.accepted_at ? Math.max(1, Math.round((Date.now() - call.accepted_at) / 1000)) : 0,
    };
    const r = db.ensureRoom(newId(), call.from_id, call.to_id);
    const message = db.addMessage(r, call.from_id, 'call', JSON.stringify(log));
    toUser(call.from_id).emit('msg:new', { message, room: db.getRoom(r.id, call.from_id) });
    toUser(call.to_id).emit('msg:new', { message, room: db.getRoom(r.id, call.to_id) });
    if (log.result === 'missed' && !db.online.watching(call.to_id)) {
      void push.pushToUser(call.to_id, {
        title: from.nickname,
        body: call.kind === 'video' ? '부재중 영상통화' : '부재중 전화',
        tag: callTag(call.from_id),
        url: `/?room=${encodeURIComponent(r.id)}`,
        ...(from.avatar ? { icon: from.avatar } : {}),
      });
    }
  } catch (e) {
    console.error('[call log]', e);
  }
}

function closeCallsOf(uid: string) {
  const call = db.calls.ofUser(uid);
  if (call) closeCall(call.id, 'ended');
}

function closeCallsBetween(x: string, y: string) {
  const call = db.calls.ofUser(x);
  if (call && (call.from_id === y || call.to_id === y)) closeCall(call.id, 'ended');
}

// ───────── 사진 파일

const CHAT_DIR = path.join(UPLOAD_DIR, 'chat');
const REPORT_DIR = path.join(UPLOAD_DIR, 'reports');
fs.mkdirSync(CHAT_DIR, { recursive: true });
fs.mkdirSync(REPORT_DIR, { recursive: true });

function decodeImage(dataUrl: unknown, maxBytes: number): { buf: Buffer; ext: string } {
  const m = typeof dataUrl === 'string' ? /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl) : null;
  if (!m) throw new AppError('사진 형식을 확인해 주세요');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > maxBytes) throw new AppError('사진이 너무 커요');
  // 파일 머리가 실제로 그 형식인지 본다 (이름만 사진인 다른 파일을 막는다)
  const head = buf.subarray(0, 12);
  const ok =
    (m[1] === 'jpeg' && head[0] === 0xff && head[1] === 0xd8) ||
    (m[1] === 'png' && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ||
    (m[1] === 'webp' && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP');
  if (!ok) throw new AppError('사진 형식을 확인해 주세요');
  return { buf, ext: m[1] === 'jpeg' ? 'jpg' : m[1] };
}

function saveAvatar(uid: string, dataUrl: string): string {
  const { buf, ext } = decodeImage(dataUrl, 400_000);
  const name = `${uid}-${Date.now().toString(36)}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return `/uploads/${name}`;
}

async function saveChatPhoto(dataUrl: unknown): Promise<string> {
  const { buf, ext } = decodeImage(dataUrl, PHOTO_MAX_BYTES);
  // 주소를 아는 사람만 볼 수 있으므로 짐작할 수 없는 이름을 쓴다
  const name = `${crypto.randomBytes(18).toString('base64url')}.${ext}`;
  await fs.promises.writeFile(path.join(CHAT_DIR, name), buf);
  return `/uploads/chat/${name}`;
}

/** /uploads/… 주소를 실제 파일 위치로. 폴더 밖을 가리키면 null */
function uploadPath(url: string | null): string | null {
  if (!url?.startsWith('/uploads/')) return null;
  const file = path.resolve(UPLOAD_DIR, url.slice('/uploads/'.length));
  return file.startsWith(UPLOAD_DIR + path.sep) ? file : null;
}

function removeUpload(url: string | null) {
  const file = uploadPath(url);
  if (file) fs.rm(file, { force: true }, () => undefined);
}

/** 신고에 붙일 사진을 따로 복사해 둔다 (원본은 24시간 뒤 지워진다) */
async function keepForReport(reportId: string, url: string): Promise<string | null> {
  const src = uploadPath(url);
  if (!src) return null;
  try {
    const dir = path.join(REPORT_DIR, reportId);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.copyFile(src, path.join(dir, path.basename(src)));
    return `/uploads/reports/${reportId}/${path.basename(src)}`;
  } catch {
    return null;
  }
}

// ───────── 지도 갱신: 보는 화면마다 그 안의 사람만, 바뀐 것만 보낸다

function pushMap(socket: S) {
  const view = socket.data.view;
  if (!view) return;
  if (view.zoom < USERS_MIN_ZOOM) pushClusters(socket, view);
  else pushUsers(socket, view);
}

function pushUsers(socket: S, view: MapView) {
  const uid = socket.data.uid;
  const hidden = hiddenOf.get(uid);
  let list: presence.Entry[] = [];
  presence.forEachIn(view, (e) => {
    if (e.id !== uid && !hidden?.has(e.id)) list.push(e);
  });
  if (list.length > MAP_MAX_USERS) {
    const cy = (view.s + view.n) / 2;
    const cx = (view.w + view.e) / 2;
    const d2 = (e: presence.Entry) => (e.lat - cy) ** 2 + (e.lng - cx) ** 2;
    list = list.sort((p, q) => d2(p) - d2(q)).slice(0, MAP_MAX_USERS);
  }

  const reset = socket.data.mode !== 'users';
  if (reset) socket.data.sent.clear();
  socket.data.mode = 'users';
  const sent = socket.data.sent;

  const delta: MapDelta = { up: [], rm: [] };
  if (reset) delta.reset = true;
  const mv: (string | number)[] = [];
  const seen = new Set<string>();
  for (const e of list) {
    seen.add(e.id);
    const prev = sent.get(e.id);
    if (prev && prev[2] === e.on && prev[3] === e.pv) {
      if (prev[0] === e.lat && prev[1] === e.lng) continue;
      // 자리만 옮겼다 — 가장 흔한 경우라 가장 짧게 보낸다
      mv.push(e.id, e.lat, e.lng);
      prev[0] = e.lat;
      prev[1] = e.lng;
      continue;
    }
    delta.up.push({ id: e.id, lat: e.lat, lng: e.lng, on: e.on, ...(prev?.[3] === e.pv ? {} : { p: e.p }) });
    sent.set(e.id, [e.lat, e.lng, e.on, e.pv]);
  }
  for (const id of sent.keys()) {
    if (!seen.has(id)) {
      sent.delete(id);
      delta.rm.push(id);
    }
  }
  if (mv.length) delta.mv = mv;
  if (reset || delta.up.length || delta.rm.length || mv.length) socket.emit('map:delta', delta);
}

function pushClusters(socket: S, view: MapView) {
  const uid = socket.data.uid;
  const hidden = hiddenOf.get(uid);
  const cell = Math.max(view.n - view.s, view.e - view.w) / 6 || 1;
  const acc = new Map<string, [number, number, number]>();
  presence.forEachIn(view, (e) => {
    if (e.id === uid || hidden?.has(e.id)) return;
    const key = `${Math.floor(e.lat / cell)}:${Math.floor(e.lng / cell)}`;
    const a = acc.get(key);
    if (a) {
      a[0] += e.lat;
      a[1] += e.lng;
      a[2]++;
    } else acc.set(key, [e.lat, e.lng, 1]);
  });
  const clusters: Cluster[] = [...acc.values()].map(([la, ln, c]) => [la / c, ln / c, c]);
  socket.data.mode = 'clusters';
  socket.data.sent.clear();
  socket.emit('map:clusters', { clusters });
}

let tick = 0;
setInterval(() => {
  tick++;
  for (const socket of io.sockets.sockets.values() as IterableIterator<S>) {
    const view = socket.data.view;
    if (!view) continue;
    if (view.zoom < USERS_MIN_ZOOM) {
      // 묶음 숫자는 천천히 바뀌어도 충분하다
      if (socket.data.viewDirty || tick % 3 === 0) pushClusters(socket, view);
    } else pushUsers(socket, view);
    socket.data.viewDirty = false;
  }
  if (tick % 30 === 0) presence.sweep(OFFLINE_LINGER_MS);
}, MAP_TICK_MS);

// ───────── 프로세스끼리 맞추기

// 이 프로세스에서 바뀐 위치를 0.2초마다 묶어 다른 프로세스에 보낸다
setInterval(() => {
  const w = presence.takeOutbox();
  if (w) io.serverSideEmit('presence', w);
}, 200);

io.on('presence', (w: presence.Wire) => presence.applyRemote(w, db.getPublicUser));
// 새로 뜬 프로세스가 물으면 내가 직접 받은 위치를 모두 건넨다
io.on('presence:hello', () => {
  for (const w of presence.snapshotLocal()) io.serverSideEmit('presence', w);
});
io.on('refresh', (ids: string[]) => {
  for (const id of ids) if (hasLocalSocket(id)) loadCaches(id);
});
io.on('ungate', (uid: string) => ungate(uid));
io.on('loc:stop', (uid: string) => stopLocLog(uid));
io.on('words', () => moderation.reload());
setInterval(() => moderation.reload(), 60_000).unref();

// 주 프로세스가 알려 주는 일
process.on('message', (m: { t?: string; users?: string[]; sockets?: string[] }) => {
  if (m?.t === 'worker-gone') {
    // 죽은 프로세스에 붙어 있던 연결의 뒤처리를 대신 한다
    for (const sid of m.sockets ?? []) for (const call of db.calls.ofSocket(sid)) closeCall(call.id, 'ended');
    for (const uid of m.users ?? []) {
      if (db.online.has(uid)) continue;
      presence.setOnline(uid, false);
      notifyPeers(uid, 'user:online', { id: uid, on: false });
    }
  } else if (m?.t === 'shutdown') shutdown();
});

// ───────── 정해진 시간마다 하는 일

function purge() {
  try {
    const { rooms, images } = db.purgeExpired();
    for (const r of rooms) io.to([room(r.a), room(r.b)]).emit('room:deleted', { roomId: r.id, expired: true });
    for (const url of images) removeUpload(url);
  } catch (e) {
    console.error('[purge]', e);
  }
}

function housekeeping() {
  try {
    auth.sweep();
    db.locLog.purge(Date.now() - LOCATION_LOG_KEEP_MS);
    for (const id of db.reports.purgeOld(Date.now() - REPORT_KEEP_MS)) {
      fs.rm(path.join(REPORT_DIR, id), { recursive: true, force: true }, () => undefined);
    }
  } catch (e) {
    console.error('[housekeeping]', e);
  }
}

// 지우는 일은 한 프로세스(0번)만 맡는다
if (SLOT === 0) {
  purge();
  housekeeping();
  setInterval(purge, PURGE_INTERVAL_MS);
  setInterval(housekeeping, 10 * 60_000);
}

// 벨을 울리던 프로세스가 죽어 시간 초과를 놓친 전화를 정리한다
setInterval(() => {
  for (const call of db.calls.stale(Date.now() - CALL_RING_MS - 5000)) closeCall(call.id, 'timeout', true);
}, 10_000);

// 상태 보고 (운영자 화면과 감시용)
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
function reportStats() {
  try {
    db.stats.put({
      slot: SLOT,
      pid: process.pid,
      sockets: io.engine.clientsCount,
      lagMs: Math.max(0, Math.round((loopDelay.percentile(99) / 1e6 - 20) * 10) / 10),
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
      messages: messageCount,
      startedAt,
    });
    loopDelay.reset();
  } catch {
    /* 다음에 다시 적는다 */
  }
}
setInterval(reportStats, 5000);

// ───────── 시작과 끝

const servers: (http.Server | https.Server)[] = [];
let pendingListen = 1;
const ready = () => {
  if (--pendingListen === 0) {
    reportStats();
    io.serverSideEmit('presence:hello');
    process.send?.({ t: 'ready', slot: SLOT });
  }
};

const httpServer = http.createServer(app);
io.attach(httpServer);
servers.push(httpServer);
httpServer.listen(PORT, ready);

// 휴대폰은 보안 연결(HTTPS)에서만 위치·마이크·카메라를 허락한다. 같은 와이파이의 휴대폰으로 시험할 수 있게
// 주 프로세스가 만들어 둔 자체 서명 인증서로 HTTPS 도 함께 연다. (운영에서는 앞단의 Caddy 가 정식 인증서를 맡는다)
if (HTTPS_PORT) {
  try {
    const { key, cert } = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'dev-cert.json'), 'utf8'));
    const httpsServer = https.createServer({ key, cert }, app);
    io.attach(httpsServer);
    servers.push(httpsServer);
    pendingListen++;
    httpsServer.listen(HTTPS_PORT, ready);
  } catch {
    /* 인증서가 없으면 HTTP 만 연다 */
  }
}

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  // 연결을 끊으면 연결마다의 뒤처리(접속 상태·통화 정리)가 돌고, 화면은 곧 다른 프로세스나 새 서버로 다시 붙는다
  io.disconnectSockets(true);
  for (const s of servers) s.close();
  setTimeout(() => {
    db.flush();
    process.exit(0);
  }, 400);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', () => undefined); // 주 프로세스가 차례로 끝낸다

process.on('uncaughtException', (e) => {
  // 주 프로세스가 먼저 끝났다 — 알릴 곳이 없으니 조용히 따라 끝낸다
  if (!process.connected || (e as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0);
  console.error(`[작업 ${SLOT}] 처리하지 못한 오류`, e);
  process.exit(1);
});
