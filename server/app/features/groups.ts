// 동네 단체 대화방. 만든 곳 3km 안에서만 찾고 들어올 수 있고, 24시간 규칙은 똑같이 따른다.
import * as db from '../../db';
import * as storage from '../../storage';
import { GROUP_MAX_MEMBERS, GROUP_RADIUS_M } from '../../../shared/types';
import type { NearbyGroup } from '../../../shared/types';
import { emitTo, handle, hiddenOf, limit, requireRoom, toUser, type S } from '../io';
import { boxAround, distanceM } from '../map';
import { AppError, cleanGroupTitle, newId, requirePoint } from '../validate';

/** 한 사람이 동시에 열어 둘 수 있는 단체방 수 */
const MAX_OWNED = 3;
/** 방의 위치는 약 1km 칸으로 뭉뚱그린다 — 만든 사람이 어디 있었는지 드러나지 않게 */
const snap = (x: number) => Math.round(x * 100) / 100;
/** 뭉뚱그리면서 생긴 오차만큼은 봐준다 */
const JOIN_RADIUS_M = GROUP_RADIUS_M + 800;

/** 들어옴·나감을 알리고, 사람 수와 방장이 바뀐 것을 모두에게 전한다 */
export async function announce(roomId: string, uid: string, text: string) {
  const r = await db.getRoomInfo(roomId);
  if (!r) return;
  const message = await db.addMessage(roomId, uid, { kind: 'system', body: text });
  if (message) emitTo(r.members, 'msg:new', { message, patch: db.patchOf(message) });
  emitTo(r.members, 'room:meta', { roomId, memberCount: r.members.length, ownerId: r.ownerId });
}

export async function leaveGroup(r: db.RoomInfo, uid: string, name: string) {
  const { deleted, files } = await db.groups.leave(r.id, uid);
  storage.removeAll(files);
  toUser(uid).emit('room:deleted', { roomId: r.id });
  if (!deleted) await announce(r.id, uid, `${name} 님이 나갔어요`);
}

export function bind(socket: S) {
  const uid = socket.data.uid;

  handle(socket, 'group:nearby', async (d): Promise<{ groups: NearbyGroup[] }> => {
    limit(socket, 'nearby', 20, 60_000, '너무 자주 새로 고치고 있어요. 잠시만요');
    const here = requirePoint(d);
    const list = await db.groups.within(uid, boxAround(here, JOIN_RADIUS_M), socket.data.minor);
    const groups = list
      .map(({ lat, lng, ...g }) => ({ ...g, distance: Math.round(distanceM(here, { lat, lng }) / 100) * 100 }))
      .filter((g) => g.distance <= JOIN_RADIUS_M)
      .sort((a, b) => Number(b.joined) - Number(a.joined) || a.distance - b.distance || b.lastActivityAt - a.lastActivityAt);
    return { groups: groups.slice(0, 50) };
  });

  handle(socket, 'group:create', async (d) => {
    const here = requirePoint(d);
    const title = cleanGroupTitle(d.title);
    if ((await db.groups.ownedBy(uid)) >= MAX_OWNED) throw new AppError(`동네 대화방은 ${MAX_OWNED}개까지 만들 수 있어요`);
    limit(socket, 'group', 5, 3_600_000, '대화방을 너무 자주 만들고 있어요. 잠시 뒤에 해 주세요');
    const id = newId();
    await db.groups.create({ id, title, owner: uid, lat: snap(here.lat), lng: snap(here.lng), minor: socket.data.minor });
    await db.addMessage(id, uid, { kind: 'system', body: `${socket.data.name} 님이 동네 대화방을 열었어요` });
    const room = await db.getRoom(id, uid);
    toUser(uid).emit('room:upsert', { room });
    return { room };
  });

  handle(socket, 'group:join', async (d) => {
    const here = requirePoint(d);
    const spot = typeof d.roomId === 'string' ? await db.groups.spot(d.roomId) : undefined;
    // 청소년이 연 방은 청소년끼리, 성인이 연 방은 성인끼리. 있는지조차 알리지 않는다
    if (!spot || !!spot.minor !== socket.data.minor) throw new AppError('사라진 대화방이에요');
    if (await db.groups.isBanned(d.roomId, uid)) throw new AppError('들어갈 수 없는 대화방이에요');
    if (distanceM(here, spot) > JOIN_RADIUS_M) throw new AppError('이 동네에 있을 때만 들어갈 수 있어요');
    const how = await db.groups.join(d.roomId, uid, GROUP_MAX_MEMBERS);
    if (how === 'full') throw new AppError(`대화방이 가득 찼어요 (${GROUP_MAX_MEMBERS}명)`);
    if (how === 'joined') await announce(d.roomId, uid, `${socket.data.name} 님이 들어왔어요`);
    const room = await db.getRoom(d.roomId, uid);
    toUser(uid).emit('room:upsert', { room });
    return { room };
  });

  handle(socket, 'group:members', async (d) => {
    const r = await requireRoom(d.roomId, uid);
    if (r.kind !== 'group') throw new AppError('단체 대화방이 아니에요');
    const members = (await db.groups.members(r.id)).filter((m) => !hiddenOf.get(uid)?.has(m.id));
    return { members };
  });

  // 공지: 방장이 그 방의 글 하나를 맨 위에 걸어 둔다. id 를 비우면 내린다
  handle(socket, 'group:notice', async (d) => {
    const r = await requireRoom(d.roomId, uid);
    if (r.kind !== 'group' || r.ownerId !== uid) throw new AppError('방장만 할 수 있어요');
    if (d.id === null || d.id === undefined) {
      await db.setNotice(r.id, null);
      emitTo(r.members, 'room:meta', { roomId: r.id, notice: null });
      return;
    }
    limit(socket, 'notice', 10, 600_000, '공지를 너무 자주 바꾸고 있어요. 잠시 뒤에 해 주세요');
    const m = Number.isSafeInteger(d.id) ? await db.getMessageFor(uid, d.id) : null;
    if (!m || m.roomId !== r.id || m.kind !== 'text') throw new AppError('글로 된 메시지만 공지로 걸 수 있어요');
    await db.setNotice(r.id, m.id);
    // 공지를 쓴 사람과 차단한 사이면 그 사람에게는 보이지 않는다
    for (const id of r.members) toUser(id).emit('room:meta', { roomId: r.id, notice: await db.noticeOf(r.id, id) });
    await announce(r.id, uid, `${socket.data.name} 님이 공지를 걸었어요`);
  });

  handle(socket, 'group:kick', async (d) => {
    const r = await requireRoom(d.roomId, uid);
    if (r.kind !== 'group' || r.ownerId !== uid) throw new AppError('방장만 할 수 있어요');
    if (d.userId === uid || !r.members.includes(d.userId)) throw new AppError('이미 나간 사람이에요');
    const target = await db.getPublicUser(d.userId);
    await db.groups.leave(r.id, d.userId, true);
    toUser(d.userId).emit('room:deleted', { roomId: r.id, kicked: true });
    await announce(r.id, uid, `${target?.nickname ?? '알 수 없음'} 님을 내보냈어요`);
  });
}
