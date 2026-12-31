// 사용자가 누른 동작들. 실패하면 이유를 알림 띠로 보여 준다.
import type { Appeal, Sanction, Suspended, E2eKey, InitPayload, Me, Message, NotifyPrefs, PublicUser, ReplyRef, ReportReason, Room, Visibility } from '../../shared/types';
import * as st from './store';
import { toast, useStore } from './store';
import { enqueue } from './outbox';
import { ask, connectSocket, endSession, loadHistory } from './socket';
import { resizePhoto } from './util';
import { PasskeyCancelled, usePasskey } from './passkey';
import { seal } from './e2e';
import { resendLocation } from './geo';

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

export type CodeSent = { requestId: string; expiresInSec: number; resendInSec: number; devCode?: string };

/** 다시 받을 때는 앞서 받은 requestId 를 함께 보내, 늦게 온 첫 문자의 번호가 아니라 새 번호만 쓰게 한다 */
export async function requestCode(phone: string, requestId?: string): Promise<CodeSent | { error: string }> {
  return (await post('/api/auth/request', { phone, requestId })).data;
}

/** 새 기기에서 무엇으로 확인할 수 있는가 */
export interface SecondMethods {
  pin: boolean;
  totp: boolean;
  passkey: boolean;
}
export type Entered = { state: 'in' } | { ticket: string } | { pinTicket: string; resetAt: number | null; methods?: SecondMethods } | { error: string; code?: string };

/** 서버의 답이 "들어왔다"면 연결까지 하고, 더 물어볼 것이 남았으면 그대로 돌려준다 */
async function enter(path: string, body: object): Promise<Entered> {
  const { ok, data } = await post(path, body);
  if (!ok && data.suspended) useStore.setState({ suspended: data.suspended });
  if (!ok || !data.me) return data;
  signIn();
  return { state: 'in' };
}

/** 이미 가입한 번호면 바로 들어가거나('in') 2단계 비밀번호를 넣을 표를, 처음이면 닉네임을 정할 표를 받는다 */
export const verifyCode = (phone: string, code: string, requestId: string) => enter('/api/auth/verify', { phone, code, requestId });
export const enterPin = (ticket: string, pin: string) => enter('/api/auth/pin', { ticket, pin });
export const enterTotp = (ticket: string, code: string) => enter('/api/auth/totp', { ticket, code });

/** 패스키로 들어온다. 기기의 창을 닫았으면 null */
export async function enterPasskey(ticket: string): Promise<Entered | null> {
  const { ok, data } = await post('/api/auth/passkey/options', { ticket });
  if (!ok) return data;
  if (!data.allow?.length) return { error: '이 주소에서 만든 패스키가 없어요. 패스키를 만든 주소로 열어 주세요' };
  try {
    return await enter('/api/auth/passkey', { ticket, cred: await usePasskey(data) });
  } catch (e) {
    return e instanceof PasskeyCancelled ? null : { error: (e as Error).message };
  }
}

/** 비밀번호를 잊었다. 언제 풀리는지 돌려준다 */
export const askPinReset = async (ticket: string): Promise<{ resetAt: number } | { error: string; code?: string }> => (await post('/api/auth/pin-reset', { ticket })).data;

export const AGREE_ALL = { terms: true, privacy: true, location: true, age14: true };

/** 가입을 마친다. 실패하면 error 에 이유가 있다 (code 가 underage 면 만 14세 미만) */
export const signUp = (ticket: string, nickname: string, birthDate: string) =>
  enter('/api/auth/signup', { ticket, nickname, birthDate, agree: AGREE_ALL });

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
  endSession();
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

export const sendMessage = (roomId: string, body: string, replyTo?: ReplyRef, mentions?: string[]) =>
  enqueue(roomId, { kind: 'text', body, replyTo, ...(mentions?.length ? { mentions } : {}) });

/** 다른 대화방으로 전달한다 */
export async function forwardMessage(id: number, roomIds: string[]): Promise<boolean> {
  try {
    const { sent } = await ask<{ sent: { message: Message; room: Room }[] }>('msg:forward', { id, roomIds }, 40_000);
    for (const { message, room } of sent) {
      st.upsertRoom(room);
      st.addMessage(message);
    }
    toast(sent.length > 1 ? `${sent.length}곳에 전달했어요` : '전달했어요');
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

/** 비밀 메시지를 이 기기에서 잠가 보낸다. 줄을 서지 않고 바로 보낸다 — 잠근 뒤에는 받는 기기를 바꿀 수 없어서다 */
export async function sendSecret(roomId: string, text: string, devices: E2eKey[], replyTo?: ReplyRef): Promise<boolean> {
  const me = useStore.getState().me;
  if (!me) return false;
  try {
    const body = await seal(text, roomId, me.id, devices);
    const { message, room } = await ask<{ message: Message; room: Room }>('msg:send', { roomId, kind: 'secret', body, replyTo: replyTo?.id });
    st.upsertRoom(room);
    st.addMessage(message);
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

export async function createPoll(roomId: string, q: string, options: string[], multi: boolean): Promise<boolean> {
  try {
    const { message, room } = await ask<{ message: Message; room: Room }>('msg:send', { roomId, kind: 'poll', q, options, multi });
    st.upsertRoom(room);
    st.addMessage(message);
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

export async function votePoll(id: number, choices: number[]) {
  try {
    await ask('poll:vote', { id, choices });
  } catch (e) {
    fail(e);
  }
}

export async function closePoll(id: number) {
  try {
    await ask('poll:close', { id });
  } catch (e) {
    fail(e);
  }
}

/** 공지로 건다. id 를 비우면 내린다 */
export async function setNotice(roomId: string, id: number | null) {
  try {
    await ask('group:notice', { roomId, id });
    toast(id === null ? '공지를 내렸어요' : '공지로 걸었어요');
  } catch (e) {
    fail(e);
  }
}

export const translateMessage = async (id: number, to: string) => (await ask<{ text: string }>('msg:translate', { id, to }, 12_000)).text;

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
    // 이미 신고한 상대라도 차단은 할 수 있어야 한다
    if ((e as { code?: string }).code !== 'already' || !alsoBlock) {
      fail(e);
      return false;
    }
  }
  if (alsoBlock) {
    try {
      await ask('block', { userId: user.id });
    } catch {
      toast('신고는 했지만 차단하지 못했어요. 프로필에서 다시 차단해 주세요', 'error');
      return true;
    }
  }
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

/** 계정을 지운다. 2단계 비밀번호를 물은 창에서 불렀으면 틀린 까닭을 돌려준다 */
export async function deleteAccount(pin?: string): Promise<string | null> {
  try {
    await ask('account:delete', { pin });
  } catch (e) {
    if (pin !== undefined) return (e as Error).message;
    // 이 화면이 모르는 사이에 다른 기기에서 비밀번호를 정했다
    if ((e as { code?: string }).code === 'pin_needed') st.openSheet('leave');
    else fail(e);
    return null;
  }
  endSession();
  return null;
}

/** 이용 제한에 대한 이의 제기. 정지된 사람은 로그인할 수 없으므로 정지를 알릴 때 받은 표로 낸다 */
export interface AppealState {
  suspended: Suspended | null;
  sanction: Sanction | null;
  appeal: Appeal | null;
}
export async function appealStatus(ticket: string | undefined): Promise<AppealState | null> {
  const { ok, data } = await post('/api/appeal/status', { ticket });
  return ok ? data : null;
}
export async function sendAppeal(ticket: string | undefined, text: string): Promise<AppealState | string> {
  const { ok, data } = await post('/api/appeal', { ticket, text });
  return ok ? data : (data.error as string);
}
