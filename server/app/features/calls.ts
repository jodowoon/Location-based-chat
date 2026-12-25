// 통화. 상대가 수락하기 전에는 어떤 연결 정보도 오가지 않는다. 상태는 DB 에 있어 어느 프로세스에서든 이어받을 수 있다.
import { CALL_GRACE_MS, CALL_RING_MS } from '../../config';
import * as db from '../../db';
import * as push from '../../push';
import type { CallKind, CallLog, PublicUser } from '../../../shared/types';
import { enqueue, handle, io, requireUser, toUser, tooFast, userRoom, type S } from '../io';
import { AppError, newId } from '../validate';

const ringTimers = new Map<string, NodeJS.Timeout>();
/** 건 사람마다 알림 하나: 울리는 알림을 '부재중 전화'가 덮어쓴다 */
const callTag = (fromId: string) => `call:${fromId}`;
export const iconOf = (u: PublicUser) => (u.avatar ? { icon: u.avatar } : {});

const callOf = async (id: unknown) => (typeof id === 'string' ? await db.calls.get(id) : undefined);
const otherSocket = (call: db.CallRow, socketId: string) =>
  socketId === call.from_socket ? call.to_socket : socketId === call.to_socket ? call.from_socket : null;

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
    // 접속해 있지 않아도 알림을 켜 둔 상대라면 푸시로 벨을 울린다
    const reachable = (await db.online.has(target.id)) || (await db.listPushSubs(target.id)).length > 0;
    if (!reachable) throw new AppError('상대가 지금 접속해 있지 않아요');

    const id = newId();
    const busy = await db.calls.create({ id, from: uid, to: target.id, kind, fromSocket: socket.id });
    if (busy) throw new AppError(busy === uid ? '이미 통화 중이에요' : '상대가 다른 통화를 하고 있어요');
    ringTimers.set(id, setTimeout(() => void closeCall(id, 'timeout', 'ringing'), CALL_RING_MS));

    const from = (await db.getPublicUser(uid))!;
    toUser(target.id).emit('call:incoming', { callId: id, from, kind });
    if (!(await db.online.watching(target.id))) {
      const what = kind === 'video' ? '영상통화가 왔어요' : '음성통화가 왔어요';
      void push.pushToUser(
        target.id,
        { title: from.nickname, body: what, plain: what, tag: callTag(uid), url: '/', call: true, ...iconOf(from) },
        { ttl: Math.ceil(CALL_RING_MS / 1000) },
      );
    }
    return { callId: id };
  });

  handle(socket, 'call:accept', async (d) => {
    const call = await callOf(d.callId);
    if (!call || call.to_id !== uid || !(await db.calls.accept(call.id, socket.id))) throw new AppError('이미 끝난 통화예요');
    io.to(call.from_socket).emit('call:accepted', { callId: call.id });
    // 같은 계정의 다른 기기에서는 벨을 멈춘다
    socket.to(userRoom(uid)).emit('call:closed', { callId: call.id, reason: 'elsewhere' });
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
    return { peerGone: !!(mine ? call.to_gone_at : call.from_gone_at) };
  });

  // 같은 줄에 세워 두어 보낸 차례대로 전해진다
  socket.on('call:signal', (d: { callId?: string; data?: unknown }) => {
    if (socket.data.gated || tooFast(uid, 'signal', 300, 10_000)) return;
    enqueue(socket, async () => {
      const call = await callOf(d?.callId);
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
export async function sweepCalls() {
  for (const call of await db.calls.stale(Date.now() - CALL_RING_MS - 5000)) await closeCall(call.id, 'timeout', 'ringing');
  for (const call of await db.calls.gone(Date.now() - CALL_GRACE_MS)) await closeCall(call.id, 'lost', 'gone');
}
