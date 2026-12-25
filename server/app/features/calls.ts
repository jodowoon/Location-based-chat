// 통화. 상대가 수락하기 전에는 어떤 연결 정보도 오가지 않는다. 상태는 DB 에 있어 어느 프로세스에서든 이어받을 수 있다.
import crypto from 'node:crypto';
import { CALL_GRACE_MS, CALL_RING_MS, STUN_URLS, TURN_CREDENTIAL, TURN_SECRET, TURN_URLS, TURN_USERNAME } from '../../config';
import * as db from '../../db';
import * as push from '../../push';
import type { CallKind, CallLog, IceServer, PublicUser } from '../../../shared/types';
import { enqueue, handle, io, limit, listen, requireUser, toUser, tooFast, userRoom, type S } from '../io';
import { AppError, newId } from '../validate';

/** 통화를 잇는 데 쓸 서버들. 중계 서버의 암호는 하루만 쓸 수 있으므로 접속할 때뿐 아니라 통화할 때마다 새로 준다 */
export function iceServersFor(uid: string): IceServer[] {
  const list: IceServer[] = STUN_URLS.length ? [{ urls: STUN_URLS }] : [];
  if (!TURN_URLS.length) return list;
  if (TURN_SECRET) {
    // coturn 의 use-auth-secret 방식
    const username = `${Math.floor(Date.now() / 1000) + 24 * 3600}:${uid}`;
    const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
    list.push({ urls: TURN_URLS, username, credential });
  } else if (TURN_USERNAME) list.push({ urls: TURN_URLS, username: TURN_USERNAME, credential: TURN_CREDENTIAL });
  return list;
}

const ringTimers = new Map<string, NodeJS.Timeout>();
/** 건 사람마다 알림 하나: 울리는 알림을 '부재중 전화'가 덮어쓴다 */
const callTag = (fromId: string) => `call:${fromId}`;
export const iconOf = (u: PublicUser) => (u.avatar ? { icon: u.avatar } : {});

const callOf = async (id: unknown) => (typeof id === 'string' ? await db.calls.get(id) : undefined);
const otherSocket = (call: db.CallRow, socketId: string) =>
  socketId === call.from_socket ? call.to_socket : socketId === call.to_socket ? call.from_socket : null;

/** 통화를 잇는 데 쓰는 정보인가. 상대의 화면으로 그대로 가므로 모양과 크기를 본다 (글로만 이루어진 얕은 객체, 64KB 까지) */
function isSignal(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v) || Buffer.isBuffer(v)) return false;
  try {
    return JSON.stringify(v).length <= 64_000;
  } catch {
    return false;
  }
}

