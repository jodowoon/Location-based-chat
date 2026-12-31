// 번역해서 받을 말. 기기에 적어 둔다.
import { TRANSLATE_LANGS, type TranslateLang } from '../../shared/types';

const KEY = 'gyeot.translate.lang';
const known = (v: unknown): v is TranslateLang => typeof v === 'string' && Object.hasOwn(TRANSLATE_LANGS, v);

export function getLang(): TranslateLang {
  const saved = localStorage.getItem(KEY);
  if (known(saved)) return saved;
  const device = navigator.language?.slice(0, 2).toLowerCase();
  return known(device) ? device : 'ko';
}

export const setLang = (lang: TranslateLang) => localStorage.setItem(KEY, lang);
