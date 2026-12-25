// 지도와 주변 목록. 보는 화면마다 그 안의 사람만, 바뀐 것만 보낸다.
import { MAP_MAX_USERS, MAP_TICK_MS, OFFLINE_LINGER_MS } from '../config';
import * as db from '../db';
import * as presence from '../presence';
import { INTERESTS, NEARBY_RADIUS_M, USERS_MIN_ZOOM } from '../../shared/types';
import type { Cluster, MapDelta, MapView, NearbyPerson, Visibility } from '../../shared/types';
import { friendsOf, handle, hasLocalSocket, hiddenOf, io, limit, localSockets, userRoom, visibilityOf, type S } from './io';
import { requirePoint, toPoint } from './validate';

/** 두 지점 사이의 거리(m) */
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 한 지점에서 사방으로 m 미터를 담는 네모 */
export function boxAround(p: { lat: number; lng: number }, m: number): presence.Box {
  const dLat = m / 111_320;
  const dLng = m / (111_320 * Math.max(0.05, Math.cos((p.lat * Math.PI) / 180)));
  return { s: p.lat - dLat, n: p.lat + dLat, w: Math.max(-180, p.lng - dLng), e: Math.min(180, p.lng + dLng) };
}

/**
 * 이 사람이 볼 수 있는 사람만 고르는 함수를 만든다. 위치가 밖으로 나가는 모든 길(지도·묶음 숫자·주변 목록)이 이것을 거친다.
 * 나 자신과 차단한 사이는 빼고, "친구에게만" 공개한 사람은 친구일 때만 통과한다.
 */
function sightOf(uid: string, tags?: string[]): (e: presence.Entry) => boolean {
  const hidden = hiddenOf.get(uid);
  const friends = friendsOf.get(uid);
  return (e) =>
    e.id !== uid &&
    !hidden?.has(e.id) &&
    (e.vis === 'all' || !!friends?.has(e.id)) &&
    (!tags?.length || e.p.tags.some((t) => tags.includes(t)));
}

function pushUsers(socket: S, view: MapView) {
  const canSee = sightOf(socket.data.uid, view.tags);
  let list: presence.Entry[] = [];
  presence.forEachIn(view, (e) => {
    if (canSee(e)) list.push(e);
  });
  if (list.length > MAP_MAX_USERS) {
    const cy = (view.s + view.n) / 2;
    const cx = (view.w + view.e) / 2;
    const d2 = (e: presence.Entry) => (e.lat - cy) ** 2 + (e.lng - cx) ** 2;
    list = list.sort((p, q) => d2(p) - d2(q)).slice(0, MAP_MAX_USERS);
  }

  const reset = socket.data.mode !== 'users';
  if (reset) socket.data.sent.clear();
  socket.data.mode = 'users';
  const sent = socket.data.sent;

  const delta: MapDelta = { up: [], rm: [] };
  if (reset) delta.reset = true;
  const mv: (string | number)[] = [];
  const seen = new Set<string>();
  for (const e of list) {
    seen.add(e.id);
    const prev = sent.get(e.id);
    if (prev && prev[2] === e.on && prev[3] === e.pv) {
      if (prev[0] === e.lat && prev[1] === e.lng) continue;
      // 자리만 옮겼다 — 가장 흔한 경우라 가장 짧게 보낸다
      mv.push(e.id, e.lat, e.lng);
      prev[0] = e.lat;
      prev[1] = e.lng;
      continue;
    }
    delta.up.push({ id: e.id, lat: e.lat, lng: e.lng, on: e.on, ...(prev?.[3] === e.pv ? {} : { p: e.p }) });
    sent.set(e.id, [e.lat, e.lng, e.on, e.pv]);
  }
  for (const id of sent.keys()) {
    if (!seen.has(id)) {
      sent.delete(id);
      delta.rm.push(id);
    }
  }
  if (mv.length) delta.mv = mv;
  if (reset || delta.up.length || delta.rm.length || mv.length) socket.emit('map:delta', delta);
}

function pushClusters(socket: S, view: MapView) {
  const canSee = sightOf(socket.data.uid, view.tags);
  const cell = Math.max(view.n - view.s, view.e - view.w) / 6 || 1;
  const acc = new Map<string, [number, number, number]>();
  presence.forEachIn(view, (e) => {
    if (!canSee(e)) return;
    const key = `${Math.floor(e.lat / cell)}:${Math.floor(e.lng / cell)}`;
    const a = acc.get(key);
    if (a) {
      a[0] += e.lat;
      a[1] += e.lng;
      a[2]++;
    } else acc.set(key, [e.lat, e.lng, 1]);
  });
  const clusters: Cluster[] = [...acc.values()].map(([la, ln, c]) => [la / c, ln / c, c]);
  socket.data.mode = 'clusters';
  socket.data.sent.clear();
  socket.emit('map:clusters', { clusters });
}

export function pushMap(socket: S) {
  const view = socket.data.view;
  if (!view || !socket.data.ready) return;
  if (view.zoom < USERS_MIN_ZOOM) pushClusters(socket, view);
  else pushUsers(socket, view);
}

