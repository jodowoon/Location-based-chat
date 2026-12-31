// 지금 접속한 사람들의 위치. DB 에 쓰지 않고 메모리에만 둔다 — 초마다 바뀌는 값이라
// 디스크에 닿으면 그것만으로 과부하가 된다. 격자 색인으로 "이 화면 안의 사람"을 빠르게 찾는다.
import type { PublicUser, Visibility } from '../shared/types';

/** 격자 한 칸 크기(도). 약 2km */
const CELL = 0.02;

/** 위치를 비공개로 둔 사람은 여기에 아예 들어오지 않는다 */
export type Shown = Exclude<Visibility, 'none'>;

export interface Entry {
  id: string;
  lat: number;
  lng: number;
  on: boolean;
  /** 마지막으로 위치가 오거나 접속이 끊긴 시각 */
  at: number;
  key: string;
  /** 누구에게 보이는가 */
  vis: Shown;
  p: PublicUser;
  /** 프로필이 바뀔 때마다 올라간다. 보는 쪽이 새 프로필을 받아야 하는지 가린다 */
  pv: number;
  /** 이 프로세스에 붙은 기기가 알려 준 위치인가 (아니면 다른 프로세스가 전해 준 것) */
  local: boolean;
  /** 휴대폰이 알려 준 위치인가 */
  phone: boolean;
  /** 청소년 보호 대상인가. 보는 쪽에는 보내지 않고, 성인과 청소년을 서로 보이지 않게 가르는 데만 쓴다 */
  minor: boolean;
}

interface Full {
  id: string;
  lat: number;
  lng: number;
  on: boolean;
  at: number;
  vis: Shown;
  p: PublicUser;
  phone: boolean;
  minor?: boolean;
}

/** 프로세스끼리 주고받는 변경 묶음 */
export interface Wire {
  /** 자리만 옮긴 사람: [id, 위도, 경도] 가 차례로 이어진 배열 */
  loc: (string | number)[];
  on: string[];
  off: string[];
  rm: string[];
  prof: PublicUser[];
  /** 처음 나타났거나 공개 범위가 바뀐 사람, 새로 뜬 프로세스에게 주는 전체 목록 */
  full: Full[];
}

const outLoc = new Map<string, [number, number]>();
const outFull = new Map<string, Full>();
const empty = () => ({ on: [] as string[], off: [] as string[], rm: [] as string[], prof: [] as PublicUser[] });
let out = empty();

/** 지난번 이후 이 프로세스에서 생긴 변경을 꺼낸다. 없으면 null */
export function takeOutbox(): Wire | null {
  if (!outLoc.size && !outFull.size && !out.on.length && !out.off.length && !out.rm.length && !out.prof.length) return null;
  const loc: (string | number)[] = [];
  for (const [id, [lat, lng]] of outLoc) loc.push(id, lat, lng);
  const w: Wire = { loc, full: [...outFull.values()], ...out };
  outLoc.clear();
  outFull.clear();
  out = empty();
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

function put(f: Full, local: boolean): void {
  let e = entries.get(f.id);
  if (!e) {
    e = { ...f, minor: !!f.minor, key: '', pv: 1, local };
    entries.set(f.id, e);
  } else {
    if (e.p !== f.p) {
      e.p = f.p;
      e.pv++;
    }
    e.lat = f.lat;
    e.lng = f.lng;
    e.on = f.on;
    e.at = f.at;
    e.vis = f.vis;
    e.phone = f.phone;
    e.minor = !!f.minor;
    e.local = local;
  }
  place(e, keyOf(f.lat, f.lng));
}

/** 휴대폰에서 온 위치를 다른 기기의 것보다 앞세우는 시간 */
const PHONE_FIRST_MS = 60_000;

/** 이 프로세스에 붙은 사람의 위치가 왔다. 처음 보는 사람이면 profile 이 있어야 한다 */
export function setLocation(id: string, lat: number, lng: number, vis: Shown, phone: boolean, minor: boolean, profile?: PublicUser): void {
  const e = entries.get(id);
  const p = e?.p ?? profile;
  if (!p) return;
  // 집에 켜 둔 컴퓨터와 들고 나간 휴대폰이 번갈아 덮어써 지도에서 두 곳을 오가지 않게, 휴대폰이 알려 오는 동안에는 그것만 믿는다
  if (!phone && e?.phone && e.on && Date.now() - e.at < PHONE_FIRST_MS) return;
  // 다른 프로세스가 이 사람을 모를 수 있을 때는 프로필까지 통째로, 이미 알 때는 자리만 보낸다
  const known = !!e && e.local && e.on && e.vis === vis && e.phone === phone;
  const full: Full = { id, lat, lng, on: true, at: Date.now(), vis, p, phone, minor };
  put(full, true);
  if (known && !outFull.has(id)) outLoc.set(id, [lat, lng]);
  else outFull.set(id, full);
}

/** 공개 범위를 바꿨다 (비공개로 바꾸면 remove 를 부른다) */
export function setVisibility(id: string, vis: Shown): void {
  const e = entries.get(id);
  if (!e || e.vis === vis) return;
  e.vis = vis;
  outFull.set(id, { id, lat: e.lat, lng: e.lng, on: e.on, at: e.at, vis, p: e.p, phone: e.phone });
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
    outFull.delete(id);
    out.rm.push(id);
  }
  const e = entries.get(id);
  if (!e) return;
  unplace(e);
  entries.delete(id);
}

