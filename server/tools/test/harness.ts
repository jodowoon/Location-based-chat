// 서버 검사의 바탕: 임시 폴더에 서버를 띄우고, 사용자처럼 접속하고, 결과를 센다.
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { io, type Socket } from 'socket.io-client';
import * as webpush from 'web-push';
import type { InitPayload } from '../../../shared/types';
import { ensureCert, serverPair } from '../../cert';
import type { Driver } from '../../sql/driver';

/** pg: PostgreSQL·Redis·S3 를 함께 쓰는 서버 두 대로 검사한다. 아니면 SQLite 를 쓰는 서버 한 대 */
export const PG = process.argv.includes('pg');
export const WORKERS = PG ? 2 : 3;
export const NODES = PG ? 2 : 1;
export const ADMIN_PHONE = '01077770000';
export const METRICS = 'metrics-test-token';
export const PASSPHRASE = 'backup-test-passphrase';
const PG_PORT = 3981;
const PG_PORT2 = 3982;
const REDIS_PORT = 3983;
const S3_PORT = 3984;
export const PG_SPARE = `postgres://postgres:postgres@127.0.0.1:${PG_PORT2}/postgres`;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const failures: string[] = [];
export function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) passed++;
  else failures.push(`${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`);
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}`);
}
export function fail(text: string) {
  failures.push(text);
  console.log(`  ✗ ${text}`);
}
export function finish(): never {
  console.log(`\n통과 ${passed}개, 실패 ${failures.length}개`);
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(failures.length ? 1 : 0);
}

// 검사가 도중에 멈춰도 띄운 것들이 남지 않게 한다
const children = new Set<ChildProcess>();
process.on('exit', () => children.forEach((c) => c.kill()));

function tsx(args: string[], env: NodeJS.ProcessEnv, stdio: any = ['ignore', 'pipe', 'inherit']): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', ...args], { env: { ...process.env, ...env }, stdio });
  children.add(child);
  child.on('exit', () => children.delete(child));
  return child;
}

const untilPrints = (child: ChildProcess, text: string) =>
  new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (b) => String(b).includes(text) && resolve());
    child.on('exit', (code) => reject(new Error(`켜지지 않고 끝났습니다 (${code})`)));
  });

// ───────── 서버

export interface Stage {
  dirs: string[];
  env: NodeJS.ProcessEnv;
  servers: ChildProcess[];
  /** DB 를 직접 들여다본다 */
  peek: Driver;
  stop: () => Promise<void>;
}

/** 끝내고, 정말 끝날 때까지 기다린다 */
const end = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill();
  });

let bases: string[] = [];
let turn = 0;
/** 서버가 두 대면 번갈아 */
export const base = () => bases[turn++ % bases.length];

export async function openStage(port: number, env: NodeJS.ProcessEnv): Promise<Stage> {
  const backing = tsx(['server/tools/test/backing.ts', ...(PG ? [PG_PORT, PG_PORT2, REDIS_PORT] : [0, 0, 0]).map(String), String(S3_PORT)], {});
  await untilPrints(backing, 'ready');

  const s3 = (name: string) => ({
    [`${name}_ENDPOINT`]: `http://127.0.0.1:${S3_PORT}`, [`${name}_BUCKET`]: name.toLowerCase(), [`${name}_ACCESS_KEY`]: 'test', [`${name}_SECRET_KEY`]: 'test',
  });
  const shared: NodeJS.ProcessEnv = {
    HTTPS_PORT: '0',
    PURGE_INTERVAL_MS: '300',
    NODE_ENV: 'test',
    WORKERS: String(WORKERS),
    ADMIN_PHONES: ADMIN_PHONE,
    METRICS_TOKEN: METRICS,
    BACKUP_HOUR: '-1',
    PUSH_HOSTS: '127.0.0.1:3998,127.0.0.1:3989',
    QUIET: '1',
    NODE_TLS_REJECT_UNAUTHORIZED: '0', // 아래의 가짜 푸시 서비스(자체 서명)에 보낼 수 있게 — 시험에서만
    ...s3('BACKUP_S3'),
    BACKUP_PASSPHRASE: PASSPHRASE,
    ...env,
  };
  if (PG) {
    const vapid = webpush.generateVAPIDKeys();
    Object.assign(shared, s3('UPLOAD_S3'), {
      DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`,
      REDIS_URL: `redis://127.0.0.1:${REDIS_PORT}`,
      SECRET_KEY: crypto.randomBytes(32).toString('hex'),
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      NODE_SILENT_MS: '9000',
    });
  }

  const dirs = Array.from({ length: NODES }, () => fs.mkdtempSync(path.join(os.tmpdir(), 'locchat-test-')));
  bases = dirs.map((_d, i) => `http://127.0.0.1:${port + i}`);
  const servers = dirs.map((dir, i) => tsx(['server/index.ts'], { ...shared, PORT: String(port + i), NODE_NAME: `n${i + 1}`, DATA_DIR: dir }));
  await Promise.all(servers.map((s) => untilPrints(s, 'http://')));

  const peek = PG
    ? (await import('../../sql/postgres')).openPostgres(shared.DATABASE_URL!, 2)
    : (await import('../../sql/sqlite')).openSqlite(path.join(dirs[0], 'app.db'));

  current = {
    dirs,
    env: { ...shared, NODE_NAME: 'n1', DATA_DIR: dirs[0] },
    servers,
    peek,
    async stop() {
      await peek.close().catch(() => undefined);
      await Promise.all(servers.map(end));
      await end(backing);
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    },
  };
  return current;
}
let current: Stage;