export function bind(socket: S) {
  const uid = socket.data.uid;

  handle(socket, 'call:invite', async (d) => {
    const target = await requireUser(d.peerId);
    const kind: CallKind = d.kind === 'video' ? 'video' : 'audio';
    if (target.id === uid) throw new AppError('나에게는 전화를 걸 수 없어요');
    if (await db.isBlockedEither(uid, target.id)) throw new AppError('통화할 수 없는 상대예요');
    // 통화는 대화를 나눈 사이에서만: 지금 대화방에서 서로 한 번씩 말했거나, 이미 친구(친구는 그렇게 대화한 적이 있는 사이)
    if (!(await db.isFriend(uid, target.id)) && !(await db.getRoomBetween(uid, target.id))?.canFriend) {
      throw new AppError('서로 대화를 나눈 뒤에 통화할 수 있어요', 'chat_first');
    }
    // 걸고 끊기를 되풀이해 벨과 부재중 알림으로 괴롭히지 못하게
    limit(socket, `call:${target.id}`, 6, 60_000, '너무 자주 걸고 있어요. 잠시 뒤에 다시 걸어 주세요');
    limit(socket, 'call', 30, 600_000, '너무 자주 걸고 있어요. 잠시 뒤에 다시 걸어 주세요');
    // 접속해 있지 않아도 알림을 켜 둔 상대라면 푸시로 벨을 울린다
    const reachable = (await db.online.has(target.id)) || (await db.listPushSubs(target.id)).length > 0;
    if (!reachable) throw new AppError('상대가 지금 접속해 있지 않아요');

    const id = newId();
    const busy = await db.calls.create({ id, from: uid, to: target.id, kind, fromSocket: socket.id });
    if (busy) throw new AppError(busy === uid ? '이미 통화 중이에요' : '상대가 다른 통화를 하고 있어요');
    ringTimers.set(id, setTimeout(() => void closeCall(id, 'timeout', 'ringing'), CALL_RING_MS));

    const from = (await db.getPublicUser(uid))!;
    toUser(target.id).emit('call:incoming', { callId: id, from, kind });
    const room = await db.getRoomBetween(uid, target.id);
    if (!(await db.online.watching(target.id)) && !(room && (await db.isMuted(room.id, target.id)))) {
      const what = kind === 'video' ? '영상통화가 왔어요' : '음성통화가 왔어요';
      void push.pushToUser(
        target.id,
        { title: from.nickname, body: what, plain: what, tag: callTag(uid), url: '/', call: true, ...iconOf(from) },
        { ttl: Math.ceil(CALL_RING_MS / 1000) },
      );
    }
    return { callId: id, iceServers: iceServersFor(uid) };
  });

  handle(socket, 'call:accept', async (d) => {
    const call = await callOf(d.callId);
    if (!call || call.to_id !== uid || !(await db.calls.accept(call.id, socket.id))) throw new AppError('이미 끝난 통화예요');
    io.to(call.from_socket).emit('call:accepted', { callId: call.id });
    // 같은 계정의 다른 기기에서는 벨을 멈춘다
    socket.to(userRoom(uid)).emit('call:closed', { callId: call.id, reason: 'elsewhere' });
    return { iceServers: iceServersFor(uid) };
  });

  handle(socket, 'call:reject', async (d) => {
    const call = await callOf(d.callId);
    if (call && call.to_id === uid) await closeCall(call.id, 'rejected', 'ringing');
  });

  handle(socket, 'call:end', async (d) => {
    const call = await callOf(d.callId);
    if (!call || (call.from_id !== uid && call.to_id !== uid)) return;
    await closeCall(call.id, call.state === 'ringing' && call.from_id === uid ? 'canceled' : 'ended');
  });

  // 연결이 끊겼다가 다시 붙은 기기가 하던 통화를 이어받는다
  handle(socket, 'call:resume', async (d) => {
    const call = await callOf(d.callId);
    if (!call || !(await db.calls.resume(call.id, uid, socket.id))) throw new AppError('이미 끝난 통화예요', 'call_over');
    const mine = call.from_id === uid;
    const other = mine ? call.to_socket : call.from_socket;
    if (other) io.to(other).emit('call:back', { callId: call.id });
    return { peerGone: !!(mine ? call.to_gone_at : call.from_gone_at), iceServers: iceServersFor(uid) };
  });

  // 같은 줄에 세워 두어 보낸 차례대로 전해진다
  listen(socket, 'call:signal', (d: { callId?: string; data?: unknown }) => {
    if (tooFast(uid, 'signal', 300, 10_000) || !isSignal(d.data)) return;
    enqueue(socket, async () => {
      const call = await callOf(d.callId);
      if (!call || call.state !== 'active') return; // 수락 전에는 중계하지 않는다
      const target = otherSocket(call, socket.id);
      if (target) io.to(target).emit('call:signal', { callId: call.id, data: d.data });
    });
  });
}

type Reason = 'timeout' | 'rejected' | 'canceled' | 'ended' | 'lost';

/** 통화를 끝낸다. ringing: 아직 울리는 중일 때만, gone: 끊긴 사람이 끝내 돌아오지 않았을 때만 */
export async function closeCall(id: string, reason: Reason, only?: 'ringing' | 'gone') {
  const timer = ringTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    ringTimers.delete(id);
  }
  try {
    // 지운 쪽만 줄을 돌려받으므로, 양쪽이 동시에 끊어도 뒤처리는 한 번만 일어난다
    const call = await (only === 'ringing' ? db.calls.endIfRinging(id) : only === 'gone' ? db.calls.endIfGone(id, Date.now() - CALL_GRACE_MS) : db.calls.end(id));
    if (!call) return;
    const payload = { callId: call.id, reason };
    io.to(call.from_socket).emit('call:closed', payload);
    if (call.to_socket) io.to(call.to_socket).emit('call:closed', payload);
    else toUser(call.to_id).emit('call:closed', payload);
    await logCall(call, reason);
  } catch (e) {
    console.error('[call]', e);
  }
}

