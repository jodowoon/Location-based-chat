// 휴대폰 번호 인증. 번호 자체는 저장하지 않는다 — 서버 비밀 열쇠로 섞은 값(같은 번호인지 알아볼 수만 있는 값)과
// 화면에 보여 줄 끝 4자리만 남긴다.
import crypto from 'node:crypto';
import { ADMIN_PHONES, OTP_MAX_TRIES, OTP_PER_DAY, OTP_RESEND_MS, OTP_TTL_MS, PIN_RESET_MS, SIGNUP_TICKET_MS } from './config';
import { adminPhoneHashes, authStore, pins, second } from './db';
import { checkTotp } from './second';
import { hashPin, hmac, pinMatches } from './keys';
import { sms, smsIsDev } from './sms';
import { PIN_LENGTH } from '../shared/types';

/** 사용자에게 그대로 보여 줘도 되는 오류 */
export class AuthError extends Error {
  constructor(message: string, public status = 400, public code?: string) {
    super(message);
  }
}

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

const isRequestId = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{22}$/.test(v);
const slotOf = (phoneHash: string, requestId: string) => `${phoneHash}:${requestId}`;

/** nearby: 이 컴퓨터나 같은 와이파이에서 온 요청인가 */
export async function requestCode(rawPhone: unknown, ip: string, nearby: boolean, previous?: unknown) {
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new AuthError('휴대폰 번호를 확인해 주세요');
  if (!sms) throw new AuthError('문자 발송이 아직 설정되지 않았어요', 503);
  // 시험 모드는 인증번호를 화면에 보여 준다. 이 서버가 실수로 인터넷에 열렸을 때 누구나 남의 번호로 들어오게 두면 안 된다
  if (smsIsDev && !nearby) throw new AuthError('시험 모드에서는 같은 와이파이에서만 가입할 수 있어요', 403);

  const key = hashPhone(phone);
  const now = Date.now();
  // 기다리는 시간은 요청한 곳마다 센다. 남이 내 번호로 요청했다고 내가 못 받으면 안 된다
  const last = await authStore.lastAt(`s:${key}:${ip}`, OTP_RESEND_MS);
  if (last) throw new AuthError(`${Math.max(1, Math.ceil((OTP_RESEND_MS - (now - last)) / 1000))}초 뒤에 다시 받을 수 있어요`, 429);
  // 문자는 돈이 들고 남의 번호로 보낼 수도 있어 횟수를 묶는다 (시험 모드는 실제로 보내지 않으므로 번호별 제한만)
  // 번호와 주소를 묶은 한도를 먼저 센다 — 남이 내 번호로 마구 요청해도 내 자리에서는 받을 수 있게. 번호 전체의 한도는 더 넉넉하다
  const DAY = 24 * 60 * 60_000;
  if ((await tooMany(`p:${key}:${ip}`, 5, 10 * 60_000)) || (await tooMany(`p:${key}`, 10, 10 * 60_000))) {
    throw new AuthError('인증번호를 너무 많이 요청했어요. 10분 뒤에 다시 시도해 주세요', 429);
  }
  if ((await tooMany(`d:${key}:${ip}`, OTP_PER_DAY, DAY)) || (await tooMany(`d:${key}`, OTP_PER_DAY * 3, DAY))) throw new AuthError('오늘은 인증번호를 더 받을 수 없어요. 내일 다시 시도해 주세요', 429);
  if (!smsIsDev && (await tooMany(`i:${ip}`, 20, 10 * 60_000))) throw new AuthError('잠시 뒤에 다시 시도해 주세요', 429);

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  // 인증번호는 부탁한 화면마다 따로 둔다. 그러지 않으면 번호만 아는 사람이 일부러 다섯 번 틀려 남의 인증번호를 못 쓰게 만들 수 있다
  if (isRequestId(previous)) await authStore.deleteCode(slotOf(key, previous));
  const requestId = crypto.randomBytes(16).toString('base64url');
  const slot = slotOf(key, requestId);
  await authStore.mark(`s:${key}:${ip}`);
  await authStore.putCode(slot, hmac('code', `${slot}:${code}`), now + OTP_TTL_MS);
  try {
    await sms.send(phone, `[곁] 인증번호 ${code} 를 입력해 주세요.`);
  } catch (e) {
    await authStore.deleteCode(slot);
    console.error('[sms]', e);
    throw new AuthError('인증번호를 보내지 못했어요. 잠시 뒤에 다시 시도해 주세요', 502);
  }
  return {
    requestId,
    expiresInSec: OTP_TTL_MS / 1000,
    resendInSec: OTP_RESEND_MS / 1000,
    ...(smsIsDev ? { devCode: code } : {}),
  };
}

