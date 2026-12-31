// 운영자 화면. 모든 요청마다 운영자인지, 이 기기에서 2단계 비밀번호를 확인했는지 다시 본다.
// 남의 대화(신고 증거)를 열어 볼 수 있는 자리라, 무엇을 열고 처리했는지 기록으로 남긴다.
import * as auth from '../../auth';
import { ADMIN_PIN_MS } from '../../config';
import * as db from '../../db';
import * as moderation from '../../moderation';
import * as presence from '../../presence';
import * as storage from '../../storage';
import crypto from 'node:crypto';
import { FOREVER, REPORT_REASONS, SANCTION_DAYS, SANCTION_NAMES, SANCTION_STEPS, SERVICE_NOTICE_MAX, nextSanction } from '../../../shared/types';
import type { AdminAction, AdminReport, AdminStats, SanctionAction, ServiceNotice } from '../../../shared/types';
import { setService } from '../service';
import { handle, io, notifyPeers, requireUser, toUser, userRoom, type S } from '../io';
import { AppError, chars, cleanText } from '../validate';
import { closeCallsOf } from './calls';

const DAY = 86_400_000;
const ACTION_NAMES = SANCTION_NAMES;

/** 이용 정지: 지금 접속해 있으면 알리고 끊는다. 정지 기간에는 로그인도 연결도 되지 않는다 */
async function suspend(userId: string, until: number, reason: string) {
  await db.setSuspension(userId, until, reason);
  await shutOut(userId, { until, reason });
}

async function shutOut(userId: string, { until, reason }: db.Suspension) {
  await closeCallsOf(userId);
  presence.remove(userId);
  io.in(userRoom(userId)).emit('suspended', { until, reason, appealTicket: auth.appealTicket(userId) });
  setTimeout(() => io.in(userRoom(userId)).disconnectSockets(true), 150);
}

