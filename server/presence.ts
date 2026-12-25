// 지금 접속한 사람들의 위치. DB 에 쓰지 않고 메모리에만 둔다 — 초마다 바뀌는 값이라
// 디스크에 닿으면 그것만으로 과부하가 된다. 격자 색인으로 "이 화면 안의 사람"을 빠르게 찾는다.
import type { PublicUser } from '../shared/types';

/** 격자 한 칸 크기(도). 약 2km */
const CELL = 0.02;

export interface Entry {
  id: string;
  lat: number;
  lng: number;
  on: boolean;
  /** 마지막으로 위치가 오거나 접속이 끊긴 시각 */
  at: number;
  key: string;
  p: PublicUser;
  /** 프로필이 바뀔 때마다 올라간다. 보는 쪽이 새 프로필을 받아야 하는지 가린다 */
  pv: number;
  /** 이 프로세스에 붙은 기기가 알려 준 위치인가 (아니면 다른 프로세스가 전해 준 것) */
  local: boolean;
}

/** 프로세스끼리 주고받는 변경 묶음 */
export interface Wire {
  /** [id, 위도, 경도] 가 차례로 이어진 배열 */
  loc: (string | number)[];
  on: string[];
  off: string[];
  rm: string[];
  prof: PublicUser[];
  /** 새로 뜬 프로세스에게 주는 전체 목록: [id, 위도, 경도, 접속(1/0), 시각] 이 이어진 배열 */
  full?: (string | number)[];
}

const outLoc = new Map<string, [number, number]>();
let out: Omit<Wire, 'loc'> = { on: [], off: [], rm: [], prof: [] };

/** 지난번 이후 이 프로세스에서 생긴 변경을 꺼낸다. 없으면 null */
export function takeOutbox(): Wire | null {
  if (!outLoc.size && !out.on.length && !out.off.length && !out.rm.length && !out.prof.length) return null;
  const loc: (string | number)[] = [];
  for (const [id, [lat, lng]] of outLoc) loc.push(id, lat, lng);
  outLoc.clear();
  const w: Wire = { loc, ...out };
  out = { on: [], off: [], rm: [], prof: [] };
  return w;
}

export interface Box {
  s: number;
  w: number;
  n: number;
  e: number;
}

const entries = new Map<string, Entry>();
const grid = new Map<string, Set<Entry>>();

const keyOf = (lat: number, lng: number) => `${Math.floor(lat / CELL)}:${Math.floor(lng / CELL)}`;

function place(e: Entry, key: string) {
  if (e.key === key) return;
  unplace(e);
  e.key = key;
  let set = grid.get(key);
  if (!set) grid.set(key, (set = new Set()));
  set.add(e);
}

function unplace(e: Entry) {
  const set = grid.get(e.key);
  if (!set) return;
  set.delete(e);
  if (set.size === 0) grid.delete(e.key);
}

function put(id: string, lat: number, lng: number, p: PublicUser, on: boolean, at: number, local: boolean): void {
  let e = entries.get(id);
  if (!e) {
    e = { id, lat, lng, on, at, key: '', p, pv: 1, local };
    entries.set(id, e);
  }
  e.lat = lat;
  e.lng = lng;
  e.on = on;
  e.at = at;
  e.local = local;
  place(e, keyOf(lat, lng));
}

export function setLocation(id: string, lat: number, lng: number, p: PublicUser): void {
  put(id, lat, lng, p, true, Date.now(), true);
  outLoc.set(id, [lat, lng]);
}

export function setOnline(id: string, on: boolean, relay = true): void {
  const e = entries.get(id);
  if (relay) (on ? out.on : out.off).push(id);
  if (!e) return;
  e.on = on;
  e.at = Date.now();
}

export function setProfile(id: string, p: PublicUser, relay = true): void {
  if (relay) out.prof.push(p);
  const e = entries.get(id);
  if (!e) return;
  e.p = p;
  e.pv++;
}

export function remove(id: string, relay = true): void {
  if (relay) {
    outLoc.delete(id);
    out.rm.push(id);
  }
  const e = entries.get(id);
  if (!e) return;
  unplace(e);
  entries.delete(id);
}

/** 다른 프로세스가 보낸 변경을 반영한다. 처음 보는 사람의 프로필은 loadProfile 로 가져온다 */
export function applyRemote(w: Wire, loadProfile: (id: string) => PublicUser | null): void {
  const now = Date.now();
  const upsert = (id: string, lat: number, lng: number, on: boolean, at: number) => {
    const p = entries.get(id)?.p ?? loadProfile(id);
    if (p) put(id, lat, lng, p, on, at, false);
  };
  for (let i = 0; i + 2 < w.loc.length; i += 3) upsert(w.loc[i] as string, w.loc[i + 1] as number, w.loc[i + 2] as number, true, now);
  if (w.full) {
    for (let i = 0; i + 4 < w.full.length; i += 5) {
      const id = w.full[i] as string;
      if (entries.get(id)?.local) continue; // 내가 직접 받은 위치가 더 새것이다
      upsert(id, w.full[i + 1] as number, w.full[i + 2] as number, w.full[i + 3] === 1, w.full[i + 4] as number);
    }
  }
  for (const id of w.on) setOnline(id, true, false);
  for (const id of w.off) setOnline(id, false, false);
  for (const p of w.prof) setProfile(p.id, p, false);
  for (const id of w.rm) remove(id, false);
}

/** 이 프로세스가 직접 받은 위치 전부 (새로 뜬 프로세스에게 건네준다). size 명씩 나눠서 */
export function* snapshotLocal(size = 2000): Generator<Wire> {
  let full: (string | number)[] = [];
  for (const e of entries.values()) {
    if (!e.local) continue;
    full.push(e.id, e.lat, e.lng, e.on ? 1 : 0, e.at);
    if (full.length >= size * 5) {
      yield { loc: [], on: [], off: [], rm: [], prof: [], full };
      full = [];
    }
  }
  if (full.length) yield { loc: [], on: [], off: [], rm: [], prof: [], full };
}

export const get = (id: string): Entry | undefined => entries.get(id);
export const count = (): number => entries.size;

export function forEachIn(box: Box, fn: (e: Entry) => void): void {
  const y0 = Math.floor(box.s / CELL);
  const y1 = Math.floor(box.n / CELL);
  const x0 = Math.floor(box.w / CELL);
  const x1 = Math.floor(box.e / CELL);
  const cells = (y1 - y0 + 1) * (x1 - x0 + 1);
  const inside = (e: Entry) => e.lat >= box.s && e.lat <= box.n && e.lng >= box.w && e.lng <= box.e;

  // 화면이 넓어 칸 수가 사람 수보다 많으면 사람을 직접 훑는 편이 싸다
  if (cells > entries.size) {
    for (const e of entries.values()) if (inside(e)) fn(e);
    return;
  }
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const set = grid.get(`${y}:${x}`);
      if (!set) continue;
      for (const e of set) if (inside(e)) fn(e);
    }
  }
}

/** 접속이 끊긴 지 오래된 사람을 지도에서 걷어 낸다 */
export function sweep(maxOfflineMs: number): void {
  const cutoff = Date.now() - maxOfflineMs;
  for (const e of entries.values()) {
    if (!e.on && e.at < cutoff) remove(e.id, false); // 모든 프로세스가 같은 기준으로 각자 걷어 낸다
  }
}
