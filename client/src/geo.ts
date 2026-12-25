// 내 위치를 따라가며 서버에 알린다. 너무 자주 보내지 않도록 걸러 낸다.
import { useStore, type Position } from './store';
import { getSocket } from './socket';

let watchId: number | null = null;
let lastSent: (Position & { at: number }) | null = null;
/** 지금 위치를 마지막으로 확인한 시각 */
let fixedAt = 0;
/** 이보다 오래된 위치는 보내지 않고 새로 확인한다. 화면을 꺼 둔 사이에 다른 곳으로 갔을 수 있다 */
const STALE_MS = 60_000;

/** 두 지점 사이 거리(m) */
export function distance(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function push(pos: Position, force = false) {
  const { me, connected } = useStore.getState();
  if (!me || me.visibility === 'none' || !connected) return;
  const now = Date.now();
  if (!force && lastSent) {
    const since = now - lastSent.at;
    const moved = distance(lastSent, pos);
    // 1초에 한 번까지만. 거의 움직이지 않았으면 15초마다 살아 있다는 표시만 보낸다.
    if (since < 1000 || (moved < 2 && since < 15_000)) return;
  }
  lastSent = { ...pos, at: now };
  getSocket()?.emit('loc:update', { lat: pos.lat, lng: pos.lng });
}

function onFix(p: GeolocationPosition, force = false) {
  const pos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy };
  fixedAt = Date.now();
  useStore.setState({ myPos: pos, geoError: null });
  push(pos, force);
}

function onFail(err: GeolocationPositionError) {
  if (err.code === err.PERMISSION_DENIED) {
    stopGeo();
    // 권한을 껐으면 지도에서도 바로 내려온다. 처음부터 권한이 없던 기기는 다른 기기가 알린 위치를 건드리지 않는다
    if (useStore.getState().myPos) getSocket()?.emit('loc:stop');
    useStore.setState({ myPos: null, geoError: 'denied' });
  } else if (!useStore.getState().myPos) {
    useStore.setState({ geoError: 'unavailable' });
  }
}

export function startGeo() {
  if (watchId !== null) return;
  if (!('geolocation' in navigator)) {
    useStore.setState({ geoError: 'unavailable' });
    return;
  }
  watchId = navigator.geolocation.watchPosition(
    (p) => onFix(p),
    onFail,
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 20_000 },
  );
}

export function stopGeo() {
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  lastSent = null;
}

export function retryGeo() {
  stopGeo();
  useStore.setState({ geoError: null });
  startGeo();
}

/** 다시 접속했거나 위치 공유를 다시 켰을 때 */
export function resendLocation() {
  send(true);
}

function send(force: boolean) {
  const pos = useStore.getState().myPos;
  if (!pos || watchId === null) return;
  if (Date.now() - fixedAt < STALE_MS) push(pos, force);
  else navigator.geolocation.getCurrentPosition((p) => watchId !== null && onFix(p, force), onFail, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20_000 });
}

// 가만히 서 있어도 지도에서 사라지지 않게
setInterval(() => {
  if (document.visibilityState === 'visible') send(false);
}, 15_000);
