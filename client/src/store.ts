import { create } from 'zustand';
import type { CallKind, Friend, IceServer, InitPayload, MapTiles, Me, Message, PublicUser, Room, Suspended } from '../../shared/types';
import type { LegalDocId } from './legalIndex';

export type Tab = 'map' | 'chats' | 'friends' | 'me';

export interface CallState {
  callId: string | null;
  peer: PublicUser;
  kind: CallKind;
  phase: 'outgoing' | 'incoming' | 'connecting' | 'active';
  startedAt: number | null;
  muted: boolean;
  camOff: boolean;
  /** 영상·소리 줄기가 바뀔 때마다 올라간다 */
  streamVer: number;
}

export interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error' | 'message';
  title?: string;
  user?: PublicUser;
  roomId?: string;
}

export interface Dialog {
  title: string;
  body?: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
}

/** 아직 서버 답을 받지 못한 내 대화는 id 가 음수다 */
export type LocalMessage = Message & { pending?: boolean };

export type Theme = 'system' | 'light' | 'dark';

export interface Position {
  lat: number;
  lng: number;
  acc: number;
}

interface State {
  token: string | null;
  me: Me | null;
  ready: boolean;
  connected: boolean;
  ttlMs: number;
  timeOffset: number;
  iceServers: IceServer[];
  pushKey: string;
  pushState: 'unsupported' | 'needs-install' | 'denied' | 'off' | 'on';
  mapTiles: MapTiles | null;
  theme: Theme;
  /** 이용이 제한된 계정으로 들어오려 했다 */
  suspended: Suspended | null;

  rooms: Record<string, Room>;
  messages: Record<string, LocalMessage[]>;
  typing: Record<string, number>;
  friends: Record<string, Friend>;
  requestsIn: PublicUser[];
  requestsOut: string[];
  blocked: PublicUser[];
  online: Record<string, boolean>;

  tab: Tab;
  openRoomId: string | null;
  profile: PublicUser | null;
  call: CallState | null;
  toasts: Toast[];
  dialog: Dialog | null;
  /** 읽고 있는 약관 */
  legalDoc: LegalDocId | null;
  /** 신고하려는 상대 */
  reporting: PublicUser | null;
  /** 크게 보고 있는 사진 */
  photo: string | null;
  adminOpen: boolean;

  myPos: Position | null;
  geoError: 'denied' | 'unavailable' | null;
  /** 남은 시간 표시를 다시 그리게 하는 박자 */
  clock: number;
}

const TOKEN_KEY = 'locchat.token';
const THEME_KEY = 'locchat.theme';

const savedTheme = (): Theme => {
  const v = localStorage.getItem(THEME_KEY);
  return v === 'light' || v === 'dark' ? v : 'system';
};

const darkQuery = window.matchMedia?.('(prefers-color-scheme: dark)');

/** 고른 화면 모드를 문서에 적용한다. 'system' 이면 기기 설정을 따른다 */
function applyTheme(theme: Theme) {
  const dark = theme === 'dark' || (theme === 'system' && !!darkQuery?.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#15102B' : '#6B4DE6');
}
applyTheme(savedTheme());
darkQuery?.addEventListener?.('change', () => applyTheme(useStore.getState().theme));

export function setTheme(theme: Theme) {
  if (theme === 'system') localStorage.removeItem(THEME_KEY);
  else localStorage.setItem(THEME_KEY, theme);
  applyTheme(theme);
  set({ theme });
}

export const useStore = create<State>()(() => ({
  token: localStorage.getItem(TOKEN_KEY),
  me: null,
  ready: false,
  connected: false,
  ttlMs: 24 * 60 * 60 * 1000,
  timeOffset: 0,
  iceServers: [],
  pushKey: '',
  pushState: 'off',
  mapTiles: null,
  theme: savedTheme(),
  suspended: null,
  rooms: {},
  messages: {},
  typing: {},
  friends: {},
  requestsIn: [],
  requestsOut: [],
  blocked: [],
  online: {},
  tab: 'map',
  openRoomId: null,
  profile: null,
  call: null,
  toasts: [],
  dialog: null,
  legalDoc: null,
  reporting: null,
  photo: null,
  adminOpen: false,
  myPos: null,
  geoError: null,
  clock: Date.now(),
}));

const set = useStore.setState;
const get = useStore.getState;

/** 서버 시계 기준의 지금 */
export const serverNow = () => Date.now() + get().timeOffset;

export function setToken(token: string | null) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
  set({ token });
}