/** npm run … 으로 부르는 도구를 실제로 돌려 본다 */
export const runTool = (stage: Stage, file: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) =>
  new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = tsx([`server/tools/${file}`, ...args], { ...stage.env, ...env }, ['ignore', 'pipe', 'pipe']);
    let out = '';
    child.stdout!.on('data', (b) => (out += b));
    child.stderr!.on('data', (b) => (out += b));
    child.on('exit', (code) => resolve({ code, out }));
  });

// ───────── 사용자

export async function post(pathname: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base() + pathname, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}

/** 사진·음성을 그 사람의 로그인으로 받아 본다 */
export const file = (url: string, token?: string) => fetch(base() + url, token ? { headers: { Authorization: `Bearer ${token}` } } : {});

export const AGREE = { terms: true, privacy: true, location: true, age14: true };
export const CONSENT = { birthDate: '1995-05-05', agree: AGREE };

let phoneSeq = 0;
export const newPhone = () => `010${10000000 + ++phoneSeq}`;

export interface Account {
  token: string;
  me: { id: string; phoneTail: string };
}

/** 휴대폰 인증을 거쳐 가입(또는 로그인)한다. 시험 모드라 인증번호가 응답에 실려 온다 */
export async function register(nickname: string, phone = newPhone(), birthDate = CONSENT.birthDate, agent = 'node'): Promise<Account> {
  const ua = { 'User-Agent': agent };
  const sent = await post('/api/auth/request', { phone });
  const verified = await post('/api/auth/verify', { phone, code: sent.body.devCode, requestId: sent.body.requestId }, ua);
  if (verified.body.token) return verified.body;
  return (await post('/api/auth/signup', { ticket: verified.body.ticket, nickname, agree: AGREE, birthDate }, ua)).body;
}

export interface Client {
  id: string;
  token: string;
  socket: Socket;
  init: InitPayload;
  events: { name: string; data: any }[];
  ask: (event: string, data?: unknown) => Promise<any>;
  waitFor: (name: string, ms?: number) => Promise<any>;
  seen: (name: string) => any[];
}

export async function connect(token: string, id: string): Promise<Client> {
  const socket = io(base(), { auth: { token }, transports: ['websocket'], forceNew: true });
  const events: Client['events'] = [];
  socket.onAny((name, data) => events.push({ name, data }));
  const init = await new Promise<InitPayload>((resolve, reject) => {
    socket.once('init', resolve);
    socket.once('connect_error', reject);
  });
  const taken = new Map<string, number>();
  const seen = (name: string) => events.filter((e) => e.name === name).map((e) => e.data);
  return {
    id,
    token,
    socket,
    init,
    events,
    seen,
    ask: (event, data = {}) => socket.timeout(5000).emitWithAck(event, data),
    // 아직 꺼내 보지 않은 알림 가운데 가장 오래된 것을 돌려준다 (먼저 도착해 있어도 놓치지 않는다)
    async waitFor(name, ms = 3000) {
      const start = Date.now();
      const at = taken.get(name) ?? 0;
      while (Date.now() - start < ms) {
        const all = seen(name);
        if (all.length > at) {
          taken.set(name, at + 1);
          return all[at];
        }
        await sleep(20);
      }
      return null;
    },
  };
}

export async function join(nickname: string, agent?: string): Promise<Client> {
  const r = await register(nickname, undefined, undefined, agent);
  return connect(r.token, r.me.id);
}

/** 운영자 설정 번호. 서버를 다루는 사람처럼 도구로 알아낸다 */
export const adminCode = async () => /\d{8}/.exec((await runTool(current, 'admin.ts', ['code'])).out)?.[0] ?? '';

