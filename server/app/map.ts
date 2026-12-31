// 지도와 주변 목록. 보는 화면마다 그 안의 사람만, 바뀐 것만 보낸다.
import { MAP_MAX_USERS, MAP_TICK_MS, OFFLINE_LINGER_MS, LOC_VIEW_FLUSH_MS } from '../config';
import * as db from '../db';
import * as presence from '../presence';
import { INTERESTS, NEARBY_RADIUS_M, USERS_MIN_ZOOM } from '../../shared/types';
import type { Cluster, MapDelta, MapView, NearbyPerson, Visibility } from '../../shared/types';
import { friendsOf, handle, hasLocalSocket, hiddenOf, io, limit, listen, localSockets, tooFast, userRoom, visibilityOf, type S } from './io';
import { AppError, requirePoint, toPoint } from './validate';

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
function sightOf(uid: string, minor: boolean, tags?: string[]): (e: presence.Entry) => boolean {
  const hidden = hiddenOf.get(uid);
  const friends = friendsOf.get(uid);
  return (e) =>
    e.id !== uid &&
    !hidden?.has(e.id) &&
    (e.vis === 'all' || !!friends?.has(e.id)) &&
    // 성인과 청소년은 친구가 아니면 서로의 지도에 나오지 않는다
    (e.minor === minor || !!friends?.has(e.id)) &&
    (!tags?.length || e.p.tags.some((t) => tags.includes(t)));
}

