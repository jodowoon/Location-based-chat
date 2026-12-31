// 비밀 메시지: 보내는 기기에서 잠그고 받는 기기에서만 푼다. 서버에는 잠긴 글만 지나가고 남는다.
//
// - 기기마다 열쇠 한 쌍(ECDH P-256)을 만든다. 개인 열쇠는 "꺼낼 수 없음"으로 만들어 브라우저 저장소(IndexedDB)에 두므로
//   화면의 코드도 그 값을 읽을 수 없고, 서버로 나가지 않는다. 공개 열쇠만 서버에 올린다.
// - 메시지마다 내용 열쇠(AES-256-GCM)를 새로 만들어 글을 잠그고, 그 열쇠를 받는 기기마다 따로 감싼다.
//   감싸는 열쇠는 (이 메시지에만 쓰는 열쇠 × 받는 기기 열쇠)와 (보낸 기기 열쇠 × 받는 기기 열쇠)를 함께 섞어 만든다 —
//   앞의 것은 메시지마다 다르게, 뒤의 것은 보낸 기기가 맞는지 확인하는 데 쓰인다.
// - 한계: 웹앱이라 이 코드 자체를 서버가 내려 준다. 서버가 통째로 넘어가면 바뀐 코드가 내려올 수 있다.
//   그리고 기기 열쇠가 새면 그 기기가 받은 지난 글도 풀린다(받은 글은 24시간 뒤 서버에서 지워진다).
import type { E2eKey, Message, SecretEnvelope } from '../../shared/types';
import { ask } from './socket';

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
type Bytes = Uint8Array<ArrayBuffer>;
const unb64 = (s: string): Bytes => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)) as Bytes;
const utf8 = (s: string): Bytes => enc.encode(s) as Bytes;
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;

export const supported = typeof indexedDB !== 'undefined' && !!globalThis.crypto?.subtle;

// ───────── 기기 열쇠

interface Mine {
  priv: CryptoKey;
  pub: string;
}

function store<T>(mode: IDBTransactionMode, job: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('gyeot-e2e', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('keys', mode);
      const req = job(tx.objectStore('keys'));
      tx.oncomplete = () => {
        open.result.close();
        resolve(req.result);
      };
      tx.onerror = tx.onabort = () => reject(tx.error);
    };
  });
}

let mine: Promise<Mine> | null = null;
let mineFor = '';
let sessionId = '';

/** 이 기기의 열쇠. 없으면 만든다. 계정마다 따로 둔다 */
function myKey(userId: string): Promise<Mine> {
  if (mine && mineFor === userId) return mine;
  mineFor = userId;
  mine = (async () => {
    const saved = await store<Mine | undefined>('readonly', (s) => s.get(userId));
    if (saved?.priv && saved.pub) return saved;
    const pair = await crypto.subtle.generateKey(ECDH, false, ['deriveBits']);
    const made = { priv: pair.privateKey, pub: b64(await crypto.subtle.exportKey('raw', pair.publicKey)) };
    await store('readwrite', (s) => s.put(made, userId));
    return made;
  })();
  mine.catch(() => (mine = null));
  return mine;
}

/** 접속할 때마다: 이 기기의 공개 열쇠를 서버에 올린다 */
export async function registerDevice(userId: string): Promise<void> {
  if (!supported) return;
  try {
    const { pub } = await myKey(userId);
    sessionId = (await ask<{ sessionId: string }>('e2e:register', { pub })).sessionId;
  } catch {
    sessionId = ''; // 저장소를 못 쓰는 브라우저(사생활 보호 모드 등)에서는 비밀 메시지만 못 쓴다
  }
}

/** 로그아웃: 이 기기의 열쇠를 지운다. 그 뒤로는 이 기기에서 지난 비밀 메시지를 풀 수 없다 */
export async function forgetDevice(userId: string): Promise<void> {
  mine = null;
  sessionId = '';
  plain.clear();
  if (supported) await store('readwrite', (s) => s.delete(userId)).catch(() => undefined);
}

// ───────── 잠그고 풀기

const importPub = (pub: string) => crypto.subtle.importKey('raw', unb64(pub), ECDH, false, []);
const dh = async (priv: CryptoKey, pub: string): Promise<Bytes> => new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: await importPub(pub) }, priv, 256));

