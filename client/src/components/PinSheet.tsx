import { useState } from 'react';
import { PIN_LENGTH, type Me } from '../../../shared/types';
import { ask } from '../socket';
import { openSheet, toast, useStore } from '../store';
import { fmtDateTime } from '../util';
import Sheet from './Sheet';
import StrongSecond from './StrongSecond';

/** 숫자만 받는 비밀번호 칸 */
export function PinInput({ label, value, onChange, autoFocus }: { label: string; value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input
        className="pin-input"
        type="password"
        inputMode="numeric"
        autoComplete="off"
        maxLength={PIN_LENGTH}
        value={value}
        autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, PIN_LENGTH))}
      />
    </label>
  );
}

/** 2단계 비밀번호를 정하고, 바꾸고, 없앤다 */
export default function PinSheet() {
  const has = useStore((s) => !!s.me?.hasPin);
  // 운영자가 처음 정할 때는 서버를 다루는 사람만 아는 번호를 함께 넣는다
  const needsSetup = useStore((s) => !!s.me?.isAdmin && !s.me.hasPin);
  const resetAt = useStore((s) => s.me?.pinResetAt ?? null);
  const [setup, setSetup] = useState('');
  const [current, setCurrent] = useState('');
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const full = (v: string) => v.length === PIN_LENGTH;

  const run = async (event: string, data: object, done: string) => {
    setBusy(true);
    setError(null);
    try {
      const { me } = await ask<{ me: Me }>(event, data);
      useStore.setState({ me });
      openSheet(null);
      toast(done);
    } catch (e) {
      setError((e as Error).message);
      setCurrent('');
      setBusy(false);
    }
  };

  return (
    <Sheet label="2단계 인증" className="tall second-sheet" onClose={() => openSheet(null)}>
      <h2 className="sheet-title">2단계 인증</h2>
      <div className="sheet-scroll">
      <p className="sheet-note">
        새 기기에서 로그인할 때 문자 인증 다음에 한 번 더 물어요. 누가 내 번호나 문자를 가로채도 들어올 수 없어요. 생일이나 전화번호 뒷자리는
        피해 주세요.
      </p>
      {has && resetAt && (
        <div className="pin-reset" role="alert">
          <p>누군가 비밀번호 초기화를 부탁해서 {fmtDateTime(resetAt)}에 비밀번호가 풀려요. 본인이 한 일이 아니면 취소하세요.</p>
          <button className="btn primary wide" disabled={busy} onClick={() => run('pin:keep', {}, '초기화를 취소했어요. 비밀번호는 그대로예요')}>
            초기화 취소
          </button>
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (pin !== again) return setError('새 비밀번호 두 칸이 서로 달라요');
          void run('pin:set', { current, pin, setup }, has ? '2단계 비밀번호를 바꿨어요' : '2단계 비밀번호를 정했어요');
        }}
      >
        {has && <PinInput label="지금 비밀번호" value={current} onChange={setCurrent} />}
        <PinInput label={`새 비밀번호 (숫자 ${PIN_LENGTH}자리)`} value={pin} onChange={setPin} />
        <PinInput label="한 번 더" value={again} onChange={setAgain} />
        {needsSetup && (
          <label className="field">
            <span>운영자 설정 번호 (서버에서 npm run admin -- code)</span>
            <input
              className="setup-code"
              inputMode="numeric"
              autoComplete="off"
              maxLength={8}
              value={setup}
              onChange={(e) => setSetup(e.target.value.replace(/\D/g, ''))}
            />
          </label>
        )}
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
        <button className="btn primary wide" disabled={busy || !full(pin) || !full(again) || (has && !full(current)) || (needsSetup && setup.length !== 8)}>
          {has ? '비밀번호 바꾸기' : '비밀번호 정하기'}
        </button>
      </form>
      {has && (
        <button className="link danger center" disabled={busy || !full(current)} onClick={() => run('pin:remove', { current }, '2단계 비밀번호를 없앴어요')}>
          {full(current) ? '2단계 인증 모두 없애기' : '없애려면 지금 비밀번호를 먼저 넣어 주세요'}
        </button>
      )}
      {has && (
        <button className="link center" disabled={busy} onClick={() => run('pin:undo', {}, '비밀번호를 물리고, 그 기기를 로그아웃시켰어요')}>
          내가 정한 비밀번호가 아니에요
        </button>
      )}
      {has && <StrongSecond current={current} onUsed={() => setCurrent('')} />}
      </div>
    </Sheet>
  );
}
