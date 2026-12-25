// 부하 시험: 사람 N명이 동시에 접속해 걸어 다니고 대화하는 상황을 만들어 서버가 버티는지 잰다.
//   npm run load                 2,000명, 60초
//   npm run load -- 5000 90      5,000명, 90초
//   npm run load -- 10000 90 8   10,000명, 90초, 서버 작업 프로세스 8개
// 실제 서비스 자료를 건드리지 않는다 — 임시 폴더에 시험용 사용자를 만들고 서버를 따로 띄운 뒤 끝나면 지운다.
//
// 한 사람이 하는 일 (실제 앱과 같은 규칙):
//   · 접속하면 지도 화면(약 1.3km × 0.7km)을 알린다. 절반은 서 있고 40%는 걷고 10%는 빠르게 움직이며,
//     앱과 같은 규칙(2m 넘게 움직였을 때 1초에 한 번까지, 아니면 15초마다)으로 위치를 보낸다
//   · 20초쯤마다 지도를 옮긴다
//   · 둘씩 짝을 지어 대화방을 열고, 짝의 40%는 10초쯤마다 대화를 주고받는다
// 재는 것: 접속 성공 수, 대화를 보내고 서버 확인을 받기까지, 상대 화면에 뜨기까지, 서버 프로세스의 지연·CPU·메모리.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { io, type Socket } from 'socket.io-client';

