// 주 프로세스: 작업 프로세스를 코어 수만큼 띄우고, 죽으면 다시 띄우고, 서로의 소식을 전해 주고, 백업과 장애 알림을 맡는다.
import cluster, { type Worker } from 'node:cluster';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub } from './bus';
import { ALERT_WEBHOOK_URL, BACKUP_HOUR, DATA_DIR, HTTPS_PORT, IS_PROD, PORT, WORKERS } from './config';
import * as db from './db'; // 여기서 DB 구조를 만들고 고친다 (작업 프로세스는 하지 않는다)
import './auth'; // 비밀 열쇠 파일을 작업 프로세스보다 먼저 만들어 둔다
import './push'; // 푸시 열쇠도 마찬가지
import { runBackup } from './backup';
import { sms, smsIsDev } from './sms';

db.resetEphemeral();
// 작업 프로세스끼리 소식을 주고받는 통로 (bus.ts)
const busPath = await startHub();

const quiet = process.env.QUIET === '1';
const log = (...a: unknown[]) => {
  if (!quiet) console.log(...a);
};

/** 운영자에게 알린다. 알릴 곳이 없으면 서버 기록에만 남는다 */
function alert(text: string) {
  console.error(`[알림] ${text}`);
  if (!ALERT_WEBHOOK_URL) return;
  fetch(ALERT_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: `[곁 서버] ${text}` }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => undefined);
}

// ── 휴대폰 시험용 자체 서명 인증서 (작업 프로세스들이 읽어 쓴다)

const lanIps = Object.values(os.networkInterfaces())
  .flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal)
  .map((i) => i!.address);

async function ensureCert(): Promise<void> {
  const file = path.join(DATA_DIR, 'dev-cert.json');
  try {
    if (JSON.parse(fs.readFileSync(file, 'utf8')).ips?.join() === lanIps.join()) return;
  } catch {
    /* 아직 없으면 새로 만든다 */
  }
  const { generate } = await import('selfsigned');
  const pems = await generate([{ name: 'commonName', value: 'location-chat.local' }], {
    algorithm: 'sha256',
    extensions: [
      {
        name: 'subjectAltName',
        altNames: [
          { type: 2, value: 'localhost' },
          { type: 7, ip: '127.0.0.1' },
          ...lanIps.map((ip) => ({ type: 7 as const, ip })),
        ],
      },
    ],
  });
  fs.writeFileSync(file, JSON.stringify({ key: pems.private, cert: pems.cert, ips: lanIps }), { mode: 0o600 });
}

if (HTTPS_PORT) await ensureCert().catch((e) => console.error('HTTPS 인증서를 만들지 못했습니다:', e));

// ── 작업 프로세스

const slotOf = new Map<number, number>();
let stopping = false;
let readyCount = 0;
let announced = false;
const recentExits: number[] = [];

function spawn(slot: number) {
  const worker = cluster.fork({ WORKER_SLOT: String(slot), BUS_PATH: busPath });
  slotOf.set(worker.id, slot);
  // 죽어 가는 프로세스에 말을 걸다 생기는 오류로 주 프로세스까지 멈추면 안 된다
  worker.on('error', () => undefined);
  worker.on('message', (m: { t?: string }) => {
    if (m?.t !== 'ready') return;
    readyCount++;
    if (!announced && readyCount >= WORKERS) {
      announced = true;
      console.log(`http://localhost:${PORT}  (작업 프로세스 ${WORKERS}개)`);
      if (HTTPS_PORT) for (const ip of lanIps) log(`휴대폰에서: https://${ip}:${HTTPS_PORT}`);
      if (smsIsDev) log('문자 시험 모드: 인증번호를 실제로 보내지 않고 화면과 이 창에 보여 줍니다.');
      else if (!sms) console.error('문자 발송이 설정되지 않아 가입·로그인을 할 수 없습니다. SMS_PROVIDER 를 설정하세요.');
      if (IS_PROD && !process.env.ADMIN_PHONES) console.error('ADMIN_PHONES 가 비어 있어 운영자 화면에 들어갈 사람이 없습니다.');
    }
  });
}

cluster.on('exit', (worker: Worker, code) => {
  const slot = slotOf.get(worker.id);
  slotOf.delete(worker.id);
  if (slot === undefined || stopping) return;

  // 죽은 프로세스에 붙어 있던 연결을 접속 목록에서 지우고, 살아 있는 프로세스에게 뒤처리(통화 끊기·접속 종료 알림)를 맡긴다
  let gone: { socket_id: string; user_id: string }[] = [];
  try {
    gone = db.online.clearWorker(slot);
  } catch (e) {
    console.error('[primary] 접속 목록 정리 실패', e);
  }
  const alive = Object.values(cluster.workers ?? {}).find((w) => w && !w.isDead() && w.isConnected());
  if (alive && gone.length) {
    alive.send({ t: 'worker-gone', sockets: gone.map((g) => g.socket_id), users: [...new Set(gone.map((g) => g.user_id))] }, () => undefined);
  }

  const now = Date.now();
  recentExits.push(now);
  while (recentExits.length && now - recentExits[0] > 60_000) recentExits.shift();
  alert(`작업 프로세스 ${slot}번이 멈췄습니다(코드 ${code}). 연결 ${gone.length}개가 끊겼고 다시 띄웁니다.`);
  // 뜨자마자 죽기를 되풀이하면 천천히 다시 띄운다
  setTimeout(() => !stopping && spawn(slot), recentExits.length > 5 ? 5000 : 300);
});

for (let i = 0; i < WORKERS; i++) spawn(i);

// ── 지켜보기: 응답이 느려진 프로세스가 있으면 알린다

const slowStreak = new Map<number, number>();
setInterval(() => {
  try {
    for (const w of db.stats.workers()) {
      const n = w.lag_ms > 300 ? (slowStreak.get(w.slot) ?? 0) + 1 : 0;
      slowStreak.set(w.slot, n);
      if (n === 3) alert(`작업 프로세스 ${w.slot}번의 응답이 느립니다(지연 ${w.lag_ms}ms, 연결 ${w.sockets}개).`);
    }
  } catch {
    /* 다음에 다시 본다 */
  }
}, 15_000).unref();

// ── 날마다 백업

if (BACKUP_HOUR >= 0) {
  let lastDay = '';
  setInterval(() => {
    const now = new Date();
    const day = now.toDateString();
    if (now.getHours() !== BACKUP_HOUR || day === lastDay) return;
    lastDay = day;
    runBackup()
      .then((dir) => log(`백업 완료: ${dir}`))
      .catch((e) => alert(`백업 실패: ${e?.message ?? e}`));
  }, 60_000).unref();
}

// ── 끝내기: 작업 프로세스가 연결을 정리할 시간을 준다

function stop() {
  if (stopping) return;
  stopping = true;
  for (const w of Object.values(cluster.workers ?? {})) w?.send({ t: 'shutdown' });
  setTimeout(() => process.exit(0), 1200);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
