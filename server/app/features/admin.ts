// 운영자 화면. 모든 요청마다 운영자인지, 이 기기에서 2단계 비밀번호를 확인했는지 다시 본다.
// 남의 대화(신고 증거)를 열어 볼 수 있는 자리라, 무엇을 열고 처리했는지 기록으로 남긴다.
import { ADMIN_PIN_MS } from '../../config';
import * as db from '../../db';
import * as moderation from '../../moderation';
import * as presence from '../../presence';
import * as storage from '../../storage';
import { FOREVER, REPORT_REASONS } from '../../../shared/types';
import type { AdminAction, AdminReport, AdminStats } from '../../../shared/types';
import { handle, io, notifyPeers, requireUser, toUser, userRoom, type S } from '../io';
import { AppError, chars, cleanText } from '../validate';
import { closeCallsOf } from './calls';

const DAY = 86_400_000;
const ACTION_NAMES: Record<AdminAction, string> = { none: '문제없음', warn: '경고', suspend7: '7일 정지', suspend30: '30일 정지', ban: '영구 정지' };

/** 이용 정지: 지금 접속해 있으면 알리고 끊는다. 정지 기간에는 로그인도 연결도 되지 않는다 */
async function suspend(userId: string, until: number, reason: string) {
  await db.setSuspension(userId, until, reason);
  await shutOut(userId, { until, reason });
}

async function shutOut(userId: string, { until, reason }: db.Suspension) {
  await closeCallsOf(userId);
  presence.remove(userId);
  io.in(userRoom(userId)).emit('suspended', { until, reason });
  setTimeout(() => io.in(userRoom(userId)).disconnectSockets(true), 150);
}

const toAdminReport = (r: Omit<db.ReportRow, 'evidence'>): AdminReport => ({
  id: r.id,
  reporterId: r.reporter_id,
  reporterName: r.reporter_name,
  targetId: r.target_id,
  targetName: r.target_name,
  reason: r.reason as AdminReport['reason'],
  detail: r.detail,
  status: r.status,
  action: r.action,
  note: r.note,
  createdAt: r.created_at,
  resolvedAt: r.resolved_at,
});

