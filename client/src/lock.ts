// 앱 잠금: 휴대폰을 잠깐 빌려 주거나 잠금이 풀린 채 두었을 때 대화를 가린다.
// 이 기기 안에서만 하는 일이다 — 숫자는 기기에 풀기 어렵게 섞은 값으로만 남고 서버로 가지 않는다.
// 로그인 자체를 지키는 것은 2단계 인증이고, 이것은 화면을 가리는 덮개다.
import { create } from 'zustand';
import { passkeyOk } from './passkey';

const KEY = 'gyeot.lock';
/** 화면을 떠났다가 이만큼 지나 돌아오면 잠근다 */
const GRACE_MS = 30_000;
export const LOCK_TRIES = 5;

interface Saved {
  salt: string;
  hash: string;
  /** 지문·얼굴로 풀 때 쓰는, 이 기기에 만든 열쇠의 이름표 */
  bio?: string;
}

function load(): Saved | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    return s?.salt && s.hash ? s : null;
  } catch {
    return null;
  }
}

const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)) as Uint8Array<ArrayBuffer>;

async function stretch(pin: string, salt: Uint8Array<ArrayBuffer>): Promise<string> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin) as Uint8Array<ArrayBuffer>, 'PBKDF2', false, ['deriveBits']);
  return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 310_000 }, base, 256));
}

export const useLock = create(() => ({ on: !!load(), locked: !!load(), bio: !!load()?.bio, fails: 0 }));

export async function setLock(pin: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  localStorage.setItem(KEY, JSON.stringify({ salt: b64(salt), hash: await stretch(pin, salt) } satisfies Saved));
  useLock.setState({ on: true, locked: false, bio: false, fails: 0 });
}

export function clearLock() {
  localStorage.removeItem(KEY);
  useLock.setState({ on: false, locked: false, bio: false, fails: 0 });
}

const matches = async (pin: string) => {
  const s = load();
  return !!s && (await stretch(pin, unb64(s.salt))) === s.hash;
};

/** 숫자로 푼다. 맞으면 true. 틀린 횟수는 화면을 닫았다 열어도 이어서 센다 */
export async function unlock(pin: string): Promise<boolean> {
  if (await matches(pin)) {
    sessionStorage.removeItem(`${KEY}.fails`);
    useLock.setState({ locked: false, fails: 0 });
    return true;
  }
  const fails = Number(sessionStorage.getItem(`${KEY}.fails`) ?? 0) + 1;
  sessionStorage.setItem(`${KEY}.fails`, String(fails));
  useLock.setState({ fails });
  return false;
}

/** 잠금을 끄거나 설정을 바꾸기 전에 숫자를 확인한다 */
export const checkLock = matches;

// ── 지문·얼굴: 기기에 열쇠를 하나 만들어 두고, 풀 때 그 열쇠를 쓰게 한다. 기기가 본인 확인을 마쳐야 열쇠가 쓰인다.

export const bioOk = passkeyOk;

export async function enableBio(): Promise<boolean> {
  const s = load();
  if (!s || !bioOk()) return false;
  try {
    const c = (await navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { id: location.hostname, name: '곁' },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: '곁 앱 잠금', displayName: '곁 앱 잠금' },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
        timeout: 60_000,
      },
    })) as PublicKeyCredential | null;
    if (!c) return false;
    localStorage.setItem(KEY, JSON.stringify({ ...s, bio: b64(c.rawId) } satisfies Saved));
    useLock.setState({ bio: true });
    return true;
  } catch {
    return false;
  }
}

export function disableBio() {
  const s = load();
  if (!s) return;
  localStorage.setItem(KEY, JSON.stringify({ salt: s.salt, hash: s.hash } satisfies Saved));
  useLock.setState({ bio: false });
}

export async function unlockWithBio(): Promise<boolean> {
  const s = load();
  if (!s?.bio || !bioOk()) return false;
  try {
    const c = await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rpId: location.hostname,
        allowCredentials: [{ type: 'public-key', id: unb64(s.bio) }],
        userVerification: 'required',
        timeout: 60_000,
      },
    });
    if (!c) return false;
    useLock.setState({ locked: false, fails: 0 });
    return true;
  } catch {
    return false;
  }
}

// 화면을 떠났다가 한참 뒤 돌아오면 잠근다
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') hiddenAt = Date.now();
  else if (useLock.getState().on && hiddenAt && Date.now() - hiddenAt > GRACE_MS) useLock.setState({ locked: true });
});