export const ADMIN_PIN = '482913';
/** 운영자로 들어온다. 운영자 화면은 2단계 비밀번호를 정해야 열린다 */
export async function joinAdmin(): Promise<Client> {
  const r = await register('운영자', ADMIN_PHONE);
  const c = await connect(r.token, r.me.id);
  await c.ask('pin:set', { pin: ADMIN_PIN, setup: await adminCode() });
  return c;
}

/** 접속이 되는지, 안 되면 왜 안 되는지 */
export const tryConnect = (token: string) =>
  new Promise<any>((resolve) => {
    const s = io(base(), { auth: { token }, transports: ['websocket'], forceNew: true });
    s.once('connect_error', (e) => (s.close(), resolve(e)));
    s.once('connect', () => (s.close(), resolve(null)));
  });

/** 조건에 맞는 알림이 올 때까지 기다린다 */
export async function until(c: Client, name: string, match: (d: any) => boolean, ms = 3000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const hit = c.seen(name).find(match);
    if (hit) return hit;
    await sleep(20);
  }
  return null;
}

/** 서로 한 번씩 말한 방을 만든다 */
export async function talk(x: Client, y: Client): Promise<string> {
  const roomId = (await x.ask('room:open', { peerId: y.id })).room.id;
  await x.ask('msg:send', { roomId, body: '안녕하세요' });
  await y.ask('msg:send', { roomId, body: '네 안녕하세요' });
  return roomId;
}

export async function befriend(x: Client, y: Client): Promise<string> {
  const roomId = await talk(x, y);
  await x.ask('friend:request', { userId: y.id });
  await y.ask('friend:accept', { userId: x.id });
  return roomId;
}

// ───────── 가짜 푸시 서비스

export interface Pushed {
  path: string;
  headers: Record<string, any>;
  /** 구독 열쇠로 풀어 본 내용 */
  body: any;
}

export async function openPushService(port: number) {
  await ensureCert();
  const pushed: Pushed[] = [];
  const keys = new Map<string, { ecdh: crypto.ECDH; auth: Buffer }>();
  const server = https
    .createServer(serverPair()!, (req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (chunk) => parts.push(chunk));
      req.on('end', () => {
        const k = keys.get(req.url ?? '');
        pushed.push({ path: req.url ?? '', headers: req.headers, body: k ? openPush(Buffer.concat(parts), k) : null });
        res.statusCode = req.url?.startsWith('/gone') ? 410 : 201;
        res.end();
      });
    })
    .listen(port);
  return {
    pushed,
    close: () => server.close(),
    subFor(pathname: string) {
      const ecdh = crypto.createECDH('prime256v1');
      ecdh.generateKeys();
      const auth = crypto.randomBytes(16);
      keys.set(pathname, { ecdh, auth });
      return { endpoint: `https://127.0.0.1:${port}${pathname}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
    },
  };
}

/** 푸시 내용을 휴대폰이 하는 방식(RFC 8291)대로 푼다 — 알림에 무엇이 적혀 나갔는지 보려고 */
function openPush(raw: Buffer, k: { ecdh: crypto.ECDH; auth: Buffer }): any {
  const salt = raw.subarray(0, 16);
  const idLen = raw[20];
  const serverKey = raw.subarray(21, 21 + idLen);
  const data = raw.subarray(21 + idLen);
  const hkdf = (secret: Buffer, s: Buffer, info: Buffer, n: number) => Buffer.from(crypto.hkdfSync('sha256', secret, s, info, n));
  const ikm = hkdf(k.ecdh.computeSecret(serverKey), k.auth, Buffer.concat([Buffer.from('WebPush: info\0'), k.ecdh.getPublicKey(), serverKey]), 32);
  const key = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const d = crypto.createDecipheriv('aes-128-gcm', key, nonce);
  d.setAuthTag(data.subarray(-16));
  const plain = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
  return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString());
}

/** 겉모양만 갖춘 사진. 찍은 곳이 적힌 자리(APP1)와 설명 글도 붙어 있다 */
const part = (mark: number, body: Buffer) => Buffer.concat([Buffer.from([0xff, mark, 0, 0].map((v, i) => (i === 2 ? (body.length + 2) >> 8 : i === 3 ? (body.length + 2) & 255 : v))), body]);
export const JPEG = `data:image/jpeg;base64,${Buffer.concat([
  Buffer.from([0xff, 0xd8]),
  part(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
  part(0xe1, Buffer.from('Exif\0\0GPS-37.5665-126.9780')),
  part(0xfe, Buffer.from('comment-secret')),
  part(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
  Buffer.from(crypto.randomBytes(900).map((v) => (v === 0xff ? 0 : v))),
  Buffer.from([0xff, 0xd9]),
]).toString('base64')}`;
export const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
export const VOICE = `data:audio/webm;codecs=opus;base64,${Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), crypto.randomBytes(2000)]).toString('base64')}`;
