// 사용자가 누른 동작들. 실패하면 이유를 알림 띠로 보여 준다.
import type { InitPayload, Me, NotifyPrefs, PublicUser, ReplyRef, ReportReason, Room, Visibility } from '../../shared/types';
import * as st from './store';
import { toast, useStore } from './store';
import { clearOutbox, enqueue } from './outbox';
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

function signIn() {
  st.setSignedIn(true);
  connectSocket();
}

export type CodeSent = { expiresInSec: number; resendInSec: number; devCode?: string };

export async function requestCode(phone: string): Promise<CodeSent | { error: string }> {
  return (await post('/api/auth/request', { phone })).data;
}

export type Entered = { state: 'in' } | { ticket: string } | { pinTicket: string; resetAt: number | null } | { error: string };

/** 서버의 답이 "들어왔다"면 연결까지 하고, 더 물어볼 것이 남았으면 그대로 돌려준다 */
async function enter(path: string, body: object): Promise<Entered> {
  const { ok, data } = await post(path, body);
  if (!ok && data.suspended) useStore.setState({ suspended: data.suspended });
  if (!ok || !data.me) return data;
  signIn();
  return { state: 'in' };
}

/** 이미 가입한 번호면 바로 들어가거나('in') 2단계 비밀번호를 넣을 표를, 처음이면 닉네임을 정할 표를 받는다 */
export const verifyCode = (phone: string, code: string) => enter('/api/auth/verify', { phone, code });
export const enterPin = (ticket: string, pin: string) => enter('/api/auth/pin', { ticket, pin });

/** 비밀번호를 잊었다. 언제 풀리는지 돌려준다 */
export const askPinReset = async (ticket: string): Promise<{ resetAt: number } | { error: string }> => (await post('/api/auth/pin-reset', { ticket })).data;

export const AGREE_ALL = { terms: true, privacy: true, location: true, age14: true };

/** 가입을 마친다. 실패하면 error 에 이유가 있다 (code 가 underage 면 만 14세 미만) */
export const signUp = (ticket: string, nickname: string, birthDate: string) =>
  enter('/api/auth/signup', { ticket, nickname, birthDate, agree: AGREE_ALL }) as Promise<Entered & { code?: string }>;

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
  // 로그인 쿠키는 서버만 지울 수 있다. 지우지 못했는데 나간 것처럼 보이면 안 된다
  const { ok } = await post('/api/auth/logout', {});
  if (!ok) return toast('서버에 연결하지 못해 로그아웃하지 못했어요. 잠시 뒤 다시 해 주세요', 'error');
  await releaseDevice();
  disconnectSocket();
  stopGeo();
  clearOutbox();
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

export const sendMessage = (roomId: string, body: string, replyTo?: ReplyRef) => enqueue(roomId, { kind: 'text', body, replyTo });

/** 사진을 줄여서 보낸다. 보내는 동안에는 기기에 있는 사진을 흐리게 미리 보여 준다 */
export async function sendPhoto(roomId: string, file: File, replyTo?: ReplyRef) {
  try {
    enqueue(roomId, { kind: 'image', body: await resizePhoto(file), replyTo });
  } catch (e) {
    fail(e);
  }
}

export const sendVoice = (roomId: string, data: string, sec: number, replyTo?: ReplyRef) => enqueue(roomId, { kind: 'voice', body: data, sec, replyTo });

export async function deleteMessage(id: number) {
  try {
    await ask('msg:delete', { id });
  } catch (e) {
    fail(e);
  }
}

export async function react(id: number, emoji: string) {
  try {
    await ask('msg:react', { id, emoji });
  } catch (e) {
    fail(e);
  }
}

export async function muteRoom(roomId: string, muted: boolean) {
  try {
    await ask('room:mute', { roomId, muted });
    toast(muted ? '이 대화방의 알림을 껐어요' : '이 대화방의 알림을 켰어요');
  } catch (e) {
    fail(e);
  }
}

// ── 동네 단체 대화방

async function enterGroup(event: 'group:create' | 'group:join', data: object): Promise<boolean> {
  try {
    const { room } = await ask<{ room: Room }>(event, data);
    st.upsertRoom(room);
    enterRoom(room.id);
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}
type Point = { lat: number; lng: number };
export const createGroup = (title: string, at: Point) => enterGroup('group:create', { title, lat: at.lat, lng: at.lng });
export const joinGroup = (roomId: string, at: Point) => enterGroup('group:join', { roomId, lat: at.lat, lng: at.lng });

export async function reportUser(user: PublicUser, reason: ReportReason, detail: string, alsoBlock: boolean, roomId?: string): Promise<boolean> {
  try {
    await ask('report', { userId: user.id, reason, detail, roomId });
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
  tags?: string[];
  status?: string;
  visibility?: Visibility;
  notify?: NotifyPrefs;
}): Promise<boolean> {
  try {
    const { me } = await ask<{ me: Me }>('profile:update', patch);
    useStore.setState({ me });
    if (patch.visibility && patch.visibility !== 'none') resendLocation();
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
  clearOutbox();
  st.resetSession();
}
