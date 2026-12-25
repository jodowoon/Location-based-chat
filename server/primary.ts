// 주 프로세스: 작업 프로세스를 코어 수만큼 띄우고, 죽으면 다시 띄우고, 서로의 소식을 전해 주고, 백업과 장애 알림을 맡는다.
import cluster, { type Worker } from 'node:cluster';
import fs from 'node:fs';
import path from 'node:path';
import { startHub } from './bus';
import { caForPhone, ensureCert, lanIps, localName } from './cert';
import { ALERT_WEBHOOK_URL, BACKUP_HOUR, DATABASE_URL, DATA_DIR, HTTPS_PORT, IS_PROD, NODE_NAME, NODE_SILENT_MS, PORT, PUBLIC_HOSTS, REDIS_URL, SECRET_KEY, WORKERS } from './config';
import * as db from './db';
import { migrate, pending } from './sql/migrations';
import './push'; // 비밀 열쇠와 푸시 열쇠를 작업 프로세스보다 먼저 만들어 둔다
import { runBackup } from './backup';
import type { SqliteDriver } from './sql/sqlite';
import { sms, smsIsDev } from './sms';
import { lockOldFiles } from './storage';

const quiet = process.env.QUIET === '1';
const log = (...a: unknown[]) => {
  if (!quiet) console.log(...a);
};

// ── 이 컴퓨터의 다른 계정이 자료를 읽지 못하게 한다 (새로 만드는 파일은 config.ts 의 umask 가 맡는다)

try {
  fs.chmodSync(DATA_DIR, 0o700);
  for (const f of fs.readdirSync(DATA_DIR, { withFileTypes: true })) if (f.isFile()) fs.chmodSync(path.join(DATA_DIR, f.name), 0o600);
} catch {
  /* 남의 폴더를 빌려 쓰는 경우(컨테이너 볼륨 등)에는 바꿀 수 없다 */
}

// ── DB 구조를 최신으로 (작업 프로세스는 하지 않는다)

// 이미 자료가 있는 SQLite 의 구조를 바꾸기 전에는 파일을 통째로 복사해 둔다. 잘못되면 이것으로 되돌린다
const dbFile = path.join(DATA_DIR, 'app.db');
const todo = await pending(db.db);
if (todo.length && db.db.dialect === 'sqlite' && todo[0].id > 1) {
  const copy = path.join(DATA_DIR, `app.before-v${todo.at(-1)!.id}.db`);
  if (!fs.existsSync(copy)) await (db.db as SqliteDriver).raw.backup(copy);
  log(`구조를 바꾸기 전의 자료를 남겨 두었습니다: ${path.relative(process.cwd(), copy)} (${path.basename(dbFile)} 를 되돌릴 때 씁니다)`);
}
await migrate(db.db, log);
const locked = await lockOldFiles();
if (locked) log(`잠그지 않고 저장돼 있던 사진·음성 ${locked}개를 잠갔습니다.`);

// 구조를 바꾸기 전에 남겨 둔 복사본에는 그때의 대화가 들어 있다. 대화는 24시간이면 사라진다는 약속을 여기서도 지킨다
const COPY_KEEP_MS = 24 * 60 * 60_000;
function dropOldCopies() {
  for (const name of fs.readdirSync(DATA_DIR)) {
    const file = path.join(DATA_DIR, name);
    if (/^app\.before-v\d+\.db$/.test(name) && Date.now() - fs.statSync(file).mtimeMs > COPY_KEEP_MS) fs.rmSync(file, { force: true });
  }
}
dropOldCopies();
setInterval(dropOldCopies, 60 * 60_000).unref();
await db.resetEphemeral();

if (REDIS_URL && !DATABASE_URL) console.error('REDIS_URL 을 주었지만 DATABASE_URL 이 없습니다. SQLite 파일은 서버끼리 함께 쓸 수 없습니다.');
if (REDIS_URL && !SECRET_KEY) console.error('서버가 여러 대면 SECRET_KEY 와 VAPID_* 를 모든 서버에 같은 값으로 줘야 합니다. 다르면 로그인과 알림이 서버마다 어긋납니다.');

// 작업 프로세스끼리(서버가 여러 대면 다른 서버와도) 소식을 주고받는 통로 (bus.ts)
const busPath = await startHub(() => {
  for (const w of Object.values(cluster.workers ?? {})) if (w?.isConnected()) w.send({ t: 'resync' }, () => undefined);
});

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

// ── 같은 와이파이의 휴대폰에서 쓸 인증서 (작업 프로세스들이 읽어 쓴다)

