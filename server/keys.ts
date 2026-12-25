// 서버 비밀 열쇠와, 그것으로 하는 일: 섞기(번호·인증번호), 잠그기(대화·생년월일·신고·사진 파일).
//
// 대화와 개인정보는 DB 와 파일에 잠근 채로 적는다(AES-256-GCM). DB 파일이나 백업이 새어 나가도 이 열쇠가 없으면 읽을 수 없다.
// 잠글 때 "어디에 쓰인 것인지"(aad)를 함께 묶어, 잠긴 내용을 다른 대화방이나 다른 사람 자리로 옮겨 붙이면 풀리지 않는다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, KEY_DIR, SECRET_KEY } from './config';

/** 열쇠 파일의 자리. KEY_DIR 를 나중에 따로 정했다면 자료 폴더에 있던 열쇠를 그리로 옮긴다 (새로 만들면 지금까지의 자료를 풀 수 없다) */
export function keyFile(name: string): string {
  fs.mkdirSync(KEY_DIR, { recursive: true });
  const file = path.join(KEY_DIR, name);
  const old = path.join(DATA_DIR, name);
  if (old !== file && !fs.existsSync(file) && fs.existsSync(old)) {
    fs.copyFileSync(old, file, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(file, 0o600);
    fs.rmSync(old);
  }
  return file;
}

function loadSecret(): string {
  if (SECRET_KEY) {
    if (SECRET_KEY.length < 32) throw new Error('SECRET_KEY 가 너무 짧습니다. 32자 이상이어야 합니다 (예: openssl rand -hex 32)');
    return SECRET_KEY;
  }
  const file = keyFile('secret.key');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  return fs.readFileSync(file, 'utf8').trim();
}
const secret = loadSecret();
/** 서버 밖으로 나가는, 암호로 잠근 백업에만 함께 담는다 */
export const secretForBackup = () => secret;

/** 같은 값인지 알아볼 수만 있는 값. label 이 다르면 같은 값도 다르게 나온다 */
export const hmac = (label: string, value: string) => crypto.createHmac('sha256', secret).update(`${label}:${value}`).digest('hex');

export const sameText = (a: string, b: string) => {
  const x = crypto.createHash('sha256').update(a).digest();
  return crypto.timingSafeEqual(x, crypto.createHash('sha256').update(b).digest());
};

const derive = (purpose: string) => Buffer.from(crypto.hkdfSync('sha256', secret, 'gyeot', purpose, 32));
const textKey = derive('text-v1');
const fileKey = derive('file-v1');

function lock(key: Buffer, plain: Buffer, aad: string): Buffer {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

function unlock(key: Buffer, sealed: Buffer, aad: string): Buffer {
  const d = crypto.createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12), { authTagLength: 16 });
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([d.update(sealed.subarray(28)), d.final()]);
}

// ───────── 글

const MARK = 'v1.';

export const seal = (plain: string, aad: string) => MARK + lock(textKey, Buffer.from(plain), aad).toString('base64url');

let complained = false;
/** 잠근 글을 푼다. 열쇠가 다르거나 내용이 바뀌었으면 null */
export function open(sealed: string, aad: string): string | null {
  try {
    if (!sealed.startsWith(MARK)) throw new Error('잠겨 있지 않은 자료');
    return unlock(textKey, Buffer.from(sealed.slice(MARK.length), 'base64url'), aad).toString();
  } catch (e) {
    if (!complained) console.error(`잠근 자료를 풀지 못했습니다. secret.key(또는 SECRET_KEY)가 이 자료를 만들 때와 같은지 확인하세요. (${(e as Error).message})`);
    complained = true;
    return null;
  }
}

// ───────── 파일

const FILE_MARK = Buffer.from('GYEOTF1\0');
export const isSealedFile = (buf: Buffer) => buf.subarray(0, FILE_MARK.length).equals(FILE_MARK);
export const sealFile = (plain: Buffer, name: string) => Buffer.concat([FILE_MARK, lock(fileKey, plain, name)]);
/** 풀 수 없으면 null */
export function openFile(sealed: Buffer, name: string): Buffer | null {
  try {
    return unlock(fileKey, sealed.subarray(FILE_MARK.length), name);
  } catch {
    return null;
  }
}

// ───────── 2단계 비밀번호
// 여섯 자리 숫자는 해시만으로는 금방 맞춰 볼 수 있다. 서버 열쇠를 섞어, DB 만 가져간 사람은 맞춰 보는 것 자체가 안 되게 한다.

const stretch = (pin: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    crypto.scrypt(hmac('pin', pin), salt, 32, { N: 1 << 14, r: 8, p: 1 }, (e, key) => (e ? reject(e) : resolve(key))),
  );

export async function hashPin(pin: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('base64url')}.${(await stretch(pin, salt)).toString('base64url')}`;
}

export async function pinMatches(pin: string, stored: string): Promise<boolean> {
  const [salt, want] = stored.split('.').map((s) => Buffer.from(s, 'base64url'));
  return crypto.timingSafeEqual(await stretch(pin, salt), want);
}
