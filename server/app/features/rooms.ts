// 대화방과 대화. 두 사람 대화방과 동네 단체방이 같은 길을 쓰고, 다른 것만 갈라진다.
import * as db from '../../db';
import * as moderation from '../../moderation';
import * as push from '../../push';
import * as storage from '../../storage';
import * as translate from '../../translate';
import {
  FORWARD_MAX, HISTORY_PAGE, MENTION_MAX, MESSAGE_MAX, POLL_MAX_OPTIONS, POLL_OPTION_MAX, POLL_Q_MAX, REACTIONS, TRANSLATE_LANGS, VOICE_MAX_SEC, parsePoll,
} from '../../../shared/types';
import type { Message, TranslateLang } from '../../../shared/types';
import { audience, counters, emitTo, friendsOf, handle, hiddenOf, io, limit, listen, peerOf, requireRoom, requireUser, toUser, tooFast, userRoom, type S } from '../io';
import { copyChatFile, saveChatPhoto, saveVoice } from '../media';
import { AppError, chars, newId } from '../validate';
import { iconOf } from './calls';
import { leaveGroup } from './groups';

/** 알림과 답장에 보일 한 줄 */
const summary = (m: Message) =>
  m.kind === 'image' ? '사진을 보냈어요'
  : m.kind === 'voice' ? '음성 메시지를 보냈어요'
  : m.kind === 'poll' ? `투표: ${parsePoll(m.body)?.q ?? ''}`
  : m.kind === 'secret' ? '비밀 메시지를 보냈어요'
  : chars(m.body) > 80 ? `${[...m.body].slice(0, 80).join('')}…` : m.body;

const isFile = (kind: Message['kind']) => kind === 'image' || kind === 'voice';

const B64 = (min: number, max: number) => new RegExp(`^[\\w-]{${min},${max}}$`);

/**
 * 비밀 메시지 봉투를 살핀다. 서버는 안의 글을 읽을 수 없으므로 겉모양과 "누가 누구에게"만 확인한다:
 * 보낸 기기가 지금 이 연결의 기기이고, 그 기기가 올려 둔 열쇠로 보냈으며, 받는 기기가 이 방 두 사람의 기기뿐인지.
 */
async function cleanEnvelope(raw: unknown, socket: S, r: db.RoomInfo): Promise<string> {
  const bad = () => new AppError('비밀 메시지를 보낼 수 없어요. 대화방을 다시 열어 주세요', 'e2e');
  if (typeof raw !== 'string' || raw.length > 16_000) throw bad();
  let e: any;
  try {
    e = JSON.parse(raw);
  } catch {
    throw bad();
  }
  const str = (v: unknown, re: RegExp): v is string => typeof v === 'string' && re.test(v);
  if (e?.v !== 1 || e.sid !== socket.data.sessionId || !str(e.spk, B64(87, 87)) || !str(e.epk, B64(87, 87)) || !str(e.iv, B64(16, 16)) || !str(e.ct, B64(22, 8000))) throw bad();
  if (!e.to || typeof e.to !== 'object' || Array.isArray(e.to)) throw bad();
  const devices = await db.e2e.of(r.members);
  const mine = devices.find((k) => k.sessionId === e.sid);
  if (!mine || mine.pub !== e.spk) throw bad();
  const peer = peerOf(r, socket.data.uid);
  const to: Record<string, string> = {};
  for (const [sid, wrapped] of Object.entries(e.to).slice(0, 24)) {
    if (!devices.some((k) => k.sessionId === sid) || !str(wrapped, B64(40, 120))) throw bad();
    to[sid] = wrapped;
  }
  if (!devices.some((k) => k.userId === peer && to[k.sessionId])) throw new AppError('상대가 비밀 메시지를 받을 수 있는 기기로 들어와 있지 않아요', 'e2e_peer');
  return JSON.stringify({ v: 1, sid: e.sid, spk: e.spk, epk: e.epk, iv: e.iv, ct: e.ct, to });
}