/** 지금 이어져 있는 기기가 있는가. 접속 목록은 조금 늦게 적히므로, 방금 들어온 사람도 놓치지 않게 연결을 직접 센다 */
const here = async (userId: string) => (await io.in(userRoom(userId)).fetchSockets()).length > 0;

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
    // 다음에 줄 조치: 최근 1년 동안 받은 조치의 수에 따라 한 칸씩 올라간다
    const past = await db.sanctions.recent(r.target_id);
    return {
      report: { ...toAdminReport(r), evidence: JSON.parse(r.evidence), target: await db.getAdminUser(r.target_id) } as AdminReport,
      next: nextSanction(past),
      history: await db.sanctions.of(r.target_id),
    };
  });

  admin('admin:resolve', async (d) => {
    const r = typeof d.id === 'string' ? await db.reports.get(d.id) : undefined;
    if (!r || r.status !== 'open') throw new AppError('이미 처리된 신고예요');
    const targetNow = (await db.getPublicUser(r.target_id)) ? r.target_id : r.target_hash && (await db.getUserIdByPhone(r.target_hash));
    // 'step' 은 정해 둔 차례대로: 경고 → 1일 → 7일 → 30일 → 영구
    const asked = d.action === 'step' ? nextSanction(targetNow ? await db.sanctions.recent(targetNow) : 0) : d.action;
    const action: AdminAction = asked === 'none' || SANCTION_STEPS.includes(asked) ? asked : 'none';
    const note = d.note === undefined ? '' : cleanText(d.note, 200);
    const reason = REPORT_REASONS[r.reason as keyof typeof REPORT_REASONS] ?? '운영 기준 위반';
    if (!(await db.reports.resolve(r.id, action === 'none' ? 'dismissed' : 'resolved', action, note, uid))) {
      throw new AppError('이미 처리된 신고예요');
    }
    await log(`신고 처리: ${ACTION_NAMES[action]}`, r.target_name);
    // 신고한 사람에게 결과를 알린다. 누구에게 어떤 조치를 했는지까지는 적지 않는다
    const thanks =
      action === 'none'
        ? '신고하신 내용을 살펴봤지만 운영 기준을 어겼다고 보기 어려웠어요. 불편하면 차단해 둘 수 있어요.'
        : '신고하신 내용을 확인하고 운영 기준에 따라 조치했어요. 알려 주셔서 고마워요.';
    if (await here(r.reporter_id)) toUser(r.reporter_id).emit('notice', { text: thanks });
    else await db.notices.setIfEmpty(r.reporter_id, thanks);
    if (action === 'none') return { action };
    // 신고당한 뒤 탈퇴했다면, 같은 번호로 다시 가입한 계정에 조치한다
    const targetId = targetNow;
    const days = SANCTION_DAYS[action];
    const until = days < 0 ? FOREVER : days ? Date.now() + days * DAY : 0;
    if (targetId) await db.sanctions.add({ userId: targetId, action, reason, reportId: r.id, adminId: uid, until });
    else await db.tally.add(`action:${action}`);
    if (action === 'warn') {
      if (!targetId) return { action };
      const text = `운영 기준 위반(${reason})으로 경고를 받았어요. 반복되면 이용이 제한돼요.`;
      // 접속해 있지 않으면 다음에 들어올 때 보여 준다
      if (await here(targetId)) toUser(targetId).emit('notice', { text, keep: true });
      else await db.notices.set(targetId, text);
      return { action };
    }
    if (targetId) {
      // 다른 신고로 이미 더 길게 정지돼 있으면 줄이지 않는다. 줄이거나 푸는 것은 사용자 화면에서만
      const now = await db.extendSuspension(targetId, until, reason);
      if (now) await shutOut(targetId, now);
    } else if (r.target_hash) await db.phoneBans.put(r.target_hash, until, reason); // 다시 가입하지 못하게 번호에 건다
    return { action };
  });

  // 신고에 딸린 사진을 다시 올리지 못하게 막는다. 사진은 두지 않고 지문만 남긴다
  admin('admin:block-evidence', async (d) => {
    const r = typeof d.id === 'string' ? await db.reports.get(d.id) : undefined;
    if (!r) throw new AppError('사라진 신고예요');
    const evidence = JSON.parse(r.evidence) as { senderId: string; kind: string; body: string }[];
    let blocked = 0;
    for (const e of evidence) {
      if (e.kind !== 'image' || e.senderId !== r.target_id || !e.body.startsWith(`/uploads/reports/${r.id}/`)) continue;
      const key = storage.keyOf(e.body);
      const bytes = key && (await storage.read(key));
      if (!bytes) continue;
      await db.blockedFiles.add(crypto.createHash('sha256').update(bytes).digest('hex'), REPORT_REASONS[r.reason as keyof typeof REPORT_REASONS] ?? '', uid);
      blocked++;
    }
    if (!blocked) throw new AppError('이 신고에는 막을 사진이 없어요');
    await log(`사진 ${blocked}장 차단 목록에 올림`, r.target_name);
    return { blocked };
  });

  // 이의 제기
  admin('admin:appeals', async (d) => ({ appeals: await db.appeals.list(d.open !== false) }));

  admin('admin:appeal', async (d) => {
    const a = Number.isSafeInteger(d.id) ? await db.appeals.get(d.id) : undefined;
    if (!a || a.status !== 'open') throw new AppError('이미 처리된 이의 제기예요');
    const answer = cleanText(d.answer ?? '', 300);
    if (!answer) throw new AppError('답을 적어 주세요');
    if (!(await db.appeals.resolve(a.id, d.accept ? 'accepted' : 'rejected', answer, uid))) throw new AppError('이미 처리된 이의 제기예요');
    const nickname = (await db.getPublicUser(a.user_id))?.nickname ?? '';
    await log(d.accept ? '이의 받아들임' : '이의 받아들이지 않음', nickname);
    if (d.accept) {
      // 조치를 없던 것으로 한다: 다음 단계를 셀 때도 빠지고, 걸려 있던 정지도 푼다
      if (a.sanction_id !== null) await db.sanctions.revoke(a.sanction_id);
      await db.setSuspension(a.user_id, 0, null);
      await db.tally.add('appeal:accepted');
    }
    await db.notices.set(a.user_id, d.accept ? `이의 제기를 받아들여 조치를 취소했어요. ${answer}` : `이의 제기를 살펴봤지만 조치를 그대로 두기로 했어요. ${answer}`);
    return { appeals: await db.appeals.list(true) };
  });

  // 서비스 알림 띠와 점검
  admin('admin:service', async (d) => {
    if (d.text === undefined) return { service: await db.serviceNotice() };
    const text = d.text === null ? '' : cleanText(d.text, SERVICE_NOTICE_MAX);
    const service: ServiceNotice | null = text || d.maintenance ? { text: text || '서비스를 점검하고 있어요. 잠시 뒤에 다시 와 주세요.', maintenance: !!d.maintenance, at: Date.now() } : null;
    await db.settings.set('service', service);
    await log(service ? (service.maintenance ? '점검 시작' : '서비스 알림 올림') : '서비스 알림 내림', service?.text ?? '');
    setService(service);
    io.serverSideEmit('service', service);
    return { service };
  });

  admin('admin:transparency', async () => ({ months: await db.tally.months(), agency: await db.agency.list(), blockedFiles: await db.blockedFiles.count() }));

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
    if (days !== 0) {
      // 정해 둔 단계 가운데 가장 가까운 것으로 적는다
      const action: SanctionAction = days < 0 || days > 30 ? 'ban' : days > 7 ? 'suspend30' : days > 1 ? 'suspend7' : 'suspend1';
      await db.sanctions.add({ userId: target.id, action, reason: reason(), adminId: uid, until: days < 0 ? FOREVER : Date.now() + days * DAY });
    }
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