export interface VerifiedPhone {
  phoneHash: string;
  phoneTail: string;
}

/** 한 주소에서 여러 번호의 인증번호를 마구 맞춰 보는 것을 막는다. 틀린 것만 센다 */
const GUESSES_PER_IP = 40;

export async function verifyCode(rawPhone: unknown, rawCode: unknown, requestId: unknown, ip: string): Promise<VerifiedPhone> {
  const phone = normalizePhone(rawPhone);
  const code = typeof rawCode === 'string' ? rawCode.replace(/\D/g, '') : '';
  if (!phone || code.length !== 6) throw new AuthError('인증번호 6자리를 입력해 주세요');

  const key = hashPhone(phone);
  if ((await authStore.recent(`g:${ip}`, 10 * 60_000)) >= GUESSES_PER_IP) throw new AuthError('여러 번 틀렸어요. 10분 뒤에 다시 시도해 주세요', 429);
  const expired = () => new AuthError('인증번호가 만료됐어요. 다시 받아 주세요');
  if (!isRequestId(requestId)) throw expired();
  const slot = slotOf(key, requestId);
  // 맞춰 보기 전에 횟수부터 올린다 — 여러 요청을 한꺼번에 보내 횟수 제한을 비켜 가지 못하게
  const p = await authStore.addTry(slot);
  if (!p || p.expires_at < Date.now()) {
    await authStore.deleteCode(slot);
    throw expired();
  }
  if (p.tries > OTP_MAX_TRIES) {
    await authStore.deleteCode(slot);
    throw new AuthError('여러 번 틀려서 인증번호를 쓸 수 없게 됐어요. 다시 받아 주세요', 429);
  }
  const given = Buffer.from(hmac('code', `${slot}:${code}`));
  if (!crypto.timingSafeEqual(given, Buffer.from(p.code_hash))) {
    await authStore.mark(`g:${ip}`);
    throw new AuthError(`인증번호가 맞지 않아요 (${OTP_MAX_TRIES - p.tries}번 더 시도할 수 있어요)`);
  }
  if (!(await authStore.deleteCode(slot))) throw expired(); // 한 번 쓴 인증번호는 다시 쓸 수 없다
  await authStore.forget(`s:${key}:${ip}`); // 제대로 마쳤으면 다른 기기에서 곧바로 다시 받을 수 있다
  return { phoneHash: key, phoneTail: phone.slice(-4) };
}

// 처음 온 번호는 인증 뒤 약관에 동의하고 닉네임을 정해야 가입이 끝난다. 그 사이를 잇는 일회용 표.
const ticketHash = (ticket: string) => hmac('ticket', ticket);

/** userId 를 주면 이미 가입한 그 사람이 2단계 비밀번호를 넣을 때만 쓸 수 있는 표가 된다 */
export async function issueTicket(v: VerifiedPhone, userId: string | null = null): Promise<string> {
  const ticket = crypto.randomBytes(24).toString('base64url');
  await authStore.putTicket(ticketHash(ticket), v.phoneHash, v.phoneTail, Date.now() + SIGNUP_TICKET_MS, userId);
  return ticket;
}

const staleTicket = () => new AuthError('인증한 지 오래됐어요. 처음부터 다시 해 주세요', 400, 'stale');