function pushUsers(socket: S, view: MapView) {
  const canSee = sightOf(socket.data.uid, socket.data.minor, view.tags);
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
    if (!prev) noteView(e.id, socket.data.uid);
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

/** 묶음 숫자를 세는 가장 작은 칸(도) */
const CLUSTER_CELL = 0.02;

function pushClusters(socket: S, view: MapView) {
  const canSee = sightOf(socket.data.uid, socket.data.minor, view.tags);
  // 칸은 정해 둔 몇 가지 크기만 쓰고, 자리는 그 칸의 1/4 단위로 맞춘다. 화면을 아주 좁게 달라고 해도 칸은 약 2km 보다 작아지지 않는다 —
  // 그러지 않으면 "1명"짜리 묶음의 자리가 곧 그 사람의 정확한 위치라, 들여다본 칸 수를 세는 아래의 제한이 소용없다
  const step = Math.max(0, Math.round(Math.log2(Math.max(view.n - view.s, view.e - view.w) / 6 / CLUSTER_CELL)) || 0);
  const cell = CLUSTER_CELL * 2 ** step;
  const snap = (x: number) => (Math.floor(x / (cell / 4)) + 0.5) * (cell / 4);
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
  const clusters: Cluster[] = [...acc.values()].map(([la, ln, c]) => [snap(la / c), snap(ln / c), c]);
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

/**
 * 지도를 기계로 훑어 여러 지역 사람들의 위치를 통째로 모으는 것을 막는다. 땅을 약 10km 칸으로 나눠, 사람이 보이게 들여다본
 * 새 칸의 수를 사람마다 센다. 보던 곳을 다시 보거나 그 안에서 밀고 당기는 것은 세지 않는다.
 */
const CELL = 0.1;
const CELLS_SOON = 120;
const SOON_MS = 10 * 60_000;
const CELLS_DAY = 600;
const DAY_MS = 24 * 60 * 60_000;
const looked = new Map<string, Map<number, number>>();
setInterval(() => {
  const old = Date.now() - DAY_MS;
  for (const [uid, cells] of looked) {
    for (const [cell, at] of cells) if (at < old) cells.delete(cell);
    if (!cells.size) looked.delete(uid);
  }
}, 10 * 60_000).unref();

function noteCells(uid: string, cells: number[]) {
  const mine = looked.get(uid) ?? looked.set(uid, new Map()).get(uid)!;
  const now = Date.now();
  for (const c of cells) mine.set(c, now);
}
// 연결을 여러 프로세스에 나눠 붙여도 한도가 늘지 않게 함께 센다
io.on('cells', noteCells);

/** 이 네모를 들여다봐도 되는가. 되면 새로 본 칸을 적는다 */
function mayLook(uid: string, b: presence.Box): boolean {
  const mine = looked.get(uid);
  const fresh: number[] = [];
  for (let y = Math.floor(b.s / CELL); y <= Math.floor(b.n / CELL); y++) {
    for (let x = Math.floor(b.w / CELL); x <= Math.floor(b.e / CELL); x++) {
      const cell = (y + 1000) * 10_000 + x + 2000;
      if (!mine?.has(cell)) fresh.push(cell);
    }
  }
  if (!fresh.length) return true;
  const since = Date.now() - SOON_MS;
  let soon = 0;
  for (const at of mine?.values() ?? []) if (at > since) soon++;
  if (soon + fresh.length > CELLS_SOON || (mine?.size ?? 0) + fresh.length > CELLS_DAY) return false;
  noteCells(uid, fresh);
  io.serverSideEmit('cells', uid, fresh);
  return true;
}
const TOO_FAR = '여러 지역을 너무 빠르게 옮겨 다니고 있어요. 잠시 뒤에 다시 봐 주세요';

/** 확대한 단계에서 화면이 담을 수 있는 넓이보다 넓게 달라고 하면 확대하지 않은 것으로 본다 (13단계에서 폭 2,900픽셀까지) */
const MAX_SPAN = 0.5;
/** 지도를 옮길 때 곧바로 다시 그려 주는 간격. 더 잦으면 모아서 한 번 */
const LOOK_MS = 200;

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
      presence.setLocation(uid, p.lat, p.lng, vis, socket.data.phone, socket.data.minor);
      return;
    }
    void db.getPublicUser(uid).then((me) => {
      // 읽는 사이에 비공개로 바꿨거나 나갔으면 올리지 않는다
      const still = visibilityOf.get(uid);
      if (me && still && still !== 'none' && socket.connected) presence.setLocation(uid, p.lat, p.lng, still, socket.data.phone, socket.data.minor, me);
    }, () => undefined);
  }

  listen(socket, 'loc:update', (d: { lat?: unknown; lng?: unknown }) => {
    // 접속하자마자 온 위치는 차단·친구 목록을 다 읽은 다음에 처리한다
    if (socket.data.ready) onLocation(d);
    else socket.data.queue = socket.data.queue.then(() => onLocation(d));
  });

  // 위치 권한을 껐다. 마지막 자리에 남겨 두지 않고 곧바로 내린다. 위치를 알려 온 적이 있는 기기만 보낸다 —
  // 이 연결로 보낸 적이 있는지는 따지지 않는다. 끊겼다 다시 이어진 직후라면 앞의 연결로 보낸 자리가 남아 있다
  listen(socket, 'loc:stop', () => {
    endLocLog(socket);
    if ([...localSockets(uid)].some((s) => s.data.locOn)) return;
    presence.remove(uid);
  });

  let waiting: NodeJS.Timeout | null = null;
  let drawn: MapView | null = null;
  listen(socket, 'map:view', (d: Partial<MapView>) => {
    const v = [d.s, d.w, d.n, d.e, d.zoom] as number[];
    if (!v.every(Number.isFinite)) return; // 숫자가 아닌 것(글자, 객체)도 여기서 걸린다
    let [s, w, n, e] = v;
    s = Math.max(-90, s);
    n = Math.min(90, n);
    if (w > e || e - w >= 360) [w, e] = [-180, 180];
    const tags = Array.isArray(d.tags) ? INTERESTS.filter((t) => d.tags!.includes(t)) : [];
    const view: MapView = { s, w: Math.max(-180, w), n, e: Math.min(180, e), zoom: v[4], ...(tags.length ? { tags } : {}) };
    if (view.n - view.s > MAX_SPAN || view.e - view.w > MAX_SPAN) view.zoom = Math.min(view.zoom, USERS_MIN_ZOOM - 1);
    if (view.zoom >= USERS_MIN_ZOOM && !mayLook(uid, view)) {
      if (!tooFast(uid, 'jump-notice', 1, 30_000)) socket.emit('notice', { text: TOO_FAR });
      return;
    }
    socket.data.view = view;
    socket.data.viewDirty = true;
    if (waiting) return;
    pushMap(socket); // 손가락을 뗀 순간 바로 보이게, 다음 박자를 기다리지 않는다
    drawn = view;
    waiting = setTimeout(() => {
      waiting = null;
      if (socket.connected && socket.data.view !== drawn) pushMap(socket);
    }, LOOK_MS);
  });

  handle(socket, 'people:nearby', (d): { people: NearbyPerson[] } => {
    limit(socket, 'nearby', 20, 60_000, '너무 자주 새로 고치고 있어요. 잠시만요');
    const here = requirePoint(d);
    const tags = Array.isArray(d.tags) ? INTERESTS.filter((t) => d.tags.includes(t)) : [];
    const box = boxAround(here, NEARBY_RADIUS_M);
    if (!mayLook(uid, box)) throw new AppError(TOO_FAR);
    const canSee = sightOf(uid, socket.data.minor, tags);
    const friends = friendsOf.get(uid);
    const people: NearbyPerson[] = [];
    presence.forEachIn(box, (e) => {
      if (!canSee(e)) return;
      const distance = Math.round(distanceM(here, e));
      if (distance <= NEARBY_RADIUS_M) noteView(e.id, uid);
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

// ───────── 내 위치가 누구에게 보였는지
// 위치를 준 사실을 본인이 확인할 수 있게, 핀 하나하나가 누구의 화면에 나갔는지 하루 단위로 남긴다.
// 지도가 움직일 때마다 적으면 DB 가 버티지 못하므로 모았다가 한 번에 적고, 오늘 이미 적은 짝은 다시 적지 않는다.

let viewDay = 0;
let viewSeen = new Set<string>();
let viewQueue: { owner: string; viewer: string; day: number; at: number }[] = [];

function noteView(owner: string, viewer: string) {
  const now = Date.now();
  const day = Math.floor(now / DAY_MS);
  if (day !== viewDay || viewSeen.size > 300_000) {
    viewDay = day;
    viewSeen = new Set();
  }
  const key = `${owner}|${viewer}`;
  if (viewSeen.has(key)) return;
  viewSeen.add(key);
  viewQueue.push({ owner, viewer, day, at: now });
}

export async function flushViews() {
  if (!viewQueue.length) return;
  const rows = viewQueue;
  viewQueue = [];
  try {
    for (let i = 0; i < rows.length; i += 200) await db.locViews.add(rows.slice(i, i + 200));
  } catch (e) {
    console.error('[loc-views]', (e as Error).message);
  }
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

  setInterval(() => void flushViews(), LOC_VIEW_FLUSH_MS).unref();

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
