import { create } from 'zustand';
import type { CallKind, Friend, IceServer, InitPayload, MapTiles, Me, Message, PublicUser, Room, RoomPatch, ServiceNotice, Suspended } from '../../shared/types';
import type { LegalDocId } from './legalIndex';
import { forgetAllMedia, forgetMedia } from './media';
import type { PushState } from './push';

export type Tab = 'map' | 'chats' | 'friends' | 'me';

export interface CallState {
  callId: string | null;
  peer: PublicUser;
  kind: CallKind;
  phase: 'outgoing' | 'incoming' | 'connecting' | 'active';
  startedAt: number | null;
  muted: boolean;
  camOff: boolean;
  /** 어느 쪽 카메라를 쓰고 있나 */
  facing: 'user' | 'environment';
  /** 카메라가 둘 이상이라 바꿀 수 있다 */
  canFlip: boolean;
  /** 통화 중 연결이 흔들렸다. me: 내 쪽이 끊겨 다시 잇는 중, peer: 상대 쪽이 끊겨 기다리는 중 */
  link: 'ok' | 'me' | 'peer';
  /** 영상·소리 줄기가 바뀔 때마다 올라간다 */
  streamVer: number;
  /** 수락을 눌러 마이크를 여는 중이다 */
  answering?: boolean;
}

export interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error' | 'message';
  title?: string;
  user?: PublicUser;
  roomId?: string;
  /** 누를 때까지 떠 있다 */
  stay?: boolean;
  /** 계정 보안에 관한 소식: 로그인한 기기를 볼 수 있는 단추를 단다 */
  security?: boolean;
}

export interface Dialog {
  title: string;
  body?: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
}

/** 아직 서버에 올라가지 않은 내 메시지 (id 는 음수). 연결이 끊기거나 앱을 닫아도 남아 있다가 다시 보낸다 */
export interface Unsent extends Message {
  clientId: string;
  state: 'sending' | 'failed';
  /** 왜 못 보냈는지 */
  why?: string;
}
export type AnyMessage = Message & Partial<Pick<Unsent, 'state' | 'why'>>;

export interface Typing {
  until: number;
  userId: string;
  name: string;
}

/** 아래에서 올라오는 창 가운데 지금 열린 것 */
export type Sheet = 'people' | 'groups' | 'tags' | 'visibility' | 'devices' | 'members' | 'pin' | 'leave' | 'lock' | 'locviews' | null;

export type Theme = 'system' | 'light' | 'dark';

export interface Position {
  lat: number;
  lng: number;
  acc: number;
}

interface State {
  /** 이 기기에서 로그인했다. 열쇠 자체는 화면 코드가 읽을 수 없는 쿠키에 있다 */
  signedIn: boolean;
  me: Me | null;
  ready: boolean;
  connected: boolean;
  /** 처음 화면을 열지 못하고 있는 까닭 */
  stuck: 'too_many' | 'offline' | 'maintenance' | null;
  /** 서비스 알림 띠 (점검 안내 등) */
  service: ServiceNotice | null;
  ttlMs: number;
  timeOffset: number;
  iceServers: IceServer[];
  relayOnly: boolean;
  pushKey: string;
  pushState: PushState;
  mapTiles: MapTiles | null;
  /** 번역을 쓸 수 있다 */
  canTranslate: boolean;
  theme: Theme;
  /** 이용이 제한된 계정으로 들어오려 했다 */
  suspended: Suspended | null;

  rooms: Record<string, Room>;
  messages: Record<string, Message[]>;
  /** 위로 더 불러올 지난 대화가 있는 방 */
  more: Record<string, boolean>;
  unsent: Unsent[];
  typing: Record<string, Typing>;
  /** 단체방에서 만난 사람들 */
  people: Record<string, PublicUser>;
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
  /** 신고하려는 상대. roomId 는 단체방에서 신고할 때만 */
  reporting: { user: PublicUser; roomId?: string } | null;
  sheet: Sheet;
  /** 지도와 주변 목록에서 보려는 관심사. 비어 있으면 모두 */
  tagFilter: string[];
  /** 크게 보고 있는 사진 */
  photo: string | null;
  /** 받지 못한 사진·음성을 다시 받아 보라고 누른 횟수 */
  mediaTry: number;
  adminOpen: boolean;

