// 웹 주소로 오는 요청: 가입·로그인, 장소 검색, 사진·음성 파일, 화면 파일, 상태 확인.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import compression from 'compression';
import { ADMIN_PIN_MS, DIST_DIR, IS_PROD, MAP_TILES, METRICS_TOKEN, NODE_NAME, TWA_PACKAGE, TWA_SHA256, WORKER_SLOT } from '../config';
import * as auth from '../auth';
import * as db from '../db';
import * as storage from '../storage';
import { SearchBusy, searchPlaces } from '../geocode';
import { sameText } from '../keys';
import { APPEAL_MAX, MIN_AGE, REPORT_REASONS } from '../../shared/types';
import { inMaintenance, service } from './service';
import { clientIp, counter, getHttpsPort, hostOk, isNearby, isPlainLan, isSecure, originOk, sessionCookie, tokenOf } from './guard';
import { bindInstall } from './install';
import { kickSessions } from './io';
import { warn } from './security';
import * as second from '../second';
import { AppError, chars, cleanNickname, cleanText, deviceName, newId, requireAgreement, requireBirthDate, sha256, dropNul } from './validate';

export const app = express();
app.disable('x-powered-by');
const tileOrigin = (() => {
  try {
    const u = new URL(MAP_TILES.url.replace('{s}', 'a').replace(/[{}]/g, ''));
    return MAP_TILES.url.includes('{s}') ? `${u.protocol}//*.${u.hostname.split('.').slice(1).join('.')}` : u.origin;
  } catch {
    return 'https:';
  }
})();
// 화면이 쓸 수 있는 것을 하나하나 적어 둔다. 나쁜 코드가 끼어들어도 다른 곳에서 코드를 불러오거나 자료를 밖으로 보낼 수 없다
const csp = (host: string, secure: boolean) =>
  [
    "default-src 'self'",
    `img-src 'self' data: blob: ${tileOrigin}`,
    "style-src 'self' 'unsafe-inline'",
    `connect-src 'self' ${secure ? 'wss' : 'ws'}://${host}`,
    "media-src 'self' blob:",
    "worker-src 'self'",
    "object-src 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ');

/** 1분 동안 한 주소에서 받을 요청 수. 이동통신은 여러 사람이 한 주소를 함께 쓰므로 넉넉히 둔다 */
const PER_MINUTE = { api: 240, all: 3000 };
const hits = counter(60_000);

app.use((req, res, next) => {
  const secure = isSecure(req);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=(self), payment=(), usb=(), serial=(), bluetooth=()');
  if (secure) res.setHeader('Cross-Origin-Opener-Policy', 'same-origin'); // http 에서는 브라우저가 듣지 않고 경고만 낸다
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  // 감시 도구는 서버 안쪽 이름(app:3000)으로 부른다. 둘 다 이름을 속여도 얻을 것이 없다
  if (!hostOk(req) && !['/healthz', '/metrics'].includes(req.path)) {
    res.status(421).end();
    return;
  }
  res.setHeader('Content-Security-Policy', csp(req.headers.host ?? '', secure));
  // 정식 주소로 운영할 때: 앞으로 이 이름은 늘 https 로만 열게 한다
  if (secure && IS_PROD) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');

  const ip = clientIp(req);
  const api = req.path.startsWith('/api/');
  if (hits.add(ip) > PER_MINUTE.all || (api && hits.add(`api:${ip}`) > PER_MINUTE.api)) {
    res.setHeader('Retry-After', '60');
    res.status(429).json({ error: '요청이 너무 많아요. 잠시 뒤에 다시 해 주세요' });
    return;
  }
  if (api) res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'HEAD'].includes(req.method) && !originOk(req)) {
    res.status(403).json({ error: '다른 사이트에서 보낸 요청이에요' });
    return;
  }
  if (isPlainLan(req) && !['/install', '/gyeot-ca.crt', '/healthz'].includes(req.path)) {
    // 인증서를 이미 설치한 사람은 화면 아래의 "곁 열기"로 바로 들어간다
    if (req.method === 'GET' && !api) res.redirect('/install');
    else res.status(403).json({ error: `보안 연결(https, ${getHttpsPort()}번)로 접속해 주세요` });
    return;
  }
  next();
});
app.use(compression());
app.use(express.json({ limit: '32kb' }));
app.use((req, _res, next) => {
  dropNul(req.body);
  next();
});
bindInstall(app);

