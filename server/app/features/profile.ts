// 내 프로필·공개 범위·알림 설정, 로그인한 기기, 탈퇴.
import * as db from '../../db';
import * as presence from '../../presence';
import * as storage from '../../storage';
import type { PublicUser, Visibility } from '../../../shared/types';
import { emitTo, handle, io, localSockets, notifyPeers, requireUser, sessionRoom, userRoom, type S } from '../io';
import { setVisibility } from '../map';
import { saveAvatar } from '../media';
import { AppError, cleanBio, cleanNickname, cleanNotify, cleanStatus, cleanTags } from '../validate';
import { closeCallsOf } from './calls';
import { announce } from './groups';

const STATUS_KEEP_MS = 24 * 60 * 60_000;

/** 로그인을 지운 기기를 곧바로 내보낸다 */
function kickSessions(ids: string[]) {
  if (!ids.length) return;
  const rooms = ids.map(sessionRoom);
  io.in(rooms).emit('session:ended', {});
  setTimeout(() => io.in(rooms).disconnectSockets(true), 100);
}

export function bind(socket: S) {
  const uid = socket.data.uid;

  handle(socket, 'user:get', async (d) => {
    const user = await requireUser(d.id);
    const e = presence.get(user.id);
    return { user, online: await db.online.has(user.id), lastSeenAt: e && !e.on ? e.at : null };
  });

  handle(socket, 'profile:update', async (d) => {
    const cur = (await db.getMe(uid))!;
    const next = { ...cur };
    if (d.nickname !== undefined) next.nickname = cleanNickname(d.nickname);
    if (d.bio !== undefined) next.bio = cleanBio(d.bio);
    if (d.tags !== undefined) next.tags = cleanTags(d.tags);
    if (d.status !== undefined) {
      next.status = cleanStatus(d.status);
      next.statusUntil = next.status ? Date.now() + STATUS_KEEP_MS : 0;
    }
    if (d.notify !== undefined) next.notify = cleanNotify(d.notify, cur.notify);
    if (d.visibility !== undefined) {
      if (!['all', 'friends', 'none'].includes(d.visibility)) throw new AppError('공개 범위를 확인해 주세요');
      next.visibility = d.visibility as Visibility;
    }
    if (d.avatar === null) next.avatar = null;
    else if (typeof d.avatar === 'string') next.avatar = await saveAvatar(uid, d.avatar);

    await db.saveUser(next);
    if (next.visibility !== cur.visibility) setVisibility(uid, next.visibility);
    if (next.avatar !== cur.avatar) {
      storage.remove(cur.avatar);
      if (next.avatar) await db.photos.add(uid, next.avatar); // 운영자가 훑어볼 목록에 올린다
    }

    const pub: PublicUser = {
      id: uid, nickname: next.nickname, bio: next.bio, avatar: next.avatar, tags: next.tags, status: next.status, statusUntil: next.statusUntil,
    };
    if ((Object.keys(pub) as (keyof PublicUser)[]).some((k) => String(pub[k]) !== String(cur[k]))) {
      for (const s of localSockets(uid)) s.data.name = pub.nickname;
      presence.setProfile(uid, pub);
      await notifyPeers(uid, 'user:update', { user: pub });
    }
    socket.to(userRoom(uid)).emit('me:update', { me: next });
    return { me: next };
  });

  // ── 알림과 로그인한 기기

  socket.on('app:visible', (d: { visible?: unknown }) => {
    const visible = d?.visible !== false;
    db.later((c) => db.online.setVisible(c, socket.id, visible));
  });

  handle(socket, 'push:subscribe', async (d) => {
    const endpoint = typeof d.endpoint === 'string' ? d.endpoint : '';
    const p256dh = typeof d.keys?.p256dh === 'string' ? d.keys.p256dh : '';
    const authKey = typeof d.keys?.auth === 'string' ? d.keys.auth : '';
    const okUrl = /^https:\/\/[^\s]{10,1000}$/.test(endpoint);
    if (!okUrl || p256dh.length < 40 || p256dh.length > 200 || authKey.length < 10 || authKey.length > 100) {
      throw new AppError('알림을 켜지 못했어요');
    }
    await db.savePushSub(uid, socket.data.sessionId, { endpoint, p256dh, auth: authKey });
  });

  handle(socket, 'push:unsubscribe', async (d) => {
    if (typeof d.endpoint === 'string') await db.deletePushSub(d.endpoint, uid);
  });

  handle(socket, 'device:list', async () => ({ devices: await db.sessions.list(uid, socket.data.sessionId) }));

  handle(socket, 'device:remove', async (d) => {
    // others: 지금 쓰는 기기만 남기고 모두 로그아웃
    const all = d.others === true ? (await db.sessions.list(uid, socket.data.sessionId)).filter((x) => !x.current).map((x) => x.id) : [];
    const ids = d.others === true ? all : typeof d.id === 'string' && d.id !== socket.data.sessionId ? [d.id] : [];
    kickSessions(await db.sessions.remove(uid, ids));
    return { devices: await db.sessions.list(uid, socket.data.sessionId) };
  });

  handle(socket, 'auth:logout', async (d) => {
    // 이 기기의 로그인과 알림만 지운다. 다른 기기는 그대로다.
    await db.sessions.remove(uid, [socket.data.sessionId]);
    if (typeof d.endpoint === 'string') await db.deletePushSub(d.endpoint, uid);
    setTimeout(() => socket.disconnect(true), 50);
  });

  handle(socket, 'account:delete', async () => {
    const peers = await db.listOnlinePeerIds(uid);
    const avatar = (await db.getMe(uid))?.avatar;
    await closeCallsOf(uid);
    const gone = await db.deleteUser(uid);
    storage.removeAll([...(avatar ? [avatar] : []), ...gone.files]);
    presence.remove(uid);
    for (const roomId of gone.groups) {
      peers.push(...(await db.roomMemberIds(roomId)));
      await announce(roomId, uid, `${socket.data.name} 님이 나갔어요`);
    }
    emitTo([...new Set(peers)], 'user:gone', { userId: uid });
    setTimeout(() => io.in(userRoom(uid)).disconnectSockets(true), 50);
  });
}