  myPos: Position | null;
  geoError: 'denied' | 'unavailable' | null;
  /** 남은 시간 표시를 다시 그리게 하는 박자 */
  clock: number;
}

const SIGNED_KEY = 'locchat.in';
localStorage.removeItem('locchat.token'); // 예전에는 열쇠를 여기에 두었다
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
  signedIn: localStorage.getItem(SIGNED_KEY) === '1',
  me: null,
  ready: false,
  service: null,
  connected: false,
  stuck: null,
  ttlMs: 24 * 60 * 60 * 1000,
  timeOffset: 0,
  iceServers: [],
  relayOnly: false,
  pushKey: '',
  pushState: 'off',
  mapTiles: null,
  canTranslate: false,
  theme: savedTheme(),
  suspended: null,
  rooms: {},
  messages: {},
  more: {},
  unsent: [],
  typing: {},
  people: {},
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
  sheet: null,
  tagFilter: [],
  photo: null,
  mediaTry: 0,
  adminOpen: false,
  myPos: null,
  geoError: null,
  clock: Date.now(),
}));

const set = useStore.setState;
const get = useStore.getState;

/** 서버 시계 기준의 지금 */
export const serverNow = () => Date.now() + get().timeOffset;

export function setSignedIn(signedIn: boolean) {
  if (signedIn) localStorage.setItem(SIGNED_KEY, '1');
  else localStorage.removeItem(SIGNED_KEY);
  set({ signedIn });
}

export function resetSession() {
  setSignedIn(false);
  forgetAllMedia();
  set({
    me: null,
    ready: false,
  service: null,
    connected: false,
    stuck: null,
    rooms: {},
    messages: {},
    more: {},
    unsent: [],
    typing: {},
    people: {},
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
    sheet: null,
    tagFilter: [],
    photo: null,
    adminOpen: false,
    toasts: [],
    myPos: null,
    geoError: null,
  });
}

// ───────── 알림 띠

let toastSeq = 0;

export function toast(text: string, kind: Toast['kind'] = 'info', extra: Partial<Toast> = {}) {
  // 꼭 읽어야 하는 것은 새 알림에 밀려나지 않고, 다시 접속해도 두 번 뜨지 않는다
  if (extra.stay && get().toasts.some((t) => t.stay && t.text === text)) return;
  const id = ++toastSeq;
  set((s) => ({ toasts: [...s.toasts.filter((t) => t.stay), ...s.toasts.filter((t) => !t.stay).slice(-2), { id, text, kind, ...extra }] }));
  if (!extra.stay) setTimeout(() => dismissToast(id), kind === 'message' ? 4500 : 3200);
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
export const openRoom = (openRoomId: string) => set({ openRoomId, profile: null, sheet: null });
export const openSheet = (sheet: Sheet) => set({ sheet });
export const setTagFilter = (tagFilter: string[]) => set({ tagFilter });
export const openLegal = (legalDoc: LegalDocId | null) => set({ legalDoc });
/** 단체방을 보고 있을 때 신고하면 그 방에서 한 말이 함께 전달된다 */
export const openReport = (user: PublicUser | null) =>
  set((s) => {
    const room = s.openRoomId ? s.rooms[s.openRoomId] : undefined;
    return { reporting: user && { user, ...(room?.kind === 'group' ? { roomId: room.id } : {}) }, profile: null };
  });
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
    stuck: null,
    service: p.service ?? null,
    ttlMs: p.ttlMs,
    timeOffset: p.serverTime - Date.now(),
    iceServers: p.iceServers,
    relayOnly: p.relayOnly,
    pushKey: p.pushKey,
    mapTiles: p.mapTiles,
    canTranslate: p.translate,
    suspended: null,
    rooms,
    // 다시 접속했을 때 사라진 방의 대화는 버린다
    messages: Object.fromEntries(Object.entries(s.messages).filter(([id]) => rooms[id])),
    unsent: s.unsent.filter((m) => rooms[m.roomId]),
    friends: Object.fromEntries(p.friends.map((f) => [f.id, f])),
    requestsIn: p.requestsIn,
    requestsOut: p.requestsOut,
    blocked: p.blocked,
    online,
    openRoomId: s.openRoomId && rooms[s.openRoomId] ? s.openRoomId : null,
  }));
}

