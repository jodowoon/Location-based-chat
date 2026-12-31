// 내 프로필·공개 범위·알림 설정, 로그인한 기기, 탈퇴.
import * as db from '../../db';
import * as presence from '../../presence';
import * as storage from '../../storage';
import type { PublicUser, Visibility } from '../../../shared/types';
import * as second from '../../second';
import * as auth from '../../auth';
import * as push from '../../push';
import { emitTo, handle, io, kickSessions, limit, listen, localSockets, notifyPeers, requireUser, tooFast, userRoom, type S } from '../io';
import { warn } from '../security';
import { setVisibility } from '../map';
import { saveAvatar } from '../media';
import { AppError, cleanBio, cleanNickname, cleanNotify, cleanStatus, cleanTags } from '../validate';
import { closeCallsOf } from './calls';
import { announce } from './groups';

const STATUS_KEEP_MS = 24 * 60 * 60_000;
/** 로그인한 지 이만큼 지나야 먼저 쓰던 기기를 내보낼 수 있다 */
const NEW_DEVICE_MS = 24 * 60 * 60_000;
/** 처음 정한 비밀번호를 먼저 쓰던 기기에서 물릴 수 있는 기간 */
const PIN_UNDO_MS = 7 * 86_400_000;

function dropPins(uid: string, keep: string) {
  for (const s of localSockets(uid)) if (s.data.sessionId !== keep) s.data.pinAt = 0;
}
io.on('pin:stale', dropPins);

