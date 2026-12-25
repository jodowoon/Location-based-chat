// 대화방과 대화. 두 사람 대화방과 동네 단체방이 같은 길을 쓰고, 다른 것만 갈라진다.
import * as db from '../../db';
import * as moderation from '../../moderation';
import * as push from '../../push';
import * as storage from '../../storage';
import { HISTORY_PAGE, MESSAGE_MAX, REACTIONS, VOICE_MAX_SEC } from '../../../shared/types';
import type { Message } from '../../../shared/types';
import { audience, counters, emitTo, handle, hiddenOf, io, limit, listen, peerOf, requireRoom, requireUser, toUser, tooFast, userRoom, type S } from '../io';
import { saveChatPhoto, saveVoice } from '../media';
import { AppError, chars, newId } from '../validate';
import { iconOf } from './calls';
import { leaveGroup } from './groups';

/** 알림과 답장에 보일 한 줄 */
const summary = (m: Message) =>
  m.kind === 'image' ? '사진을 보냈어요' : m.kind === 'voice' ? '음성 메시지를 보냈어요' : chars(m.body) > 80 ? `${[...m.body].slice(0, 80).join('')}…` : m.body;

/** 새 메시지를 그 방 사람들에게 전한다. 앱을 보고 있지 않은 사람에게는 푸시로 */
async function deliver(socket: S, r: db.RoomInfo, message: Message) {
  const uid = socket.data.uid;
  const from = (await db.getPublicUser(uid))!;
  const others = audience(r, uid);

  if (r.kind === 'group') {
    const send = (ids: string[], m: Message) => emitTo(ids, 'msg:new', { message: m, from, patch: db.patchOf(m) });
    if (message.replyTo) {
      // 인용한 글을 볼 수 없는 사람(그 뒤에 들어왔거나 그 사람과 차단한 사이)에게는 인용을 비워서 보낸다
      const can = new Set(await db.viewersOf(message.replyTo.id));
      send(others.filter((id) => can.has(id)), message);
      send(others.filter((id) => !can.has(id)), { ...message, replyTo: { ...message.replyTo, kind: 'deleted', body: '' } });
    } else send(others, message);
    socket.to(userRoom(uid)).emit('msg:new', { message, from, patch: db.patchOf(message) });
  } else {
    for (const id of others) toUser(id).emit('msg:new', { message, room: await db.getRoom(r.id, id) });
    // 처음 말을 건넨 순간부터 상대가 내 접속 여부를 알 수 있다
    if (!r.canFriend) emitTo(others, 'user:online', { id: uid, on: true });
  }

  const targets = (await db.pushTargets(r.id, uid)).filter((id) => others.includes(id));
  if (!targets.length) return;
  const payload: push.PushPayload = {
    title: r.kind === 'group' ? r.title : from.nickname,
    body: r.kind === 'group' ? `${from.nickname}: ${summary(message)}` : summary(message),
    plain: '새 메시지가 왔어요',
    tag: `room:${r.id}`,
    url: `/?room=${encodeURIComponent(r.id)}`,
    ...iconOf(from),
  };
  for (const id of targets) void push.pushToUser(id, payload, { topic: push.topicOf(r.id) });
}