/** 단체방에 온 메시지: 방 전체를 다시 받지 않고 바뀐 것만 받는다. 안 읽은 개수는 여기서 센다 */
export function applyPatch({ id, ...patch }: RoomPatch, countUnread: boolean) {
  set((s) => {
    const room = s.rooms[id];
    if (!room) return s;
    return { rooms: { ...s.rooms, [id]: { ...room, ...patch, unread: countUnread ? room.unread + 1 : room.unread } } };
  });
}

export function upsertRoom(room: Room) {
  set((s) => ({ rooms: { ...s.rooms, [room.id]: room } }));
}

export function patchRoom(roomId: string, patch: Partial<Room>) {
  set((s) => (s.rooms[roomId] ? { rooms: { ...s.rooms, [roomId]: { ...s.rooms[roomId], ...patch } } } : s));
}

export function removeRoom(roomId: string) {
  forgetMedia(get().messages[roomId]);
  set((s) => {
    const { [roomId]: _r, ...rooms } = s.rooms;
    const { [roomId]: _m, ...messages } = s.messages;
    const open = s.openRoomId === roomId;
    return {
      rooms,
      messages,
      unsent: s.unsent.filter((m) => m.roomId !== roomId),
      openRoomId: open ? null : s.openRoomId,
      sheet: open && s.sheet === 'members' ? null : s.sheet,
    };
  });
}

/** 가장 최근 쪽을 새로 받았다. 이미 올라간 것이 밝혀진 메시지는 보내는 목록에서 뺀다 */
export function setMessages(roomId: string, list: Message[], more: boolean) {
  const landed = new Set(list.map((m) => m.clientId).filter(Boolean));
  set((s) => ({
    messages: { ...s.messages, [roomId]: list },
    more: { ...s.more, [roomId]: more },
    unsent: s.unsent.filter((m) => !landed.has(m.clientId)),
  }));
}

/** 위로 올려 더 불러온 지난 대화 */
export function prependMessages(roomId: string, list: Message[], more: boolean) {
  set((s) => {
    const cur = s.messages[roomId] ?? [];
    const have = new Set(cur.map((m) => m.id));
    return { messages: { ...s.messages, [roomId]: [...list.filter((m) => !have.has(m.id)), ...cur] }, more: { ...s.more, [roomId]: more } };
  });
}

/** 번호 차례를 지켜 끼워 넣는다 (내가 보낸 것의 답과 상대의 메시지는 앞뒤가 바뀌어 올 수 있다) */
export function addMessage(m: Message) {
  set((s) => {
    const unsent = m.clientId ? s.unsent.filter((x) => x.clientId !== m.clientId) : s.unsent;
    const cur = s.messages[m.roomId];
    if (!cur || cur.some((x) => x.id === m.id)) return { unsent }; // 아직 열어 본 적 없는 방이면 열 때 통째로 받는다
    let at = cur.length;
    while (at > 0 && cur[at - 1].id > m.id) at--;
    return { unsent, messages: { ...s.messages, [m.roomId]: [...cur.slice(0, at), m, ...cur.slice(at)] } };
  });
}

export function dropUnsent(clientId: string) {
  set((s) => ({ unsent: s.unsent.filter((m) => m.clientId !== clientId) }));
}

/** 투표의 표가 바뀌었다. 다른 사람이 투표한 소식에는 내 표가 실려 오지 않으므로 내 것은 그대로 둔다 */
export function patchPoll(roomId: string, id: number, poll: Partial<NonNullable<Message['poll']>>) {
  set((s) => {
    const cur = s.messages[roomId];
    return cur ? { messages: { ...s.messages, [roomId]: cur.map((m) => (m.id === id && m.poll ? { ...m, poll: { ...m.poll, ...poll } } : m)) } } : s;
  });
}

export function patchMessage(roomId: string, id: number, patch: Partial<Message>) {
  set((s) => {
    const cur = s.messages[roomId];
    return cur ? { messages: { ...s.messages, [roomId]: cur.map((m) => (m.id === id ? { ...m, ...patch } : m)) } } : s;
  });
}