app.get('/healthz', async (_req, res) => {
  try {
    await db.ping();
    res.json({ ok: true, node: NODE_NAME, worker: WORKER_SLOT });
  } catch {
    res.status(503).json({ ok: false, node: NODE_NAME, worker: WORKER_SLOT });
  }
});

// 감시 도구(Prometheus 등)가 읽어 가는 수치. 암호(METRICS_TOKEN)를 정해 두었을 때만 열린다.
app.get('/metrics', async (req, res) => {
  if (!METRICS_TOKEN || !sameText(tokenOf(req) ?? '', METRICS_TOKEN)) {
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

function authRoute(fn: (req: express.Request, res: express.Response) => Promise<unknown>): express.RequestHandler {
  return async (req, res) => {
    try {
      res.json(await fn(req, res));
    } catch (e) {
      if (e instanceof auth.AuthError) res.status(e.status).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
      else if (e instanceof HttpError) res.status(e.status).json({ error: e.message, ...e.extra });
      else if (e instanceof AppError) res.status(400).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
      else {
        console.error('[auth]', e);
        res.status(500).json({ error: '요청을 처리하지 못했어요' });
      }
    }
  };
}

/** how.isNew: 방금 가입했다, how.pinned: 2단계 비밀번호까지 확인했다 */
async function startSession(userId: string, req: express.Request, res: express.Response, how: { isNew?: boolean; pinned?: boolean } = {}) {
  const suspended = await db.getSuspension(userId);
  if (suspended) throw new HttpError('이용이 제한된 계정이에요', 403, { suspended: { ...suspended, appealTicket: auth.appealTicket(userId) } });
  if (inMaintenance() && !(await db.getMe(userId))?.isAdmin) throw new HttpError(service()?.text ?? '서비스를 점검하고 있어요', 503, { code: 'maintenance', service: service() });
  const device = deviceName(req.headers['user-agent']);
  // 새 기기에 열쇠를 주기 전에, 이미 쓰고 있는 기기들에 알린다
  if (!how.isNew) warn(userId, `새 기기(${device || '알 수 없는 기기'})에서 로그인했어요. 본인이 아니면 '로그인한 기기'에서 바로 로그아웃시키세요.`);
  const token = crypto.randomBytes(32).toString('hex');
  await db.createSession(sha256(token), newId(), userId, device, how.pinned);
  const me = (await db.getMe(userId))!;
  // 브라우저(늘 Origin 을 붙인다)에는 화면의 코드가 읽을 수 없는 쿠키로만 준다. 도구와 검사에는 본문으로 준다
  if (req.headers.origin === undefined) return { token, me };
  res.setHeader('Set-Cookie', sessionCookie(req, token));
  return { me };
}

/** 휴대폰 인증을 마친 기존 회원. 2단계 비밀번호를 정해 두었으면 그것까지 확인해야 들어온다 */
async function enter(userId: string, verified: auth.VerifiedPhone, req: express.Request, res: express.Response) {
  const pin = await auth.needsPin(userId);
  if (!pin) return startSession(userId, req, res);
  return { pinTicket: await auth.issueTicket(verified, userId), resetAt: pin.resetAt, methods: await auth.secondMethods(userId) };
}

app.post('/api/auth/request', authRoute((req) => auth.requestCode(req.body?.phone, clientIp(req), isNearby(req), req.body?.requestId)));

app.post(
  '/api/auth/verify',
  authRoute(async (req, res) => {
    const verified = await auth.verifyCode(req.body?.phone, req.body?.code, req.body?.requestId, clientIp(req));
    const userId = await db.getUserIdByPhone(verified.phoneHash);
    // 이미 가입한 번호면 로그인, 처음이면 약관 동의와 닉네임을 받으러 간다
    return userId ? enter(userId, verified, req, res) : { ticket: await auth.issueTicket(verified) };
  }),
);

app.post(
  '/api/auth/pin',
  authRoute(async (req, res) => {
    const userId = await auth.peekPinTicket(req.body?.ticket);
    if (!(await auth.secondMethods(userId)).pin) throw new AppError('인증 앱이나 패스키로 확인해 주세요', 'strong_needed');
    await auth.checkPin(userId, req.body?.pin);
    await auth.redeemTicket(req.body?.ticket);
    await db.pins.cancelReset(userId); // 문자와 비밀번호를 모두 통과했으니 본인이다
    return startSession(userId, req, res, { pinned: true });
  }),
);

app.post(
  '/api/auth/totp',
  authRoute(async (req, res) => {
    const userId = await auth.peekPinTicket(req.body?.ticket);
    await auth.checkTotpCode(userId, req.body?.code);
    await auth.redeemTicket(req.body?.ticket);
    await db.pins.cancelReset(userId);
    return startSession(userId, req, res, { pinned: true });
  }),
);

const passkeyRoute = (fn: (req: express.Request, res: express.Response) => Promise<unknown>) =>
  authRoute(async (req, res) => {
    try {
      return await fn(req, res);
    } catch (e) {
      if (e instanceof second.PasskeyError) throw new AppError(e.message, 'passkey');
      throw e;
    }
  });

// 패스키로 들어오기: ① 이 계정의 패스키 목록과 일회용 값을 받고 ② 기기가 서명한 것을 보낸다
app.post(
  '/api/auth/passkey/options',
  passkeyRoute(async (req) => {
    const userId = await auth.peekPinTicket(req.body?.ticket);
    const rp = second.rpOf(req.headers.origin);
    return { challenge: auth.passkeyChallenge(req.body.ticket), rpId: rp.rpId, allow: await db.second.passkeyIds(userId, rp.rpId) };
  }),
);

app.post(
  '/api/auth/passkey',
  passkeyRoute(async (req, res) => {
    const userId = await auth.peekPinTicket(req.body?.ticket);
    const rp = second.rpOf(req.headers.origin);
    const cred = req.body?.cred;
    const stored = typeof cred?.id === 'string' ? await db.second.passkey(userId, cred.id) : undefined;
    if (!stored) throw new second.PasskeyError('이 계정에 등록된 패스키가 아니에요');
    const counter = second.verifyAssertion(cred, { alg: stored.alg, publicKey: stored.public_key, counter: stored.counter, rpId: stored.rp_id }, auth.passkeyChallenge(req.body.ticket), rp);
    await auth.redeemTicket(req.body?.ticket);
    await db.second.usePasskey(stored.id, counter);
    await db.pins.cancelReset(userId);
    return startSession(userId, req, res, { pinned: true });
  }),
);

// 비밀번호를 잊었다. 번호를 훔친 사람일 수도 있으므로 곧바로 없애지 않고, 본인의 다른 기기에 알리고 기다린다
app.post(
  '/api/auth/pin-reset',
  authRoute(async (req) => {
    const userId = await auth.peekPinTicket(req.body?.ticket);
    const resetAt = await auth.askPinReset(userId);
    warn(userId, "누군가 2단계 비밀번호를 초기화해 달라고 했어요. 본인이 아니면 내 정보의 '2단계 비밀번호'에서 취소하세요.");
    return { resetAt };
  }),
);

app.post(
  '/api/auth/logout',
  authRoute(async (req, res) => {
    const token = tokenOf(req);
    const session = token ? await db.getSession(sha256(token)) : null;
    // 이 기기의 로그인과 알림만 지운다. 다른 기기는 그대로다
    if (session) kickSessions(await db.sessions.remove(session.me.id, [session.sessionId]), false);
    res.setHeader('Set-Cookie', sessionCookie(req, null));
    return {};
  }),
);

app.post(
  '/api/auth/signup',
  authRoute(async (req, res) => {
    const verified = await auth.peekTicket(req.body?.ticket);
    const existing = await db.getUserIdByPhone(verified.phoneHash);
    if (existing) {
      // 표를 받은 뒤 같은 번호로 다른 기기에서 먼저 가입을 끝냈다면 그 계정으로 들어간다
      await auth.redeemTicket(req.body?.ticket);
      return enter(existing, verified, req, res);
    }
    if (await auth.isUnderageLocked(verified.phoneHash)) {
      throw new AppError(`만 ${MIN_AGE}세 미만은 이용할 수 없어요`, 'underage');
    }
    // 정지될 일을 하고 탈퇴한 뒤 같은 번호로 다시 들어오는 것을 막는다
    const banned = await db.phoneBans.get(verified.phoneHash);
    if (banned) throw new HttpError('이용이 제한된 번호예요', 403, { suspended: banned });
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
    const nickname = cleanNickname(req.body?.nickname, auth.isStaffPhone(verified.phoneHash));
    await auth.redeemTicket(req.body?.ticket);
    const id = newId();
    await db.createUser({ id, nickname, birthDate, ...verified });
    return startSession(id, req, res, { isNew: true });
  }),
);

// ───────── 이의 제기
// 정지된 사람은 앱에 들어올 수 없으므로 로그인 없이 받는다. 누구인지는 정지를 알릴 때 준 표나 이 기기의 로그인 쿠키로 안다.

async function appellant(req: express.Request): Promise<string> {
  const byTicket = auth.peekAppealTicket(req.body?.ticket);
  const token = tokenOf(req);
  const userId = byTicket ?? (token ? (await db.getSession(sha256(token)))?.me.id : null);
  if (!userId) throw new HttpError('다시 로그인한 뒤에 해 주세요', 401);
  return userId;
}
const appealState = async (userId: string) => ({
  suspended: await db.getSuspension(userId),
  sanction: await db.sanctions.current(userId),
  appeal: await db.appeals.latestOf(userId),
});

app.post('/api/appeal/status', authRoute(async (req) => appealState(await appellant(req))));

app.post(
  '/api/appeal',
  authRoute(async (req) => {
    const userId = await appellant(req);
    if (hits.add(`appeal:${userId}`) > 5) throw new HttpError('잠시 뒤에 다시 해 주세요', 429);
    if (!(await db.getSuspension(userId))) throw new AppError('지금은 이용이 제한돼 있지 않아요');
    const text = cleanText(req.body?.text, APPEAL_MAX);
    if (chars(text) < 10) throw new AppError('무엇이 잘못됐는지 열 글자 이상 적어 주세요');
    const sanction = await db.sanctions.current(userId);
    if (!(await db.appeals.add(userId, sanction?.id ?? null, text))) throw new AppError('이 조치에는 이미 이의를 제기했어요', 'already');
    return appealState(userId);
  }),
);

// ───────── 서비스 상태와 투명성 보고 (누구나 볼 수 있다)

app.get('/status', async (_req, res) => {
  let dbOk = true;
  try {
    await db.ping();
  } catch {
    dbOk = false;
  }
  const notice = service();
  res.setHeader('Cache-Control', 'no-store');
  res.status(dbOk ? 200 : 503).json({
    ok: dbOk && !notice?.maintenance,
    state: !dbOk ? 'down' : notice?.maintenance ? 'maintenance' : 'up',
    notice: notice ? { text: notice.text, since: notice.at } : null,
    time: Date.now(),
  });
});

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
app.get('/transparency', async (req, res) => {
  try {
    const months = await db.tally.months(12);
    if (req.query.format === 'json') return void res.json({ months });
    const sum = (o: object) => Object.values(o).reduce((a: number, b) => a + Number(b), 0);
    const rows = months
      .map(
        (m) => `<tr><th scope="row">${esc(m.month)}</th><td>${m.reports}</td><td>${m.actions.warn ?? 0}</td><td>${sum(m.actions) - (m.actions.warn ?? 0) - (m.actions.ban ?? 0)}</td><td>${m.actions.ban ?? 0}</td><td>${m.appeals}</td><td>${m.appealsAccepted}</td><td>${m.blockedUploads}</td><td>${m.agencyRequests}</td><td>${m.agencyProvided}</td></tr>`,
      )
      .join('');
    const reasons = Object.entries(REPORT_REASONS)
      .map(([k, name]) => `<tr><th scope="row">${esc(String(name))}</th>${months.map((m) => `<td>${(m.byReason as Record<string, number>)[k] ?? 0}</td>`).join('')}</tr>`)
      .join('');
    res.setHeader('Cache-Control', 'public, max-age=600');
    res.send(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>곁 투명성 보고</title>
<style>body{font:15px/1.6 -apple-system,'Apple SD Gothic Neo','Noto Sans KR',sans-serif;color:#1e1638;background:#f8f6fe;margin:0;padding:28px 18px 60px}main{max-width:860px;margin:0 auto}h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:34px 0 10px}p{color:#5a5273;margin:6px 0}
.wrap{overflow-x:auto;background:#fff;border:1px solid #e9e4f6;border-radius:14px}table{border-collapse:collapse;width:100%;min-width:640px}th,td{padding:9px 12px;text-align:right;border-bottom:1px solid #e9e4f6;font-variant-numeric:tabular-nums;white-space:nowrap}th{font-weight:600}th[scope=row],thead th:first-child{text-align:left}thead th{background:#f6f3fe;color:#4a2fbf;font-size:13px}tr:last-child td,tr:last-child th{border-bottom:0}</style></head>
<body><main><h1>곁 투명성 보고</h1><p>신고를 얼마나 받았고 어떻게 처리했는지, 수사기관 등의 자료 요청에 어떻게 응했는지를 달마다 세어 공개합니다. 숫자만 담고, 누구의 일인지는 담지 않습니다.</p>
<h2>달마다</h2><div class="wrap"><table><thead><tr><th>달</th><th>받은 신고</th><th>경고</th><th>기간 정지</th><th>영구 정지</th><th>이의 제기</th><th>받아들인 이의</th><th>막은 사진</th><th>기관 요청</th><th>자료 제공</th></tr></thead><tbody>${rows || '<tr><td colspan="10" style="text-align:center;color:#8f88a6">아직 센 숫자가 없습니다</td></tr>'}</tbody></table></div>
${months.length ? `<h2>사유별 신고</h2><div class="wrap"><table><thead><tr><th>사유</th>${months.map((m) => `<th>${esc(m.month)}</th>`).join('')}</tr></thead><tbody>${reasons}</tbody></table></div>` : ''}
<h2>알아 두실 것</h2><p>운영자는 대화를 미리 들여다보지 않습니다. 신고가 들어온 대화만, 신고에 붙은 범위 안에서 확인하며 누가 언제 열어 봤는지 기록합니다.</p><p>비밀 메시지는 보내고 받는 기기에서만 풀 수 있어 운영자도, 자료를 요청한 기관도 내용을 볼 수 없습니다.</p><p>조치는 경고, 1일, 7일, 30일, 영구 정지의 차례로 올라가며, 조치를 받은 사람은 이의를 제기할 수 있습니다.</p></main></body></html>`);
  } catch (e) {
    console.error('[transparency]', e);
    res.status(500).send('잠시 뒤에 다시 시도해 주세요');
  }
});

/** 로그인한 사람의 요청이면 누구인지. 아니면 null */
async function whoIs(req: express.Request) {
  const token = tokenOf(req);
  const session = token ? await db.getSession(sha256(token)) : null;
  return session && !session.suspended ? session : null;
}

app.get('/api/geocode', async (req, res) => {
  try {
    const session = await whoIs(req);
    if (!session) return void res.status(401).json({ error: '로그인이 필요해요', places: [] });
    if (hits.add(`geo:${session.me.id}`) > 30) return void res.status(429).json({ error: '검색을 너무 자주 하고 있어요. 잠시만요', places: [] });
    res.json({ places: await searchPlaces(dropNul(String(req.query.q ?? ''))) });
  } catch (e) {
    if (e instanceof SearchBusy) res.status(429).json({ error: '지금 검색하는 사람이 많아요. 잠시 뒤에 다시 해 주세요', places: [] });
    else res.status(502).json({ error: '지금은 검색할 수 없어요', places: [] });
  }
});

// ── 화면에서 난 오류. 누구의 화면인지는 받지도 적지도 않는다

app.post('/api/client-error', async (req, res) => {
  if (hits.add(`error:${clientIp(req)}`) > 10 || hits.add('errors') > 120) {
    res.status(429).end();
    return;
  }
  // 주소 뒤의 물음표 부분과 긴 숫자(전화번호 등)는 지운다
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\?[^\s)'"]*/g, '').replace(/\d(?:[-. ]?\d){6,}/g, '#').slice(0, max) : '');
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
    const session = await whoIs(req);
    const allowed =
      !!session &&
      (key.startsWith('chat/')
        ? await db.canOpenFile(url, session.me.id)
        : key.startsWith('reports/') && session.me.isAdmin && session.me.hasPin && Date.now() - session.pinAt < ADMIN_PIN_MS);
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

// 처리하다 난 오류. 그대로 두면 Express 가 서버의 폴더 이름과 호출 내역을 보여 준다
app.use((e: { status?: number }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(e);
  const status = typeof e?.status === 'number' && e.status >= 400 && e.status < 500 ? e.status : 500;
  if (status === 500) console.error('[http]', e);
  res.status(status).json({ error: status === 413 ? '보낸 내용이 너무 커요' : status < 500 ? '요청을 읽을 수 없어요' : '요청을 처리하지 못했어요' });
});
