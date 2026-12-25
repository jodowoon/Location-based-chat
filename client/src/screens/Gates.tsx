// 앱을 쓰기 전에 거쳐야 하는 화면들: 약관 재동의, 이용 제한 안내
import { useState } from 'react';
import { agreeConsent, deleteAccount, logout } from '../actions';
import Consent, { type ConsentValue } from '../components/Consent';
import { FOREVER } from '../../../shared/types';
import { confirmDialog, useStore } from '../store';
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
        <button
          onClick={() =>
            confirmDialog({
              title: '계정을 삭제할까요?',
              body: '프로필, 친구, 대화가 모두 지워지고 되돌릴 수 없어요.',
              confirmLabel: '계정 삭제',
              danger: true,
              onConfirm: deleteAccount,
            })
          }
        >
          동의하지 않고 계정 삭제
        </button>
      </div>
    </main>
  );
}

export function SuspendedScreen() {
  const s = useStore((st) => st.suspended)!;
  const forever = s.until >= FOREVER;
  return (
    <main className="onboarding">
      <h2>이용이 제한된 계정이에요</h2>
      <p className="lead small">
        {s.reason ? `사유: ${s.reason}` : '운영 기준을 어겨 이용이 제한됐어요.'}
        <br />
        {forever ? '이 계정은 더 이상 쓸 수 없어요.' : s.until ? `${fmtDate(s.until)}까지 로그인할 수 없어요.` : ''}
      </p>
      <p className="fineprint">잘못된 조치라고 생각하면 고객센터로 알려 주세요. 약관의 '신고와 이용 제한' 조항에 따라 다시 살펴볼게요.</p>
      <button className="btn light wide" onClick={() => useStore.setState({ suspended: null })}>
        처음 화면으로
      </button>
    </main>
  );
}
