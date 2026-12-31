// 메시지 번역. 번역 서비스가 이어져 있을 때만 켜진다 (TRANSLATE_PROVIDER).
//   deepl : DeepL API (TRANSLATE_KEY). 무료 열쇠(:fx 로 끝남)면 api-free 주소를 쓴다
//   libre : LibreTranslate 와 같은 방식의 서버 (TRANSLATE_URL, 필요하면 TRANSLATE_KEY). 직접 띄워 쓰면 글이 밖으로 나가지 않는다
//   test  : 검사용. 밖으로 보내지 않고 "[말] 원문" 을 돌려준다
// 번역해 달라고 누른 글만 보낸다. 번역한 글은 서버에 적어 두지 않고, 잠깐 기억했다가 버린다.
import { TRANSLATE_KEY, TRANSLATE_PROVIDER, TRANSLATE_URL } from './config';
import type { TranslateLang } from '../shared/types';

export const enabled = TRANSLATE_PROVIDER === 'test' || (TRANSLATE_PROVIDER === 'deepl' && !!TRANSLATE_KEY) || (TRANSLATE_PROVIDER === 'libre' && !!TRANSLATE_URL);

const DEEPL: Partial<Record<TranslateLang, string>> = { ko: 'KO', en: 'EN-US', ja: 'JA', zh: 'ZH', vi: 'VI', th: 'TH', id: 'ID', ru: 'RU', es: 'ES', fr: 'FR', de: 'DE' };

/** 번역 서비스가 받지 않는 말이다 */
export class Unsupported extends Error {}

async function call(url: string, init: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!res.ok) throw new Error(`번역 서비스가 ${res.status} 로 답했습니다`);
  return res.json();
}

async function ask(text: string, to: TranslateLang): Promise<string> {
  if (TRANSLATE_PROVIDER === 'test') return `[${to}] ${text}`;
  if (TRANSLATE_PROVIDER === 'deepl') {
    const target = DEEPL[to];
    if (!target) throw new Unsupported();
    const host = TRANSLATE_KEY.endsWith(':fx') ? 'api-free.deepl.com' : 'api.deepl.com';
    const data = await call(`https://${host}/v2/translate`, {
      method: 'POST',
      headers: { Authorization: `DeepL-Auth-Key ${TRANSLATE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: [text], target_lang: target }),
    });
    return String(data?.translations?.[0]?.text ?? '');
  }
  const data = await call(`${TRANSLATE_URL.replace(/\/$/, '')}/translate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: text, source: 'auto', target: to, format: 'text', ...(TRANSLATE_KEY ? { api_key: TRANSLATE_KEY } : {}) }),
  });
  return String(data?.translatedText ?? '');
}

// 같은 글을 여러 사람이 번역해 보는 단체방에서 서비스에 한 번만 묻는다. 대화보다 오래 남지 않게 10분 뒤 버린다
const memo = new Map<string, { text: string; at: number }>();
const KEEP_MS = 10 * 60_000;
setInterval(() => {
  const cutoff = Date.now() - KEEP_MS;
  for (const [k, v] of memo) if (v.at < cutoff) memo.delete(k);
}, 60_000).unref();

export async function translate(key: string, text: string, to: TranslateLang): Promise<string> {
  const id = `${key}:${to}`;
  const hit = memo.get(id);
  if (hit && hit.at > Date.now() - KEEP_MS) return hit.text;
  const out = (await ask(text, to)).trim();
  if (memo.size > 2000) memo.clear();
  memo.set(id, { text: out, at: Date.now() });
  return out;
}

/** 지워진 글의 번역이 남지 않게 */
export function forget(key: string): void {
  for (const k of memo.keys()) if (k.startsWith(`${key}:`)) memo.delete(k);
}
