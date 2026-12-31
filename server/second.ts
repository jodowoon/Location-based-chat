// 2단계 인증의 더 강한 방법 둘: 인증 앱(TOTP, RFC 6238)과 패스키(WebAuthn).
// 바깥 라이브러리 없이 Node 의 crypto 만으로 확인한다.
import crypto from 'node:crypto';

// ───────── 인증 앱

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32(buf: Buffer): string {
  let bits = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i < bits.length; i += 5) out += B32[Number.parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}

export function fromBase32(text: string): Buffer {
  let bits = '';
  for (const ch of text.toUpperCase().replace(/[^A-Z2-7]/g, '')) bits += B32.indexOf(ch).toString(2).padStart(5, '0');
  const bytes = bits.match(/.{8}/g) ?? [];
  return Buffer.from(bytes.map((b) => Number.parseInt(b, 2)));
}

export const newTotpSecret = () => base32(crypto.randomBytes(20));

const STEP_SEC = 30;
export const totpStep = (at = Date.now()) => Math.floor(at / 1000 / STEP_SEC);

export function totpAt(secret: string, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', fromBase32(secret)).update(msg).digest();
  const at = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/**
 * 맞으면 그 코드의 시간 칸 번호를, 아니면 null 을 돌려준다. 시계가 조금 어긋난 휴대폰을 위해 앞뒤 한 칸까지 받는다.
 * after: 이미 쓴 칸. 같은 코드를 엿본 사람이 30초 안에 다시 쓰지 못하게 그보다 뒤의 칸만 받는다.
 */
export function checkTotp(secret: string, code: unknown, after = 0, now = Date.now()): number | null {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
  const cur = totpStep(now);
  let hit: number | null = null;
  for (const step of [cur - 1, cur, cur + 1]) {
    // 맞는 것을 찾아도 끝까지 견주어, 걸린 시간으로 어느 칸인지 새지 않게 한다
    if (crypto.timingSafeEqual(Buffer.from(totpAt(secret, step)), Buffer.from(code)) && step > after) hit = step;
  }
  return hit;
}

export const totpUri = (secret: string, account: string) =>
  `otpauth://totp/${encodeURIComponent(`곁:${account}`)}?secret=${secret}&issuer=${encodeURIComponent('곁')}&algorithm=SHA1&digits=6&period=30`;

// ───────── 패스키

export class PasskeyError extends Error {}

const b64 = (v: unknown, max = 4096): Buffer => {
  if (typeof v !== 'string' || !v || v.length > max || !/^[\w-]+$/.test(v)) throw new PasskeyError('패스키가 보낸 값을 읽을 수 없어요');
  return Buffer.from(v, 'base64url');
};
const sha256 = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest();

/** 패스키는 https 주소(또는 이 컴퓨터의 localhost)에서만 쓸 수 있다. 숫자로 된 주소(IP)로는 만들 수 없다 */
export function rpOf(origin: unknown): { origin: string; rpId: string } {
  let u: URL;
  try {
    u = new URL(String(origin));
  } catch {
    throw new PasskeyError('이 주소에서는 패스키를 쓸 수 없어요');
  }
  const local = u.hostname === 'localhost';
  if ((u.protocol !== 'https:' && !local) || /^[\d.]+$|^\[/.test(u.hostname)) throw new PasskeyError('패스키는 https 로 연 이름 주소에서만 쓸 수 있어요 (숫자 주소에서는 안 돼요)');
  return { origin: u.origin, rpId: u.hostname };
}

interface Parsed {
  flags: number;
  counter: number;
  /** 등록할 때만: 인증기가 만든 열쇠의 이름표 */
  credId?: string;
}

function readClient(json: Buffer, type: string, challenge: string, origin: string) {
  let c: any;
  try {
    c = JSON.parse(json.toString('utf8'));
  } catch {
    throw new PasskeyError('패스키가 보낸 값을 읽을 수 없어요');
  }
  if (c?.type !== type || c.challenge !== challenge || c.origin !== origin || c.crossOrigin === true) throw new PasskeyError('이 화면에서 한 요청이 아니에요. 다시 해 주세요');
}

function readAuthData(data: Buffer, rpId: string, withKey: boolean): Parsed {
  if (data.length < 37 || !crypto.timingSafeEqual(data.subarray(0, 32), sha256(rpId))) throw new PasskeyError('다른 주소에서 만든 패스키예요');
  const flags = data[32];
  // 사람이 있었고(UP), 지문·얼굴·기기 암호로 본인임을 확인했어야(UV) 한다
  if (!(flags & 0x01) || !(flags & 0x04)) throw new PasskeyError('기기에서 본인 확인(지문·얼굴·기기 암호)을 마쳐야 해요');
  const out: Parsed = { flags, counter: data.readUInt32BE(33) };
  if (withKey) {
    if (!(flags & 0x40) || data.length < 55) throw new PasskeyError('패스키가 보낸 값을 읽을 수 없어요');
    const len = data.readUInt16BE(53);
    if (len < 1 || len > 1023 || data.length < 55 + len) throw new PasskeyError('패스키가 보낸 값을 읽을 수 없어요');
    out.credId = data.subarray(55, 55 + len).toString('base64url');
  }
  return out;
}

const ALGS: Record<number, string> = { [-7]: 'ec', [-257]: 'rsa' };

function loadKey(spki: Buffer, alg: number): crypto.KeyObject {
  let key: crypto.KeyObject;
  try {
    key = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  } catch {
    throw new PasskeyError('패스키의 열쇠를 읽을 수 없어요');
  }
  const d = key.asymmetricKeyDetails;
  const ok = alg === -7 ? key.asymmetricKeyType === 'ec' && d?.namedCurve === 'prime256v1' : alg === -257 ? key.asymmetricKeyType === 'rsa' && (d?.modulusLength ?? 0) >= 2048 : false;
  if (!ok || !ALGS[alg]) throw new PasskeyError('쓸 수 없는 종류의 패스키예요');
  return key;
}

export interface NewPasskey {
  id: string;
  alg: number;
  publicKey: string;
  counter: number;
}

/** 새로 만든 패스키를 확인한다. d: 브라우저가 준 것 { id, clientData, authData, publicKey, alg } (모두 base64url) */
export function verifyRegistration(d: any, challenge: string, rp: { origin: string; rpId: string }): NewPasskey {
  readClient(b64(d?.clientData), 'webauthn.create', challenge, rp.origin);
  const parsed = readAuthData(b64(d?.authData), rp.rpId, true);
  if (typeof d?.id !== 'string' || d.id !== parsed.credId) throw new PasskeyError('패스키가 보낸 값이 서로 맞지 않아요');
  const alg = Number(d.alg);
  const spki = b64(d.publicKey);
  loadKey(spki, alg);
  return { id: parsed.credId!, alg, publicKey: spki.toString('base64url'), counter: parsed.counter };
}

/** 패스키로 한 서명을 확인한다. 맞으면 새 사용 횟수를 돌려준다 */
export function verifyAssertion(
  d: any,
  stored: { alg: number; publicKey: string; counter: number; rpId: string },
  challenge: string,
  rp: { origin: string; rpId: string },
): number {
  if (stored.rpId !== rp.rpId) throw new PasskeyError('다른 주소에서 만든 패스키예요');
  const client = b64(d?.clientData);
  const authData = b64(d?.authData);
  readClient(client, 'webauthn.get', challenge, rp.origin);
  const parsed = readAuthData(authData, rp.rpId, false);
  const key = loadKey(Buffer.from(stored.publicKey, 'base64url'), stored.alg);
  const signed = Buffer.concat([authData, sha256(client)]);
  let ok = false;
  try {
    ok = crypto.verify('sha256', signed, key, b64(d?.signature));
  } catch {
    ok = false;
  }
  if (!ok) throw new PasskeyError('패스키 서명이 맞지 않아요');
  // 횟수를 세는 인증기라면 늘 늘어야 한다. 줄었다면 열쇠가 복제됐을 수 있다
  if ((parsed.counter || stored.counter) && parsed.counter <= stored.counter) throw new PasskeyError('이 패스키는 쓸 수 없어요. 지우고 다시 만들어 주세요');
  return parsed.counter;
}

export const newChallenge = () => crypto.randomBytes(32).toString('base64url');
