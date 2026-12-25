// 백업. 서버가 돌아가는 중에도 안전하게 계정·친구·신고 같은 오래 남는 자료를 복사하고, 프로필 사진을 함께 챙긴다.
//   data/backups/2026-12-25T04-00/  app.db(또는 db.jsonl.gz)   (날짜별, BACKUP_KEEP 개만 남김)
//   data/backups/uploads/           프로필 사진 (늘 최신 상태로 맞춤)
//
// 대화는 넣지 않는다 — 24시간 뒤 지운다고 약속한 것이 백업에 며칠씩 남으면 안 된다.
// 열쇠(secret.key)도 넣지 않는다 — 잠긴 자료와 열쇠가 한 폴더에 있으면 잠근 뜻이 없다. 열쇠는 처음 한 번 따로 안전한 곳에 적어 둔다.
//
// BACKUP_S3_* 와 BACKUP_PASSPHRASE 를 주면 이것을 암호로 잠근 파일 하나로 묶어 서버 밖 저장소에도 올린다. 이때는 묶음 전체가
// 암호로 잠기므로 열쇠도 함께 담아, 이 서버를 통째로 잃어도 그 파일과 암호만으로 되살릴 수 있다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import { pipeline } from 'node:stream/promises';
import { BACKUP_DIR, BACKUP_KEEP, BACKUP_PASSPHRASE, BACKUP_REMOTE_KEEP, BACKUP_S3, KEY_DIR, NODE_NAME, UPLOAD_DIR, UPLOAD_S3, VAPID_PRIVATE_KEY, VAPID_PUBLIC_KEY } from './config';
import { db } from './db';
import { exportTo } from './dump';
import { secretForBackup } from './keys';
import { openS3 } from './s3';
import type { SqliteDriver } from './sql/sqlite';

export interface BackupResult {
  dir: string;
  /** 서버 밖에 올린 파일 이름. 올리지 않았으면 null */
  remote: string | null;
}

