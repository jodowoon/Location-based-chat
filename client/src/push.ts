// 푸시 알림: 이 기기에서 켜고 끄기, 알림을 눌러 들어왔을 때 대화방 열기
import { enterRoom } from './actions';
import { ask, send } from './socket';
import { setTab, toast, useStore } from './store';

export type PushState =
  | 'unsupported' // 이 브라우저는 푸시를 지원하지 않는다
  | 'needs-install' // 아이폰: 홈 화면에 추가한 뒤에만 쓸 수 있다
  | 'denied' // 사용자가 브라우저에서 알림을 막아 두었다
  | 'off'
  | 'on';

const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent);
const standalone =
  window.matchMedia?.('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;

let registration: ServiceWorkerRegistration | null = null;

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob((base64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

const sameKey = (a: ArrayBuffer | null, b: Uint8Array) => {
  if (!a) return false;
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
};

const setState = (pushState: PushState) => useStore.setState({ pushState });

async function register(): Promise<ServiceWorkerRegistration | null> {
  if (registration) return registration;
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return null;
  try {
    registration = await navigator.serviceWorker.register('/sw.js');
    return registration;
  } catch {
    return null; // 보안 연결이 아니거나 인증서를 믿을 수 없는 주소
  }
}

/** 접속할 때마다: 지금 상태를 알아내고, 이미 켜 둔 기기면 구독을 서버에 다시 알린다 */
export async function syncPush() {
  const reg = await register();
  if (!reg) return setState(isIos && !standalone ? 'needs-install' : 'unsupported');
  if (Notification.permission === 'denied') return setState('denied');

  const sub = await reg.pushManager.getSubscription();
  if (!sub || Notification.permission !== 'granted') return setState('off');

  // 서버 열쇠가 바뀌었으면 옛 구독은 쓸 수 없다
  if (!sameKey(sub.options.applicationServerKey, keyBytes(useStore.getState().pushKey))) {
    await sub.unsubscribe().catch(() => undefined);
    return setState('off');
  }
  try {
    await ask('push:subscribe', sub.toJSON());
    setState('on');
  } catch {
    setState('off');
  }
}

/** 사용자가 누른 순간에 불러야 한다 (브라우저가 그때만 권한을 물어 준다) */
export async function enablePush(): Promise<boolean> {
  const reg = await register();
  if (!reg) {
    toast(
      isIos && !standalone
        ? '아이폰에서는 공유 → "홈 화면에 추가"로 설치한 뒤에 알림을 켤 수 있어요'
        : '이 브라우저에서는 알림을 쓸 수 없어요',
      'error',
    );
    return false;
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    setState(permission === 'denied' ? 'denied' : 'off');
    if (permission === 'denied') toast('알림이 막혀 있어요. 브라우저 설정에서 알림을 허용해 주세요', 'error');
    return false;
  }
  try {
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyBytes(useStore.getState().pushKey),
    });
    await ask('push:subscribe', sub.toJSON());
    setState('on');
    toast('알림을 켰어요. 누가 말을 걸면 알려 드릴게요');
    return true;
  } catch (e) {
    console.warn('push subscribe', e);
    toast('알림을 켜지 못했어요. 잠시 뒤 다시 시도해 주세요', 'error');
    return false;
  }
}

export async function disablePush() {
  const endpoint = await releaseDevice();
  if (endpoint) await ask('push:unsubscribe', { endpoint }).catch(() => undefined);
  setState('off');
  toast('알림을 껐어요');
}

/** 이 기기의 구독을 없애고 그 주소를 돌려준다 (로그아웃할 때 서버에서도 지우려고) */
export async function releaseDevice(): Promise<string | null> {
  const sub = await registration?.pushManager.getSubscription().catch(() => null);
  if (!sub) return null;
  await sub.unsubscribe().catch(() => undefined);
  return sub.endpoint;
}

// ───────── 앱이 화면에 보이는지 서버에 알린다 — 보이지 않을 때만 푸시가 온다

export function reportVisibility() {
  send('app:visible', { visible: document.visibilityState === 'visible' });
}
document.addEventListener('visibilitychange', reportVisibility);

// ───────── 알림을 눌러 들어온 경우 그 대화방을 연다

function openFromUrl(url: string) {
  const params = new URL(url, location.origin).searchParams;
  pendingRoom = params.get('room');
  pendingFriends = params.get('tab') === 'friends';
  if (useStore.getState().ready) openPending();
}

const startParams = new URLSearchParams(location.search);
let pendingRoom: string | null = startParams.get('room');
let pendingFriends = startParams.get('tab') === 'friends';
if (pendingRoom || pendingFriends) history.replaceState(null, '', location.pathname);

/** 처음 상태를 받은 뒤 부른다: 알림이 가리킨 대화방이나 친구 화면으로 간다 */
export function openPending() {
  const roomId = pendingRoom;
  pendingRoom = null;
  if (roomId && useStore.getState().rooms[roomId]) enterRoom(roomId);
  if (pendingFriends) setTab('friends');
  pendingFriends = false;
}

navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.type === 'open' && typeof e.data.url === 'string') openFromUrl(e.data.url);
});
