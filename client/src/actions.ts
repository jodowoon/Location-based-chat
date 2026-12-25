// 사용자가 누른 동작들. 실패하면 이유를 알림 띠로 보여 준다.
import type { InitPayload, Me, Message, PublicUser, ReportReason, Room } from '../../shared/types';
import * as st from './store';
import { serverNow, toast, useStore } from './store';
import { ask, connectSocket, disconnectSocket, loadHistory } from './socket';
import { resizePhoto } from './util';
import { resendLocation, stopGeo } from './geo';
import { releaseDevice } from './push';

const fail = (e: unknown) => toast((e as Error).message, 'error');

// ── 휴대폰 번호로 가입·로그인

async function post(path: string, body: unknown): Promise<{ ok: boolean; data: any }> {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, data: res.ok ? data : { ...data, error: data.error ?? '요청을 처리하지 못했어요' } };
  } catch {
    return { ok: false, data: { error: '서버에 연결할 수 없어요' } };
  }
}

function signIn(token: string) {
  st.setToken(token);
  connectSocket(token);
}

export type CodeSent = { expiresInSec: number; resendInSec: number; devCode?: string };

export async function requestCode(phone: string): Promise<CodeSent | { error: string }> {
  return (await post('/api/auth/request', { phone })).data;
}

/** 이미 가입한 번호면 바로 들어가고('in'), 처음이면 닉네임을 정할 표를 받는다 */
export async function verifyCode(phone: string, code: string): Promise<{ state: 'in' } | { ticket: string } | { error: string }> {
  const { ok, data } = await post('/api/auth/verify', { phone, code });
  if (!ok && data.suspended) useStore.setState({ suspended: data.suspended });
  if (!ok) return data;
  if (data.token) {
    signIn(data.token);
    return { state: 'in' };
  }
  return { ticket: data.ticket };
}

export const AGREE_ALL = { terms: true, privacy: true, location: true, age14: true };

/** 가입을 마친다. 실패하면 이유를 돌려준다 (code 가 underage 면 만 14세 미만) */
export async function signUp(ticket: string, nickname: string, birthDate: string): Promise<{ error: string; code?: string } | null> {
  const { ok, data } = await post('/api/auth/signup', { ticket, nickname, birthDate, agree: AGREE_ALL });
  if (!ok && data.suspended) useStore.setState({ suspended: data.suspended });
  if (!ok) return { error: data.error, code: data.code };
  signIn(data.token);
  return null;
}

/** 약관이 바뀌었거나 동의 기록이 없는 기존 회원의 동의 */
export async function agreeConsent(birthDate: string | null): Promise<{ error: string; code?: string } | null> {
  try {
    const { init } = await ask<{ init: InitPayload }>('consent:agree', { agree: AGREE_ALL, ...(birthDate ? { birthDate } : {}) });
    st.applyInit(init);
    resendLocation();
    return null;
  } catch (e) {
    return { error: (e as Error).message, code: (e as { code?: string }).code };
  }
}

export async function logout() {
  const endpoint = await releaseDevice();
  try {
    await ask('auth:logout', { endpoint });
  } catch {
    /* 연결이 끊겨 있어도 이 기기에서는 나간다 */
  }
  disconnectSocket();
  stopGeo();
  st.resetSession();
}

export async function startChat(peer: PublicUser) {
  try {
    const { room, online } = await ask<{ room: Room; online: boolean }>('room:open', { peerId: peer.id });
    st.upsertRoom(room);
    st.setOnline(peer.id, online);
    enterRoom(room.id);
  } catch (e) {
    fail(e);
  }
}

export function enterRoom(roomId: string) {
  st.openRoom(roomId);
  loadHistory(roomId);
}

let tempId = 0;

export async function sendMessage(roomId: string, body: string) {
  const me = useStore.getState().me;
  if (!me) return;
  const id = --tempId;
  st.addMessage({ id, roomId, senderId: me.id, kind: 'text', body, createdAt: serverNow(), pending: true });
  try {
    const { message, room } = await ask<{ message: Message; room: Room }>('msg:send', { roomId, body });
    st.addMessage(message, id);
    st.upsertRoom(room);
  } catch (e) {
    st.dropMessage(roomId, id);
    fail(e);
  }
}

/** 사진을 줄여서 보낸다. 보내는 동안에는 기기에 있는 사진을 흐리게 미리 보여 준다 */
export async function sendPhoto(roomId: string, file: File) {
  const me = useStore.getState().me;
  if (!me) return;
  let data: string;
  try {
    data = await resizePhoto(file);
  } catch (e) {
    return fail(e);
  }
  const id = --tempId;
  st.addMessage({ id, roomId, senderId: me.id, kind: 'image', body: data, createdAt: serverNow(), pending: true });
  try {
    const { message, room } = await ask<{ message: Message; room: Room }>('msg:send', { roomId, kind: 'image', data });
    st.addMessage(message, id);
    st.upsertRoom(room);
  } catch (e) {
    st.dropMessage(roomId, id);
    fail(e);
  }
}

export async function reportUser(user: PublicUser, reason: ReportReason, detail: string, alsoBlock: boolean): Promise<boolean> {
  try {
    await ask('report', { userId: user.id, reason, detail });
  } catch (e) {
    fail(e);
    return false;
  }
  if (alsoBlock) await ask('block', { userId: user.id }).catch(() => undefined);
  toast(alsoBlock ? '신고하고 차단했어요. 운영자가 확인할게요' : '신고했어요. 운영자가 확인할게요');
  return true;
}

export async function leaveRoom(roomId: string) {
  try {
    await ask('room:leave', { roomId });
  } catch (e) {
    fail(e);
  }
}

export async function requestFriend(user: PublicUser) {
  try {
    const { state } = await ask<{ state: 'sent' | 'friends' }>('friend:request', { userId: user.id });
    if (state === 'sent') {
      st.addRequestOut(user.id);
      toast('친구 요청을 보냈어요');
    }
  } catch (e) {
    fail(e);
  }
}

const simple = (event: string) => async (userId: string) => {
  try {
    await ask(event, { userId });
  } catch (e) {
    fail(e);
  }
};

export const acceptFriend = simple('friend:accept');
export const declineFriend = simple('friend:decline');
export const cancelFriendRequest = simple('friend:cancel');
export const removeFriend = simple('friend:remove');
export const unblockUser = simple('unblock');

export async function blockUser(user: PublicUser) {
  try {
    await ask('block', { userId: user.id });
    st.closeProfile();
    toast(`${user.nickname}님을 차단했어요`);
  } catch (e) {
    fail(e);
  }
}

export async function updateProfile(patch: {
  nickname?: string;
  bio?: string;
  avatar?: string | null;
  shareLocation?: boolean;
}): Promise<boolean> {
  try {
    const { me } = await ask<{ me: Me }>('profile:update', patch);
    useStore.setState({ me });
    if (patch.shareLocation) resendLocation();
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

export async function deleteAccount() {
  try {
    await ask('account:delete');
  } catch (e) {
    fail(e);
    return;
  }
  await releaseDevice();
  disconnectSocket();
  stopGeo();
  st.resetSession();
}
