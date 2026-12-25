// 작업 프로세스. 접속을 받아 실제 일을 한다. 같은 것이 여러 개 떠서 코어를 나눠 쓰고,
// 서로 맞춰야 하는 것은 DB(접속 상태·통화)와 프로세스 간 전달(실시간 이벤트·위치)로 맞춘다.
//
//   app/http.ts        웹 주소로 오는 요청 (가입·로그인, 파일)
//   app/connection.ts  실시간 연결의 처음과 끝
//   app/features/      기능마다 한 파일 (대화, 단체방, 친구, 프로필, 통화, 운영자)
//   app/map.ts         지도와 주변 목록, 위치 공개 범위
//   app/jobs.ts        정해진 시간마다 하는 일
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { DATA_DIR, HTTPS_PORT, PORT, WORKER_SLOT } from './config';
import * as db from './db';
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
    try {
      for (const sid of m.sockets ?? []) await onSocketGone(sid);
      for (const uid of m.users ?? []) await announceGone(uid);
    } catch (e) {
      console.error('[worker-gone]', e);
    }
  } else if (m?.t === 'resync') io.serverSideEmit('presence:hello');
  else if (m?.t === 'shutdown') shutdown();
});

const servers: (http.Server | https.Server)[] = [];
let pendingListen = 1;
const ready = () => {
  if (--pendingListen > 0) return;
  void reportStats().catch(() => undefined);
  io.serverSideEmit('presence:hello');
  process.send?.({ t: 'ready', slot: WORKER_SLOT });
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
  setTimeout(async () => {
    await db.flush().catch(() => undefined);
    await db.flush().catch(() => undefined);
    process.exit(0);
  }, 400);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', () => undefined); // 주 프로세스가 차례로 끝낸다

process.on('uncaughtException', (e) => {
  // 주 프로세스가 먼저 끝났다 — 알릴 곳이 없으니 조용히 따라 끝낸다
  if (!process.connected || (e as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0);
  console.error(`[작업 ${WORKER_SLOT}] 처리하지 못한 오류`, e);
  process.exit(1);
});