/** 보낸 사람이 지웠다. 그 메시지에 달린 답장 속의 글도 함께 가린다 */
export function eraseMessage(roomId: string, id: number, unread?: number, unseen = false) {
  const cur = get().messages[roomId];
  forgetMedia(cur?.filter((m) => m.id === id));
  set((s) => {
    const room = s.rooms[roomId];
    const erased = { kind: 'deleted' as const, body: '', sec: undefined, reactions: undefined, replyTo: undefined };
    return {
      ...(cur
        ? {
            messages: {
              ...s.messages,
              [roomId]: cur.map((m) =>
                m.id === id ? { ...m, ...erased } : m.replyTo?.id === id ? { ...m, replyTo: { ...m.replyTo, kind: 'deleted' as const, body: '' } } : m,
              ),
            },
          }
        : {}),
      ...(room
        ? {
            rooms: {
              ...s.rooms,
              [roomId]: {
                ...room,
                unread: unread ?? Math.max(0, room.unread - (unseen ? 1 : 0)),
                lastMessage: room.lastMessage?.id === id ? { ...room.lastMessage, ...erased } : room.lastMessage,
              },
            },
          }
        : {}),
    };
  });
}

export function setTyping(roomId: string, typing: Typing) {
  set((s) => ({ typing: { ...s.typing, [roomId]: typing } }));
}

export function clearTyping(roomId: string, userId: string) {
  set((s) => (s.typing[roomId]?.userId === userId ? { typing: { ...s.typing, [roomId]: { ...s.typing[roomId], until: 0 } } } : s));
}

export function meet(users: PublicUser[]) {
  if (users.length) set((s) => ({ people: { ...s.people, ...Object.fromEntries(users.map((u) => [u.id, u])) } }));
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
    for (const r of Object.values(rooms)) if (r.peer?.id === u.id) rooms[r.id] = { ...r, peer: u };
    return {
      rooms,
      people: s.people[u.id] ? { ...s.people, [u.id]: u } : s.people,
      friends: s.friends[u.id] ? { ...s.friends, [u.id]: { ...s.friends[u.id], ...u } } : s.friends,
      requestsIn: s.requestsIn.map((x) => (x.id === u.id ? u : x)),
      profile: s.profile?.id === u.id ? u : s.profile,
    };
  });
}

export function forgetUser(userId: string) {
  for (const r of Object.values(get().rooms)) if (r.peer?.id === userId) removeRoom(r.id);
  hideFromGroups([userId]);
  removeFriend(userId);
  clearRequest(userId);
  set((s) => ({ profile: s.profile?.id === userId ? null : s.profile }));
}

/** 탈퇴했거나 차단한 사람의 말을 단체방에서 걷어 낸다 */
export function hideFromGroups(userIds: string[]) {
  set((s) => {
    const messages = { ...s.messages };
    for (const [id, list] of Object.entries(messages)) {
      if (s.rooms[id]?.kind === 'group') messages[id] = list.filter((m) => m.kind === 'system' || !userIds.includes(m.senderId));
    }
    return { messages };
  });
}

/** 쓴 지 24시간이 지난 상태는 보이지 않는다 */
export const statusOf = (u: Pick<PublicUser, 'status' | 'statusUntil'>) => (u.status && u.statusUntil > serverNow() ? u.status : '');

export type FriendState = 'friends' | 'sent' | 'received' | 'none';

/** 통화는 대화를 나눈 사이에서만 걸 수 있다: 친구이거나, 지금 대화방에서 서로 한 번씩 말한 사이 */
export function canCallOf(s: State, userId: string): boolean {
  if (s.friends[userId]) return true;
  return Object.values(s.rooms).some((r) => r.peer?.id === userId && r.canFriend);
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
  const expired = Object.values(get().messages).flatMap((list) => list.filter((m) => m.createdAt <= cutoff));
  forgetMedia(expired);
  set((cur) => ({
    clock: Date.now(),
    ...(expired.length
      ? { messages: Object.fromEntries(Object.entries(cur.messages).map(([id, list]) => [id, list.filter((m) => m.createdAt > cutoff)])) }
      : {}),
    ...(cur.unsent.some((m) => m.createdAt <= cutoff) ? { unsent: cur.unsent.filter((m) => m.createdAt > cutoff) } : {}),
  }));
}, 20_000);