/** 통화 기록을 두 사람의 대화방에 남긴다 (받지 못한 전화를 나중에 볼 수 있게) */
async function logCall(call: db.CallRow, reason: Reason) {
  const from = await db.getPublicUser(call.from_id);
  if (!from || !(await db.getPublicUser(call.to_id)) || (await db.isBlockedEither(call.from_id, call.to_id))) return;
  // 끊겨서 끝난 통화는 기다린 시간을 빼고 센다
  const endedAt = (reason === 'lost' ? call.from_gone_at ?? call.to_gone_at : null) ?? Date.now();
  const log: CallLog = {
    kind: call.kind,
    result: call.state === 'active' ? 'ended' : reason === 'rejected' ? 'rejected' : 'missed',
    sec: call.accepted_at ? Math.max(1, Math.round((endedAt - call.accepted_at) / 1000)) : 0,
  };
  const r = await db.ensureRoom(newId(), call.from_id, call.to_id);
  const message = await db.addMessage(r.id, call.from_id, { kind: 'call', body: JSON.stringify(log) });
  if (!message) return;
  // 받았거나 거절한 통화는 이미 아는 일이다. 안 읽은 대화로 세지 않는다
  if (log.result !== 'missed') await db.readIfCaughtUp(r.id, call.to_id, message.id, message.createdAt);
  for (const id of [call.from_id, call.to_id]) toUser(id).emit('msg:new', { message, room: await db.getRoom(r.id, id) });
  if (log.result === 'missed' && !(await db.online.watching(call.to_id)) && !(await db.isMuted(r.id, call.to_id))) {
    const what = call.kind === 'video' ? '부재중 영상통화' : '부재중 전화';
    void push.pushToUser(call.to_id, {
      title: from.nickname,
      body: what,
      plain: what,
      tag: callTag(call.from_id),
      url: `/?room=${encodeURIComponent(r.id)}`,
      ...iconOf(from),
    });
  }
}

/** 연결이 끊겼다. 울리는 중이면 끝내고, 통화 중이면 다시 붙을 시간을 준다 */
export async function onSocketGone(socketId: string) {
  for (const call of await db.calls.ofSocket(socketId)) {
    if (call.state === 'ringing') {
      await closeCall(call.id, 'ended');
      continue;
    }
    await db.calls.markGone(call.id, socketId);
    const other = otherSocket(call, socketId);
    if (other) io.to(other).emit('call:gone', { callId: call.id });
  }
}

export async function closeCallsOf(uid: string) {
  const call = await db.calls.ofUser(uid);
  if (call) await closeCall(call.id, 'ended');
}

export async function closeCallsBetween(x: string, y: string) {
  const call = await db.calls.ofUser(x);
  if (call && (call.from_id === y || call.to_id === y)) await closeCall(call.id, 'ended');
}

/** 벨을 울리던 프로세스가 죽어 시간 초과를 놓친 전화와, 끊긴 채 돌아오지 않는 통화를 정리한다 */
let adrift = new Set<string>();
export async function sweepCalls() {
  // 끊긴 것을 아무도 처리하지 못한 통화. 막 다시 붙은 연결은 접속 목록에 조금 늦게 적히므로 두 번 잇달아 보일 때만
  const seen = new Set<string>();
  for (const call of await db.calls.adrift()) {
    seen.add(call.id);
    if (!adrift.has(call.id)) continue;
    for (const id of [call.from_socket, call.to_socket]) if (id && !(await db.online.hasSocket(id))) await db.calls.markGone(call.id, id);
  }
  adrift = seen;
  for (const call of await db.calls.stale(Date.now() - CALL_RING_MS - 5000)) await closeCall(call.id, 'timeout', 'ringing');
  for (const call of await db.calls.gone(Date.now() - CALL_GRACE_MS)) await closeCall(call.id, 'lost', 'gone');
}