const self = fileURLToPath(import.meta.url);
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const tokenOf = (seed: string, i: number) => `load-${seed}-${i}`;
const idOf = (i: number) => `load${i}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 사람이 모여 있는 곳. 한 도시에 몰리면 지도 한 화면에 수백 명이 잡힌다
const CITIES: [number, number][] = [
  [37.5665, 126.978], [37.4979, 127.0276], [37.5563, 126.9236], [37.5133, 127.1001], [37.6584, 127.0617],
  [35.1796, 129.0756], [35.1587, 129.1604], [35.8714, 128.6014], [37.4563, 126.7052], [35.1595, 126.8526],
  [36.3504, 127.3845], [35.5384, 129.3114], [37.2636, 127.0286], [35.8242, 127.148], [33.4996, 126.5312],
  [36.6424, 127.489], [37.8813, 127.7298], [35.2281, 128.6811], [36.0190, 129.3435], [34.8118, 126.3922],
];

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))];
}

// ───────── 시험용 접속자 (자식 프로세스 하나가 수천 명을 맡는다)

interface ClientReport {
  connected: number;
  failed: number;
  dropped: number;
  connectMs: number[];
  ackMs: number[];
  deliverMs: number[];
  sent: number;
  errors: Record<string, number>;
  deltas: number;
  ups: number;
  lagMs: number;
  /** 사람별 [보낸 수, 받은 수] — 대화가 사라졌을 때 어디서 사라졌는지 찾는 데 쓴다 */
  perUser: Record<number, [number, number]>;
}

async function runClient() {
  const base = process.env.LOAD_BASE!;
  const seed = process.env.LOAD_SEED!;
  const from = Number(process.env.LOAD_FROM);
  const to = Number(process.env.LOAD_TO);
  const total = Number(process.env.LOAD_TOTAL);
  const rampMs = Number(process.env.LOAD_RAMP_MS);

  const report: ClientReport = {
    connected: 0, failed: 0, dropped: 0, connectMs: [], ackMs: [], deliverMs: [], sent: 0, errors: {}, deltas: 0, ups: 0, lagMs: 0, perUser: {},
  };
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  let measuring = false;
  let stopped = false; // 측정이 끝나면 새 대화를 멈추고, 가고 있던 대화가 도착하기를 기다린다

  interface U {
    i: number;
    socket: Socket;
    lat: number;
    lng: number;
    heading: number;
    /** 초속 m. 0 이면 서 있다 */
    speed: number;
    movedAt: number;
    sentAt: number;
    unsent: number;
    chatty: boolean;
    roomId: string | null;
    nextLoc: number;
    nextView: number;
    nextMsg: number;
    ready: boolean;
  }
  const users: U[] = [];

  const err = (name: string) => (report.errors[name] = (report.errors[name] ?? 0) + 1);
  const view = (u: U) => u.socket.emit('map:view', { s: u.lat - 0.006, n: u.lat + 0.006, w: u.lng - 0.004, e: u.lng + 0.004, zoom: 16 });

  function sendMsg(u: U) {
    if (!u.roomId || stopped) return;
    const at = Date.now();
    if (measuring) {
      report.sent++;
      (report.perUser[u.i] ??= [0, 0])[0]++;
    }
    u.socket.timeout(10_000).emit('msg:send', { roomId: u.roomId, body: `t${at} 지금 어디쯤이세요?` }, (e: unknown, res: any) => {
      if (e) return err('대화 확인 시간 초과');
      if (!res?.ok) return err(`대화: ${res?.error}`);
      if (measuring) report.ackMs.push(Date.now() - at);
    });
  }

  for (let i = from; i < to; i++) {
    // 번호마다 늘 같은 자리·성격이 나오게 한다
    const r = crypto.createHash('md5').update(`${seed}:${i}`).digest();
    const pairIndex = i >> 1;
    const pr = crypto.createHash('md5').update(`${seed}:p${pairIndex}`).digest();
    const [cy, cx] = CITIES[pairIndex % CITIES.length];
    const gauss = (a: number, b: number) => Math.sqrt(-2 * Math.log((a + 1) / 257)) * Math.cos((2 * Math.PI * b) / 256);
    const u: U = {
      i,
      socket: null as unknown as Socket,
      lat: cy + gauss(r[0], r[1]) * 0.012,
      lng: cx + gauss(r[2], r[3]) * 0.015,
      heading: (r[4] / 256) * Math.PI * 2,
      // 절반은 서 있고, 40%는 걷고(초속 1.4m), 10%는 자전거·차로 빠르게 움직인다(초속 6m)
      speed: r[5] < 128 ? 0 : r[5] < 230 ? 1.4 : 6,
      movedAt: 0,
      sentAt: 0,
      unsent: 0,
      chatty: pr[0] < 102, // 짝의 40%
      roomId: null,
      nextLoc: 0,
      nextView: 0,
      nextMsg: 0,
      ready: false,
    };
    users.push(u);

    const startAt = (i / total) * rampMs;
    setTimeout(() => {
      const t0 = Date.now();
      const s = (u.socket = io(base, { auth: { token: tokenOf(seed, i) }, transports: ['websocket'], reconnectionDelayMax: 4000 }));
      s.on('connect_error', (e) => {
        if (!u.ready) report.failed++;
        err(`접속: ${e.message}`);
      });
      s.on('init', () => {
        if (u.ready) return; // 다시 붙은 경우
        u.ready = true;
        report.connected++;
        report.connectMs.push(Date.now() - t0);
        const now = Date.now();
        s.emit('loc:update', { lat: u.lat, lng: u.lng });
        view(u);
        u.nextLoc = now + 1000 + Math.random() * 1000;
        u.movedAt = u.sentAt = now;
        u.nextView = now + 10_000 + Math.random() * 20_000;
        // 짝수 번호가 홀수 번호 짝에게 말을 건다
        if (i % 2 === 0 && i + 1 < total) {
          const open = () =>
            s.timeout(10_000).emit('room:open', { peerId: idOf(i + 1) }, (e: unknown, res: any) => {
              if (e || !res?.ok) return err(`방 열기: ${e ? '시간 초과' : res?.error}`);
              u.roomId = res.room.id;
              u.nextMsg = Date.now() + 2000 + Math.random() * 10_000;
            });
          open();
        }
      });
      s.on('disconnect', (reason) => {
        if (reason !== 'io client disconnect') report.dropped++;
      });
      s.on('msg:new', ({ message, room }: { message: { senderId: string; body: string }; room: { id: string } }) => {
        if (message.senderId === idOf(i)) return;
        const m = /^t(\d+) /.exec(message.body);
        if (m && measuring) {
          report.deliverMs.push(Date.now() - Number(m[1]));
          (report.perUser[i] ??= [0, 0])[1]++;
        }
        if (!u.roomId) u.roomId = room.id;
        // 받은 사람은 절반쯤 답한다
        if (i % 2 === 1 && Math.random() < 0.5) setTimeout(() => sendMsg(u), 500 + Math.random() * 3000);
      });
      s.on('map:delta', (d: { up: unknown[]; mv?: unknown[] }) => {
        if (!measuring) return;
        report.deltas++;
        report.ups += d.up.length + (d.mv?.length ?? 0) / 3;
      });
    }, startAt);
  }

  // 사람마다 타이머를 두지 않고 한 박자에 모두 훑는다
  setInterval(() => {
    const now = Date.now();
    for (const u of users) {
      if (!u.ready || !u.socket.connected) continue;
      if (now >= u.nextLoc) {
        // 앱과 같은 규칙: 2m 넘게 움직였으면 1초에 한 번까지, 아니면 15초마다 살아 있다는 표시만
        if (u.speed > 0) {
          const step = (now - u.movedAt) / 1000;
          u.movedAt = now;
          u.heading += (Math.random() - 0.5) * 0.6;
          u.lat += (Math.cos(u.heading) * u.speed * step) / 111_000;
          u.lng += (Math.sin(u.heading) * u.speed * step) / 88_000;
          u.unsent += u.speed * step;
          u.nextLoc = now + 1000;
          if (u.unsent < 2 && now - u.sentAt < 15_000) continue;
        } else u.nextLoc = now + 15_000;
        u.unsent = 0;
        u.sentAt = now;
        u.socket.emit('loc:update', { lat: u.lat, lng: u.lng });
      }
      if (now >= u.nextView) {
        view(u);
        u.nextView = now + 10_000 + Math.random() * 20_000;
      }
      if (u.chatty && u.roomId && u.i % 2 === 0 && now >= u.nextMsg) {
        sendMsg(u);
        u.nextMsg = now + 5000 + Math.random() * 10_000;
      }
    }
  }, 100);

  process.on('message', (m: { t: string }) => {
    if (m.t === 'measure') {
      measuring = true;
      lag.reset();
    } else if (m.t === 'stop') {
      stopped = true;
    } else if (m.t === 'report') {
      report.lagMs = Math.max(0, Math.round(lag.percentile(99) / 1e6 - 20));
      process.send!({ t: 'report', report }, () => {
        for (const u of users) u.socket?.close();
        setTimeout(() => process.exit(0), 300);
      });
    }
  });
  process.send!({ t: 'up' });
}

// ───────── 시험 진행

async function runMain() {
  const [usersArg = '2000', secondsArg = '60', workersArg] = process.argv.slice(2);
  const total = Math.max(2, Number(usersArg) || 2000);
  const seconds = Math.max(20, Number(secondsArg) || 60);
  const cores = os.availableParallelism();
  const clients = Math.max(1, Math.min(Math.ceil(total / 1500), Math.max(2, Math.floor(cores / 2))));
  const workers = Number(workersArg) || Math.max(2, Math.min(8, cores - clients - 1));
  const port = Number(process.env.LOAD_PORT) || 3990;
  const base = `http://127.0.0.1:${port}`;
  const seed = crypto.randomBytes(4).toString('hex');
  const rampMs = Math.max(5000, (total / 250) * 1000); // 1초에 250명씩 들어온다
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gyeot-load-'));

  console.log(`사람 ${total.toLocaleString()}명 · 측정 ${seconds}초 · 서버 작업 프로세스 ${workers}개 · 접속자 프로세스 ${clients}개 (이 컴퓨터 코어 ${cores}개)`);

  // 1) 시험용 사용자와 로그인 열쇠를 임시 DB에 심는다
  process.env.DATA_DIR = dataDir;
  process.env.QUIET = '1';
  const db = await import('../db');
  const { migrate } = await import('../sql/migrations');
  const { LEGAL_VERSION } = await import('../../shared/types');
  await migrate(db.db);
  await db.db.tx(async (c) => {
    const now = Date.now();
    for (let i = 0; i < total; i++) {
      await c.run(
        'INSERT INTO users (id, phone_hash, phone_tail, nickname, birth_date, consent_version, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        idOf(i), `load:${seed}:${i}`, '0000', `시험${i}`, '1995-05-05', LEGAL_VERSION, now,
      );
      await c.run('INSERT INTO sessions (token_hash, id, user_id, device, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6)', sha256(tokenOf(seed, i)), `s${i}`, idOf(i), '시험', now, now);
    }
  });
  const count = async () => (await db.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM messages'))!.c;

  // 2) 서버를 띄운다
  const env = {
    ...process.env,
    PORT: String(port),
    HTTPS_PORT: '0',
    DATA_DIR: dataDir,
    WORKERS: String(workers),
    QUIET: '1',
    BACKUP_HOUR: '-1',
  };
  // 서버가 어디서 시간을 쓰는지 보고 싶을 때: LOAD_SERVER_ARGS="--cpu-prof --cpu-prof-dir=/어딘가"
  const extra = (process.env.LOAD_SERVER_ARGS ?? '').split(' ').filter(Boolean);
  const server = spawn(process.execPath, [...extra, '--import', 'tsx', 'server/index.ts'], { cwd: path.resolve(path.dirname(self), '../..'), env, stdio: ['ignore', 'pipe', 'inherit'] });
  const children: ChildProcess[] = [];
  const stopAll = () => {
    for (const c of children) c.kill();
    server.kill('SIGTERM');
  };
  process.on('SIGINT', () => {
    stopAll();
    process.exit(130);
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.stdout!.on('data', (b) => String(b).includes('http://') && resolve());
      server.on('exit', (code) => reject(new Error(`서버가 켜지지 않았어요 (${code})`)));
      setTimeout(() => reject(new Error('서버가 30초 안에 준비되지 않았어요')), 30_000);
    });

    // 3) 접속자 프로세스를 띄운다
    const per = Math.ceil(total / clients / 2) * 2; // 짝이 같은 프로세스에 있을 필요는 없지만 경계를 짝수로 맞춘다
    const reports: ClientReport[] = [];
    await Promise.all(
      Array.from({ length: clients }, (_, k) => {
        const from = k * per;
        const to = Math.min(total, from + per);
        if (from >= to) return Promise.resolve();
        const child = spawn(process.execPath, ['--import', 'tsx', self], {
          env: { ...process.env, LOAD_CLIENT: '1', LOAD_BASE: base, LOAD_SEED: seed, LOAD_FROM: String(from), LOAD_TO: String(to), LOAD_TOTAL: String(total), LOAD_RAMP_MS: String(rampMs) },
          stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        });
        children.push(child);
        child.on('message', (m: { t: string; report?: ClientReport }) => m.t === 'report' && reports.push(m.report!));
        return new Promise<void>((resolve) => child.once('message', () => resolve()));
      }),
    );

    // 4) 모두 들어올 때까지 기다린다
    const rampStart = Date.now();
    let online = 0;
    while (Date.now() - rampStart < rampMs + 30_000) {
      await sleep(1000);
      online = (await db.online.count()).users;
      if (online >= total) break;
    }
    const rampTook = (Date.now() - rampStart) / 1000;
    console.log(`접속 ${online.toLocaleString()} / ${total.toLocaleString()}명 (${rampTook.toFixed(0)}초)`);
    await sleep(5000); // 대화방이 다 열리게 잠깐 둔다

    // 5) 측정
    for (const c of children) c.send({ t: 'measure' });
    const msgBefore = await count();
    const samples: { lag: number; cpu: number; rss: number; sockets: number; primary: number }[] = [];
    const cpuOf = (pids: number[]): number[] => {
      try {
        return execFileSync('ps', ['-o', '%cpu=', '-p', pids.join(',')], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
      } catch {
        return [0]; // 못 재면 0
      }
    };
    const startedAt = Date.now();
    await sleep(6000); // 서버가 5초마다 적는 상태가 측정 구간의 것이 되게
    while (Date.now() - startedAt < seconds * 1000) {
      const stats = await db.stats.workers();
      const cpu = Math.max(...cpuOf(stats.map((s) => s.pid)));
      samples.push({
        primary: cpuOf([server.pid!])[0],
        lag: Math.max(0, ...stats.map((s) => s.lag_ms)),
        cpu,
        rss: stats.reduce((a, s) => a + s.rss_mb, 0),
        sockets: stats.reduce((a, s) => a + s.sockets, 0),
      });
      await sleep(5000);
    }
    const took = (Date.now() - startedAt) / 1000;
    const msgAfter = await count();
    const stillOnline = (await db.online.count()).users;
    const walMb = (() => {
      try {
        return Math.round(fs.statSync(path.join(dataDir, 'app.db-wal')).size / 1048576);
      } catch {
        return 0;
      }
    })();

    // 새 대화를 멈추고, 가고 있던 대화가 모두 도착할 시간을 준다
    for (const c of children) c.send({ t: 'stop' });
    await sleep(5000);
    for (const c of children) c.send({ t: 'report' });
    const waitUntil = Date.now() + 15_000;
    while (reports.length < children.length && Date.now() < waitUntil) await sleep(100);

    // 6) 결과
    const all = <K extends 'connectMs' | 'ackMs' | 'deliverMs'>(k: K) => reports.flatMap((r) => r[k]).sort((a, b) => a - b);
    const sum = (k: 'connected' | 'failed' | 'dropped' | 'deltas' | 'ups' | 'sent') => reports.reduce((a, r) => a + r[k], 0);
    const connect = all('connectMs');
    const ack = all('ackMs');
    const deliver = all('deliverMs');
    const errors: Record<string, number> = {};
    for (const r of reports) for (const [k, v] of Object.entries(r.errors)) errors[k] = (errors[k] ?? 0) + v;
    const maxLag = Math.max(0, ...samples.map((s) => s.lag));
    const maxCpu = Math.max(0, ...samples.map((s) => s.cpu));
    const maxRss = Math.max(0, ...samples.map((s) => s.rss));
    const maxPrimary = Math.max(0, ...samples.map((s) => s.primary));
    const lost = sum('sent') - deliver.length;
    const clientLag = Math.max(0, ...reports.map((r) => r.lagMs));
    const line = (name: string, v: number[]) =>
      `${name}  가운데 ${percentile(v, 50)}ms · 95% ${percentile(v, 95)}ms · 99% ${percentile(v, 99)}ms · 최대 ${v.at(-1) ?? 0}ms  (${v.length.toLocaleString()}건)`;

    console.log('');
    console.log(`접속 성공            ${sum('connected').toLocaleString()} / ${total.toLocaleString()}명, 측정이 끝날 때 접속 중 ${stillOnline.toLocaleString()}명, 끊김 ${sum('dropped')}번`);
    console.log(line('접속해서 첫 화면까지 ', connect));
    console.log(line('대화 보내고 확인까지 ', ack));
    console.log(line('상대 화면에 뜨기까지 ', deliver));
    console.log(`대화량               1초에 ${((msgAfter - msgBefore) / took).toFixed(0)}건 (모두 ${(msgAfter - msgBefore).toLocaleString()}건)`);
    console.log(`지도 갱신            1초에 ${(sum('deltas') / took).toFixed(0)}번, 움직인 사람 표시 1초에 ${(sum('ups') / took).toFixed(0)}개`);
    console.log(`서버 프로세스        지연 최대 ${maxLag}ms · 가장 바쁜 작업 프로세스 CPU ${maxCpu.toFixed(0)}% · 주 프로세스 CPU ${maxPrimary.toFixed(0)}% · 메모리 합계 ${maxRss}MB · WAL ${walMb}MB`);
    console.log(`접속자 프로세스      지연 ${clientLag}ms${clientLag > 100 ? '  ← 시험 도구 쪽이 버거워 위 숫자가 실제보다 나쁘게 나왔을 수 있어요' : ''}`);
    if (Object.keys(errors).length) console.log('오류                 ' + Object.entries(errors).map(([k, v]) => `${k} ${v}번`).join(', '));

    if (lost > 0) {
      console.log(`도착하지 않은 대화   ${lost.toLocaleString()}건`);
      // 어느 작업 프로세스에 붙은 사람이 보낸/받을 대화가 사라졌는지
      const workerOf = new Map((await db.db.all<{ user_id: string; worker: number }>('SELECT user_id, worker FROM online')).map((r) => [r.user_id, r.worker]));
      const per = new Map<number, [number, number]>();
      for (const r of reports) for (const [k, v] of Object.entries(r.perUser)) per.set(Number(k), v);
      const table: Record<string, number> = {};
      for (const [i, [sentN]] of per) {
        const peer = i ^ 1;
        const got = per.get(peer)?.[1] ?? 0;
        if (sentN > got) {
          const key = `보낸 쪽 ${workerOf.get(idOf(i))} → 받는 쪽 ${workerOf.get(idOf(peer))}`;
          table[key] = (table[key] ?? 0) + sentN - got;
        }
      }
      console.log(Object.entries(table).sort().map(([k, v]) => `  ${k}: ${v}건`).join('\n'));
    }
    const pass = lost <= 0 && sum('connected') === total && stillOnline >= total && percentile(ack, 99) < 500 && percentile(deliver, 99) < 1000 && maxLag < 300 && !Object.keys(errors).length;
    console.log(`\n${pass ? '통과' : '기준 미달'}: 기준은 전원 접속 유지, 보낸 대화 모두 도착, 확인 99% 0.5초 미만, 전달 99% 1초 미만, 서버 지연 0.3초 미만, 오류 없음`);
    process.exitCode = pass ? 0 : 1;
  } finally {
    stopAll();
    await sleep(1500);
    await db.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

if (process.env.LOAD_CLIENT) void runClient();
else void runMain().catch((e) => {
  console.error(e);
  process.exit(1);
});