/** 다른 프로세스가 보낸 변경을 반영한다 */
export function applyRemote(w: Wire): void {
  const now = Date.now();
  // 지운 것부터: 비공개로 바꿨다가 곧바로 다시 켠 사람은 rm 과 full 이 한 묶음에 함께 온다
  for (const id of w.rm) remove(id, false);
  for (const f of w.full) {
    const cur = entries.get(f.id);
    if (cur?.local && cur.at > f.at) continue; // 내가 직접 받은 위치가 더 새것이다
    put(f, false);
  }
  for (let i = 0; i + 2 < w.loc.length; i += 3) {
    const e = entries.get(w.loc[i] as string);
    if (e) put({ id: e.id, lat: w.loc[i + 1] as number, lng: w.loc[i + 2] as number, on: true, at: now, vis: e.vis, p: e.p, phone: e.phone, minor: e.minor }, false);
  }
  for (const id of w.on) setOnline(id, true, false);
  for (const id of w.off) setOnline(id, false, false);
  for (const p of w.prof) setProfile(p.id, p, false);
}

/** 이 프로세스가 직접 받은 위치 전부 (새로 뜬 프로세스에게 건네준다). size 명씩 나눠서 */
export function* snapshotLocal(size = 1000): Generator<Wire> {
  let full: Full[] = [];
  const wire = (): Wire => ({ loc: [], on: [], off: [], rm: [], prof: [], full });
  for (const e of entries.values()) {
    if (!e.local) continue;
    full.push({ id: e.id, lat: e.lat, lng: e.lng, on: e.on, at: e.at, vis: e.vis, p: e.p, phone: e.phone, minor: e.minor });
    if (full.length >= size) {
      yield wire();
      full = [];
    }
  }
  if (full.length) yield wire();
}

export const get = (id: string): Entry | undefined => entries.get(id);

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

/**
 * 접속이 끊겼거나 위치가 끊긴 지 오래된 사람을 지도에서 걷어 낸다. 접속해 있어도 위치가 오지 않으면(휴대폰은 끄고 위치 권한이 없는
 * 컴퓨터만 켜 둔 때) 예전 자리에 계속 있는 것처럼 보이면 안 된다
 */
export function sweep(maxOfflineMs: number): void {
  const now = Date.now();
  for (const e of entries.values()) {
    if (e.at < now - maxOfflineMs) remove(e.id, false); // 모든 프로세스가 같은 기준으로 각자 걷어 낸다
    else if (e.p.statusUntil && e.p.statusUntil <= now) setProfile(e.id, { ...e.p, status: '', statusUntil: 0 }, false); // 시간이 지난 상태 글
  }
}