if (HTTPS_PORT) {
  const certFailed = (e: unknown) => console.error('HTTPS 인증서를 만들지 못했습니다:', e);
  await ensureCert().catch(certFailed);
  // 와이파이가 바뀌어 이 컴퓨터의 주소가 달라지면 새 주소로 다시 발급한다. 휴대폰에는 다시 설치하지 않아도 된다
  setInterval(() => {
    ensureCert().then((renewed) => {
      if (!renewed) return;
      for (const w of Object.values(cluster.workers ?? {})) w?.send({ t: 'cert' }, () => undefined);
      log(`주소가 바뀌어 인증서를 새로 발급했습니다: ${lanIps().map((ip) => `https://${ip}:${HTTPS_PORT}`).join(', ')}`);
    }, certFailed);
  }, 60_000).unref();
}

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
    handOver(unhanded.splice(0));
    if (!announced && readyCount >= WORKERS) {
      announced = true;
      console.log(`http://localhost:${PORT}  (작업 프로세스 ${WORKERS}개, ${db.db.dialect === 'postgres' ? 'PostgreSQL' : 'SQLite'}${REDIS_URL ? ', Redis' : ''})`);
      const ca = HTTPS_PORT ? caForPhone() : null;
      if (ca) {
        for (const host of [...lanIps(), localName()]) log(`휴대폰에서: https://${host}:${HTTPS_PORT}`);
        for (const ip of lanIps().slice(0, 1)) log(`휴대폰에서 알림까지 쓰려면 먼저 http://${ip}:${PORT}/install 을 열어 인증서를 설치하세요.`);
        log(`설치할 인증서의 지문: ${ca.fingerprint}`);
      }
      if (smsIsDev) log('문자 시험 모드: 인증번호를 실제로 보내지 않고 화면과 이 창에 보여 줍니다.');
      else if (!sms) console.error('문자 발송이 설정되지 않아 가입·로그인을 할 수 없습니다. SMS_PROVIDER 를 설정하세요.');
      if (IS_PROD && !PUBLIC_HOSTS.length) console.error('PUBLIC_HOSTS 가 비어 있어 어떤 이름으로 부른 요청이든 받습니다. 서비스 주소를 적어 주세요.');
      if (IS_PROD && !process.env.ADMIN_PHONES) console.error('ADMIN_PHONES 가 비어 있어 운영자 화면에 들어갈 사람이 없습니다.');
    }
  });
}

/** 사라진 연결의 뒤처리(통화 정리·접속 종료 알림)를 살아 있는 작업 프로세스 하나에 맡긴다 */
let unhanded: { socket_id: string; user_id: string }[] = [];
function handOver(gone: { socket_id: string; user_id: string }[]) {
  const alive = Object.values(cluster.workers ?? {}).find((w) => w && !w.isDead() && w.isConnected());
  if (!gone.length) return;
  if (!alive) {
    unhanded.push(...gone); // 하나뿐이던 프로세스가 죽었다 — 다시 뜨면 맡긴다
    return;
  }
  alive.send({ t: 'worker-gone', sockets: gone.map((g) => g.socket_id), users: [...new Set(gone.map((g) => g.user_id))] }, () => undefined);
}

cluster.on('exit', async (worker: Worker, code) => {
  const slot = slotOf.get(worker.id);
  slotOf.delete(worker.id);
  if (slot === undefined || stopping) return;

  // 죽은 프로세스에 붙어 있던 연결을 접속 목록에서 지우고, 살아 있는 프로세스에게 뒤처리(통화 끊기·접속 종료 알림)를 맡긴다
  let gone: { socket_id: string; user_id: string }[] = [];
  try {
    gone = await db.online.clearWorker(NODE_NAME, slot);
    await db.locLog.closeFor([...new Set(gone.map((g) => g.user_id))]);
  } catch (e) {
    console.error('[primary] 접속 목록 정리 실패', e);
  }
  handOver(gone);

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
setInterval(async () => {
  try {
    for (const w of await db.stats.workers()) {
      if (w.node !== NODE_NAME) continue; // 다른 서버는 그쪽 주 프로세스가 본다
      const n = w.lag_ms > 300 ? (slowStreak.get(w.slot) ?? 0) + 1 : 0;
      slowStreak.set(w.slot, n);
      if (n === 3) alert(`작업 프로세스 ${w.slot}번의 응답이 느립니다(지연 ${w.lag_ms}ms, 연결 ${w.sockets}개).`);
    }
    // 다른 서버가 통째로 멈췄으면(전원, 네트워크) 그 서버에 붙어 있던 사람들을 접속 목록에서 걷어 낸다
    for (const node of await db.online.deadNodes(NODE_SILENT_MS)) {
      const gone = await db.online.clearNode(node);
      if (!gone.length) continue; // 또 다른 서버가 먼저 처리했다
      await db.stats.forget(node);
      handOver(gone);
      alert(`서버 ${node} 의 응답이 끊겼습니다. 붙어 있던 연결 ${gone.length}개를 정리했습니다.`);
    }
  } catch {
    /* 다음에 다시 본다 */
  }
}, Math.min(15_000, NODE_SILENT_MS / 3)).unref();

// ── 날마다 백업

if (BACKUP_HOUR >= 0) {
  let lastDay = '';
  setInterval(() => {
    const now = new Date();
    const day = now.toDateString();
    if (now.getHours() !== BACKUP_HOUR || day === lastDay) return;
    lastDay = day;
    runBackup()
      .then((r) => log(`백업 완료: ${r.dir}${r.remote ? `, 서버 밖: ${r.remote}` : ''}`))
      .catch((e) => alert(`백업 실패: ${e?.message ?? e}`));
  }, 60_000).unref();
}

// ── 끝내기: 작업 프로세스가 연결을 정리할 시간을 준다

function stop() {
  if (stopping) return;
  stopping = true;
  for (const w of Object.values(cluster.workers ?? {})) w?.send({ t: 'shutdown' }, () => undefined);
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
