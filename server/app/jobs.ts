// 정해진 시간마다 하는 일: 24시간 규칙, 오래된 기록 정리, 끊긴 통화 정리, 상태 보고.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { ADMIN_LOG_KEEP_MS, CALL_GRACE_MS, FILE_SWEEP_MS, LOCATION_LOG_KEEP_MS, PURGE_INTERVAL_MS, REPORT_KEEP_MS, WORKER_SLOT } from '../config';
import * as auth from '../auth';
import * as db from '../db';
import * as moderation from '../moderation';
import * as storage from '../storage';
import { sweepCalls } from './features/calls';
import { counters, emitTo, io, kickSessions, type S } from './io';

const ERROR_KEEP_MS = 30 * 86_400_000;

/** 되풀이한다. 앞의 것이 아직 안 끝났으면 이번은 건너뛰고, 실패해도 다음에 다시 한다 */
function every(name: string, ms: number, job: () => Promise<unknown>, now = false) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await job();
    } catch (e) {
      console.error(`[${name}]`, e);
    } finally {
      running = false;
    }
  };
  setInterval(run, ms).unref();
  if (now) void run();
}

async function purge() {
  const { rooms, files } = await db.purgeExpired();
  for (const r of rooms) emitTo(r.members, 'room:deleted', { roomId: r.id, expired: true });
  storage.removeAll(files);
}

async function housekeeping() {
  await auth.sweep();
  await db.sessions.purge();
  await db.phoneBans.purge();
  await db.locLog.purge(Date.now() - LOCATION_LOG_KEEP_MS);
  await db.locViews.purge(Date.now() - LOCATION_LOG_KEEP_MS);
  await db.e2e.purge();
  // 조치 기록은 다음 단계를 정하는 데 1년 치만 쓰지만, 분쟁에 대비해 3년 둔다. 답을 준 이의 제기는 1년
  await db.sanctions.purge(Date.now() - 3 * 365 * 86_400_000);
  await db.appeals.purge(Date.now() - 365 * 86_400_000);
  await db.adminLogs.purge(Date.now() - ADMIN_LOG_KEEP_MS);
  await db.clientErrors.purge(Date.now() - ERROR_KEEP_MS);
  storage.removeAll(await db.reports.purgeOld(Date.now() - REPORT_KEEP_MS));
}

/**
 * 어느 대화에도 붙어 있지 않은 대화 사진·음성을 지운다. 저장한 바로 뒤에 프로세스가 죽으면 24시간 규칙이 지울 근거가 없어 영영 남는다.
 * 지금 막 올라오는 중인 파일을 지우지 않게, 한 시간 사이를 두고 두 번 다 주인이 없던 것만 지운다.
 */
let lonely = new Set<string>();
async function sweepFiles() {
  const now = await db.orphansOf(await storage.listChatFiles());
  storage.removeAll(now.filter((url) => lonely.has(url)));
  lonely = new Set(now);
}

/** 서버에서 직접 로그아웃시킨 기기(npm run admin -- unlock)처럼, 로그인이 사라졌는데 이어져 있는 연결을 끊는다 */
async function dropDead() {
  const ids = [...new Set([...(io.sockets.sockets.values() as IterableIterator<S>)].map((s) => s.data.sessionId))];
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    const alive = new Set(await db.sessions.alive(part));
    kickSessions(part.filter((id) => !alive.has(id)));
  }
}

const startedAt = Date.now();
const loopDelay = monitorEventLoopDelay({ resolution: 20 });

/** 운영자 화면과 감시에 쓰는 이 프로세스의 상태 */
export async function reportStats() {
  const lagMs = Math.max(0, Math.round((loopDelay.percentile(99) / 1e6 - 20) * 10) / 10) || 0;
  loopDelay.reset();
  await db.stats.put({
    slot: WORKER_SLOT,
    pid: process.pid,
    sockets: io.engine.clientsCount,
    lagMs,
    rssMb: Math.round(process.memoryUsage().rss / 1048576),
    messages: counters.messages,
    startedAt,
  });
}

export function startJobs() {
  loopDelay.enable();
  // 모아 둔 쓰기를 0.025초마다 한 번에 적는다
  setInterval(() => void db.flush(), 25);
  // 지우는 일은 서버마다 한 프로세스(0번)만 맡는다
  if (WORKER_SLOT === 0) {
    every('purge', PURGE_INTERVAL_MS, purge, true);
    every('housekeeping', 10 * 60_000, housekeeping, true);
    every('files', FILE_SWEEP_MS, sweepFiles, true);
  }
  every('calls', Math.min(5_000, CALL_GRACE_MS / 2), sweepCalls);
  every('sessions', 60_000, dropDead);
  every('words', 60_000, moderation.reload);
  every('stats', 5_000, reportStats);
}
