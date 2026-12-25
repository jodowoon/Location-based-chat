// 웹 주소로 오는 요청: 가입·로그인, 장소 검색, 사진·음성 파일, 화면 파일, 상태 확인.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import compression from 'compression';
import { DIST_DIR, MAP_TILES, METRICS_TOKEN, NODE_NAME, TRUST_PROXY, TWA_PACKAGE, TWA_SHA256, WORKER_SLOT } from '../config';
import * as auth from '../auth';
import * as db from '../db';
import * as storage from '../storage';
import { searchPlaces } from '../geocode';
import { MIN_AGE } from '../../shared/types';
import { AppError, cleanNickname, deviceName, newId, requireAgreement, requireBirthDate, sha256 } from './validate';

export const app = express();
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

app.get('/healthz', async (_req, res) => {
  try {
    await db.ping();
    res.json({ ok: true, node: NODE_NAME, worker: WORKER_SLOT });
  } catch {
    res.status(503).json({ ok: false, node: NODE_NAME, worker: WORKER_SLOT });
  }
});

const bearer = (req: express.Request) => String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');

// 감시 도구(Prometheus 등)가 읽어 가는 수치. 암호(METRICS_TOKEN)를 정해 두었을 때만 열린다.
app.get('/metrics', async (req, res) => {
  const given = bearer(req) || String(req.query.token ?? '');
  if (!METRICS_TOKEN || given !== METRICS_TOKEN) {
    res.status(404).end();
    return;
  }
  const t = await db.stats.totals();
  const lines = [
    `gyeot_users_total ${t.users}`,
    `gyeot_users_online ${t.online}`,
    `gyeot_sockets ${t.sockets}`,
    `gyeot_reports_open ${t.openReports}`,
    `gyeot_photos_pending ${t.pendingPhotos}`,
    `gyeot_client_errors_open ${t.openErrors}`,
    `gyeot_messages_last_minute ${t.messagesLastMin}`,
  ];
  for (const w of await db.stats.workers()) {
    const label = `{node="${w.node.replace(/["\\\n]/g, '')}",worker="${w.slot}"}`;
    lines.push(`gyeot_worker_sockets${label} ${w.sockets}`);
    lines.push(`gyeot_worker_event_loop_lag_ms${label} ${w.lag_ms}`);
    lines.push(`gyeot_worker_memory_mb${label} ${w.rss_mb}`);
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

function authRoute(fn: (req: express.Request) => Promise<unknown>): express.RequestHandler {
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

async function startSession(userId: string, req: express.Request) {
  const suspended = await db.getSuspension(userId);
  if (suspended) throw new HttpError('이용이 제한된 계정이에요', 403, { suspended });
  const token = crypto.randomBytes(32).toString('hex');
  await db.createSession(sha256(token), newId(), userId, deviceName(req.headers['user-agent']));
  return { token, me: (await db.getMe(userId))! };
}

app.post('/api/auth/request', authRoute((req) => auth.requestCode(req.body?.phone, req.ip ?? 'unknown')));

app.post(
  '/api/auth/verify',
  authRoute(async (req) => {
    const verified = await auth.verifyCode(req.body?.phone, req.body?.code);
    const userId = await db.getUserIdByPhone(verified.phoneHash);
    // 이미 가입한 번호면 바로 로그인, 처음이면 약관 동의와 닉네임을 받으러 간다
    return userId ? startSession(userId, req) : { ticket: await auth.issueTicket(verified) };
  }),
);

app.post(
  '/api/auth/signup',
  authRoute(async (req) => {
    const verified = await auth.peekTicket(req.body?.ticket);
    const existing = await db.getUserIdByPhone(verified.phoneHash);
    if (existing) {
      // 표를 받은 뒤 같은 번호로 다른 기기에서 먼저 가입을 끝냈다면 그 계정으로 들어간다
      await auth.redeemTicket(req.body?.ticket);
      return startSession(existing, req);
    }
    if (await auth.isUnderageLocked(verified.phoneHash)) {
      throw new AppError(`만 ${MIN_AGE}세 미만은 이용할 수 없어요`, 'underage');
    }
    requireAgreement(req.body?.agree);
    let birthDate: string;
    try {
      birthDate = requireBirthDate(req.body?.birthDate);
    } catch (e) {
      if (e instanceof AppError && e.code === 'underage') {
        await auth.redeemTicket(req.body?.ticket);
        await auth.markUnderage(verified.phoneHash);
      }
      throw e;
    }
    const nickname = cleanNickname(req.body?.nickname);
    await auth.redeemTicket(req.body?.ticket);
    const id = newId();
    await db.createUser({ id, nickname, birthDate, ...verified });
    return startSession(id, req);
  }),
);

app.get('/api/geocode', async (req, res) => {
  try {
    res.json({ places: await searchPlaces(String(req.query.q ?? '')) });
  } catch {
    res.status(502).json({ error: '지금은 검색할 수 없어요', places: [] });
  }
});

// ── 화면에서 난 오류. 누구의 화면인지는 받지도 적지도 않는다

const errorHits = new Map<string, number>();
let errorTotal = 0;
setInterval(() => {
  errorHits.clear();
  errorTotal = 0;
}, 60_000).unref();

app.post('/api/client-error', async (req, res) => {
  const ip = req.ip ?? 'unknown';
  const hits = (errorHits.get(ip) ?? 0) + 1;
  errorHits.set(ip, hits);
  if (hits > 10 || ++errorTotal > 120) {
    res.status(429).end();
    return;
  }
  // 주소 뒤의 물음표 부분과 긴 숫자(전화번호 등)는 지운다
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\?[^\s)'"]*/g, '').replace(/\d{7,}/g, '#').slice(0, max) : '');
  const message = text(req.body?.message, 300);
  if (!message) {
    res.status(400).end();
    return;
  }
  const stack = text(req.body?.stack, 2000);
  await db.clientErrors.add({
    // 같은 오류를 묶는 열쇠: 내용과 처음 난 자리
    hash: sha256(`${message}\n${stack.split('\n').slice(0, 3).join('\n')}`),
    message,
    stack,
    screen: text(req.body?.screen, 40),
    agent: deviceName(req.headers['user-agent']),
  });
  res.status(204).end();
});

// ── 올린 파일. 프로필 사진은 누구나, 대화 사진·음성은 그 대화방 사람만, 신고에 붙은 것은 운영자만

app.get('/uploads/{*path}', async (req, res) => {
  const url = req.path;
  const key = storage.keyOf(url);
  if (!key) {
    res.status(404).end();
    return;
  }
  const isPublic = !key.includes('/');
  if (!isPublic) {
    const token = bearer(req);
    const session = token ? await db.getSession(sha256(token)) : null;
    const allowed =
      !!session && !session.suspended && (key.startsWith('chat/') ? await db.canOpenFile(url, session.me.id) : key.startsWith('reports/') && session.me.isAdmin);
    if (!allowed) {
      res.status(session ? 404 : 401).end();
      return;
    }
  }
  const buf = await storage.read(key);
  if (!buf) {
    res.status(404).end();
    return;
  }
  res.setHeader('Content-Type', storage.typeOf(key));
  res.setHeader('Cache-Control', isPublic ? 'public, max-age=2592000, immutable' : 'private, no-store');
  res.end(buf);
});
app.use('/uploads', (_req, res) => void res.status(404).end());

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