/**
 * 친구끼리의 1:1 대화에서는 어떤 말이든 그대로 간다.
 * 그 밖(친구가 아닌 사람과의 대화, 여러 사람이 있는 동네 대화방)에서는 금지어가 든 글을 받지 않는다.
 */
const freeTalk = (r: db.RoomInfo, uid: string) => r.kind === 'direct' && !!friendsOf.get(uid)?.has(peerOf(r, uid) ?? '');
const BAD_WORDS = '쓸 수 없는 말이 들어 있어 보내지 않았어요. 친구가 된 뒤에는 자유롭게 말할 수 있어요';
function refuseBadWords(r: db.RoomInfo, uid: string, text: string) {
  if (!freeTalk(r, uid) && moderation.contains(text)) throw new AppError(r.kind === 'group' ? '쓸 수 없는 말이 들어 있어 보내지 않았어요' : BAD_WORDS, 'bad_words');
}

/** 투표의 질문과 고를 것을 다듬는다 */
function cleanPoll(d: any): { body: string; multi: boolean; options: number } {
  const line = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '').slice(0, max * 2);
  const q = line(d.q, POLL_Q_MAX);
  const options = (Array.isArray(d.options) ? d.options.slice(0, POLL_MAX_OPTIONS + 1) : []).map((o: unknown) => line(o, POLL_OPTION_MAX)).filter(Boolean);
  if (!q || chars(q) > POLL_Q_MAX) throw new AppError(`질문을 ${POLL_Q_MAX}자 안으로 적어 주세요`);
  if (options.length < 2 || options.length > POLL_MAX_OPTIONS) throw new AppError(`고를 것을 2개에서 ${POLL_MAX_OPTIONS}개까지 적어 주세요`);
  if (options.some((o: string) => chars(o) > POLL_OPTION_MAX)) throw new AppError(`고를 것은 ${POLL_OPTION_MAX}자 안으로 적어 주세요`);
  if (new Set(options).size !== options.length) throw new AppError('같은 것을 두 번 적었어요');
  if ([q, ...options].some((s: string) => moderation.contains(s))) throw new AppError('쓸 수 없는 말이 들어 있어 투표를 만들지 않았어요', 'bad_words');
  return { body: JSON.stringify({ q, options }), multi: !!d.multi, options: options.length };
}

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

  // 나를 부른 글은 그 방의 알림을 꺼 두었어도 알려 준다
  const targets = (await db.pushTargets(r.id, uid, message.mentions ?? [])).filter((id) => others.includes(id));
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
    if (!(await db.getRoomBetween(uid, peer.id))) {
      // 처음 말을 거는 사이: 성인과 청소년은 친구가 아니면 대화를 열 수 없다. 어느 쪽인지 드러나지 않게 같은 말로 거절한다
      const friends = friendsOf.get(uid)?.has(peer.id) ?? false;
      if (!friends && (await db.minorOf(peer.id)) !== socket.data.minor) throw new AppError('대화할 수 없는 상대예요');
      if (!friends && (socket.data.guarded || (await db.guardedOf(peer.id)))) throw new AppError(socket.data.guarded ? '보호자의 요청으로 친구가 아닌 사람과는 새 대화를 열 수 없어요' : '대화할 수 없는 상대예요');
      limit(socket, 'open', 60, 3_600_000, '새 대화를 너무 많이 열었어요. 잠시 뒤에 다시 해 주세요');
    }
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
    if (d.kind === 'poll') {
      if (r.kind !== 'group') throw new AppError('투표는 단체 대화방에서 할 수 있어요');
      const poll = cleanPoll(d);
      limit(socket, 'poll', 5, 600_000, '투표를 너무 자주 만들고 있어요. 잠시 뒤에 해 주세요');
      m.kind = 'poll';
      m.body = poll.body;
      m.poll = poll;
    } else if (d.kind === 'secret') {
      if (r.kind !== 'direct') throw new AppError('비밀 메시지는 1:1 대화에서만 보낼 수 있어요');
      // 신고를 받아도 운영자가 내용을 확인할 길이 없으므로 청소년에게는 열지 않는다
      if (socket.data.minor || (await db.minorOf(peerOf(r, uid) ?? ''))) throw new AppError('비밀 메시지를 쓸 수 없는 대화예요', 'e2e_off');
      m.kind = 'secret';
      m.body = await cleanEnvelope(d.body, socket, r);
    } else if (d.kind === 'image') {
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
      refuseBadWords(r, uid, text);
      m.body = text.normalize('NFC');
      // 부를 수 있는 것은 지금 그 방에 있고 내 말을 볼 수 있는 사람뿐이다
      if (r.kind === 'group' && Array.isArray(d.mentions)) {
        const can = new Set(audience(r, uid));
        m.mentions = [...new Set(d.mentions as unknown[])].filter((id): id is string => typeof id === 'string' && can.has(id)).slice(0, MENTION_MAX);
      }
    }
    if (Number.isSafeInteger(d.replyTo)) {
      const target = await db.getMessageFor(uid, d.replyTo);
      // 그 사이 지워졌으면 답장 표시 없이 보낸다
      if (target?.roomId === r.id && !['system', 'deleted'].includes(target.kind)) m.replyTo = target.id;
    }

    const message = await db.addMessage(r.id, uid, m).catch(async (e) => {
      // 저장하는 사이에 방이 사라졌다. 방금 올린 사진·음성이 주인 없이 남지 않게 지운다
      if (isFile(m.kind)) storage.remove(m.body);
      if (!(await db.getRoomInfo(r.id))) throw new AppError('사라진 대화방이에요');
      throw e;
    });
    if (!message) {
      // 같은 메시지가 다른 연결로 간발의 차이로 먼저 들어왔다
      if (isFile(m.kind)) storage.remove(m.body);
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
    if (isFile(was.kind)) storage.remove(was.body);
    translate.forget(String(was.id));
    const r = await db.getRoomInfo(was.roomId);
    if (!r) return;
    if (was.wasNotice) emitTo(r.members, 'room:meta', { roomId: r.id, notice: null });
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
    if (!m || !['text', 'image', 'voice', 'poll', 'secret'].includes(m.kind)) throw new AppError('사라진 메시지예요');
    const r = await requireRoom(m.roomId, uid);
    const reactions = await db.react(m.id, uid, d.emoji);
    emitTo([uid, ...audience(r, uid)], 'msg:reacted', { roomId: r.id, id: m.id, reactions });
  });

  // 다른 대화방으로 전달한다. 사진과 음성은 그 방의 것으로 하나 더 저장한다 (원본이 먼저 지워져도 남고, 방마다 따로 잠긴다)
  handle(socket, 'msg:forward', async (d) => {
    const src = Number.isSafeInteger(d.id) ? await db.getMessageFor(uid, d.id) : null;
    if (!src || !['text', 'image', 'voice'].includes(src.kind)) throw new AppError('전달할 수 없는 메시지예요');
    const ids = [...new Set((Array.isArray(d.roomIds) ? d.roomIds : []).filter((x: unknown): x is string => typeof x === 'string'))] as string[];
    if (!ids.length || ids.length > FORWARD_MAX) throw new AppError(`한 번에 ${FORWARD_MAX}곳까지 전달할 수 있어요`);
    limit(socket, 'forward', 20, 60_000, '너무 빠르게 전달하고 있어요. 잠시만요');
    const targets: db.RoomInfo[] = [];
    for (const id of ids) {
      const r = await requireRoom(id, uid);
      if (r.kind === 'direct' && (await db.isBlockedEither(uid, peerOf(r, uid)))) throw new AppError('대화할 수 없는 상대가 있어요');
      // 친구에게서 받은 거친 말을 친구가 아닌 사람에게 넘길 수는 없다
      if (src.kind === 'text') refuseBadWords(r, uid, src.body);
      targets.push(r);
    }
    const sent: { message: Message; room: Awaited<ReturnType<typeof db.getRoom>> }[] = [];
    for (const r of targets) {
      const body = isFile(src.kind) ? await copyChatFile(src.body) : src.body;
      if (!body) throw new AppError('사라진 메시지예요');
      const message = await db.addMessage(r.id, uid, { kind: src.kind, body, sec: src.sec, fwd: true }).catch(() => null);
      if (!message) {
        if (isFile(src.kind)) storage.remove(body);
        continue; // 그 사이 방이 사라졌다
      }
      counters.messages++;
      await deliver(socket, r, message);
      const room = await db.getRoom(r.id, uid);
      if (r.kind === 'direct') toMyOthers().emit('msg:new', { message, room });
      sent.push({ message, room });
    }
    if (!sent.length) throw new AppError('사라진 대화방이에요');
    return { sent };
  });

  // 비밀 메시지를 받을 수 있는 기기들의 열쇠 (이 방의 두 사람 것만)
  handle(socket, 'e2e:keys', async (d) => {
    const r = await requireRoom(d.roomId, uid);
    if (r.kind !== 'direct') throw new AppError('비밀 메시지는 1:1 대화에서만 보낼 수 있어요');
    return { keys: await db.e2e.of(r.members), sessionId: socket.data.sessionId };
  });

  handle(socket, 'poll:vote', async (d) => {
    limit(socket, 'vote', 30, 10_000, '너무 빠르게 누르고 있어요. 잠시만요');
    const m = Number.isSafeInteger(d.id) ? await db.getMessageFor(uid, d.id) : null;
    if (!m || m.kind !== 'poll') throw new AppError('사라진 투표예요');
    const r = await requireRoom(m.roomId, uid);
    const choices = (Array.isArray(d.choices) ? d.choices.slice(0, POLL_MAX_OPTIONS) : []).filter((n: unknown): n is number => Number.isSafeInteger(n));
    const poll = await db.polls.vote(m.id, uid, choices);
    if (!poll) throw new AppError('마감된 투표예요');
    // 무엇을 골랐는지는 본인(의 다른 기기)에게만, 나머지에게는 표의 수만 알린다
    const { mine, ...open } = poll;
    emitTo(r.members.filter((id) => id !== uid), 'poll:update', { roomId: r.id, id: m.id, poll: open });
    toUser(uid).emit('poll:update', { roomId: r.id, id: m.id, poll });
    return { poll };
  });

  handle(socket, 'poll:close', async (d) => {
    const m = Number.isSafeInteger(d.id) ? await db.getMessageFor(uid, d.id) : null;
    if (!m || m.kind !== 'poll' || m.senderId !== uid) throw new AppError('만든 사람만 마감할 수 있어요');
    const r = await requireRoom(m.roomId, uid);
    if (!(await db.polls.close(m.id, uid))) throw new AppError('이미 마감된 투표예요');
    emitTo(r.members, 'poll:update', { roomId: r.id, id: m.id, poll: { closed: true } });
  });

  // 번역해 달라고 누른 글 하나만 번역 서비스에 보낸다
  handle(socket, 'msg:translate', async (d) => {
    if (!translate.enabled) throw new AppError('지금은 번역을 쓸 수 없어요');
    if (typeof d.to !== 'string' || !Object.hasOwn(TRANSLATE_LANGS, d.to)) throw new AppError('번역할 수 없는 말이에요');
    const m = Number.isSafeInteger(d.id) ? await db.getMessageFor(uid, d.id) : null;
    if (!m || m.kind !== 'text') throw new AppError('번역할 수 없는 메시지예요');
    limit(socket, 'translate', 30, 600_000, '번역을 너무 많이 했어요. 잠시 뒤에 다시 해 주세요');
    try {
      return { text: await translate.translate(String(m.id), m.body, d.to as TranslateLang) };
    } catch (e) {
      if (e instanceof translate.Unsupported) throw new AppError('번역할 수 없는 말이에요');
      console.error('[translate]', (e as Error).message);
      throw new AppError('번역하지 못했어요. 잠시 뒤에 다시 해 주세요');
    }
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
