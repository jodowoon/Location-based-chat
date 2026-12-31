import { useEffect, useRef, useState } from 'react';
import { NICKNAME_MAX, PIN_LENGTH } from '../../../shared/types';
import Consent, { type ConsentValue } from '../components/Consent';
import { askPinReset, enterPasskey, enterPin, enterTotp, requestCode, signUp, verifyCode, type CodeSent, type SecondMethods } from '../actions';
import { passkeyOk } from '../passkey';
import { confirmDialog, toast } from '../store';
import { chars, fmtDateTime } from '../util';

type Step = 'phone' | 'code' | 'pin' | 'agree' | 'nickname';

/** 숫자만 남겨 010-1234-5678 꼴로 */
function formatPhone(raw: string): string {
  const d = raw.replace(/\D/g, '').slice(0, 11);
  if (d.length < 4) return d;
  if (d.length < 8) return `${d.slice(0, 3)}-${d.slice(3)}`;
  return `${d.slice(0, 3)}-${d.slice(3, d.length - 4)}-${d.slice(-4)}`;
}

const validPhone = (p: string) => /^01[016789]\d{7,8}$/.test(p.replace(/\D/g, ''));

export default function Onboarding() {
  const [step, setStep] = useState<Step>('phone');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [nickname, setNickname] = useState('');
  const [ticket, setTicket] = useState('');
  const [pin, setPin] = useState('');
  /** 2단계 비밀번호를 초기화해 달라고 했다면 풀리는 시각 */
  const [resetAt, setResetAt] = useState<number | null>(null);
  /** 새 기기에서 무엇으로 확인하는가. 인증 앱이나 패스키를 둔 사람은 그것으로만 */
  const [methods, setMethods] = useState<SecondMethods>({ pin: true, totp: false, passkey: false });
  const [consent, setConsent] = useState<ConsentValue>({ ready: false, birthDate: null });
  const [sent, setSent] = useState<(CodeSent & { at: number }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const codeRef = useRef<HTMLInputElement>(null);
  const nickRef = useRef<HTMLInputElement>(null);
  const pinRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (step !== 'code') return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [step]);

  useEffect(() => {
    if (step === 'code') codeRef.current?.focus();
    if (step === 'pin') pinRef.current?.focus();
    if (step === 'nickname') nickRef.current?.focus();
  }, [step]);

  const elapsed = sent ? (now - sent.at) / 1000 : 0;
  const left = sent ? Math.max(0, Math.ceil(sent.expiresInSec - elapsed)) : 0;
  const resendIn = sent ? Math.max(0, Math.ceil(sent.resendInSec - elapsed)) : 0;

  /** 인증한 지 오래돼 이어 갈 수 없으면 처음부터 다시 하게 한다. 까닭은 첫 화면에 남는다 */
  const failed = (res: { error: string; code?: string }) => {
    setError(res.error);
    if (res.code !== 'stale') return;
    setTicket('');
    setSent(null);
    setStep('phone');
  };

  const sendCode = async () => {
    if (busy || !validPhone(phone)) return;
    setBusy(true);
    setError(null);
    const res = await requestCode(phone, sent?.requestId);
    setBusy(false);
    if ('error' in res) return setError(res.error);
    setSent({ ...res, at: Date.now() });
    setNow(Date.now());
    setCode('');
    setStep('code');
  };

  const checkCode = async (value: string) => {
    if (busy || value.length !== 6 || !sent) return;
    setBusy(true);
    setError(null);
    const res = await verifyCode(phone, value, sent.requestId);
    setBusy(false);
    if ('error' in res) {
      setCode('');
      return setError(res.error);
    }
    if ('pinTicket' in res) {
      setTicket(res.pinTicket);
      setResetAt(res.resetAt);
      setMethods(res.methods ?? { pin: true, totp: false, passkey: false });
      setPin('');
      setStep('pin');
    } else if ('ticket' in res) {
      setTicket(res.ticket);
      setStep('agree');
    } else toast('다시 오셨네요. 반가워요');
  };

  const checkPin = async (value: string) => {
    if (busy || value.length !== PIN_LENGTH) return;
    setBusy(true);
    setError(null);
    const res = await (methods.pin ? enterPin : enterTotp)(ticket, value);
    setBusy(false);
    if ('error' in res) {
      setPin('');
      return failed(res);
    }
    toast('다시 오셨네요. 반가워요');
  };

  const byPasskey = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await enterPasskey(ticket);
    setBusy(false);
    if (res && 'error' in res) return failed(res);
    if (res) toast('다시 오셨네요. 반가워요');
  };

  const forgotPin = () =>
    confirmDialog({
      title: '2단계 비밀번호를 초기화할까요?',
      body: '번호를 훔친 사람이 바로 들어오지 못하게, 7일이 지난 뒤에 비밀번호 없이 들어올 수 있어요. 지금 로그인해 둔 다른 기기가 있으면 그쪽에 알려요.',
      confirmLabel: '초기화 신청',
      onConfirm: async () => {
        const res = await askPinReset(ticket);
        if ('error' in res) failed(res);
        else setResetAt(res.resetAt);
      },
    });

  const finish = async () => {
    const name = nickname.trim();
    if (busy || !name) return;
    setBusy(true);
    const res = await signUp(ticket, name, consent.birthDate ?? '');
    if ('error' in res) {
      failed(res);
      setBusy(false);
      // 가입할 수 없는 번호로 확인됐다 → 처음으로
      if (res.code === 'underage') setStep('phone');
    } else if ('pinTicket' in res) {
      // 그 사이에 다른 기기에서 먼저 가입했다
      setTicket(res.pinTicket);
      setResetAt(res.resetAt);
      setMethods(res.methods ?? { pin: true, totp: false, passkey: false });
      setBusy(false);
      setStep('pin');
    }
  };

  return (
    <main className="onboarding">
      <div className={`radar${step === 'phone' ? '' : ' small'}`} hidden={step === 'agree'} aria-hidden="true">
        <span />
        <span />
        <span />
        <i className="p1" />
        <i className="p2" />
        <i className="p3" />
        <b />
      </div>

      {step === 'phone' && (
        <>
          <h1>곁</h1>
          <p className="lead">지도를 열면 지금 가까이 있는 사람이 보여요. 눌러서 바로 이야기를 시작하세요.</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              sendCode();
            }}
          >
            <label htmlFor="phone">휴대폰 번호로 시작하기</label>
            <input
              id="phone"
              type="tel"
              inputMode="numeric"
              autoComplete="tel-national"
              value={phone}
              onChange={(e) => {
                setPhone(formatPhone(e.target.value));
                setError(null);
              }}
              placeholder="010-0000-0000"
              enterKeyHint="next"
            />
            {error && <p className="form-error">{error}</p>}
            <button className="btn light wide" disabled={!validPhone(phone) || busy}>
              {busy ? '보내는 중' : '인증번호 받기'}
            </button>
          </form>
          <p className="fineprint">
            처음이면 가입, 이미 가입한 번호면 로그인돼요. 번호는 본인 확인에만 쓰고 다른 사람에게 보이지 않아요.
          </p>
        </>
      )}

      {step === 'code' && (
        <>
          <h2>인증번호 6자리를 입력해 주세요</h2>
          <p className="lead small">{phone} 번호로 문자를 보냈어요.</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              checkCode(code);
            }}
          >
            <label htmlFor="code">
              인증번호 <em>{left > 0 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : '만료됨'}</em>
            </label>
            <input
              id="code"
              ref={codeRef}
              className="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => {
                const v = e.target.value.replace(/\D/g, '').slice(0, 6);
                setCode(v);
                setError(null);
                if (v.length === 6) checkCode(v); // 다 채우면 바로 확인
              }}
              placeholder="000000"
            />
            {error && <p className="form-error">{error}</p>}
            {sent?.devCode && (
              <p className="dev-note">
                시험 모드라 문자를 실제로 보내지 않아요. 인증번호는 <b>{sent.devCode}</b>
              </p>
            )}
            <button className="btn light wide" disabled={code.length !== 6 || busy}>
              {busy ? '확인하는 중' : '확인'}
            </button>
          </form>
          <div className="onboarding-links">
            <button disabled={resendIn > 0 || busy} onClick={sendCode}>
              {resendIn > 0 ? `${resendIn}초 뒤 다시 받기` : '인증번호 다시 받기'}
            </button>
            <button
              onClick={() => {
                setStep('phone');
                setError(null);
              }}
            >
              번호 바꾸기
            </button>
          </div>
        </>
      )}

      {step === 'pin' && (
        <>
          <h2>{methods.pin ? '2단계 비밀번호를 입력해 주세요' : methods.totp ? '인증 앱의 코드를 입력해 주세요' : '패스키로 확인해 주세요'}</h2>
          <p className="lead small">
            {methods.pin
              ? `이 번호에 정해 둔 숫자 ${PIN_LENGTH}자리예요.`
              : methods.totp
                ? '인증 앱에 지금 보이는 여섯 자리예요. 30초마다 바뀌어요.'
                : '패스키를 만든 기기의 지문·얼굴·기기 암호로 확인해요.'}
          </p>
          {methods.passkey && (
            <button type="button" className="btn light wide passkey-btn" disabled={busy || !passkeyOk()} onClick={byPasskey}>
              패스키로 확인
            </button>
          )}
          {methods.passkey && !passkeyOk() && <p className="dev-note">이 주소에서는 패스키를 쓸 수 없어요. 패스키를 만든 주소(https 이름 주소)로 열어 주세요.</p>}
          {methods.passkey && !methods.totp && error && <p className="form-error">{error}</p>}
          <form
            hidden={!methods.pin && !methods.totp}
            onSubmit={(e) => {
              e.preventDefault();
              checkPin(pin);
            }}
          >
            <label htmlFor="pin">{methods.pin ? '2단계 비밀번호' : '인증 앱의 코드'}</label>
            <input
              id="pin"
              ref={pinRef}
              className="code"
              type={methods.pin ? 'password' : 'text'}
              inputMode="numeric"
              autoComplete="off"
              maxLength={PIN_LENGTH}
              value={pin}
              onChange={(e) => {
                const v = e.target.value.replace(/\D/g, '').slice(0, PIN_LENGTH);
                setPin(v);
                setError(null);
                if (v.length === PIN_LENGTH) checkPin(v);
              }}
            />
            {error && <p className="form-error">{error}</p>}
            {resetAt && <p className="dev-note">{fmtDateTime(resetAt)}부터는 비밀번호 없이 휴대폰 인증만으로 들어올 수 있어요.</p>}
            <button className="btn light wide" disabled={pin.length !== PIN_LENGTH || busy}>
              {busy ? '확인하는 중' : '들어가기'}
            </button>
          </form>
          <div className="onboarding-links">
            {!resetAt && <button onClick={forgotPin}>{methods.pin ? '비밀번호를 잊었어요' : '확인할 방법을 잃어버렸어요'}</button>}
            <button
              onClick={() => {
                setStep('phone');
                setError(null);
              }}
            >
              번호 바꾸기
            </button>
          </div>
        </>
      )}

      {step === 'agree' && (
        <>
          <h2>약관에 동의해 주세요</h2>
          <p className="lead small">인증이 끝났어요. 곁은 만 14세부터 쓸 수 있어 생년월일을 확인해요.</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (consent.ready) setStep('nickname');
            }}
          >
            <Consent askBirth onChange={setConsent} />
            <button className="btn light wide" disabled={!consent.ready}>
              동의하고 계속하기
            </button>
          </form>
          <p className="fineprint">위치는 앱을 켜 둔 동안에만 지도에 표시되고, 내 정보에서 언제든 끌 수 있어요.</p>
        </>
      )}

      {step === 'nickname' && (
        <>
          <h2>지도에 보일 닉네임을 정해 주세요</h2>
          <p className="lead small">닉네임은 나중에 내 정보에서 바꿀 수 있어요.</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              finish();
            }}
          >
            <label htmlFor="nickname">
              닉네임 <em>{chars(nickname)}/{NICKNAME_MAX}</em>
            </label>
            <input
              id="nickname"
              ref={nickRef}
              value={nickname}
              onChange={(e) => {
                if (chars(e.target.value) <= NICKNAME_MAX) setNickname(e.target.value);
                setError(null);
              }}
              placeholder={`${NICKNAME_MAX}자까지`}
              autoComplete="nickname"
              enterKeyHint="go"
            />
            {error && <p className="form-error">{error}</p>}
            <button className="btn light wide" disabled={!nickname.trim() || busy}>
              {busy ? '시작하는 중' : '시작하기'}
            </button>
          </form>
          <p className="fineprint">시작하면 위치 권한을 물어요. 허용하면 내 위치가 지도에 표시되고, 내 정보에서 언제든 끌 수 있어요.</p>
        </>
      )}
    </main>
  );
}
