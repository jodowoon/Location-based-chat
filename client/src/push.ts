// 푸시 알림: 이 기기에서 켜고 끄기, 알림을 눌러 들어왔을 때 대화방 열기
import { enterRoom } from './actions';
import { ask, send } from './socket';
import { closeProfile, closeRoom, openAdmin, openSheet, setTab, toast, useStore } from './store';

export type PushState =
  | 'unsupported' // 이 브라우저는 푸시를 지원하지 않는다
  | 'needs-cert' // 집 안 서버의 인증서를 이 기기가 아직 믿지 않는다 (/install)
  | 'needs-install' // 아이폰: 홈 화면에 추가한 뒤에만 쓸 수 있다
  | 'denied' // 사용자가 브라우저에서 알림을 막아 두었다
  | 'off'
  | 'on';

export const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent);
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

/** 이 컴퓨터에서 직접 켠 서버의 주소인가 (정식 주소에는 인증서를 따로 설치할 일이 없다) */
const homeServer = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)[\d.]+$|\.local$/.test(location.hostname);

/** 알림을 받을 준비를 한다. 할 수 없으면 왜 안 되는지를 돌려준다 */
async function register(): Promise<ServiceWorkerRegistration | PushState> {
  if (registration) return registration;
  const missing: PushState = isIos && !standalone ? 'needs-install' : 'unsupported';
  if (!('serviceWorker' in navigator)) return homeServer ? 'needs-cert' : missing;
  try {
    // 인증서를 믿지 않는 기기에서는 여기서 막힌다. 홈 화면에 추가하기 전에 알 수 있게 다른 것보다 먼저 해 본다
    registration = await navigator.serviceWorker.register('/sw.js');
  } catch {
    return homeServer ? 'needs-cert' : missing;
  }
  if ('PushManager' in window && 'Notification' in window) return registration;
  registration = null;
  return missing;
}

/** 접속할 때마다: 지금 상태를 알아내고, 이미 켜 둔 기기면 구독을 서버에 다시 알린다 */
export async function syncPush() {
  const reg = await register();
  if (typeof reg === 'string') return setState(reg);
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
  if (typeof reg === 'string') {
    setState(reg);
    toast(
      reg === 'needs-cert' ? '먼저 이 기기에 곁의 인증서를 설치해 주세요' : reg === 'needs-install'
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
  const sub = await (await current())?.pushManager?.getSubscription().catch(() => null);
  if (!sub) return null;
  await sub.unsubscribe().catch(() => undefined);
  return sub.endpoint;
}

/** 접속하기 전에 나가게 되면 아직 준비한 적이 없을 수 있으므로 브라우저에 물어본다 */
const current = async () => registration ?? (await navigator.serviceWorker?.getRegistration().catch(() => undefined));

/** 떠 있는 알림을 걷는다. 이미 본 대화나 끝난 전화의 알림이 남아 있지 않게 */
export async function closeAlerts(match: (n: Notification) => boolean = () => true) {
  const list = (await (await current())?.getNotifications?.().catch(() => [])) ?? [];
  for (const n of list) if (match(n)) n.close();
}
export const closeRoomAlerts = (roomId: string, peerId?: string) =>
  closeAlerts((n) => n.tag === `room:${roomId}` || (!!peerId && n.tag === `call:${peerId}`));
/** 벨이 울리던 알림. 전화가 끝났는데 남아 있으면 아직 걸려 오는 것처럼 보인다 */
export const closeRinging = () => closeAlerts((n) => n.tag.startsWith('call:') && n.requireInteraction);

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
  pendingDevices = params.get('open') === 'devices';
  pendingAt = Date.now();
  if (useStore.getState().ready) openPending();
}

const startParams = new URLSearchParams(location.search);
let pendingRoom: string | null = startParams.get('room');
let pendingAt = Date.now();
let pendingFriends = startParams.get('tab') === 'friends';
let pendingDevices = startParams.get('open') === 'devices';
if (pendingRoom || pendingFriends || pendingDevices) history.replaceState(null, '', location.pathname);

/** 대화방이나 다른 창에 가려지지 않게 바탕 화면으로 나온다 */
function goTo(tab: 'friends' | 'me') {
  closeRoom();
  closeProfile();
  openAdmin(false);
  openSheet(null);
  setTab(tab);
}

/** 상태를 받을 때마다 부른다: 알림이 가리킨 대화방이나 친구 화면으로 간다 */
export function openPending() {
  const { rooms, connected } = useStore.getState();
  // 화면을 꺼 둔 사이 연결이 끊겼으면 그 방을 아직 모를 수 있다. 다시 이어져 목록을 받은 뒤에 연다
  if (Date.now() - pendingAt > 60_000) pendingRoom = null;
  if (pendingRoom && connected && rooms[pendingRoom]) {
    const roomId = pendingRoom;
    pendingRoom = null;
    openAdmin(false);
    enterRoom(roomId);
  }
  if (pendingFriends) goTo('friends');
  pendingFriends = false;
  if (pendingDevices) {
    goTo('me');
    openSheet('devices');
  }
  pendingDevices = false;
}

navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.type === 'open' && typeof e.data.url === 'string') openFromUrl(e.data.url);
});
