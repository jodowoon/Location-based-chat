import { useEffect, useRef, useState } from 'react';
import { NICKNAME_MAX } from '../../../shared/types';
import Consent, { type ConsentValue } from '../components/Consent';
import { requestCode, signUp, verifyCode, type CodeSent } from '../actions';
import { toast } from '../store';
import { chars } from '../util';

type Step = 'phone' | 'code' | 'agree' | 'nickname';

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
  const [consent, setConsent] = useState<ConsentValue>({ ready: false, birthDate: null });
  const [sent, setSent] = useState<(CodeSent & { at: number }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const codeRef = useRef<HTMLInputElement>(null);
  const nickRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (step !== 'code') return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [step]);

  useEffect(() => {
    if (step === 'code') codeRef.current?.focus();
    if (step === 'nickname') nickRef.current?.focus();
  }, [step]);

  const elapsed = sent ? (now - sent.at) / 1000 : 0;
  const left = sent ? Math.max(0, Math.ceil(sent.expiresInSec - elapsed)) : 0;
  const resendIn = sent ? Math.max(0, Math.ceil(sent.resendInSec - elapsed)) : 0;

  const sendCode = async () => {
    if (busy || !validPhone(phone)) return;
    setBusy(true);
    setError(null);
    const res = await requestCode(phone);
    setBusy(false);
    if ('error' in res) return setError(res.error);
    setSent({ ...res, at: Date.now() });
    setNow(Date.now());
    setCode('');
    setStep('code');
  };

  const checkCode = async (value: string) => {
    if (busy || value.length !== 6) return;
    setBusy(true);
    setError(null);
    const res = await verifyCode(phone, value);
    setBusy(false);
    if ('error' in res) {
      setCode('');
      return setError(res.error);
    }
    if ('ticket' in res) {
      setTicket(res.ticket);
      setStep('agree');
    } else toast('다시 오셨네요. 반가워요');
  };

  const finish = async () => {
    const name = nickname.trim();
    if (busy || !name) return;
    setBusy(true);
    const err = await signUp(ticket, name, consent.birthDate ?? '');
    if (err) {
      setError(err.error);
      setBusy(false);
      // 가입할 수 없는 번호로 확인됐다 → 처음으로
      if (err.code === 'underage') setStep('phone');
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
