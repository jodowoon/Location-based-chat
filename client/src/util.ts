import type { CallLog, Message, PublicUser, Room } from '../../shared/types';
import { PHOTO_MAX_BYTES, parsePoll } from '../../shared/types';

export const chars = (s: string) => [...s].length;

/** 사진이 없을 때 얼굴 자리에 넣는 첫 글자 */
export const initial = (name: string) => [...name.trim()][0] ?? '?';

/** 사람마다 조금씩 다른 보랏빛 (사진이 없을 때의 바탕) */
export function tint(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return 235 + (h % 85); // 남보라 ~ 자주
}

const timeFmt = new Intl.DateTimeFormat('ko-KR', { hour: 'numeric', minute: '2-digit', hour12: true });

export const fmtTime = (ts: number) => timeFmt.format(ts);

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

export function fmtDay(ts: number, now: number): string {
  if (sameDay(ts, now)) return '오늘';
  if (sameDay(ts, now - 86_400_000)) return '어제';
  return new Intl.DateTimeFormat('ko-KR', { month: 'long', day: 'numeric' }).format(ts);
}

export const fmtListTime = (ts: number, now: number) => (sameDay(ts, now) ? fmtTime(ts) : fmtDay(ts, now));

export function fmtRemain(ms: number): string {
  if (ms <= 60_000) return '곧 사라져요';
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min}분 뒤 사라져요`;
  return `${Math.floor(min / 60)}시간 뒤 사라져요`;
}

export function fmtAgo(ts: number, now: number): string {
  const min = Math.max(1, Math.round((now - ts) / 60_000));
  return min < 60 ? `${min}분 전 접속` : '오래 전 접속';
}

export function fmtDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** 프로필 사진을 가운데 정사각형으로 잘라 320px JPEG 로 줄인다 (올리는 용량을 수십 KB 로) */
export async function resizeAvatar(file: File): Promise<string> {
  const size = 320;
  const source = await openImage(file);
  const w = source.width;
  const h = source.height;
  const side = Math.min(w, h);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(source, (w - side) / 2, (h - side) / 2, side, side, 0, 0, size, size);
  return canvas.toDataURL('image/jpeg', 0.86);
}

async function openImage(file: File): Promise<ImageBitmap | HTMLImageElement> {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('사진을 열 수 없어요'));
      img.src = URL.createObjectURL(file);
    });
  }
}

/** 대화로 보낼 사진: 긴 변 1280px 이하의 JPEG 로 줄이고, 그래도 크면 화질과 크기를 더 낮춘다 */
export async function resizePhoto(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('사진만 보낼 수 있어요');
  const source = await openImage(file);
  // base64 로 바꾸면 3분의 4배가 된다
  const maxChars = Math.floor((PHOTO_MAX_BYTES * 4) / 3) - 64;
  for (const [side, quality] of [[1280, 0.82], [1280, 0.68], [960, 0.7], [720, 0.62], [480, 0.6]] as const) {
    const scale = Math.min(1, side / Math.max(source.width, source.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(source.width * scale));
    canvas.height = Math.max(1, Math.round(source.height * scale));
    canvas.getContext('2d')!.drawImage(source, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/jpeg', quality);
    if (data.length <= maxChars) return data;
  }
  throw new Error('사진이 너무 커요');
}

export function parseCall(body: string): CallLog | null {
  try {
    const c = JSON.parse(body) as CallLog;
    return c && (c.kind === 'audio' || c.kind === 'video') ? c : null;
  } catch {
    return null;
  }
}

/** 통화 기록을 보는 사람 입장의 말로. mine: 내가 건 전화인가 */
export function callText(c: CallLog, mine: boolean): string {
  const what = c.kind === 'video' ? '영상통화' : '음성통화';
  if (c.result === 'ended') return `${what} ${fmtDuration(c.sec)}`;
  if (c.result === 'rejected') return mine ? `${what} · 상대가 받지 않았어요` : `${what} · 거절했어요`;
  return mine ? `${what} · 상대가 받지 않았어요` : `부재중 ${what}`;
}

/** 목록과 알림 띠에 보여 줄 한 줄 */
export function previewOf(m: Pick<Message, 'kind' | 'body'>, mine: boolean): string {
  if (m.kind === 'image') return '사진';
  if (m.kind === 'voice') return '음성 메시지';
  if (m.kind === 'deleted') return '삭제된 메시지예요';
  if (m.kind === 'poll') return `투표: ${parsePoll(m.body)?.q ?? ''}`;
  if (m.kind === 'secret') return '비밀 메시지';
  if (m.kind === 'call') {
    const c = parseCall(m.body);
    return c ? callText(c, mine) : '통화';
  }
  return m.body;
}

/** 이모티콘 한두 개만 보낸 대화는 크게 보여 준다 */
export const emojiOnly = (s: string) => /^(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])*\s*){1,3}$/u.test(s.trim());

/** 19950505 → 1995-05-05 (여덟 자리가 아니면 null) */
export function birthFromDigits(digits: string): string | null {
  return /^\d{8}$/.test(digits) ? `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6)}` : null;
}

export const fmtDate = (ts: number) => new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: 'long', day: 'numeric' }).format(ts);
export const fmtDateTime = (ts: number) =>
  new Intl.DateTimeFormat('ko-KR', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(ts);

/** 대화방 이름: 단체방은 방 이름, 두 사람 대화방은 상대 이름 */
export const nameOf = (r: Room) => (r.kind === 'group' ? r.title : (r.peer?.nickname ?? ''));

/** 대화방 얼굴 자리에 넣을 것 */
export const faceOf = (r: Room): Pick<PublicUser, 'id' | 'nickname' | 'avatar'> => r.peer ?? { id: r.id, nickname: r.title, avatar: null };

export const fmtDistance = (m: number) => (m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)}m` : `${(m / 1000).toFixed(1)}km`);