export function bind(socket: S) {
  const uid = socket.data.uid;

  const admin = (event: string, fn: (data: any) => unknown) =>
    handle(socket, event, async (d) => {
      const me = await db.getMe(uid);
      if (!me?.isAdmin) throw new AppError('운영자만 할 수 있어요');
      if (!me.hasPin) throw new AppError('2단계 비밀번호를 먼저 정해 주세요', 'pin_unset');
      if (Date.now() - socket.data.pinAt > ADMIN_PIN_MS) throw new AppError('2단계 비밀번호를 확인해 주세요', 'pin_needed');
      return fn(d);
    });
  const log = (action: string, target = '') => db.adminLogs.add(uid, action, target);

  admin('admin:stats', async (): Promise<{ stats: AdminStats }> => {
    const { messagesLastMin, ...t } = await db.stats.totals();
    const now = Date.now();
    const workers = (await db.stats.workers()).map((w) => ({
      node: w.node,
      slot: w.slot,
      sockets: w.sockets,
      lagMs: w.lag_ms,
      rssMb: w.rss_mb,
      upSec: Math.round((now - w.started_at) / 1000),
    }));
    return { stats: { ...t, messagesPerMin: messagesLastMin, workers } };
  });

  admin('admin:reports', async (d) => ({ reports: (await db.reports.list(d.open !== false)).map(toAdminReport) }));

  admin('admin:report', async (d) => {
    const r = typeof d.id === 'string' ? await db.reports.get(d.id) : undefined;
    if (!r) throw new AppError('사라진 신고예요');
    await log('신고 열람', r.target_name);
    return { report: { ...toAdminReport(r), evidence: JSON.parse(r.evidence), target: await db.getAdminUser(r.target_id) } as AdminReport };
  });

  admin('admin:resolve', async (d) => {
    const r = typeof d.id === 'string' ? await db.reports.get(d.id) : undefined;
    if (!r || r.status !== 'open') throw new AppError('이미 처리된 신고예요');
    const action: AdminAction = ['none', 'warn', 'suspend7', 'suspend30', 'ban'].includes(d.action) ? d.action : 'none';
    const note = d.note === undefined ? '' : cleanText(d.note, 200);
    const reason = REPORT_REASONS[r.reason as keyof typeof REPORT_REASONS] ?? '운영 기준 위반';
    if (!(await db.reports.resolve(r.id, action === 'none' ? 'dismissed' : 'resolved', action, note, uid))) {
      throw new AppError('이미 처리된 신고예요');
    }
    await log(`신고 처리: ${ACTION_NAMES[action]}`, r.target_name);
    // 신고당한 뒤 탈퇴했다면, 같은 번호로 다시 가입한 계정에 조치한다
    const targetId = (await db.getPublicUser(r.target_id)) ? r.target_id : r.target_hash && (await db.getUserIdByPhone(r.target_hash));
    if (action === 'warn') {
      if (!targetId) return;
      const text = `운영 기준 위반(${reason})으로 경고를 받았어요. 반복되면 이용이 제한돼요.`;
      // 접속해 있지 않으면 다음에 들어올 때 보여 준다
      if (await db.online.has(targetId)) toUser(targetId).emit('notice', { text, keep: true });
      else await db.notices.set(targetId, text);
      return;
    }
    const until = { suspend7: Date.now() + 7 * DAY, suspend30: Date.now() + 30 * DAY, ban: FOREVER, none: 0 }[action];
    if (!until) return;
    if (targetId) {
      // 다른 신고로 이미 더 길게 정지돼 있으면 줄이지 않는다. 줄이거나 푸는 것은 사용자 화면에서만
      const now = await db.extendSuspension(targetId, until, reason);
      if (now) await shutOut(targetId, now);
    } else if (r.target_hash) await db.phoneBans.put(r.target_hash, until, reason); // 다시 가입하지 못하게 번호에 건다
  });

  admin('admin:photos', async () => ({
    photos: (await db.photos.pending()).map((p) => ({ id: p.id, url: p.url, userId: p.user_id, nickname: p.nickname, createdAt: p.created_at })),
  }));

  admin('admin:photo', async (d) => {
    const p = Number.isSafeInteger(d.id) ? await db.photos.get(d.id) : undefined;
    if (!p || p.status !== 'pending') throw new AppError('이미 처리된 사진이에요');
    await db.photos.set(p.id, d.ok ? 'ok' : 'removed');
    if (!d.ok) await log('사진 내림', (await db.getPublicUser(p.user_id))?.nickname);
    if (d.ok || !(await db.photos.clearAvatar(p.user_id, p.url))) return; // 그 사이 본인이 바꿨으면 내릴 것이 없다
    storage.remove(p.url);
    const pub = await db.getPublicUser(p.user_id);
    if (!pub) return;
    presence.setProfile(pub.id, pub);
    await notifyPeers(pub.id, 'user:update', { user: pub });
    toUser(pub.id).emit('me:update', { me: await db.getMe(pub.id) });
    toUser(pub.id).emit('notice', { text: '프로필 사진이 운영 기준에 맞지 않아 내려졌어요.' });
  });

  admin('admin:users', async (d) => {
    const q = typeof d.q === 'string' ? d.q.trim().slice(0, 40) : '';
    if (q) await log('사용자 검색', q);
    return { users: await db.searchUsers(q) };
  });

  admin('admin:suspend', async (d) => {
    const target = await requireUser(d.userId);
    if (target.id === uid) throw new AppError('나를 정지할 수는 없어요');
    const days = Number(d.days);
    const reason = () => cleanText(d.reason ?? '', 100) || '운영 기준 위반';
    if (days === 0) await db.setSuspension(target.id, 0, null);
    else if (days < 0) await suspend(target.id, FOREVER, reason());
    else if (Number.isFinite(days) && days <= 3650) await suspend(target.id, Date.now() + days * DAY, reason());
    else throw new AppError('기간을 확인해 주세요');
    await log(days === 0 ? '정지 해제' : days < 0 ? '영구 정지' : `${days}일 정지`, target.nickname);
    return { user: await db.getAdminUser(target.id) };
  });

  admin('admin:words', async () => ({ words: await db.words.list() }));

  admin('admin:word', async (d) => {
    const word = cleanText(d.word, 20).toLowerCase();
    if (chars(word) < 2) throw new AppError('두 글자 이상이어야 해요');
    await (d.remove ? db.words.remove(word) : db.words.add(word));
    await log(d.remove ? '금지어 뺌' : '금지어 더함', word);
    await moderation.reload();
    io.serverSideEmit('words');
    return { words: await db.words.list() };
  });

  admin('admin:logs', async () => ({ logs: await db.adminLogs.list() }));

  admin('admin:errors', async () => ({ errors: await db.clientErrors.list() }));
  admin('admin:error-clear', async (d) => {
    if (Number.isSafeInteger(d.id)) await db.clientErrors.remove(d.id);
    return { errors: await db.clientErrors.list() };
  });
}

io.on('words', () => void moderation.reload());
