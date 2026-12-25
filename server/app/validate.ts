// 받은 값을 확인하고 다듬는다. 잘못됐으면 사용자에게 그대로 보여 줄 수 있는 오류(AppError)를 던진다.
import crypto from 'node:crypto';
import * as moderation from '../moderation';
import { BIO_MAX, GROUP_TITLE_MAX, INTERESTS, MIN_AGE, NICKNAME_MAX, STATUS_MAX, TAGS_MAX, ageOf, type NotifyPrefs } from '../../shared/types';

/** 사용자에게 그대로 보여 줘도 되는 오류 */
export class AppError extends Error {
  constructor(message: string, public code?: string) {
    super(message);
  }
}

export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const newId = () => crypto.randomBytes(12).toString('base64url');
export const chars = (s: string) => [...s].length;

export function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string') throw new AppError('입력값을 확인해 주세요');
  const s = v.replace(/\s+/g, ' ').trim();
  if (chars(s) > max) throw new AppError(`${max}자까지 쓸 수 있어요`);
  return s;
}

function polite(v: unknown, max: number, where: string): string {
  const s = cleanText(v, max);
  if (moderation.contains(s)) throw new AppError(`${where}에 쓸 수 없는 말이 들어 있어요`);
  return s;
}

export function cleanNickname(v: unknown): string {
  const s = polite(v, NICKNAME_MAX, '닉네임');
  if (!s) throw new AppError('닉네임을 입력해 주세요');
  return s;
}

export const cleanBio = (v: unknown) => polite(v, BIO_MAX, '소개');
export const cleanStatus = (v: unknown) => polite(v, STATUS_MAX, '상태');

export function cleanGroupTitle(v: unknown): string {
  const s = polite(v, GROUP_TITLE_MAX, '대화방 이름');
  if (chars(s) < 2) throw new AppError('대화방 이름을 두 글자 이상 써 주세요');
  return s;
}

export function cleanTags(v: unknown): string[] {
  if (!Array.isArray(v)) throw new AppError('입력값을 확인해 주세요');
  const picked = INTERESTS.filter((t) => v.includes(t));
  if (picked.length > TAGS_MAX) throw new AppError(`관심사는 ${TAGS_MAX}개까지 고를 수 있어요`);
  return picked;
}

export function cleanNotify(v: unknown, cur: NotifyPrefs): NotifyPrefs {
  const d = (v ?? {}) as { preview?: unknown; quiet?: Partial<NotifyPrefs['quiet']> };
  const next: NotifyPrefs = { preview: typeof d.preview === 'boolean' ? d.preview : cur.preview, quiet: { ...cur.quiet } };
  if (d.quiet) {
    const minute = (x: unknown, was: number) => (Number.isInteger(x) && (x as number) >= 0 && (x as number) < 1440 ? (x as number) : was);
    next.quiet = {
      on: typeof d.quiet.on === 'boolean' ? d.quiet.on : cur.quiet.on,
      from: minute(d.quiet.from, cur.quiet.from),
      to: minute(d.quiet.to, cur.quiet.to),
      tz: isTimeZone(d.quiet.tz) ? d.quiet.tz : cur.quiet.tz,
    };
  }
  return next;
}

function isTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz || tz.length > 60) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 위도·경도. 소수 여섯 자리(약 10cm)면 충분하다. 자릿수를 줄이면 지도 갱신이 그만큼 가벼워진다 */
export function toPoint(d: { lat?: unknown; lng?: unknown } | undefined): { lat: number; lng: number } | null {
  if (typeof d?.lat !== 'number' || typeof d.lng !== 'number') return null;
  const lat = Math.round(d.lat * 1e6) / 1e6;
  const lng = Math.round(d.lng * 1e6) / 1e6;
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

export function requirePoint(d: { lat?: unknown; lng?: unknown }): { lat: number; lng: number } {
  const p = toPoint(d);
  if (!p) throw new AppError('내 위치를 아직 찾지 못했어요');
  return p;
}

/** 약관 네 가지에 모두 동의했는지 */
export function requireAgreement(agree: unknown): void {
  const a = (agree ?? {}) as Record<string, unknown>;
  if (!(a.terms === true && a.privacy === true && a.location === true && a.age14 === true)) {
    throw new AppError('필수 약관에 모두 동의해 주세요');
  }
}

/** 생년월일을 확인하고 돌려준다. 만 14세 미만이면 underage 오류 */
export function requireBirthDate(v: unknown): string {
  const age = typeof v === 'string' ? ageOf(v) : null;
  if (age === null || age > 120) throw new AppError('생년월일을 확인해 주세요');
  if (age < MIN_AGE) throw new AppError(`만 ${MIN_AGE}세 미만은 이용할 수 없어요`, 'underage');
  return v as string;
}

/** 브라우저가 알려 준 이름에서 "아이폰 Safari" 처럼 알아볼 수 있는 기기 이름을 만든다 */
export function deviceName(ua: unknown): string {
  const s = typeof ua === 'string' ? ua : '';
  const os = /iPhone/.test(s) ? '아이폰' : /iPad/.test(s) ? '아이패드' : /Android/.test(s) ? '안드로이드' : /Mac OS X/.test(s) ? '맥' : /Windows/.test(s) ? '윈도우' : /Linux/.test(s) ? '리눅스' : '';
  const app = /SamsungBrowser/.test(s) ? '삼성 인터넷' : /Whale/.test(s) ? '웨일' : /Edg/.test(s) ? 'Edge' : /Chrome|CriOS/.test(s) ? 'Chrome' : /Firefox|FxiOS/.test(s) ? 'Firefox' : /Safari/.test(s) ? 'Safari' : '';
  return [os, app].filter(Boolean).join(' ');
}
