import { useEffect, useState } from 'react';
import { PIN_LENGTH, type Me, type PasskeyInfo } from '../../../shared/types';
import { PasskeyCancelled, createPasskey, passkeyOk, type CreateOptions } from '../passkey';
import { ask } from '../socket';
import { toast, useStore } from '../store';
import { copyText, fmtDate } from '../util';

/**
 * 2단계 비밀번호 위에 얹는 더 강한 방법: 인증 앱과 패스키.
 * current: 위 칸에 넣은 지금 비밀번호. 넣고 뺄 때마다 확인한다.
 */
export default function StrongSecond({ current, onUsed }: { current: string; onUsed: () => void }) {
  const me = useStore((s) => s.me);
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [keys, setKeys] = useState<PasskeyInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = current.length === PIN_LENGTH && !busy;

  useEffect(() => {
    ask<{ passkeys: PasskeyInfo[] }>('passkey:list').then((r) => setKeys(r.passkeys), () => undefined);
  }, []);

  const run = async <T extends object>(job: () => Promise<T>, done?: string) => {
    setBusy(true);
    setError(null);
    try {
      const r = await job();
      const got = r as { me?: Me; passkeys?: PasskeyInfo[] };
      if (got.me) useStore.setState({ me: got.me });
      if (got.passkeys) setKeys(got.passkeys);
      if (done) toast(done);
      return r;
    } catch (e) {
      if (!(e instanceof PasskeyCancelled)) setError((e as Error).message);
      return null;
    } finally {
      setBusy(false);
    }
  };
  /** 지금 비밀번호를 쓰는 일. 한 번 쓰면 칸을 비운다 */
  const withPin = async <T extends object>(job: () => Promise<T>, done?: string) => {
    const r = await run(job, done);
    onUsed();
    return r;
  };

  if (!me) return null;
  return (
    <div className="strong">
      <h3>더 강하게 지키기</h3>
      <p className="sheet-note">
        인증 앱이나 패스키를 두면 새 기기에서는 그것으로만 확인해요. 여섯 자리 숫자보다 훨씬 뚫기 어려워요. 넣고 뺄 때는 위 칸에 지금 비밀번호를 넣어
        주세요.
      </p>

      <section className="strong-item">
        <div className="strong-head">
          <span>
            <b>인증 앱</b>
            <small>{me.hasTotp ? '이어져 있어요' : 'Google Authenticator 같은 앱이 30초마다 만드는 코드로 확인해요'}</small>
          </span>
          {me.hasTotp ? (
            <button className="chip ghost" disabled={!ready} onClick={() => withPin(() => ask<{ me: Me }>('totp:remove', { current }), '인증 앱 연결을 끊었어요')}>
              끊기
            </button>
          ) : (
            !setup && (
              <button
                className="chip"
                disabled={!ready}
                onClick={async () => {
                  const r = await withPin(() => ask<{ secret: string; uri: string }>('totp:begin', { current }));
                  if (r) setSetup(r);
                }}
              >
                잇기
              </button>
            )
          )}
        </div>
        {setup && !me.hasTotp && (
          <form
            className="totp-setup"
            onSubmit={async (e) => {
              e.preventDefault();
              if (await run(() => ask<{ me: Me }>('totp:confirm', { code }), '인증 앱을 이었어요')) setSetup(null);
              setCode('');
            }}
          >
            <p>1. 인증 앱에 아래 값을 넣어 주세요. 이 휴대폰에 앱이 있으면 「인증 앱에서 열기」를 누르면 돼요.</p>
            <code className="totp-secret">{setup.secret.match(/.{1,4}/g)?.join(' ')}</code>
            <div className="totp-actions">
              <a className="chip" href={setup.uri}>
                인증 앱에서 열기
              </a>
              <button type="button" className="chip ghost" onClick={async () => toast((await copyText(setup.secret)) ? '복사했어요' : '복사하지 못했어요')}>
                값 복사
              </button>
            </div>
            <label className="field">
              <span>2. 앱에 보이는 여섯 자리</span>
              <input className="pin-input totp-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
            </label>
            <button className="btn primary wide" disabled={busy || code.length !== 6}>
              확인하고 켜기
            </button>
          </form>
        )}
      </section>

      <section className="strong-item">
        <div className="strong-head">
          <span>
            <b>패스키</b>
            <small>{keys.length ? `${keys.length}개 등록돼 있어요` : '이 기기의 지문·얼굴·기기 암호로 확인해요'}</small>
          </span>
          <button
            className="chip"
            disabled={!ready || !passkeyOk()}
            onClick={() =>
              withPin(async () => {
                const options = await ask<CreateOptions>('passkey:options', { current });
                const cred = await createPasskey(options);
                return ask<{ me: Me; passkeys: PasskeyInfo[] }>('passkey:add', { cred, name: navigator.userAgent.includes('Android') ? '안드로이드' : /iPhone|iPad/.test(navigator.userAgent) ? '아이폰' : '이 컴퓨터' });
              }, '패스키를 등록했어요')
            }
          >
            이 기기 등록
          </button>
        </div>
        {!passkeyOk() && <p className="strong-warn">패스키는 https 이름 주소로 열었을 때만 만들 수 있어요. 와이파이의 숫자 주소(192.168…)에서는 안 돼요.</p>}
        {keys.length > 0 && (
          <ul className="rows passkeys">
            {keys.map((k) => (
              <li key={k.id} className="row">
                <span className="row-main">
                  <b>{k.name}</b>
                  <span className="row-preview">
                    {fmtDate(k.createdAt)} 등록{k.lastUsedAt ? ` · ${fmtDate(k.lastUsedAt)} 사용` : ''}
                  </span>
                </span>
                <button className="chip ghost" disabled={!ready} onClick={() => withPin(() => ask<{ me: Me; passkeys: PasskeyInfo[] }>('passkey:remove', { id: k.id, current }), '패스키를 지웠어요')}>
                  지우기
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      <p className="sheet-note">확인할 방법을 모두 잃어버리면 로그인 화면에서 초기화를 신청할 수 있어요. 7일 뒤에 2단계 인증이 모두 풀려요.</p>
    </div>
  );
}