export function resetSession() {
  setToken(null);
  set({
    me: null,
    ready: false,
    connected: false,
    rooms: {},
    messages: {},
    friends: {},
    requestsIn: [],
    requestsOut: [],
    blocked: [],
    online: {},
    tab: 'map',
    openRoomId: null,
    profile: null,
    call: null,
    dialog: null,
    reporting: null,
    photo: null,
    adminOpen: false,
  });
}

// ───────── 알림 띠

let toastSeq = 0;

export function toast(text: string, kind: Toast['kind'] = 'info', extra: Partial<Toast> = {}) {
  const id = ++toastSeq;
  set((s) => ({ toasts: [...s.toasts.slice(-2), { id, text, kind, ...extra }] }));
  setTimeout(() => dismissToast(id), kind === 'message' ? 4500 : 3200);
}

export function dismissToast(id: number) {
  set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

export const confirmDialog = (dialog: Dialog) => set({ dialog });
export const closeDialog = () => set({ dialog: null });

// ───────── 화면 이동

export const setTab = (tab: Tab) => set({ tab });
export const openProfile = (profile: PublicUser) => set({ profile });
export const closeProfile = () => set({ profile: null });
export const openRoom = (openRoomId: string) => set({ openRoomId, profile: null });
export const openLegal = (legalDoc: LegalDocId | null) => set({ legalDoc });
export const openReport = (reporting: PublicUser | null) => set({ reporting, profile: null });
export const openPhoto = (photo: string | null) => set({ photo });
export const openAdmin = (adminOpen: boolean) => set({ adminOpen });
export const closeRoom = () => set({ openRoomId: null });

// ───────── 서버에서 온 소식을 상태에 반영

export function applyInit(p: InitPayload) {
  const online: Record<string, boolean> = {};
  for (const id of p.online) online[id] = true;
  const rooms = Object.fromEntries(p.rooms.map((r) => [r.id, r]));
  set((s) => ({
    me: p.me,
    ready: true,
    connected: true,
    ttlMs: p.ttlMs,
    timeOffset: p.serverTime - Date.now(),
    iceServers: p.iceServers,
    pushKey: p.pushKey,
    mapTiles: p.mapTiles,
    suspended: null,
    rooms,
    // 다시 접속했을 때 사라진 방의 대화는 버린다
    messages: Object.fromEntries(Object.entries(s.messages).filter(([id]) => rooms[id])),
    friends: Object.fromEntries(p.friends.map((f) => [f.id, f])),
    requestsIn: p.requestsIn,
    requestsOut: p.requestsOut,
    blocked: p.blocked,
    online,
    openRoomId: s.openRoomId && rooms[s.openRoomId] ? s.openRoomId : null,
  }));
}

export function upsertRoom(room: Room) {
  set((s) => ({ rooms: { ...s.rooms, [room.id]: room } }));
}

export function patchRoom(roomId: string, patch: Partial<Room>) {
  set((s) => (s.rooms[roomId] ? { rooms: { ...s.rooms, [roomId]: { ...s.rooms[roomId], ...patch } } } : s));
}

export function removeRoom(roomId: string) {
  set((s) => {
    const { [roomId]: _r, ...rooms } = s.rooms;
    const { [roomId]: _m, ...messages } = s.messages;
    return { rooms, messages, openRoomId: s.openRoomId === roomId ? null : s.openRoomId };
  });
}

export function setMessages(roomId: string, list: Message[]) {
  set((s) => {
    const pending = (s.messages[roomId] ?? []).filter((m) => m.pending);
    return { messages: { ...s.messages, [roomId]: [...list, ...pending] } };
  });
}

export function addMessage(m: LocalMessage, replaceId?: number) {
  set((s) => {
    const cur = s.messages[m.roomId];
    if (!cur) return s; // 아직 열어 본 적 없는 방이면 열 때 통째로 받는다
    const rest = replaceId === undefined ? cur : cur.filter((x) => x.id !== replaceId);
    if (rest.some((x) => x.id === m.id)) return { messages: { ...s.messages, [m.roomId]: rest } };
    return { messages: { ...s.messages, [m.roomId]: [...rest, m] } };
  });
}

export function dropMessage(roomId: string, id: number) {
  set((s) => ({ messages: { ...s.messages, [roomId]: (s.messages[roomId] ?? []).filter((m) => m.id !== id) } }));
}

export function setTyping(roomId: string, until: number) {
  set((s) => ({ typing: { ...s.typing, [roomId]: until } }));
}

export function setOnline(id: string, on: boolean) {
  set((s) => ({ online: { ...s.online, [id]: on } }));
}

export function addFriend(friend: Friend, on: boolean) {
  set((s) => ({
    friends: { ...s.friends, [friend.id]: friend },
    requestsIn: s.requestsIn.filter((u) => u.id !== friend.id),
    requestsOut: s.requestsOut.filter((id) => id !== friend.id),
    online: { ...s.online, [friend.id]: on },
  }));
}

export function removeFriend(userId: string) {
  set((s) => {
    const { [userId]: _f, ...friends } = s.friends;
    return { friends };
  });
}

export function addRequestIn(from: PublicUser) {
  set((s) => ({ requestsIn: [from, ...s.requestsIn.filter((u) => u.id !== from.id)] }));
}

export function addRequestOut(userId: string) {
  set((s) => ({ requestsOut: [...s.requestsOut.filter((id) => id !== userId), userId] }));
}

export function clearRequest(userId: string) {
  set((s) => ({
    requestsIn: s.requestsIn.filter((u) => u.id !== userId),
    requestsOut: s.requestsOut.filter((id) => id !== userId),
  }));
}

export function updateUser(u: PublicUser) {
  set((s) => {
    const rooms = { ...s.rooms };
    for (const r of Object.values(rooms)) if (r.peer.id === u.id) rooms[r.id] = { ...r, peer: u };
    return {
      rooms,
      friends: s.friends[u.id] ? { ...s.friends, [u.id]: { ...s.friends[u.id], ...u } } : s.friends,
      requestsIn: s.requestsIn.map((x) => (x.id === u.id ? u : x)),
      profile: s.profile?.id === u.id ? u : s.profile,
    };
  });
}

export function forgetUser(userId: string) {
  for (const r of Object.values(get().rooms)) if (r.peer.id === userId) removeRoom(r.id);
  removeFriend(userId);
  clearRequest(userId);
  set((s) => ({ profile: s.profile?.id === userId ? null : s.profile }));
}

export type FriendState = 'friends' | 'sent' | 'received' | 'none';

/** 통화는 대화를 나눈 사이에서만 걸 수 있다: 친구이거나, 지금 대화방에서 서로 한 번씩 말한 사이 */
export function canCallOf(s: State, userId: string): boolean {
  if (s.friends[userId]) return true;
  return Object.values(s.rooms).some((r) => r.peer.id === userId && r.canFriend);
}

export function friendStateOf(s: State, userId: string): FriendState {
  if (s.friends[userId]) return 'friends';
  if (s.requestsOut.includes(userId)) return 'sent';
  if (s.requestsIn.some((u) => u.id === userId)) return 'received';
  return 'none';
}

// 24시간 규칙을 화면에서도 지킨다: 서버가 지우기 전이라도 시간이 지난 것은 바로 감춘다.
setInterval(() => {
  const s = get();
  if (!s.ready) return;
  const now = serverNow();
  for (const r of Object.values(s.rooms)) if (r.expiresAt <= now) removeRoom(r.id);
  const cutoff = now - s.ttlMs;
  let changed = false;
  const messages: State['messages'] = {};
  for (const [id, list] of Object.entries(get().messages)) {
    const kept = list.filter((m) => m.createdAt > cutoff);
    if (kept.length !== list.length) changed = true;
    messages[id] = kept;
  }
  set(changed ? { messages, clock: Date.now() } : { clock: Date.now() });
}, 20_000);
