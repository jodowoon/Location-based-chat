import { io, type Socket } from 'socket.io-client';
import type { InitPayload, Message, PublicUser, Room, RoomPatch, Suspended } from '../../shared/types';
import * as st from './store';
import { useStore } from './store';
import { bindCallEvents, onOffline, onOnline } from './call';
import { nameOf, previewOf } from './util';
import { resendLocation } from './geo';
import { restoreOutbox, resumeOutbox } from './outbox';
import { openPending, releaseDevice, reportVisibility, syncPush } from './push';

let socket: Socket | null = null;

export const getSocket = () => socket;

/** 누구인지는 브라우저가 함께 보내는 쿠키로 서버가 안다 */
export function connectSocket() {
  socket?.close();
  // 웹소켓만 쓴다 — 서버가 여러 프로세스로 나뉘어 있어도 연결 하나가 한 프로세스에 그대로 붙는다
  const s = (socket = io({ transports: ['websocket'], reconnectionDelayMax: 4000, randomizationFactor: 0.8 }));

  s.on('connect_error', (err: Error & { data?: { suspended?: Suspended } }) => {
    // 서버가 이 열쇠를 모른다 → 처음 화면으로
    if (err.message === 'unauthorized') {
      s.close();
      st.resetSession();
    } else if (err.message === 'suspended') {
      s.close();
      st.resetSession();
      useStore.setState({ suspended: err.data?.suspended ?? { until: 0, reason: '' } });
    } else if (!s.active) {
      // 서버가 잠시 받지 못했다(점검, 기기를 너무 많이 켬). 이때는 저절로 다시 붙지 않으므로 직접 다시 해 본다
      setTimeout(() => socket === s && s.connect(), 3000 + Math.random() * 2000);
    }
  });
  s.on('disconnect', () => {
    useStore.setState({ connected: false });
    onOffline();
  });

  s.on('init', (p: InitPayload) => {
    st.applyInit(p);
    resendLocation();
    reportVisibility();
    if (p.me.needsConsent || p.me.needsBirthDate) return; // 약관에 동의한 뒤 다시 받는다
    void syncPush();
    openPending();
    onOnline(p.ringing);
    restoreOutbox();
    resumeOutbox();
    const open = useStore.getState().openRoomId;
    if (open) loadHistory(open);
  });

  // 다른 기기에서 약관에 동의했다 → 이 기기도 풀린다
  s.on('consent:done', () => {
    const me = useStore.getState().me;
    if (me && (me.needsConsent || me.needsBirthDate)) s.disconnect().connect();
  });

  s.on('suspended', (d: Suspended) => {
    s.close();
    st.resetSession();
    useStore.setState({ suspended: d });
  });
  s.on('notice', ({ text, security }: { text: string; security?: boolean }) => st.toast(text, 'info', { stay: security }));

  s.on('room:upsert', ({ room }: { room: Room }) => st.upsertRoom(room));

  // 두 사람 대화방은 방 전체(room)가, 단체방은 보낸 사람(from)과 바뀐 것(patch)만 함께 온다
  s.on('msg:new', ({ message, room, from, patch }: { message: Message; room?: Room; from?: PublicUser; patch?: RoomPatch }) => {
    const state = useStore.getState();
    const mine = message.senderId === state.me?.id;
    const watching = state.openRoomId === message.roomId && document.visibilityState === 'visible';
    if (from) st.meet([from]);
    if (room) st.upsertRoom(watching ? { ...room, unread: 0 } : room);
    else if (patch) st.applyPatch(patch, !mine && !watching && message.kind !== 'system');
    st.addMessage(message);
    st.clearTyping(message.roomId, message.senderId);
    if (mine || message.kind === 'system') return;
    if (watching) return send('msg:read', { roomId: message.roomId });
    if (message.kind === 'call' && JSON.parse(message.body).result !== 'missed') return;
    const now = useStore.getState().rooms[message.roomId];
    const who = from ?? now?.peer;
    if (!now || now.muted || !who) return;
    st.toast(from ? `${from.nickname}: ${previewOf(message, false)}` : previewOf(message, false), 'message', { title: nameOf(now), user: who, roomId: now.id });
    navigator.vibrate?.(40);
  });

  s.on('msg:deleted', (d: { roomId: string; id: number; unread?: number }) => st.eraseMessage(d.roomId, d.id, d.unread));
  s.on('msg:reacted', (d: { roomId: string; id: number; reactions: Message['reactions'] }) => st.patchMessage(d.roomId, d.id, { reactions: d.reactions }));

  s.on('msg:read', ({ roomId, at }: { roomId: string; at: number }) => st.patchRoom(roomId, { peerReadAt: at }));
  s.on('room:read', ({ roomId }: { roomId: string }) => st.patchRoom(roomId, { unread: 0 }));
  s.on('room:muted', ({ roomId, muted }: { roomId: string; muted: boolean }) => st.patchRoom(roomId, { muted }));
  s.on('room:meta', ({ roomId, ...meta }: { roomId: string; memberCount: number; ownerId: string | null }) => st.patchRoom(roomId, meta));
  s.on('typing', ({ roomId, userId, name }: { roomId: string; userId: string; name: string }) => st.setTyping(roomId, { until: Date.now() + 3000, userId, name }));

  s.on('room:deleted', ({ roomId, expired, kicked }: { roomId: string; expired?: boolean; kicked?: boolean }) => {
    const { rooms, openRoomId } = useStore.getState();
    const room = rooms[roomId];
    if (kicked && room) st.toast(`'${room.title}' 대화방에서 나오게 됐어요`);
    else if (openRoomId === roomId) st.toast(expired ? '24시간이 지나 대화방이 사라졌어요' : room?.kind === 'group' ? '대화방에서 나왔어요' : '대화방이 사라졌어요');
    st.removeRoom(roomId);
  });

  s.on('friend:request', ({ from }: { from: PublicUser }) => {
    st.addRequestIn(from);
    st.toast(`${from.nickname}님이 친구 요청을 보냈어요`);
  });
  s.on('friend:sent', ({ userId }: { userId: string }) => st.addRequestOut(userId));
  s.on('friend:added', ({ friend, online }) => {
    st.addFriend(friend, online);
    st.toast(`${friend.nickname}님과 친구가 되었어요`);
  });
  s.on('friend:cleared', ({ userId }: { userId: string }) => st.clearRequest(userId));
  s.on('friend:removed', ({ userId }: { userId: string }) => st.removeFriend(userId));
  s.on('blocked:list', ({ blocked }: { blocked: PublicUser[] }) => {
    useStore.setState({ blocked });
    st.hideFromGroups(blocked.map((u) => u.id));
  });

  s.on('user:online', ({ id, on }: { id: string; on: boolean }) => st.setOnline(id, on));
  s.on('user:update', ({ user }: { user: PublicUser }) => st.updateUser(user));
  s.on('user:gone', ({ userId }: { userId: string }) => st.forgetUser(userId));
  s.on('me:update', ({ me }) => useStore.setState({ me }));

  // 다른 기기에서 이 기기를 로그아웃시켰다
  s.on('session:ended', () => {
    s.close();
    void releaseDevice();
    st.resetSession();
    st.toast('다른 기기에서 이 기기를 로그아웃했어요');
  });

  bindCallEvents(s);
}

