// 약관 동의와 생년월일. 가입할 때와, 약관이 바뀌어 다시 동의받을 때 함께 쓴다.
import { useState } from 'react';
import { MIN_AGE, ageOf } from '../../../shared/types';
import { LEGAL_TITLES, type LegalDocId } from '../legalIndex';
import { openLegal } from '../store';
import { birthFromDigits } from '../util';

type Key = LegalDocId | 'age14';

const ITEMS: { key: Key; label: string; doc?: LegalDocId }[] = [
  { key: 'age14', label: `만 ${MIN_AGE}세 이상입니다` },
  { key: 'terms', label: LEGAL_TITLES.terms, doc: 'terms' },
  { key: 'privacy', label: '개인정보 수집·이용', doc: 'privacy' },
  { key: 'location', label: LEGAL_TITLES.location, doc: 'location' },
];

export interface ConsentValue {
  /** 네 가지에 모두 동의했고 (필요하면) 생년월일도 올바르다 */
  ready: boolean;
  /** 1995-05-05 꼴. 생년월일을 받지 않는 경우 null */
  birthDate: string | null;
}

/** 여덟 자리를 1995.05.05 꼴로 보여 준다 */
function showBirth(d: string): string {
  if (d.length <= 4) return d;
  if (d.length <= 6) return `${d.slice(0, 4)}.${d.slice(4)}`;
  return `${d.slice(0, 4)}.${d.slice(4, 6)}.${d.slice(6)}`;
}

export default function Consent({ askBirth, onChange }: { askBirth: boolean; onChange: (v: ConsentValue) => void }) {
  const [checked, setChecked] = useState<Record<Key, boolean>>({ age14: false, terms: false, privacy: false, location: false });
  const [digits, setDigits] = useState('');

  const birthDate = birthFromDigits(digits);
  const age = birthDate ? ageOf(birthDate) : null;
  const birthError =
    digits.length < 8
      ? null
      : age === null || age > 120
        ? '날짜를 확인해 주세요'
        : age < MIN_AGE
          ? `만 ${MIN_AGE}세 미만은 이용할 수 없어요`
          : null;

  const report = (next: Record<Key, boolean>, d: string) => {
    const b = birthFromDigits(d);
    const a = b ? ageOf(b) : null;
    const birthOk = !askBirth || (a !== null && a >= MIN_AGE && a <= 120);
    onChange({ ready: ITEMS.every((i) => next[i.key]) && birthOk, birthDate: askBirth ? b : null });
  };

  const all = ITEMS.every((i) => checked[i.key]);
  const toggleAll = () => {
    const next = { age14: !all, terms: !all, privacy: !all, location: !all };
    setChecked(next);
    report(next, digits);
  };

  return (
    <div className="consent">
      {askBirth && (
        <>
          <label htmlFor="birth">
            생년월일 <em>여덟 자리</em>
          </label>
          <input
            id="birth"
            inputMode="numeric"
            autoComplete="bday"
            placeholder="1999.01.31"
            value={showBirth(digits)}
            onChange={(e) => {
              const d = e.target.value.replace(/\D/g, '').slice(0, 8);
              setDigits(d);
              report(checked, d);
            }}
          />
          {birthError && <p className="form-error">{birthError}</p>}
        </>
      )}

      <label className="consent-all">
        <input type="checkbox" checked={all} onChange={toggleAll} />
        <span>모두 동의합니다</span>
      </label>
      <ul className="consent-list">
        {ITEMS.map((item) => (
          <li key={item.key}>
            <label>
              <input
                type="checkbox"
                checked={checked[item.key]}
                onChange={(e) => {
                  const next = { ...checked, [item.key]: e.target.checked };
                  setChecked(next);
                  report(next, digits);
                }}
              />
              <span>
                {item.label} <i>필수</i>
              </span>
            </label>
            {item.doc && (
              <button type="button" onClick={() => openLegal(item.doc!)}>
                보기
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
