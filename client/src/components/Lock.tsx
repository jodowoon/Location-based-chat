import { useEffect, useState } from 'react';
import { PIN_LENGTH } from '../../../shared/types';
import { logout } from '../actions';
import { IconLock } from '../icons';
import { LOCK_TRIES, bioOk, checkLock, clearLock, disableBio, enableBio, setLock, unlock, unlockWithBio, useLock } from '../lock';
import { openSheet, toast } from '../store';
import { PinInput } from './PinSheet';
import Sheet from './Sheet';

/** 잠겨 있는 동안 앱을 덮는 화면 */
export function LockScreen() {
  const { bio, fails } = useLock();
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const left = LOCK_TRIES - fails;

  useEffect(() => {
    if (bio) void unlockWithBio();
  }, [bio]);

  const submit = async (value: string) => {
    if (busy || value.length !== PIN_LENGTH) return;
    setBusy(true);
    const ok = await unlock(value);
    setBusy(false);
    setPin('');
    // 여러 번 틀리면 이 기기에서 로그아웃한다. 다시 들어오려면 휴대폰 인증(과 2단계 인증)을 거쳐야 한다
    if (!ok && useLock.getState().fails >= LOCK_TRIES) {
      clearLock();
      void logout();
    }
  };

  return (
    <div className="lock-screen" role="dialog" aria-modal="true" aria-label="앱 잠금">
      <IconLock size={34} />
      <h2>잠금을 풀어 주세요</h2>
      <input
        className="code"
        type="password"
        inputMode="numeric"
        autoComplete="off"
        autoFocus
        aria-label="앱 잠금 번호"
        maxLength={PIN_LENGTH}
        value={pin}
        onChange={(e) => {
          const v = e.target.value.replace(/\D/g, '').slice(0, PIN_LENGTH);
          setPin(v);
          void submit(v);
        }}
      />
      <p className="lock-note" role="status">
        {fails > 0 ? `번호가 맞지 않아요. ${left}번 더 틀리면 이 기기에서 로그아웃돼요.` : `숫자 ${PIN_LENGTH}자리예요.`}
      </p>
      {bio && (
        <button className="btn light" onClick={() => void unlockWithBio()}>
          지문·얼굴로 풀기
        </button>
      )}
    </div>
  );
}

/** 앱 잠금을 켜고 끈다 */
export function LockSheet() {
  const { on, bio } = useLock();
  const [current, setCurrent] = useState('');
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const full = (v: string) => v.length === PIN_LENGTH;

  const turnOn = async () => {
    if (pin !== again) return setError('두 칸이 서로 달라요');
    await setLock(pin);
    toast('앱 잠금을 켰어요');
    openSheet(null);
  };
  const withCurrent = async (job: () => void | Promise<void>) => {
    setError(null);
    if (!(await checkLock(current))) {
      setCurrent('');
      return setError('지금 번호가 맞지 않아요');
    }
    await job();
  };

  return (
    <Sheet label="앱 잠금" onClose={() => openSheet(null)}>
      <h2 className="sheet-title">앱 잠금</h2>
      <p className="sheet-note">
        앱을 열 때와 30초 넘게 떠났다 돌아올 때 번호를 물어요. 이 기기에만 적용돼요. {LOCK_TRIES}번 틀리면 이 기기에서 로그아웃돼요.
      </p>
      {!on ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void turnOn();
          }}
        >
          <PinInput label={`잠금 번호 (숫자 ${PIN_LENGTH}자리)`} value={pin} onChange={setPin} />
          <PinInput label="한 번 더" value={again} onChange={setAgain} />
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
          <button className="btn primary wide" disabled={!full(pin) || !full(again)}>
            앱 잠금 켜기
          </button>
        </form>
      ) : (
        <>
          <PinInput label="지금 잠금 번호" value={current} onChange={setCurrent} />
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
          {bioOk() ? (
            <button
              className="btn soft wide"
              disabled={!full(current)}
              onClick={() =>
                withCurrent(async () => {
                  if (bio) disableBio();
                  else if (!(await enableBio())) return setError('이 기기에서 지문·얼굴을 쓸 수 없어요');
                  toast(bio ? '지문·얼굴로 풀기를 껐어요' : '지문·얼굴로 풀 수 있어요');
                  setCurrent('');
                })
              }
            >
              {bio ? '지문·얼굴로 풀기 끄기' : '지문·얼굴로도 풀기'}
            </button>
          ) : (
            <p className="sheet-note">지문·얼굴로 풀기는 https 이름 주소로 열었을 때만 쓸 수 있어요.</p>
          )}
          <button
            className="link danger center"
            disabled={!full(current)}
            onClick={() =>
              withCurrent(() => {
                clearLock();
                toast('앱 잠금을 껐어요');
                openSheet(null);
              })
            }
          >
            {full(current) ? '앱 잠금 끄기' : '바꾸려면 지금 번호를 먼저 넣어 주세요'}
          </button>
        </>
      )}
    </Sheet>
  );
}