async function findTicket(ticket: unknown) {
  const t = typeof ticket === 'string' ? await authStore.getTicket(ticketHash(ticket)) : undefined;
  if (!t || t.expires_at < Date.now()) throw staleTicket();
  return t;
}

/** 가입할 표가 아직 쓸 수 있는지만 본다 (쓰지는 않는다) */
export async function peekTicket(ticket: unknown): Promise<VerifiedPhone> {
  const t = await findTicket(ticket);
  if (t.user_id) throw staleTicket();
  return { phoneHash: t.phone_hash, phoneTail: t.phone_tail };
}

/** 2단계 비밀번호를 기다리는 사람이 누구인지 */
export async function peekPinTicket(ticket: unknown): Promise<string> {
  const { user_id } = await findTicket(ticket);
  if (!user_id) throw staleTicket();
  return user_id;
}

/** 표를 써 버린다. 같은 표로 동시에 두 번 들어와도 한쪽만 통과한다 */
export async function redeemTicket(ticket: unknown): Promise<void> {
  if (typeof ticket !== 'string' || !(await authStore.deleteTicket(ticketHash(ticket)))) throw staleTicket();
}

/** 만 14세 미만으로 확인된 번호는 하루 동안 다시 가입을 시도할 수 없다 (생년월일만 바꿔 다시 넣는 것을 막는다) */
const UNDERAGE_LOCK_MS = 24 * 60 * 60_000;
export const markUnderage = (phoneHash: string) => authStore.mark(`age:${phoneHash}`);
export const isUnderageLocked = async (phoneHash: string) => (await authStore.recent(`age:${phoneHash}`, UNDERAGE_LOCK_MS)) > 0;

// ───────── 2단계 비밀번호
// 문자 인증은 번호를 가로채거나(유심 도용) 문자를 엿보면 뚫린다. 새 기기에서 들어올 때 본인만 아는 숫자를 하나 더 묻는다.

/** 새로 정할 비밀번호. 누구나 먼저 넣어 볼 숫자는 받지 않는다 */
function cleanPin(v: unknown): string {
  if (typeof v !== 'string' || !new RegExp(`^\\d{${PIN_LENGTH}}$`).test(v)) throw new AuthError(`숫자 ${PIN_LENGTH}자리로 정해 주세요`);
  const steps = new Set([...v].slice(1).map((c, i) => Number(c) - Number(v[i])));
  const repeats = v.slice(0, 3) === v.slice(3) || /^(\d\d)\1\1$/.test(v);
  if (repeats || (steps.size === 1 && Math.abs([...steps][0]) <= 1)) throw new AuthError('123456 이나 111111 처럼 짐작하기 쉬운 숫자는 쓸 수 없어요');
  return v;
}

/** 맞지 않으면 오류. 잇달아 틀리면 한 시간 동안 맞는 번호도 받지 않는다 */
export async function checkPin(userId: string, pin: unknown): Promise<void> {
  const t = await pins.addTry(userId);
  if (!t) throw new AuthError('여러 번 틀려서 잠겼어요. 한 시간 뒤에 다시 시도해 주세요', 429, 'pin_locked');
  if (typeof pin === 'string' && (await pinMatches(pin, t.hash))) {
    await pins.passed(userId);
    return;
  }
  if (!t.left) {
    await pins.lock(userId);
    throw new AuthError('여러 번 틀려서 한 시간 동안 잠겼어요', 429, 'pin_locked');
  }
  throw new AuthError(`2단계 비밀번호가 맞지 않아요 (${t.left}번 더 시도할 수 있어요)`, 400, 'pin_wrong');
}

