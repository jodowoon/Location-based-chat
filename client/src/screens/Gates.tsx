// 앱을 쓰기 전에 거쳐야 하는 화면들: 약관 재동의, 이용 제한 안내
import { useEffect, useState } from 'react';
import { agreeConsent, appealStatus, logout, sendAppeal, type AppealState } from '../actions';
import Consent, { type ConsentValue } from '../components/Consent';
import { askLeave } from '../components/LeaveSheet';
import { APPEAL_MAX, FOREVER, SANCTION_NAMES } from '../../../shared/types';
import { useStore } from '../store';
import { fmtDate } from '../util';

/** 약관이 바뀌었거나 동의 기록이 없는 기존 회원 */
export function ConsentGate() {
  const me = useStore((s) => s.me)!;
  const [value, setValue] = useState<ConsentValue>({ ready: false, birthDate: null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!value.ready || busy) return;
    setBusy(true);
    const err = await agreeConsent(value.birthDate);
    setBusy(false);
    if (err) setError(err.error);
  };

  return (
    <main className="onboarding">
      <h2>약관에 동의해 주세요</h2>
      <p className="lead small">
        {me.nickname}님, 약관과 개인정보·위치정보 처리 방침이 새로 정해졌어요. 동의하면 쓰던 그대로 이어서 쓸 수 있어요.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Consent
          askBirth={me.needsBirthDate}
          onChange={(v) => {
            setValue(v);
            setError(null);
          }}
        />
        {error && <p className="form-error">{error}</p>}
        <button className="btn light wide" disabled={!value.ready || busy}>
          {busy ? '확인하는 중' : '동의하고 계속하기'}
        </button>
      </form>
      <div className="onboarding-links">
        <button onClick={logout}>로그아웃</button>
        <button onClick={askLeave}>동의하지 않고 계정 삭제</button>
      </div>
    </main>
  );
}

export function SuspendedScreen() {
  const s = useStore((st) => st.suspended)!;
  const forever = s.until >= FOREVER;
  const [state, setState] = useState<AppealState | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void appealStatus(s.appealTicket).then(setState);
  }, [s.appealTicket]);

  const send = async () => {
    setBusy(true);
    setError('');
    const r = await sendAppeal(s.appealTicket, text);
    setBusy(false);
    if (typeof r === 'string') setError(r);
    else setState(r);
  };
  const appeal = state?.appeal;
  // 이의가 받아들여져 정지가 풀렸다
  const lifted = !!state && !state.suspended;

  return (
    <main className="onboarding suspended">
      <h2>{lifted ? '이용 제한이 풀렸어요' : '이용이 제한된 계정이에요'}</h2>
      {lifted ? (
        <p className="lead small">다시 로그인하면 바로 쓸 수 있어요.</p>
      ) : (
        <p className="lead small">
          {state?.sanction ? `${SANCTION_NAMES[state.sanction.action]} · ` : ''}
          {s.reason ? `사유: ${s.reason}` : '운영 기준을 어겨 이용이 제한됐어요.'}
          <br />
          {forever ? '이 계정은 더 이상 쓸 수 없어요.' : s.until ? `${fmtDate(s.until)}까지 로그인할 수 없어요.` : ''}
        </p>
      )}

      {appeal ? (
        <section className="appeal-box" aria-label="이의 제기">
          <h3>{appeal.status === 'open' ? '이의를 살펴보고 있어요' : appeal.status === 'accepted' ? '이의를 받아들였어요' : '이의를 받아들이지 않았어요'}</h3>
          <p className="appeal-mine">{appeal.text}</p>
          {appeal.answer ? <p className="appeal-answer">운영자의 답: {appeal.answer}</p> : <p className="fineprint">운영자가 답하면 이 화면에서 볼 수 있어요. {fmtDate(appeal.createdAt)}에 냈어요.</p>}
        </section>
      ) : (
        !lifted &&
        state && (
          <section className="appeal-box" aria-label="이의 제기">
            <h3>잘못된 조치라면 알려 주세요</h3>
            <p className="fineprint">운영자가 신고 내용과 함께 다시 살펴보고 이 화면으로 답해요. 한 조치에 한 번 낼 수 있어요.</p>
            <textarea
              className="field"
              rows={4}
              value={text}
              maxLength={APPEAL_MAX}
              onChange={(e) => setText(e.target.value)}
              placeholder="무엇이 잘못됐는지 적어 주세요 (열 글자 이상)"
              aria-label="이의 내용"
            />
            {error && <p className="error">{error}</p>}
            <button className="btn light wide" disabled={busy || text.trim().length < 10} onClick={send}>
              이의 제기
            </button>
          </section>
        )
      )}
      <button className="link back-home" onClick={() => useStore.setState({ suspended: null })}>
        처음 화면으로
      </button>
    </main>
  );
}