/** 내용 열쇠를 감쌀 열쇠. one·two: 두 번의 열쇠 나눔으로 얻은 값 */
async function wrapKey(one: Bytes, two: Bytes, iv: Bytes, fromSid: string, toSid: string): Promise<CryptoKey> {
  const ikm = new Uint8Array(one.length + two.length);
  ikm.set(one);
  ikm.set(two, one.length);
  const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: iv, info: utf8(`gyeot-e2e-v1|${fromSid}|${toSid}`) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
// 감싸는 열쇠는 메시지와 받는 기기마다 달라 한 번씩만 쓰인다. 그래서 감쌀 때의 번호(IV)는 고정해도 된다
const ZERO: Bytes = new Uint8Array(12);
const aadOf = (roomId: string, senderId: string) => utf8(`${roomId}|${senderId}`);

export async function keysOf(roomId: string): Promise<E2eKey[]> {
  return (await ask<{ keys: E2eKey[] }>('e2e:keys', { roomId })).keys;
}

/** 글을 잠가 봉투로 만든다. devices: 이 방 두 사람의 기기들 */
export async function seal(text: string, roomId: string, userId: string, devices: E2eKey[]): Promise<string> {
  const me = await myKey(userId);
  if (!sessionId) throw new Error('이 기기에서는 비밀 메시지를 쓸 수 없어요');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const content = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey('raw', content, 'AES-GCM', false, ['encrypt']);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aadOf(roomId, userId) }, key, utf8(text));
  const once = await crypto.subtle.generateKey(ECDH, false, ['deriveBits']);
  const to: Record<string, string> = {};
  for (const d of devices) {
    const wrap = await wrapKey(await dh(once.privateKey, d.pub), await dh(me.priv, d.pub), iv, sessionId, d.sessionId);
    to[d.sessionId] = b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ZERO }, wrap, content));
  }
  const envelope: SecretEnvelope = { v: 1, sid: sessionId, spk: me.pub, epk: b64(await crypto.subtle.exportKey('raw', once.publicKey)), iv: b64(iv), ct: b64(ct), to };
  return JSON.stringify(envelope);
}

/** 푼 글을 잠깐 기억한다 (같은 말풍선을 다시 그릴 때마다 풀지 않게). 화면을 닫으면 사라진다 */
const plain = new Map<number, string>();

export class CannotOpen extends Error {}

export async function open(m: Pick<Message, 'id' | 'roomId' | 'senderId' | 'body'>, userId: string): Promise<string> {
  const hit = plain.get(m.id);
  if (hit !== undefined) return hit;
  let e: SecretEnvelope;
  try {
    e = JSON.parse(m.body);
  } catch {
    throw new CannotOpen('읽을 수 없는 비밀 메시지예요');
  }
  const wrapped = sessionId ? e.to?.[sessionId] : undefined;
  if (!wrapped) throw new CannotOpen('이 기기로 들어오기 전에 받은 비밀 메시지라 여기서는 볼 수 없어요');
  try {
    const me = await myKey(userId);
    const iv = unb64(e.iv);
    const wrap = await wrapKey(await dh(me.priv, e.epk), await dh(me.priv, e.spk), iv, e.sid, sessionId);
    const content = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ZERO }, wrap, unb64(wrapped));
    const key = await crypto.subtle.importKey('raw', content, 'AES-GCM', false, ['decrypt']);
    const text = dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aadOf(m.roomId, m.senderId) }, key, unb64(e.ct)));
    plain.set(m.id, text);
    return text;
  } catch {
    throw new CannotOpen('풀 수 없는 비밀 메시지예요. 보낸 사람의 기기가 바뀌었을 수 있어요');
  }
}

/** 봉투를 보낸 기기의 공개 열쇠 (상대의 기기 목록에 있는 것인지 견줄 때 쓴다) */
export function senderKey(body: string): string | null {
  try {
    return (JSON.parse(body) as SecretEnvelope).spk ?? null;
  } catch {
    return null;
  }
}

// ───────── 안전 번호
// 두 사람의 기기 열쇠를 모두 모아 만든 숫자. 서로의 화면에 같은 숫자가 보이면 중간에서 열쇠를 바꿔치기한 사람이 없다.

export async function safetyNumber(devices: E2eKey[]): Promise<string> {
  const all = devices.map((d) => d.pub).sort().join('|');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(all)));
  const groups: string[] = [];
  for (let i = 0; i < 6; i++) groups.push(String(((hash[i * 4] << 24) | (hash[i * 4 + 1] << 16) | (hash[i * 4 + 2] << 8) | hash[i * 4 + 3]) >>> 0).padStart(10, '0').slice(-5));
  return groups.join(' ');
}

const SEEN = 'gyeot.e2e.seen.';
const mark = (devices: E2eKey[], peerId: string) => devices.filter((d) => d.userId === peerId).map((d) => d.pub).sort().join('|');

/** 지난번에 본 뒤로 상대의 기기 열쇠가 바뀌었는가. 처음 보는 상대면 false */
export function peerChanged(devices: E2eKey[], peerId: string): boolean {
  const was = localStorage.getItem(SEEN + peerId);
  const now = mark(devices, peerId);
  if (was === null) localStorage.setItem(SEEN + peerId, now);
  return was !== null && was !== now;
}
export const acceptPeer = (devices: E2eKey[], peerId: string) => localStorage.setItem(SEEN + peerId, mark(devices, peerId));