/** 인증 앱의 코드를 확인한다. 틀린 횟수는 2단계 비밀번호와 함께 센다 */
export async function checkTotpCode(userId: string, code: unknown): Promise<void> {
  const totp = await second.totp(userId);
  if (!totp) throw new AuthError('인증 앱을 이어 두지 않았어요', 400);
  const t = await pins.addTry(userId);
  if (!t) throw new AuthError('여러 번 틀려서 잠겼어요. 한 시간 뒤에 다시 시도해 주세요', 429, 'pin_locked');
  const step = checkTotp(totp.secret, typeof code === 'string' ? code.replace(/\D/g, '') : code, totp.step);
  if (step !== null && (await second.useTotpStep(userId, step))) {
    await pins.passed(userId);
    return;
  }
  if (!t.left) {
    await pins.lock(userId);
    throw new AuthError('여러 번 틀려서 한 시간 동안 잠겼어요', 429, 'pin_locked');
  }
  throw new AuthError(`인증 앱의 코드가 맞지 않아요 (${t.left}번 더 시도할 수 있어요)`, 400, 'pin_wrong');
}

/** 새 기기에서 무엇으로 확인할 수 있는가. 인증 앱이나 패스키를 둔 사람은 그것으로만 들어온다 (여섯 자리 숫자보다 강하므로) */
export async function secondMethods(userId: string): Promise<{ pin: boolean; totp: boolean; passkey: boolean }> {
  const totp = !!(await second.totp(userId));
  const passkey = (await second.passkeys(userId)).length > 0;
  return { pin: !totp && !passkey, totp, passkey };
}

/** 패스키 로그인에 줄 일회용 값. 표마다 하나로 정해져 따로 적어 둘 필요가 없다 */
export const passkeyChallenge = (ticket: string) => Buffer.from(hmac('passkey-login', ticket), 'hex').toString('base64url');

export async function createPin(userId: string, pin: unknown, sessionSince: number): Promise<void> {
  if (!(await pins.create(userId, await hashPin(cleanPin(pin)), sessionSince))) throw new AuthError('다른 기기에서 이미 비밀번호를 정했어요');
}
export const changePin = async (userId: string, pin: unknown) => pins.set(userId, await hashPin(cleanPin(pin)));

/** 운영자가 비밀번호를 처음 정할 때 넣는 번호. 서버를 다룰 수 있는 사람만 `npm run admin -- code` 로 본다. 날마다 바뀐다 */
export const adminCode = (day = Math.floor(Date.now() / 86_400_000)) =>
  String(Number.parseInt(hmac('admin-setup', String(day)).slice(0, 12), 16) % 100_000_000).padStart(8, '0');
export function adminCodeOk(v: unknown): boolean {
  const today = Math.floor(Date.now() / 86_400_000);
  return typeof v === 'string' && [today, today - 1].some((d) => adminCode(d) === v);
}

/** 새 기기에서 물어야 할 비밀번호가 있는가. 초기화를 부탁하고 기다린 시간이 지났으면 여기서 없앤다 */
export async function needsPin(userId: string): Promise<{ resetAt: number | null } | null> {
  const p = await pins.get(userId);
  if (!p) return null;
  if (!p.resetAt || p.resetAt > Date.now()) return { resetAt: p.resetAt };
  await pins.set(userId, null);
  return null;
}
export const isStaffPhone = (phoneHash: string) => adminPhoneHashes.has(phoneHash);
export const askPinReset = (userId: string) => pins.askReset(userId, Date.now() + PIN_RESET_MS);

export const sweep = () => authStore.sweep();

// ───────── 이의 제기 표
// 정지된 사람은 로그인할 수 없으므로, 정지를 알릴 때 이의를 낼 수 있는 표를 함께 준다. 서버에 두지 않고 서명으로 확인한다.

const APPEAL_TICKET_MS = 24 * 3_600_000;
export function appealTicket(userId: string): string {
  const until = Date.now() + APPEAL_TICKET_MS;
  return `${userId}.${until}.${hmac('appeal', `${userId}.${until}`)}`;
}
export function peekAppealTicket(ticket: unknown): string | null {
  const m = typeof ticket === 'string' && ticket.length < 200 ? /^([\w-]{6,40})\.(\d{13})\.([0-9a-f]{64})$/.exec(ticket) : null;
  if (!m || Number(m[2]) < Date.now()) return null;
  const good = hmac('appeal', `${m[1]}.${m[2]}`);
  return crypto.timingSafeEqual(Buffer.from(good), Buffer.from(m[3])) ? m[1] : null;
}
