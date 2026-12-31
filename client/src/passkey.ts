// 패스키(지문·얼굴·기기 암호로 푸는 열쇠). 브라우저와 기기가 하는 일을 서버가 읽을 수 있는 꼴로 옮긴다.
const b64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)) as Uint8Array<ArrayBuffer>;

/** 패스키는 https 로 연 이름 주소에서만 된다. 와이파이의 숫자 주소(192.168…)로 열었으면 쓸 수 없다 */
export const passkeyOk = () => typeof PublicKeyCredential !== 'undefined' && window.isSecureContext && !/^[\d.]+$|^\[/.test(location.hostname);

export interface CreateOptions {
  challenge: string;
  rpId: string;
  user: { id: string; name: string };
  exclude: string[];
}

const cancelled = (e: unknown) => (e as Error)?.name === 'NotAllowedError' || (e as Error)?.name === 'AbortError';
/** 기기의 창을 닫았거나 시간이 지났다 */
export class PasskeyCancelled extends Error {}

export async function createPasskey(o: CreateOptions) {
  let c: PublicKeyCredential | null;
  try {
    c = (await navigator.credentials.create({
      publicKey: {
        challenge: unb64(o.challenge),
        rp: { id: o.rpId, name: '곁' },
        user: { id: unb64(o.user.id), name: o.user.name, displayName: o.user.name },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
        attestation: 'none',
        excludeCredentials: o.exclude.map((id) => ({ type: 'public-key' as const, id: unb64(id) })),
        timeout: 60_000,
      },
    })) as PublicKeyCredential | null;
  } catch (e) {
    if (cancelled(e)) throw new PasskeyCancelled();
    if ((e as Error)?.name === 'InvalidStateError') throw new Error('이 기기에는 이미 패스키가 있어요');
    throw new Error('이 기기에서 패스키를 만들지 못했어요');
  }
  const r = c?.response as AuthenticatorAttestationResponse | undefined;
  const key = r?.getPublicKey?.();
  if (!c || !r || !key) throw new Error('이 브라우저에서는 패스키를 만들 수 없어요');
  return { id: c.id, clientData: b64(r.clientDataJSON), authData: b64(r.getAuthenticatorData()), publicKey: b64(key), alg: r.getPublicKeyAlgorithm() };
}

export async function usePasskey(o: { challenge: string; rpId: string; allow: string[] }) {
  let c: PublicKeyCredential | null;
  try {
    c = (await navigator.credentials.get({
      publicKey: {
        challenge: unb64(o.challenge),
        rpId: o.rpId,
        allowCredentials: o.allow.map((id) => ({ type: 'public-key' as const, id: unb64(id) })),
        userVerification: 'required',
        timeout: 60_000,
      },
    })) as PublicKeyCredential | null;
  } catch (e) {
    if (cancelled(e)) throw new PasskeyCancelled();
    throw new Error('패스키를 쓰지 못했어요');
  }
  const r = c?.response as AuthenticatorAssertionResponse | undefined;
  if (!c || !r) throw new Error('패스키를 쓰지 못했어요');
  return { id: c.id, clientData: b64(r.clientDataJSON), authData: b64(r.authenticatorData), signature: b64(r.signature) };
}
