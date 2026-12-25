// 올린 파일(프로필 사진, 대화 사진, 음성 메시지, 신고에 붙은 사진)을 두는 곳.
// 기본은 DATA_DIR/uploads 폴더. 서버가 여러 대면 모두가 함께 보는 S3 방식 저장소(UPLOAD_S3_*)를 쓴다.
// 밖에서 보는 주소는 어느 쪽이든 /uploads/… 로 같고, 볼 수 있는 사람인지는 http.ts 가 가린다.
// 누구나 볼 수 있는 프로필 사진을 뺀 나머지(chat/, reports/)는 잠가서 적는다 — 폴더나 저장소가 통째로 새어 나가도 열어 볼 수 없다.
import fs from 'node:fs';
import path from 'node:path';
import { UPLOAD_DIR, UPLOAD_S3 } from './config';
import * as keys from './keys';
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

const isPrivate = (key: string) => key.includes('/');

export async function save(key: string, plain: Buffer): Promise<string> {
  const buf = isPrivate(key) ? keys.sealFile(plain, key) : plain;
  if (s3) await s3.put(key, buf, isPrivate(key) ? 'application/octet-stream' : typeOf(key));
  else {
    const file = path.join(UPLOAD_DIR, key);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, buf);
  }
  return `/uploads/${key}`;
}

export async function read(key: string): Promise<Buffer | null> {
  const buf = s3 ? await s3.get(key) : await fs.promises.readFile(path.join(UPLOAD_DIR, key)).catch(() => null);
  // 잠그기 시작하기 전에 올라온 파일은 그대로 준다
  return buf && isPrivate(key) && keys.isSealedFile(buf) ? keys.openFile(buf, key) : buf;
}

/** 잠그지 않고 저장하던 때의 대화·신고 파일을 잠근다. 서버를 켤 때 주 프로세스가 한 번 부른다 */
export async function lockOldFiles(): Promise<number> {
  if (s3) return 0;
  let n = 0;
  for (const top of ['chat', 'reports']) {
    const files = await fs.promises.readdir(path.join(UPLOAD_DIR, top), { recursive: true, withFileTypes: true }).catch(() => []);
    for (const f of files) {
      if (!f.isFile()) continue;
      const file = path.join(f.parentPath, f.name);
      const buf = await fs.promises.readFile(file);
      if (keys.isSealedFile(buf)) continue;
      const key = path.relative(UPLOAD_DIR, file).split(path.sep).join('/');
      await fs.promises.writeFile(`${file}.new`, keys.sealFile(buf, key));
      await fs.promises.rename(`${file}.new`, file);
      n++;
    }
  }
  return n;
}

/** 지우지 못해도 하던 일을 멈추지 않는다 */
export function remove(url: string | null | undefined): void {
  const key = keyOf(url);
  if (!key) return;
  if (s3) s3.remove(key).catch((e) => console.error('[storage]', e));
  else fs.rm(path.join(UPLOAD_DIR, key), { force: true }, () => undefined);
}

/** 이 서버 폴더에 있는 대화 사진·음성의 주소 (밖의 저장소를 쓰면 빈 목록 — 그쪽은 저장소의 수명 규칙에 맡긴다) */
export const listChatFiles = async (): Promise<string[]> =>
  s3 ? [] : (await fs.promises.readdir(path.join(UPLOAD_DIR, 'chat'), { withFileTypes: true }).catch(() => [])).filter((f) => f.isFile()).map((f) => `/uploads/chat/${f.name}`);

export const removeAll = (urls: string[]) => urls.forEach(remove);

/** 다른 이름으로 하나 더 저장한다. 원본이 없으면 null */
export async function copy(url: string, toKey: string): Promise<string | null> {
  const key = keyOf(url);
  const buf = key ? await read(key).catch(() => null) : null;
  return buf ? save(toKey, buf) : null;
}
