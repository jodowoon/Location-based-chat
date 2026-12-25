// 백업. 서버가 돌아가는 중에도 안전하게 DB 를 통째로 복사하고, 잃으면 안 되는 열쇠와 프로필 사진을 함께 챙긴다.
//   data/backups/2026-12-25T04-00/  app.db, secret.key, vapid.json   (날짜별, BACKUP_KEEP 개만 남김)
//   data/backups/uploads/           프로필 사진 (늘 최신 상태로 맞춤)
// 대화 사진은 24시간 뒤 지워지는 것이라 백업하지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { BACKUP_DIR, BACKUP_KEEP, DATA_DIR, UPLOAD_DIR } from './config';
import { db } from './db';

export async function runBackup(): Promise<string> {
  const stamp = new Date().toISOString().slice(0, 16).replace(':', '-');
  const dir = path.join(BACKUP_DIR, stamp);
  await fs.promises.mkdir(dir, { recursive: true });
  await db.backup(path.join(dir, 'app.db'));
  for (const name of ['secret.key', 'vapid.json']) {
    await fs.promises.copyFile(path.join(DATA_DIR, name), path.join(dir, name)).catch(() => undefined);
  }

  // 프로필 사진: 새로 생긴 것만 복사하고, 없어진 것은 지운다
  const mirror = path.join(BACKUP_DIR, 'uploads');
  await fs.promises.mkdir(mirror, { recursive: true });
  const isFile = (d: fs.Dirent) => d.isFile();
  const src = new Set((await fs.promises.readdir(UPLOAD_DIR, { withFileTypes: true })).filter(isFile).map((d) => d.name));
  const dst = new Set((await fs.promises.readdir(mirror, { withFileTypes: true })).filter(isFile).map((d) => d.name));
  for (const name of src) if (!dst.has(name)) await fs.promises.copyFile(path.join(UPLOAD_DIR, name), path.join(mirror, name));
  for (const name of dst) if (!src.has(name)) await fs.promises.rm(path.join(mirror, name), { force: true });

  // 오래된 날짜 폴더를 지운다
  const dated = (await fs.promises.readdir(BACKUP_DIR, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(d.name))
    .map((d) => d.name)
    .sort();
  for (const name of dated.slice(0, Math.max(0, dated.length - BACKUP_KEEP))) {
    await fs.promises.rm(path.join(BACKUP_DIR, name), { recursive: true, force: true });
  }
  return dir;
}
