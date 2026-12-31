// 친구, 차단, 신고.
import * as db from '../../db';
import * as presence from '../../presence';
import * as push from '../../push';
import * as storage from '../../storage';
import { REPORT_REASONS } from '../../../shared/types';
import { handle, io, limit, refreshUsers, requireRoom, requireUser, toUser, userRoom, type S } from '../io';
import { keepForReport } from '../media';
import { AppError, cleanText, newId } from '../validate';
import { closeCallsBetween, iconOf } from './calls';

async function becomeFriends(x: string, y: string) {
  const since = await db.makeFriends(x, y);
  await refreshUsers([x, y]); // "친구에게만" 공개한 위치가 서로 보이기 시작한다
  for (const [me, other] of [[x, y], [y, x]]) {
    toUser(me).emit('friend:added', { friend: { ...(await db.getPublicUser(other))!, since }, online: await db.online.has(other) });
  }
}

/** 앱을 보고 있지 않은 사람에게 친구 소식을 푸시로 */
async function pushFriendNews(to: string, fromId: string, text: string) {
  if (await db.online.watching(to)) return;
  const from = (await db.getPublicUser(fromId))!;
  void push.pushToUser(to, { title: from.nickname, body: text, plain: '친구 소식이 있어요', tag: `friend:${fromId}`, url: '/?tab=friends', ...iconOf(from) });
}

const CAUTION_MS = 30 * 86_400_000;
const CAUTION_REPORTERS = 3;