export function bind(socket: S) {
  const uid = socket.data.uid;

  function onLocation(d: { lat?: unknown; lng?: unknown }) {
    if (socket.data.gated) return;
    const now = Date.now();
    if (now - socket.data.lastLocAt < 400) return;
    const p = toPoint(d);
    const vis = visibilityOf.get(uid);
    if (!p || !vis || vis === 'none') return; // 비공개면 받은 위치를 그 자리에서 버린다
    socket.data.lastLocAt = now;
    if (!socket.data.locOn) {
      socket.data.locOn = true;
      db.later(async (c) => {
        socket.data.locLogId = await db.locLog.start(c, uid);
      });
    }
    if (presence.get(uid)) {
      presence.setLocation(uid, p.lat, p.lng, vis);
      return;
    }
    void db.getPublicUser(uid).then((me) => {
      // 읽는 사이에 비공개로 바꿨거나 나갔으면 올리지 않는다
      const still = visibilityOf.get(uid);
      if (me && still && still !== 'none' && socket.connected) presence.setLocation(uid, p.lat, p.lng, still, me);
    }, () => undefined);
  }

  socket.on('loc:update', (d: { lat?: unknown; lng?: unknown }) => {
    // 접속하자마자 온 위치는 차단·친구 목록을 다 읽은 다음에 처리한다
    if (socket.data.ready) onLocation(d);
    else socket.data.queue = socket.data.queue.then(() => onLocation(d));
  });

  socket.on('map:view', (d: Partial<MapView>) => {
    if (socket.data.gated) return;
    const v = [d?.s, d?.w, d?.n, d?.e, d?.zoom].map(Number);
    if (v.some((x) => !Number.isFinite(x))) return;
    let [s, w, n, e] = v;
    s = Math.max(-90, s);
    n = Math.min(90, n);
    if (w > e || e - w >= 360) [w, e] = [-180, 180];
    const tags = Array.isArray(d.tags) ? INTERESTS.filter((t) => d.tags!.includes(t)) : [];
    socket.data.view = { s, w: Math.max(-180, w), n, e: Math.min(180, e), zoom: v[4], ...(tags.length ? { tags } : {}) };
    socket.data.viewDirty = true;
    pushMap(socket); // 손가락을 뗀 순간 바로 보이게, 다음 박자를 기다리지 않는다
  });

  handle(socket, 'people:nearby', (d): { people: NearbyPerson[] } => {
    limit(socket, 'nearby', 20, 60_000, '너무 자주 새로 고치고 있어요. 잠시만요');
    const here = requirePoint(d);
    const tags = Array.isArray(d.tags) ? INTERESTS.filter((t) => d.tags.includes(t)) : [];
    const canSee = sightOf(uid, tags);
    const friends = friendsOf.get(uid);
    const people: NearbyPerson[] = [];
    presence.forEachIn(boxAround(here, NEARBY_RADIUS_M), (e) => {
      if (!canSee(e)) return;
      const distance = Math.round(distanceM(here, e));
      if (distance <= NEARBY_RADIUS_M) people.push({ user: e.p, distance, online: e.on, friend: !!friends?.has(e.id) });
    });
    return { people: people.sort((a, b) => a.distance - b.distance).slice(0, 50) };
  });
}

// ───────── 공개 범위

function applyVisibility(uid: string, vis: Visibility) {
  if (hasLocalSocket(uid)) visibilityOf.set(uid, vis);
  if (vis === 'none') {
    presence.remove(uid);
    for (const s of localSockets(uid)) endLocLog(s);
  } else presence.setVisibility(uid, vis);
}

/** 공개 범위를 바꾼다. 모든 프로세스가 곧바로 새 범위를 따른다 */
export function setVisibility(uid: string, vis: Visibility) {
  applyVisibility(uid, vis);
  io.serverSideEmit('vis', uid, vis);
  if (vis === 'none') io.in(userRoom(uid)).emit('loc:stopped', {});
}
io.on('vis', applyVisibility);

export function endLocLog(s: S) {
  if (!s.data.locOn) return;
  s.data.locOn = false;
  db.later(async (c) => {
    if (s.data.locLogId) await db.locLog.end(c, s.data.locLogId);
    s.data.locLogId = 0;
  });
}

// ───────── 되풀이하는 일

let tick = 0;
export function startMap() {
  setInterval(() => {
    tick++;
    for (const socket of io.sockets.sockets.values() as IterableIterator<S>) {
      const view = socket.data.view;
      if (!view || !socket.data.ready) continue;
      if (view.zoom < USERS_MIN_ZOOM) {
        // 묶음 숫자는 천천히 바뀌어도 충분하다
        if (socket.data.viewDirty || tick % 3 === 0) pushClusters(socket, view);
      } else pushUsers(socket, view);
      socket.data.viewDirty = false;
    }
    if (tick % 30 === 0) presence.sweep(OFFLINE_LINGER_MS);
  }, MAP_TICK_MS);

  // 이 프로세스에서 바뀐 위치를 0.2초마다 묶어 다른 프로세스에 보낸다
  setInterval(() => {
    const w = presence.takeOutbox();
    if (w) io.serverSideEmit('presence', w);
  }, 200);
}

io.on('presence', (w: presence.Wire) => presence.applyRemote(w));
// 새로 뜬 프로세스가 물으면 내가 직접 받은 위치를 모두 건넨다
io.on('presence:hello', () => {
  for (const w of presence.snapshotLocal()) io.serverSideEmit('presence', w);
});