/** 글을 보통 글과 링크로 나눈다. http(s) 주소만 링크로 친다 */
export function linkParts(text: string): { text: string; href?: string }[] {
  const out: { text: string; href?: string }[] = [];
  let at = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    // 문장 끝의 마침표나 닫는 괄호는 주소가 아니다
    const raw = m[0].replace(/[.,!?;:)\]}」』”’…]+$/u, '');
    let href: string;
    try {
      const u = new URL(raw);
      if (!u.hostname || (u.protocol !== 'http:' && u.protocol !== 'https:')) continue;
      href = u.href;
    } catch {
      continue;
    }
    if (m.index > at) out.push({ text: text.slice(at, m.index) });
    out.push({ text: raw, href });
    at = m.index + raw.length;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 보안 연결이 아닌 주소에서는 옛 방법으로
    const el = document.createElement('textarea');
    el.value = text;
    el.style.cssText = 'position:fixed;opacity:0';
    document.body.append(el);
    el.select();
    const ok = document.execCommand('copy');
    el.remove();
    return ok;
  }
}

export interface Part {
  text: string;
  href?: string;
  /** @ 로 부른 이름. me: 나를 불렀다 */
  mention?: 'me' | 'other';
  /** 검색어와 맞는 자리 */
  hit?: boolean;
}

function cut(parts: Part[], needle: string, mark: Partial<Part>, fold: boolean): Part[] {
  if (!needle) return parts;
  const n = fold ? needle.toLowerCase() : needle;
  return parts.flatMap((p) => {
    if (p.mention) return [p];
    const hay = fold ? p.text.toLowerCase() : p.text;
    // 소문자로 바꾸면 길이가 달라지는 글자가 있으면 자리가 어긋난다. 그때는 표시하지 않는다
    if (hay.length !== p.text.length) return [p];
    const out: Part[] = [];
    let at = 0;
    for (let i = hay.indexOf(n); i >= 0; i = hay.indexOf(n, at)) {
      if (i > at) out.push({ ...p, text: p.text.slice(at, i) });
      out.push({ ...p, ...mark, text: p.text.slice(i, i + n.length) });
      at = i + n.length;
    }
    if (at < p.text.length) out.push({ ...p, text: p.text.slice(at) });
    return out;
  });
}

/** 글을 링크, 부른 이름, 검색어에 맞는 자리로 나눈다 */
export function richParts(text: string, mentions: { name: string; me: boolean }[], find: string): Part[] {
  let parts: Part[] = linkParts(text);
  // 긴 이름부터 — '@가온누리' 를 '@가온' 으로 잘라 표시하지 않게
  for (const m of [...mentions].sort((a, b) => b.name.length - a.name.length)) parts = cut(parts, `@${m.name}`, { mention: m.me ? 'me' : 'other' }, false);
  return cut(parts, find.trim(), { hit: true }, true);
}
