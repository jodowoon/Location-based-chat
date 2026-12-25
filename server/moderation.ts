// 부적절한 말 걸러내기. 닉네임·소개에는 쓸 수 없게 막고, 대화에서는 ＊ 로 가린다.
// 기본 목록에 운영자가 운영자 화면에서 넣은 말이 더해진다.
import * as db from './db';

/** 다른 뜻으로 흔히 쓰이는 말(보지 않다, 새끼 고양이 등)은 넣지 않았다 — 멀쩡한 말이 가려지는 편이 더 나쁘다 */
const BASE = [
  '씨발', '시발', '씨팔', 'ㅅㅂ', 'ㅆㅂ', '병신', 'ㅂㅅ', '좆', '존나', '개새끼', '지랄', 'ㅈㄹ', '썅',
  '창녀', '걸레년', '미친년', '미친놈', '섹스', '야동', '조건만남', '성매매', '원나잇', 'fuck', 'bitch',
];

/** 앞(before)이나 뒤(after)에 이 글자가 붙으면 다른 낱말의 일부다 */
const PART_OF: Record<string, { before?: string; after?: string }> = {
  // 다시 발표, 동시 발생, 즉시 발송, 출시 발표, 개시 발표, 시발점, 시발역
  시발: { before: '다혹동즉일출역잠필수임상당감응접전몇한두세네도', after: '점역표송생급행차견굴음명' },
  // 질병 신고, 발병 신고, 병신년
  병신: { before: '질발', after: '고청년' },
  // 기존 나무, 생존 나이, 보존 나라
  존나: { before: '기생보의공현잔', after: '무라' },
  // 이야 동네, 분야 동향
  야동: { before: '분', after: '네향물' },
};
const partOf = (w: string) => (Object.hasOwn(PART_OF, w) ? PART_OF[w] : {});

const esc = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 글자 사이에 끼워 넣은 기호·숫자·보이지 않는 글자 두 개까지는 같은 말로 본다 (씨.발, 시1발) */
const JUNK = '\\p{P}\\p{S}\\p{Cf}\\u115F\\u1160\\u3164\\d_';
const GAP = `[${JUNK}]{0,2}`;
/** 띄어쓰기로 벌려 쓴 것은 앞뒤가 다른 글자와 붙어 있지 않을 때만 본다. 그러지 않으면 "혹시 발 아파요", "병 신고" 처럼 낱말 사이에 걸린다 */
const WIDE_GAP = `[\\s${JUNK}]{0,2}`;

function rule(word: string): string {
  const letters = [...word].map(esc);
  const { before, after } = partOf(word);
  const tight = `${before ? `(?<![${before}])` : ''}${letters.join(GAP)}${after ? `(?![${after}])` : ''}`;
  return letters.length > 1 ? `${tight}|(?<![\\p{L}\\p{N}])${letters.join(WIDE_GAP)}(?![\\p{L}\\p{N}])` : tight;
}

function build(words: string[]): RegExp {
  const parts = [...new Set(words.map((w) => w.normalize('NFC').trim().toLowerCase()).filter((w) => [...w].length >= 2 || w === '좆' || w === '썅'))]
    .sort((a, b) => b.length - a.length)
    .map(rule);
  return new RegExp(parts.join('|'), 'giu');
}

/** 운영자가 넣은 말을 읽어 오기 전에도, 읽지 못했을 때도 기본 목록으로는 거른다 */
let pattern = build(BASE);

export async function reload(): Promise<void> {
  try {
    pattern = build([...BASE, ...(await db.words.list())]);
  } catch (e) {
    console.error('[moderation]', e instanceof Error ? e.message.slice(0, 200) : e);
  }
}
await reload();

export function contains(text: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(text.normalize('NFC'));
}

export const mask = (text: string): string => text.normalize('NFC').replace(pattern, (m) => '＊'.repeat([...m].length));
