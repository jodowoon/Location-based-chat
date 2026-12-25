// 부적절한 말 걸러내기. 닉네임·소개에는 쓸 수 없게 막고, 대화에서는 ＊ 로 가린다.
// 기본 목록에 운영자가 운영자 화면에서 넣은 말이 더해진다.
import * as db from './db';

/** 다른 뜻으로 흔히 쓰이는 말(보지 않다, 새끼 고양이 등)은 넣지 않았다 — 멀쩡한 말이 가려지는 편이 더 나쁘다 */
const BASE = [
  '씨발', '시발', '씨팔', 'ㅅㅂ', 'ㅆㅂ', '병신', 'ㅂㅅ', '좆', '존나', '개새끼', '지랄', 'ㅈㄹ', '썅',
  '창녀', '걸레년', '미친년', '미친놈', '섹스', '야동', '조건만남', '성매매', '원나잇', 'fuck', 'bitch',
];
/** 이 말 뒤에 이 글자가 오면 다른 낱말이다 */
const NOT_FOLLOWED_BY: Record<string, string> = { 시발: '점역' };

const esc = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 글자 사이에 끼워 넣은 띄어쓰기·기호·숫자 두 개까지는 같은 말로 본다 (씨.발, 시1발) */
const GAP = '[\\s\\p{P}\\p{S}\\d_]{0,2}';

/** 금지어를 읽어 오기 전에도 기본 목록으로는 거른다 */
let pattern: RegExp | null = null;

function build(words: string[]): RegExp | null {
  const parts = [...new Set(words.map((w) => w.trim().toLowerCase()).filter((w) => [...w].length >= 2 || w === '좆'))]
    .sort((a, b) => b.length - a.length)
    .map((w) => [...w].map(esc).join(GAP) + (NOT_FOLLOWED_BY[w] ? `(?![${NOT_FOLLOWED_BY[w]}])` : ''));
  return parts.length ? new RegExp(parts.join('|'), 'giu') : null;
}

export async function reload(): Promise<void> {
  try {
    pattern = build([...BASE, ...(await db.words.list())]);
  } catch (e) {
    console.error('[moderation]', e);
  }
}
await reload();

export function contains(text: string): boolean {
  if (!pattern) return false;
  pattern.lastIndex = 0;
  return pattern.test(text);
}

export function mask(text: string): string {
  return pattern ? text.replace(pattern, (m) => '＊'.repeat([...m].length)) : text;
}