export function bind(socket: S) {
  const uid = socket.data.uid;
  const toMyOthers = () => socket.to(userRoom(uid));

  handle(socket, 'room:open', async (d) => {
    const peer = await requireUser(d.peerId);
    if (peer.id === uid) throw new AppError('나에게는 대화를 걸 수 없어요');
    if (await db.isBlockedEither(uid, peer.id)) throw new AppError('대화할 수 없는 상대예요');
    if (!(await db.getRoomBetween(uid, peer.id))) limit(socket, 'open', 60, 3_600_000, '새 대화를 너무 많이 열었어요. 잠시 뒤에 다시 해 주세요');
    const r = await db.ensureRoom(newId(), uid, peer.id);
    const room = await db.getRoom(r.id, uid);
    // 같은 계정의 다른 기기에도 방이 생기게
    toMyOthers().emit('room:upsert', { room });
    return { room, online: (await db.mayKnowOnline(uid, peer.id)) && (await db.online.has(peer.id)) };
  });

  handle(socket, 'room:history', async (d) => {
    const r = await requireRoom(d.roomId, uid);
    const before = Number.isSafeInteger(d.before) && d.before > 0 ? d.before : undefined;
    const size = Number.isSafeInteger(d.limit) ? Math.min(Math.max(1, d.limit), HISTORY_PAGE) : HISTORY_PAGE;
    const page = await db.listMessages(r.id, uid, before, size);
    if (r.kind !== 'group') return page;
    // 단체방에는 이미 나간 사람의 말도 남아 있으므로, 누가 한 말인지 함께 알려 준다
    const ids = new Set(page.messages.flatMap((m) => (m.replyTo ? [m.senderId, m.replyTo.senderId] : [m.senderId])));
    for (const id of hiddenOf.get(uid) ?? []) ids.delete(id);
    const users = (await Promise.all([...ids].map((id) => db.getPublicUser(id)))).filter((u) => u !== null);
    return { ...page, users };
  });

  handle(socket, 'msg:send', async (d) => {
    const r = await requireRoom(d.roomId, uid);
    if (r.kind === 'direct' && (await db.isBlockedEither(uid, peerOf(r, uid)))) throw new AppError('대화할 수 없는 상대예요');

    // 답을 받기 전에 끊긴 기기가 다시 보낸 것이면, 이미 올라간 그 메시지로 답한다
    const clientId = typeof d.clientId === 'string' && /^[\w-]{8,40}$/.test(d.clientId) ? d.clientId : null;
    const already = async () => {
      const message = clientId ? await db.findByClientId(r.id, uid, clientId) : null;
      return message ? { message, room: await db.getRoom(r.id, uid) } : null;
    };
    const sent = await already();
    if (sent) return sent;

    limit(socket, 'msg', 30, 10_000, '너무 빠르게 보내고 있어요. 잠시만요');
    const m: db.NewMessage = { kind: 'text', body: '', clientId };
    if (d.kind === 'image') {
      limit(socket, 'photo', 8, 60_000, '사진을 너무 빠르게 보내고 있어요. 잠시만요');
      m.kind = 'image';
      m.body = await saveChatPhoto(d.data);
    } else if (d.kind === 'voice') {
      limit(socket, 'voice', 10, 60_000, '음성을 너무 빠르게 보내고 있어요. 잠시만요');
      m.kind = 'voice';
      m.sec = Math.min(VOICE_MAX_SEC, Math.max(1, Math.round(Number(d.sec) || 1)));
      m.body = await saveVoice(d.data);
    } else {
      const text = typeof d.body === 'string' ? d.body.trim() : '';
      if (!text) throw new AppError('보낼 내용을 입력해 주세요');
      if (chars(text) > MESSAGE_MAX) throw new AppError(`한 번에 ${MESSAGE_MAX}자까지 보낼 수 있어요`);
      m.body = moderation.mask(text);
    }
    if (Number.isSafeInteger(d.replyTo)) {
      const target = await db.getMessageFor(uid, d.replyTo);
      // 그 사이 지워졌으면 답장 표시 없이 보낸다
      if (target?.roomId === r.id && !['system', 'deleted'].includes(target.kind)) m.replyTo = target.id;
    }

    const message = await db.addMessage(r.id, uid, m).catch(async (e) => {
      // 저장하는 사이에 방이 사라졌다. 방금 올린 사진·음성이 주인 없이 남지 않게 지운다
      if (m.kind !== 'text') storage.remove(m.body);
      if (!(await db.getRoomInfo(r.id))) throw new AppError('사라진 대화방이에요');
      throw e;
    });
    if (!message) {
      // 같은 메시지가 다른 연결로 간발의 차이로 먼저 들어왔다
      if (m.kind !== 'text') storage.remove(m.body);
      const other = await already();
      if (other) return other;
      throw new AppError('보내지 못했어요. 다시 시도해 주세요');
    }
    counters.messages++;
    await deliver(socket, r, message);
    const room = await db.getRoom(r.id, uid);
    if (r.kind === 'direct') toMyOthers().emit('msg:new', { message, room });
    return { message, room };
  });

  handle(socket, 'msg:delete', async (d) => {
    const was = Number.isSafeInteger(d.id) ? await db.eraseMessage(d.id, uid) : null;
    if (!was) throw new AppError('지울 수 없는 메시지예요');
    if (was.kind !== 'text') storage.remove(was.body);
    const r = await db.getRoomInfo(was.roomId);
    if (!r) return;
    const gone = { roomId: r.id, id: was.id };
    io.to(userRoom(uid)).emit('msg:deleted', gone);
    // 읽기 전에 지웠으면 안 읽은 개수도 하나 줄어든다. 단체방은 사람마다 세지 않고 줄일 사람만 가린다
    if (r.kind === 'group') {
      const behind = await db.unreadBy(r.id, was.createdAt);
      const all = audience(r, uid);
      emitTo(all.filter((id) => behind.has(id)), 'msg:deleted', { ...gone, unseen: true });
      emitTo(all.filter((id) => !behind.has(id)), 'msg:deleted', gone);
    }
    else for (const id of audience(r, uid)) toUser(id).emit('msg:deleted', { ...gone, unread: (await db.getRoom(r.id, id))?.unread });
  });

  handle(socket, 'msg:react', async (d) => {
    limit(socket, 'react', 30, 10_000, '너무 빠르게 누르고 있어요. 잠시만요');
    if (!(REACTIONS as readonly string[]).includes(d.emoji)) throw new AppError('쓸 수 없는 공감이에요');
    const m = Number.isSafeInteger(d.id) ? await db.getMessageFor(uid, d.id) : null;
    if (!m || !['text', 'image', 'voice'].includes(m.kind)) throw new AppError('사라진 메시지예요');
    const r = await requireRoom(m.roomId, uid);
    const reactions = await db.react(m.id, uid, d.emoji);
    emitTo([uid, ...audience(r, uid)], 'msg:reacted', { roomId: r.id, id: m.id, reactions });
  });

  handle(socket, 'msg:read', async (d) => {
    const r = await requireRoom(d.roomId, uid);
    const at = Date.now();
    db.later((c) => db.markRead(c, r.id, uid, at));
    if (r.kind === 'direct') toUser(peerOf(r, uid)).emit('msg:read', { roomId: r.id, at });
    toMyOthers().emit('room:read', { roomId: r.id });
  });

  listen(socket, 'typing', async (d: { roomId?: unknown }) => {
    if (typeof d.roomId !== 'string' || tooFast(uid, 'typing', 20, 10_000)) return;
    const members = await db.roomMemberIds(d.roomId).catch((): string[] => []);
    if (!members.includes(uid)) return;
    const to = members.filter((id) => id !== uid && !hiddenOf.get(uid)?.has(id));
    if (to.length) io.to(to.map(userRoom)).volatile.emit('typing', { roomId: d.roomId, userId: uid, name: socket.data.name });
  });

  handle(socket, 'room:mute', async (d) => {
    const r = await requireRoom(d.roomId, uid);
    await db.setMuted(r.id, uid, !!d.muted);
    io.to(userRoom(uid)).emit('room:muted', { roomId: r.id, muted: !!d.muted });
  });

  handle(socket, 'room:leave', async (d) => {
    const r = await requireRoom(d.roomId, uid);
    if (r.kind === 'group') {
      await leaveGroup(r, uid, socket.data.name);
      return;
    }
    // 두 사람 대화방은 한 사람이 나가면 양쪽에서 사라진다
    storage.removeAll(await db.deleteRoom(r.id));
    emitTo(r.members, 'room:deleted', { roomId: r.id });
  });
}