export function bind(socket: S) {
  const uid = socket.data.uid;

  handle(socket, 'user:get', async (d) => {
    const user = await requireUser(d.id);
    // 차단한 사이와, 위치를 나에게 공개하지 않은 낯선 사람이 언제 접속했는지는 알려 주지 않는다
    if (await db.isBlockedEither(uid, user.id)) throw new AppError('사용자를 찾을 수 없어요');
    if (!(await db.mayKnowOnline(uid, user.id))) return { user, online: false, lastSeenAt: null };
    const e = presence.get(user.id);
    return { user, online: await db.online.has(user.id), lastSeenAt: e && !e.on ? e.at : null };
  });

  handle(socket, 'profile:update', async (d) => {
    const cur = (await db.getMe(uid))!;
    const next: db.UserPatch = {};
    if (d.nickname !== undefined) next.nickname = cleanNickname(d.nickname, cur.isAdmin);
    if (d.bio !== undefined) next.bio = cleanBio(d.bio);
    if (d.tags !== undefined) next.tags = cleanTags(d.tags);
    if (d.status !== undefined) {
      next.status = cleanStatus(d.status);
      next.statusUntil = next.status ? Date.now() + STATUS_KEEP_MS : 0;
    }
    if (d.notify !== undefined) next.notify = cleanNotify(d.notify, cur.notify);
    if (d.visibility !== undefined) {
      if (!['all', 'friends', 'none'].includes(d.visibility)) throw new AppError('공개 범위를 확인해 주세요');
      if (d.visibility === 'all' && socket.data.guarded) throw new AppError('보호자의 요청으로 위치는 친구에게만 보일 수 있어요');
      next.visibility = d.visibility as Visibility;
    }
    if (d.avatar === null) next.avatar = null;
    else if (typeof d.avatar === 'string') {
      limit(socket, 'avatar', 10, 600_000, '사진을 너무 자주 바꾸고 있어요. 잠시만요');
      next.avatar = await saveAvatar(uid, d.avatar);
    }

    const saved = await db.saveUser(uid, next);
    if (!saved) {
      storage.remove(next.avatar);
      throw new AppError('사용자를 찾을 수 없어요');
    }
    const { before, after } = saved;
    if (after.visibility !== before.visibility) setVisibility(uid, after.visibility);
    if (after.avatar !== before.avatar) {
      storage.remove(before.avatar);
      if (after.avatar) await db.photos.add(uid, after.avatar); // 운영자가 훑어볼 목록에 올린다
    }

    const pub: PublicUser = {
      id: uid, nickname: after.nickname, bio: after.bio, avatar: after.avatar, tags: after.tags, status: after.status, statusUntil: after.statusUntil,
    };
    if ((Object.keys(pub) as (keyof PublicUser)[]).some((k) => String(pub[k]) !== String(before[k]))) {
      for (const s of localSockets(uid)) s.data.name = pub.nickname;
      presence.setProfile(uid, pub);
      await notifyPeers(uid, 'user:update', { user: pub });
    }
    socket.to(userRoom(uid)).emit('me:update', { me: after });
    return { me: after };
  });

  // ── 알림과 로그인한 기기

  let shown: boolean | undefined;
  listen(socket, 'app:visible', (d: { visible?: unknown }) => {
    const visible = d.visible !== false;
    // 바뀐 것만 적는다. 쏟아 내어 DB 쓰기를 밀리게 하지 못하게
    if (visible === shown || tooFast(uid, 'visible', 60, 60_000)) return;
    shown = visible;
    db.later((c) => db.online.setVisible(c, socket.id, visible));
  });

  handle(socket, 'push:subscribe', async (d) => {
    const p256dh = typeof d.keys?.p256dh === 'string' ? d.keys.p256dh : '';
    const authKey = typeof d.keys?.auth === 'string' ? d.keys.auth : '';
    if (!push.isPushService(d.endpoint) || p256dh.length < 40 || p256dh.length > 200 || authKey.length < 10 || authKey.length > 100) {
      throw new AppError('알림을 켜지 못했어요');
    }
    await db.savePushSub(uid, socket.data.sessionId, { endpoint: d.endpoint, p256dh, auth: authKey });
  });

  handle(socket, 'push:unsubscribe', async (d) => {
    if (typeof d.endpoint === 'string') await db.deletePushSub(d.endpoint, uid);
  });

  handle(socket, 'device:list', async () => ({ devices: await db.sessions.list(uid, socket.data.sessionId) }));

  /** 먼저 쓰던 기기(others)가 있는데 이 기기는 하루 안에 새로 들어왔는가. 전부터 있던 2단계 비밀번호를 통과했으면 본인으로 본다 */
  const isNewcomer = async (others: { createdAt: number }[]) => {
    const { since } = socket.data;
    if (Date.now() - since >= NEW_DEVICE_MS || !others.some((x) => x.createdAt < since)) return false;
    const pin = await db.pins.get(uid);
    return !pin || Date.now() - pin.setAt < NEW_DEVICE_MS;
  };

  handle(socket, 'device:remove', async (d) => {
    // others: 지금 쓰는 기기만 남기고 모두 로그아웃
    const list = (await db.sessions.list(uid, socket.data.sessionId)).filter((x) => !x.current && (d.others === true || x.id === d.id));
    const ids = list.map((x) => x.id);
    // 문자를 가로채 방금 들어온 사람이 주인의 기기부터 쫓아내지 못하게 한다
    if (await isNewcomer(list)) throw new AppError('새로 로그인한 기기에서는 하루가 지나야 먼저 쓰던 기기를 로그아웃시킬 수 있어요', 'new_device');
    kickSessions(await db.sessions.remove(uid, ids));
    return { devices: await db.sessions.list(uid, socket.data.sessionId) };
  });

  // ── 2단계 비밀번호

  const pinned = async () => {
    socket.data.pinAt = Date.now();
    await db.sessions.setPinned(socket.data.sessionId);
  };
  /** 비밀번호가 바뀌었으니 다른 기기에서 예전에 확인한 것은 무효다 */
  const unpinOthers = async () => {
    await db.sessions.unpinOthers(uid, socket.data.sessionId);
    dropPins(uid, socket.data.sessionId);
    io.serverSideEmit('pin:stale', uid, socket.data.sessionId);
  };
  const tellMe = async () => {
    const me = await db.getMe(uid);
    io.to(userRoom(uid)).emit('me:update', { me });
    return { me };
  };

  /** 이미 정해 둔 것이 있으면 그것을 맞혀야 바꾸거나 없앨 수 있다 */
  handle(socket, 'pin:set', async (d) => {
    limit(socket, 'pin', 20, 3_600_000, '잠시 뒤에 다시 해 주세요');
    if (await db.pins.get(uid)) {
      await auth.checkPin(uid, d.current);
      await auth.changePin(uid, d.pin);
      warn(uid, '2단계 비밀번호를 바꿨어요.', socket);
    } else {
      // 문자를 가로챈 사람이 운영자의 비밀번호를 먼저 정해 버리지 못하게, 서버를 다루는 사람만 아는 번호를 함께 묻는다
      if ((await db.getMe(uid))?.isAdmin && !auth.adminCodeOk(d.setup)) {
        throw new AppError('운영자 설정 번호가 맞지 않아요. 서버에서 npm run admin -- code 로 볼 수 있어요', 'setup_code');
      }
      await auth.createPin(uid, d.pin, socket.data.since);
      warn(uid, "2단계 비밀번호를 정했어요. 본인이 아니면 '2단계 비밀번호'에서 바로 없애 주세요.", socket);
    }
    await unpinOthers();
    await pinned();
    return tellMe();
  });

  /** 내가 정한 적이 없는데 비밀번호가 생겼다: 정한 기기보다 먼저 로그인해 쓰던 기기는 며칠 동안 그것을 물릴 수 있다 */
  handle(socket, 'pin:undo', async () => {
    const pin = await db.pins.get(uid);
    if (!pin) return tellMe();
    if (socket.data.since >= pin.byAt || Date.now() - pin.setAt > PIN_UNDO_MS) {
      throw new AppError('비밀번호를 정한 기기보다 먼저 로그인한 기기에서, 정한 지 7일 안에만 물릴 수 있어요');
    }
    await db.pins.set(uid, null);
    const newer = (await db.sessions.list(uid, socket.data.sessionId)).filter((x) => x.createdAt >= pin.byAt).map((x) => x.id);
    kickSessions(await db.sessions.remove(uid, newer));
    await unpinOthers();
    return tellMe();
  });

  /** 누군가 부탁한 초기화를 취소한다. 이미 들어와 있는 기기라면 어느 것이든 할 수 있다 */
  handle(socket, 'pin:keep', async () => {
    await db.pins.cancelReset(uid);
    return tellMe();
  });

  handle(socket, 'pin:remove', async (d) => {
    await auth.checkPin(uid, d.current);
    await db.pins.set(uid, null);
    await unpinOthers();
    warn(uid, '2단계 비밀번호를 없앴어요. 본인이 아니면 바로 다시 정해 주세요.', socket);
    return tellMe();
  });

  // ── 인증 앱과 패스키: 2단계 비밀번호 위에 얹는 더 강한 방법. 넣고 빼려면 지금 비밀번호를 맞혀야 한다

  const needPin = async (current: unknown) => {
    if (!(await db.pins.get(uid))) throw new AppError('먼저 2단계 비밀번호를 정해 주세요', 'pin_first');
    await auth.checkPin(uid, current);
  };
  const passkeyErrors = async <T>(job: () => Promise<T>): Promise<T> => {
    try {
      return await job();
    } catch (e) {
      if (e instanceof second.PasskeyError) throw new AppError(e.message, 'passkey');
      throw e;
    }
  };

  handle(socket, 'totp:begin', async (d) => {
    limit(socket, 'second', 20, 3_600_000, '잠시 뒤에 다시 해 주세요');
    await needPin(d.current);
    const secret = second.newTotpSecret();
    socket.data.totpPending = secret;
    return { secret, uri: second.totpUri(secret, socket.data.name) };
  });

  /** 앱이 만든 코드를 한 번 맞혀야 저장한다 — 잘못 옮겨 적고 켜서 스스로 잠기는 일이 없게 */
  handle(socket, 'totp:confirm', async (d) => {
    limit(socket, 'second', 20, 3_600_000, '잠시 뒤에 다시 해 주세요');
    const secret = socket.data.totpPending;
    if (!secret) throw new AppError('처음부터 다시 해 주세요');
    const step = second.checkTotp(secret, typeof d.code === 'string' ? d.code.replace(/\D/g, '') : d.code);
    if (step === null) throw new AppError('코드가 맞지 않아요. 앱에 지금 보이는 여섯 자리를 넣어 주세요');
    socket.data.totpPending = undefined;
    await db.second.setTotp(uid, secret, step);
    warn(uid, "인증 앱을 이었어요. 이제 새 기기에서는 인증 앱의 코드로 확인해요. 본인이 아니면 '2단계 비밀번호'에서 바로 물려 주세요.", socket);
    return tellMe();
  });

  handle(socket, 'totp:remove', async (d) => {
    await needPin(d.current);
    await db.second.setTotp(uid, null);
    warn(uid, '인증 앱 연결을 끊었어요.', socket);
    return tellMe();
  });

  handle(socket, 'passkey:list', async () => ({ passkeys: await db.second.passkeys(uid) }));

  handle(socket, 'passkey:options', (d) =>
    passkeyErrors(async () => {
      limit(socket, 'second', 20, 3_600_000, '잠시 뒤에 다시 해 주세요');
      const rp = second.rpOf(socket.handshake.headers.origin);
      await needPin(d.current);
      const have = await db.second.passkeys(uid);
      if (have.length >= 5) throw new AppError('패스키는 5개까지 둘 수 있어요');
      socket.data.passkeyChallenge = second.newChallenge();
      return {
        challenge: socket.data.passkeyChallenge,
        rpId: rp.rpId,
        user: { id: Buffer.from(uid).toString('base64url'), name: socket.data.name },
        exclude: have.map((k) => k.id),
      };
    }),
  );

  handle(socket, 'passkey:add', (d) =>
    passkeyErrors(async () => {
      const challenge = socket.data.passkeyChallenge;
      if (!challenge) throw new AppError('처음부터 다시 해 주세요');
      socket.data.passkeyChallenge = undefined;
      const rp = second.rpOf(socket.handshake.headers.origin);
      const made = second.verifyRegistration(d.cred, challenge, rp);
      const name = (typeof d.name === 'string' ? d.name : '').replace(/\s+/g, ' ').trim().slice(0, 30) || '패스키';
      if (!(await db.second.addPasskey(uid, { ...made, rpId: rp.rpId, name }))) throw new AppError('이미 등록한 패스키예요');
      warn(uid, "패스키를 등록했어요. 이제 새 기기에서는 패스키로 확인해요. 본인이 아니면 '2단계 비밀번호'에서 바로 물려 주세요.", socket);
      return { ...(await tellMe()), passkeys: await db.second.passkeys(uid) };
    }),
  );

  handle(socket, 'passkey:remove', async (d) => {
    await needPin(d.current);
    if (typeof d.id !== 'string' || !(await db.second.removePasskey(uid, d.id))) throw new AppError('없는 패스키예요');
    warn(uid, '패스키를 지웠어요.', socket);
    return { ...(await tellMe()), passkeys: await db.second.passkeys(uid) };
  });

  // ── 내 위치가 보인 기록
  handle(socket, 'loc:views', async () => {
    limit(socket, 'locviews', 20, 60_000, '잠시 뒤에 다시 해 주세요');
    const since = Date.now() - 30 * 86_400_000;
    return { views: await db.locViews.list(uid, since), spans: await db.locViews.spans(uid, since) };
  });

  // ── 비밀 메시지: 이 기기의 공개 열쇠를 올린다
  handle(socket, 'e2e:register', async (d) => {
    limit(socket, 'e2e', 10, 600_000, '잠시 뒤에 다시 해 주세요');
    const raw = typeof d.pub === 'string' && /^[\w-]{87}$/.test(d.pub) ? Buffer.from(d.pub, 'base64url') : null;
    if (!raw || raw.length !== 65 || raw[0] !== 4) throw new AppError('열쇠를 읽을 수 없어요');
    await db.e2e.put(socket.data.sessionId, uid, d.pub);
    return { sessionId: socket.data.sessionId };
  });

  /** 운영자 화면에 들어가기 전에 한 번 더 확인한다 */
  handle(socket, 'pin:check', async (d) => {
    await auth.checkPin(uid, d.pin);
    await pinned();
  });

  // 되돌릴 수 없는 일이다. 주운 휴대폰이나 가로챈 문자로 들어온 사람이 남의 계정을 지우지 못하게 한다
  handle(socket, 'account:delete', async (d) => {
    const others = (await db.sessions.list(uid, socket.data.sessionId)).filter((x) => !x.current);
    if (await isNewcomer(others)) throw new AppError('새로 로그인한 기기에서는 하루가 지나야 탈퇴할 수 있어요. 먼저 쓰던 기기에서는 바로 할 수 있어요', 'new_device');
    if (await db.pins.get(uid)) {
      if (typeof d.pin !== 'string') throw new AppError('2단계 비밀번호를 확인해 주세요', 'pin_needed');
      await auth.checkPin(uid, d.pin);
    }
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
