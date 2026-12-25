// 올린 파일(프로필 사진, 대화 사진, 음성 메시지, 신고에 붙은 사진)을 두는 곳.
// 기본은 DATA_DIR/uploads 폴더. 서버가 여러 대면 모두가 함께 보는 S3 방식 저장소(UPLOAD_S3_*)를 쓴다.
// 밖에서 보는 주소는 어느 쪽이든 /uploads/… 로 같고, 볼 수 있는 사람인지는 http.ts 가 가린다.
import fs from 'node:fs';
import path from 'node:path';
import { UPLOAD_DIR, UPLOAD_S3 } from './config';
import { openS3 } from './s3';

const TYPES: Record<string, string> = {
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', webm: 'audio/webm', m4a: 'audio/mp4', ogg: 'audio/ogg',
};
export const typeOf = (key: string) => TYPES[key.split('.').pop() ?? ''] ?? 'application/octet-stream';

const s3 = UPLOAD_S3 ? openS3(UPLOAD_S3) : null;

/** /uploads/… 주소를 저장 이름으로. 이상한 주소면 null */
export function keyOf(url: string | null | undefined): string | null {
  if (!url?.startsWith('/uploads/')) return null;
  const key = url.slice('/uploads/'.length);
  return /^(?:[A-Za-z0-9_-]+\/){0,2}[A-Za-z0-9_-]+\.[a-z0-9]{2,4}$/.test(key) ? key : null;
}

export async function save(key: string, buf: Buffer): Promise<string> {
  if (s3) await s3.put(key, buf, typeOf(key));
  else {
    const file = path.join(UPLOAD_DIR, key);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, buf);
  }
  return `/uploads/${key}`;
}

export async function read(key: string): Promise<Buffer | null> {
  if (s3) return s3.get(key);
  return fs.promises.readFile(path.join(UPLOAD_DIR, key)).catch(() => null);
}

/** 지우지 못해도 하던 일을 멈추지 않는다 */
export function remove(url: string | null | undefined): void {
  const key = keyOf(url);
  if (!key) return;
  if (s3) s3.remove(key).catch((e) => console.error('[storage]', e));
  else fs.rm(path.join(UPLOAD_DIR, key), { force: true }, () => undefined);
}

export const removeAll = (urls: string[]) => urls.forEach(remove);

/** 다른 이름으로 하나 더 저장한다. 원본이 없으면 null */
export async function copy(url: string, toKey: string): Promise<string | null> {
  const key = keyOf(url);
  const buf = key ? await read(key).catch(() => null) : null;
  return buf ? save(toKey, buf) : null;
}
