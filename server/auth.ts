// 휴대폰 번호 인증. 번호 자체는 저장하지 않는다 — 서버 비밀 열쇠로 섞은 값(같은 번호인지 알아볼 수만 있는 값)과
// 화면에 보여 줄 끝 4자리만 남긴다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ADMIN_PHONES, DATA_DIR, OTP_MAX_TRIES, OTP_RESEND_MS, OTP_TTL_MS, SIGNUP_TICKET_MS } from './config';
import { adminPhoneHashes, authStore } from './db';
import { sms, smsIsDev } from './sms';

/** 사용자에게 그대로 보여 줘도 되는 오류 */
export class AuthError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

fs.mkdirSync(DATA_DIR, { recursive: true });
const secretFile = path.join(DATA_DIR, 'secret.key');
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const secret = fs.readFileSync(secretFile, 'utf8').trim();

const hmac = (label: string, value: string) => crypto.createHmac('sha256', secret).update(`${label}:${value}`).digest('hex');

/** 국내 휴대폰 번호를 숫자만 남긴 꼴(01012345678)로. 휴대폰 번호가 아니면 null */
export function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let d = raw.replace(/\D/g, '');
  if (d.startsWith('82')) d = `0${d.slice(2)}`;
  return /^01[016789]\d{7,8}$/.test(d) ? d : null;
}

export const hashPhone = (phone: string) => hmac('phone', phone);

for (const raw of ADMIN_PHONES) {
  const phone = normalizePhone(raw);
  if (phone) adminPhoneHashes.add(hashPhone(phone));
  else console.error(`ADMIN_PHONES 의 "${raw}" 는 휴대폰 번호가 아닙니다.`);
}

// 인증번호·횟수 제한·가입 표는 DB 에 둔다 — 요청을 어느 작업 프로세스가 받아도 같은 답을 하도록.
const tooMany = authStore.tooMany;

export async function requestCode(rawPhone: unknown, ip: string) {
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new AuthError('휴대폰 번호를 확인해 주세요');
  if (!sms) throw new AuthError('문자 발송이 아직 설정되지 않았어요', 503);

  const key = hashPhone(phone);
  const now = Date.now();
  const prev = authStore.getCode(key);
  if (prev && now - prev.sent_at < OTP_RESEND_MS) {
    throw new AuthError(`${Math.ceil((OTP_RESEND_MS - (now - prev.sent_at)) / 1000)}초 뒤에 다시 받을 수 있어요`, 429);
  }
  // 문자는 돈이 들고 남의 번호로 보낼 수도 있어 횟수를 묶는다 (시험 모드는 실제로 보내지 않으므로 번호별 제한만)
  if (tooMany(`p:${key}`, 5, 10 * 60_000)) throw new AuthError('인증번호를 너무 많이 요청했어요. 10분 뒤에 다시 시도해 주세요', 429);
  if (!smsIsDev && tooMany(`i:${ip}`, 20, 10 * 60_000)) throw new AuthError('잠시 뒤에 다시 시도해 주세요', 429);

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  authStore.putCode(key, hmac('code', `${key}:${code}`), now + OTP_TTL_MS);
  try {
    await sms.send(phone, `[곁] 인증번호 ${code} 를 입력해 주세요.`);
  } catch (e) {
    authStore.deleteCode(key);
    console.error('[sms]', e);
    throw new AuthError('인증번호를 보내지 못했어요. 잠시 뒤에 다시 시도해 주세요', 502);
  }
  return {
    expiresInSec: OTP_TTL_MS / 1000,
    resendInSec: OTP_RESEND_MS / 1000,
    ...(smsIsDev ? { devCode: code } : {}),
  };
}

export interface VerifiedPhone {
  phoneHash: string;
  phoneTail: string;
}

export function verifyCode(rawPhone: unknown, rawCode: unknown): VerifiedPhone {
  const phone = normalizePhone(rawPhone);
  const code = typeof rawCode === 'string' ? rawCode.replace(/\D/g, '') : '';
  if (!phone || code.length !== 6) throw new AuthError('인증번호 6자리를 입력해 주세요');

  const key = hashPhone(phone);
  const p = authStore.getCode(key);
  if (!p || p.expires_at < Date.now()) {
    authStore.deleteCode(key);
    throw new AuthError('인증번호가 만료됐어요. 다시 받아 주세요');
  }
  if (p.tries >= OTP_MAX_TRIES) {
    authStore.deleteCode(key);
    throw new AuthError('여러 번 틀려서 인증번호를 쓸 수 없게 됐어요. 다시 받아 주세요', 429);
  }
  authStore.addTry(key);
  const given = Buffer.from(hmac('code', `${key}:${code}`));
  if (!crypto.timingSafeEqual(given, Buffer.from(p.code_hash))) {
    throw new AuthError(`인증번호가 맞지 않아요 (${OTP_MAX_TRIES - p.tries - 1}번 더 시도할 수 있어요)`);
  }
  authStore.deleteCode(key); // 한 번 쓴 인증번호는 다시 쓸 수 없다
  return { phoneHash: key, phoneTail: phone.slice(-4) };
}

// 처음 온 번호는 인증 뒤 약관에 동의하고 닉네임을 정해야 가입이 끝난다. 그 사이를 잇는 일회용 표.
const ticketHash = (ticket: string) => hmac('ticket', ticket);

export function issueTicket(v: VerifiedPhone): string {
  const ticket = crypto.randomBytes(24).toString('base64url');
  authStore.putTicket(ticketHash(ticket), v.phoneHash, v.phoneTail, Date.now() + SIGNUP_TICKET_MS);
  return ticket;
}

/** 표가 아직 쓸 수 있는지만 본다 (쓰지는 않는다) */
export function peekTicket(ticket: unknown): VerifiedPhone {
  const t = typeof ticket === 'string' ? authStore.getTicket(ticketHash(ticket)) : undefined;
  if (!t || t.expires_at < Date.now()) throw new AuthError('인증한 지 오래됐어요. 처음부터 다시 해 주세요');
  return { phoneHash: t.phone_hash, phoneTail: t.phone_tail };
}

export function redeemTicket(ticket: unknown): VerifiedPhone {
  const v = peekTicket(ticket);
  authStore.deleteTicket(ticketHash(ticket as string));
  return v;
}

/** 만 14세 미만으로 확인된 번호는 하루 동안 다시 가입을 시도할 수 없다 (생년월일만 바꿔 다시 넣는 것을 막는다) */
const UNDERAGE_LOCK_MS = 24 * 60 * 60_000;
export const markUnderage = (phoneHash: string) => authStore.mark(`age:${phoneHash}`);
export const isUnderageLocked = (phoneHash: string) => authStore.recent(`age:${phoneHash}`, UNDERAGE_LOCK_MS) > 0;

export const sweep = () => authStore.sweep();
