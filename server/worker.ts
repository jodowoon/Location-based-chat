// 작업 프로세스. 접속을 받아 실제 일을 한다. 같은 것이 여러 개 떠서 코어를 나눠 쓰고,
// 서로 맞춰야 하는 것은 DB(접속 상태·통화)와 프로세스 간 전달(실시간 이벤트·위치)로 맞춘다.
//
//   app/http.ts        웹 주소로 오는 요청 (가입·로그인, 파일)
//   app/connection.ts  실시간 연결의 처음과 끝
//   app/features/      기능마다 한 파일 (대화, 단체방, 친구, 프로필, 통화, 운영자)
//   app/map.ts         지도와 주변 목록, 위치 공개 범위
//   app/jobs.ts        정해진 시간마다 하는 일
import http from 'node:http';
import https from 'node:https';
import { HTTPS_PORT, PORT, WORKER_SLOT } from './config';
import { serverPair } from './cert';
import * as db from './db';
import { setHttpsPort } from './app/guard';
import { app } from './app/http';
import { announceGone } from './app/connection';
import { onSocketGone } from './app/features/calls';
import { io } from './app/io';
import { reportStats, startJobs } from './app/jobs';
import { startMap } from './app/map';

startMap();
startJobs();

// 주 프로세스가 알려 주는 일
process.on('message', async (m: { t?: string; users?: string[]; sockets?: string[] }) => {
  if (m?.t === 'worker-gone') {
    // 죽은 프로세스에 붙어 있던 연결의 뒤처리를 대신 한다
    // 하나가 실패해도 나머지는 마저 한다
    const failed = (e: unknown) => console.error('[worker-gone]', e);
    for (const sid of m.sockets ?? []) await onSocketGone(sid).catch(failed);
    for (const uid of m.users ?? []) await announceGone(uid).catch(failed);
  } else if (m?.t === 'resync') io.serverSideEmit('presence:hello');
  else if (m?.t === 'cert') {
    const pair = serverPair();
    if (pair) httpsServer?.setSecureContext({ ...pair, minVersion: 'TLSv1.2' });
  } else if (m?.t === 'shutdown') shutdown();
});

const servers: (http.Server | https.Server)[] = [];
let pendingListen = 1;
const ready = () => {
  if (--pendingListen > 0) return;
  void reportStats().catch(() => undefined);
  io.serverSideEmit('presence:hello');
  process.send?.({ t: 'ready', slot: WORKER_SLOT });
};

// 느리게 조금씩 보내며 연결만 차지하는 것을 오래 기다려 주지 않는다
const patience = { headersTimeout: 15_000, requestTimeout: 30_000, keepAliveTimeout: 65_000 };
const httpServer = http.createServer(patience, app);
io.attach(httpServer);
servers.push(httpServer);
httpServer.listen(PORT, ready);

// 휴대폰은 보안 연결(HTTPS)에서만 위치·마이크·카메라·알림을 허락한다. 같은 와이파이의 휴대폰에서 쓸 수 있게
// 주 프로세스가 발급해 둔 인증서(cert.ts)로 HTTPS 도 함께 연다. (운영에서는 앞단의 Caddy 가 정식 인증서를 맡는다)
let httpsServer: https.Server | null = null;
const pair = HTTPS_PORT ? serverPair() : null;
if (pair) {
  httpsServer = https.createServer({ ...pair, ...patience, minVersion: 'TLSv1.2' }, app);
  io.attach(httpsServer);
  servers.push(httpsServer);
  pendingListen++;
  setHttpsPort(HTTPS_PORT);
  httpsServer.listen(HTTPS_PORT, ready);
}

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  // 연결을 끊으면 연결마다의 뒤처리(접속 상태·통화 정리)가 돌고, 화면은 곧 다른 프로세스나 새 서버로 다시 붙는다
  // 줄을 끊는 것이지 내보내는 것이 아니다 — '내보냄'으로 알리면 화면이 스스로 다시 붙지 않는다
  for (const s of io.sockets.sockets.values()) s.conn.close();
  for (const s of servers) s.close();
  setTimeout(async () => {
    await db.flush().catch(() => undefined);
    await db.flush().catch(() => undefined);
    process.exit(0);
  }, 400);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', () => undefined); // 주 프로세스가 차례로 끝낸다

// 기다리지 않은 일 하나가 실패했다고 붙어 있는 모두를 끊지 않는다. 기록만 남긴다
process.on('unhandledRejection', (e) => console.error(`[작업 ${WORKER_SLOT}] 기다리지 않은 일이 실패함`, e));
process.on('uncaughtException', (e) => {
  // 주 프로세스가 먼저 끝났다 — 알릴 곳이 없으니 조용히 따라 끝낸다
  if (!process.connected || (e as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0);
  console.error(`[작업 ${WORKER_SLOT}] 처리하지 못한 오류`, e);
  process.exit(1);
});