export function disconnectSocket() {
  socket?.close();
  socket = null;
}

/** 답을 기다리지 않는 전송 */
export function send(event: string, data: unknown = {}) {
  socket?.emit(event, data);
}

/** 답을 받는 요청. 실패하면 사용자에게 보여 줄 말이 담긴 오류를 던진다 */
export async function ask<T = Record<string, any>>(event: string, data: unknown = {}, waitMs = 8000): Promise<T> {
  if (!socket?.connected) throw new Error('연결이 끊겼어요. 잠시 뒤 다시 시도해 주세요');
  let res: any;
  try {
    res = await socket.timeout(waitMs).emitWithAck(event, data);
  } catch {
    throw new Error('응답이 없어요. 연결 상태를 확인해 주세요');
  }
  if (!res?.ok) throw Object.assign(new Error(res?.error ?? '요청을 처리하지 못했어요'), { code: res?.code });
  return res as T;
}

interface HistoryPage {
  messages: Message[];
  more: boolean;
  /** 단체방에서만: 말한 사람들 */
  users?: PublicUser[];
}

export async function loadHistory(roomId: string) {
  try {
    const { messages, more, users } = await ask<HistoryPage>('room:history', { roomId });
    st.meet(users ?? []);
    st.setMessages(roomId, messages, more);
    send('msg:read', { roomId });
    st.patchRoom(roomId, { unread: 0 });
  } catch (e) {
    st.toast((e as Error).message, 'error');
  }
}

let loadingOlder = false;

/** 위로 올렸을 때 그 앞의 대화를 이어서 불러온다 */
export async function loadOlder(roomId: string) {
  const { messages, more } = useStore.getState();
  const first = messages[roomId]?.[0];
  if (loadingOlder || !more[roomId] || !first) return;
  loadingOlder = true;
  try {
    const page = await ask<HistoryPage>('room:history', { roomId, before: first.id });
    st.meet(page.users ?? []);
    st.prependMessages(roomId, page.messages, page.more);
  } catch {
    /* 다시 올리면 또 불러온다 */
  } finally {
    loadingOlder = false;
  }
}