export async function runBackup(): Promise<BackupResult> {
  const stamp = new Date().toISOString().slice(0, 16).replace(':', '-');
  const dir = path.join(BACKUP_DIR, stamp);
  await fs.promises.mkdir(dir, { recursive: true });
  if (db.dialect === 'sqlite') {
    const part = path.join(dir, 'app.db.part');
    await (db as SqliteDriver).raw.backup(part);
    dropChats(part);
    await fs.promises.rename(part, path.join(dir, 'app.db'));
  } else await exportTo(db, path.join(dir, 'db.jsonl.gz'), { chats: false });

  // 프로필 사진: 새로 생긴 것만 복사하고, 없어진 것은 지운다 (사진을 이미 밖의 저장소에 두고 있으면 그쪽에 맡긴다)
  const mirror = path.join(BACKUP_DIR, 'uploads');
  await fs.promises.mkdir(mirror, { recursive: true });
  if (!UPLOAD_S3) {
    const names = async (d: string) =>
      new Set((await fs.promises.readdir(d, { withFileTypes: true }).catch(() => [])).filter((f) => f.isFile()).map((f) => f.name));
    const src = await names(UPLOAD_DIR);
    const dst = await names(mirror);
    // 복사하는 사이에 본인이 사진을 바꿔 사라졌다면 그냥 넘어간다
    for (const name of src) if (!dst.has(name)) await fs.promises.copyFile(path.join(UPLOAD_DIR, name), path.join(mirror, name)).catch(() => undefined);
    for (const name of dst) if (!src.has(name)) await fs.promises.rm(path.join(mirror, name), { force: true });
  }

  // 오래된 날짜 폴더를 지운다
  const dated = (await fs.promises.readdir(BACKUP_DIR, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(d.name))
    .map((d) => d.name)
    .sort();
  for (const name of dated.slice(0, Math.max(0, dated.length - BACKUP_KEEP))) {
    await fs.promises.rm(path.join(BACKUP_DIR, name), { recursive: true, force: true });
  }
  return { dir, remote: await sendOut(stamp) };
}

/** 복사본에서 대화와 잠깐 쓰는 것(인증번호, 접속 상태)을 지우고, 지운 자리에도 남지 않게 새로 쓴다 */
function dropChats(file: string): void {
  const copy = new Database(file);
  copy.pragma('journal_mode = DELETE');
  copy.pragma('foreign_keys = ON');
  copy.exec('DELETE FROM rooms; DELETE FROM online; DELETE FROM calls; DELETE FROM auth_codes; DELETE FROM auth_sends; DELETE FROM auth_tickets; VACUUM;');
  copy.close();
}

// ───────── 서버 밖으로

const MAGIC = Buffer.from('GYEOTBK1');
const keyFrom = (passphrase: string, salt: Buffer) => crypto.scryptSync(passphrase, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

const REMOTE_PREFIX = `gyeot-backup/${NODE_NAME}/`;

async function sendOut(stamp: string): Promise<string | null> {
  if (!BACKUP_S3) return null;
  if (!BACKUP_PASSPHRASE) throw new Error('BACKUP_PASSPHRASE 가 비어 있어 백업을 서버 밖으로 보내지 않았습니다 (이 서버에는 저장됨)');
  if (BACKUP_PASSPHRASE.length < 16) throw new Error('BACKUP_PASSPHRASE 가 너무 짧아 백업을 서버 밖으로 보내지 않았습니다. 16자 이상으로 정해 주세요');
  const file = path.join(BACKUP_DIR, `.sending-${process.pid}`);
  const keys = path.join(BACKUP_DIR, 'keys');
  try {
    await fs.promises.mkdir(keys, { recursive: true });
    // 열쇠를 환경 변수로 준 서버에는 파일이 없다. 실제로 쓰고 있는 값을 적는다 — 빠지면 백업을 풀어도 아무도 로그인할 수 없다
    await fs.promises.writeFile(path.join(keys, 'secret.key'), secretForBackup(), { mode: 0o600 });
    if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
      await fs.promises.writeFile(path.join(keys, 'vapid.json'), JSON.stringify({ publicKey: VAPID_PUBLIC_KEY, privateKey: VAPID_PRIVATE_KEY }), { mode: 0o600 });
    } else await fs.promises.copyFile(path.join(KEY_DIR, 'vapid.json'), path.join(keys, 'vapid.json')).catch(() => undefined); // 서버를 한 번도 켜지 않았으면 아직 없다
    await seal(BACKUP_DIR, [stamp, 'uploads', 'keys'], file, BACKUP_PASSPHRASE);
    const s3 = openS3(BACKUP_S3);
    const key = `${REMOTE_PREFIX}${stamp}.tar.gz.enc`;
    await s3.put(key, await fs.openAsBlob(file));
    // 저장소가 받았다고 한 것으로 끝내지 않고 목록에 실제로 있는지 본 뒤에 오래된 것을 지운다
    const all = await s3.list(REMOTE_PREFIX);
    if (!all.includes(key)) throw new Error('올린 백업이 저장소 목록에 보이지 않습니다');
    for (const old of all.slice(0, Math.max(0, all.length - BACKUP_REMOTE_KEEP))) await s3.remove(old);
    return key;
  } finally {
    await fs.promises.rm(file, { force: true });
    await fs.promises.rm(keys, { recursive: true, force: true });
  }
}

function tar(args: string[], stdin: 'pipe' | 'ignore', stdout: 'pipe' | 'ignore') {
  const child = spawn('tar', args, { stdio: [stdin, stdout, 'pipe'] });
  let err = '';
  child.stderr!.on('data', (b) => (err += b));
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar 가 실패했습니다 (${code}) ${err.slice(0, 200)}`))));
  });
  return { child, done };
}

/** 폴더들을 하나로 묶어 암호로 잠근다 (AES-256-GCM): 표식 8 + 소금 16 + 번호 12 + 내용 + 확인값 16 바이트 */
export async function seal(base: string, names: string[], outFile: string, passphrase: string): Promise<void> {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFrom(passphrase, salt), iv);
  const out = fs.createWriteStream(outFile, { mode: 0o600 });
  out.write(Buffer.concat([MAGIC, salt, iv]));
  const { child, done } = tar(['-czf', '-', '-C', base, ...names], 'ignore', 'pipe');
  await Promise.all([pipeline(child.stdout!, cipher, out, { end: false }), done]);
  await new Promise<void>((resolve, reject) => out.end(cipher.getAuthTag(), (e?: Error | null) => (e ? reject(e) : resolve())));
}

/** 잠근 백업을 풀어 폴더에 펼친다. 암호가 틀리거나 내용이 바뀌었으면 아무것도 남기지 않고 실패한다 */
export async function unseal(file: string, toDir: string, passphrase: string): Promise<void> {
  const size = (await fs.promises.stat(file)).size;
  const HEAD = 36;
  const fd = await fs.promises.open(file);
  const head = Buffer.alloc(HEAD);
  const tag = Buffer.alloc(16);
  await fd.read(head, 0, HEAD, 0);
  await fd.read(tag, 0, 16, size - 16);
  await fd.close();
  if (size < HEAD + 16 || !head.subarray(0, 8).equals(MAGIC)) throw new Error('이 앱의 백업 파일이 아닙니다');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFrom(passphrase, head.subarray(8, 24)), head.subarray(24, 36));
  decipher.setAuthTag(tag);
  await fs.promises.mkdir(toDir, { recursive: true });
  // 끝까지 풀어 확인값이 맞는 것을 본 다음에야 펼친다
  const plain = path.join(toDir, `.opening-${process.pid}`);
  try {
    await pipeline(fs.createReadStream(file, { start: HEAD, end: size - 17 }), decipher, fs.createWriteStream(plain, { mode: 0o600 }));
    await tar(['-xzf', plain, '-C', toDir], 'ignore', 'ignore').done;
  } catch (e) {
    if (/authenticate|bad decrypt/i.test(String(e))) throw new Error('암호가 맞지 않거나 파일이 손상되었습니다');
    throw e;
  } finally {
    await fs.promises.rm(plain, { force: true });
  }
}

export const remoteBackups = async () => (BACKUP_S3 ? openS3(BACKUP_S3).list(REMOTE_PREFIX) : []);
export const fetchRemote = async (key: string) => (BACKUP_S3 ? openS3(BACKUP_S3).get(key) : null);