export function bind(socket: S) {
  const uid = socket.data.uid;

  handle(socket, 'friend:request', async (d) => {
    const target = await requireUser(d.userId);
    if (target.id === uid) throw new AppError('나를 친구로 추가할 수는 없어요');
    if (await db.isBlockedEither(uid, target.id)) throw new AppError('친구로 추가할 수 없는 상대예요');
    if (await db.isFriend(uid, target.id)) return { state: 'friends' };

    const r = await db.getRoomBetween(uid, target.id);
    if (!r?.canFriend) throw new AppError('서로 한 번씩 대화를 나눈 뒤에 친구로 추가할 수 있어요');

    // 상대가 먼저 요청해 둔 상태라면 그대로 친구가 된다
    if (await db.hasRequest(target.id, uid)) {
      await becomeFriends(uid, target.id);
      return { state: 'friends' };
    }
    if (await db.hasRequest(uid, target.id)) return { state: 'sent' };
    // 보내고 거두기를 되풀이해 알림으로 괴롭히지 못하게
    limit(socket, `friend:${target.id}`, 3, 3_600_000, '조금 전에 요청했어요. 나중에 다시 해 주세요');
    limit(socket, 'friend', 60, 3_600_000, '친구 요청을 너무 많이 보냈어요. 잠시 뒤에 다시 해 주세요');
    await db.addRequest(uid, target.id);
    toUser(target.id).emit('friend:request', { from: await db.getPublicUser(uid) });
    socket.to(userRoom(uid)).emit('friend:sent', { userId: target.id });
    await pushFriendNews(target.id, uid, '친구 요청을 보냈어요');
    return { state: 'sent' };
  });

  handle(socket, 'friend:accept', async (d) => {
    const from = await requireUser(d.userId);
    if (!(await db.hasRequest(from.id, uid))) throw new AppError('이미 처리된 요청이에요');
    await becomeFriends(uid, from.id);
    await pushFriendNews(from.id, uid, '친구 요청을 받아들였어요');
  });

  const clearRequest = async (from: string, to: string) => {
    await db.removeRequest(from, to);
    toUser(from).emit('friend:cleared', { userId: to });
    toUser(to).emit('friend:cleared', { userId: from });
  };
  handle(socket, 'friend:decline', async (d) => clearRequest((await requireUser(d.userId)).id, uid));
  handle(socket, 'friend:cancel', async (d) => clearRequest(uid, (await requireUser(d.userId)).id));

  handle(socket, 'friend:remove', async (d) => {
    const target = await requireUser(d.userId);
    await db.removeFriends(uid, target.id);
    await refreshUsers([uid, target.id]);
    toUser(target.id).emit('friend:removed', { userId: uid });
    toUser(uid).emit('friend:removed', { userId: target.id });
  });

  handle(socket, 'block', async (d) => {
    const target = await requireUser(d.userId);
    if (target.id === uid) throw new AppError('나를 차단할 수는 없어요');
    await closeCallsBetween(uid, target.id);
    const { roomId, files } = await db.block(uid, target.id);
    storage.removeAll(files);
    await refreshUsers([uid, target.id]);
    for (const [id, other] of [[uid, target.id], [target.id, uid]]) {
      if (roomId) toUser(id).emit('room:deleted', { roomId });
      toUser(id).emit('friend:removed', { userId: other });
      toUser(id).emit('friend:cleared', { userId: other });
    }
    io.to(userRoom(uid)).emit('blocked:list', { blocked: await db.listBlocked(uid) });
  });

  handle(socket, 'unblock', async (d) => {
    const target = await requireUser(d.userId);
    await db.unblock(uid, target.id);
    await refreshUsers([uid, target.id]);
    toUser(uid).emit('blocked:list', { blocked: await db.listBlocked(uid) });
  });

  handle(socket, 'report', async (d) => {
    const target = await requireUser(d.userId);
    if (target.id === uid) throw new AppError('나를 신고할 수는 없어요');
    const reason = typeof d.reason === 'string' && Object.hasOwn(REPORT_REASONS, d.reason) ? d.reason : null;
    if (!reason) throw new AppError('신고 사유를 골라 주세요');
    const detail = d.detail === undefined ? '' : cleanText(d.detail, 300);
    if (await db.reports.hasOpen(uid, target.id)) throw new AppError('이미 신고한 상대예요. 운영자가 확인하고 있어요', 'already');
    if ((await db.reports.countBy(uid, Date.now() - 86_400_000)) >= 10) throw new AppError('오늘은 더 신고할 수 없어요');

    // 대화는 24시간 뒤 사라지므로 지금의 대화를 신고에 붙여 둔다.
    // 단체방에서 신고했으면 그 방에서 신고당한 사람이 한 말만 붙인다 (다른 사람들의 말까지 담지 않는다)
    const id = newId();
    const group = typeof d.roomId === 'string' ? await requireRoom(d.roomId, uid).catch(() => null) : null;
    const direct = group?.kind === 'group' ? null : await db.getRoomBetween(uid, target.id);
    const list = group?.kind === 'group' ? await db.latestMessages(group.id, 30, target.id) : direct ? await db.latestMessages(direct.id, 30) : [];
    const evidence: db.ReportEvidence[] = [];
    for (const m of list) {
      const body = m.kind === 'image' || m.kind === 'voice' ? ((await keepForReport(id, m.body)) ?? '') : m.body;
      evidence.push({ senderId: m.senderId, kind: m.kind, body, createdAt: m.createdAt });
    }
    await db.reports.add({
      id,
      reporterId: uid,
      targetId: target.id,
      reporterName: (await db.getPublicUser(uid))!.nickname,
      targetName: target.nickname,
      reason,
      detail,
      evidence,
    });
    await db.tally.add(`report:${reason}`);
    // 한 달 사이 서로 다른 세 사람에게 신고를 받으면, 처음 만나는 사람이 조심할 수 있게 프로필에 주의 표시를 붙인다
    if ((await db.reportersOf(target.id, Date.now() - CAUTION_MS)) >= CAUTION_REPORTERS) {
      await db.setCaution(target.id, Date.now() + CAUTION_MS);
      const pub = await db.getPublicUser(target.id);
      if (pub) presence.setProfile(pub.id, pub);
    }
  });
}
