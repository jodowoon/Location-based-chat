// 저장소. 모든 작업 프로세스(서버가 여러 대면 모든 서버)가 같은 DB 를 함께 쓴다.
// 프로세스끼리 맞춰야 하는 상태(누가 접속 중인지, 통화, 인증번호)도 여기에 둔다 — 어느 프로세스가 받아도 같은 답을 하도록.
// 실제로 DB 에 묻는 방법은 sql/ 에 있다: 기본은 SQLite 파일 하나, DATABASE_URL 을 주면 PostgreSQL.
import fs from 'node:fs';
import path from 'node:path';
import { DATABASE_URL, DATA_DIR, NODE_NAME, PG_POOL, PIN_LOCK_MS, PIN_MAX_TRIES, SESSION_KEEP_MS, SESSION_MAX_MS, TTL_MS } from './config';
import * as keys from './keys';
import { slots, type Conn, type Driver, type Param } from './sql/driver';
import { openSqlite } from './sql/sqlite';
import { FRESH_MS, HISTORY_PAGE, INTERESTS, LEGAL_VERSION, NOTICE_MAX, SANCTION_STEPS, adultFrom } from '../shared/types';
import type { AdminAppeal, Appeal, Sanction, SanctionAction, ServiceNotice, TransparencyMonth } from '../shared/types';
import type {
  AdminError,
  AdminLog,
  AdminUser,
  CallKind,
  Device,
  E2eKey,
  Friend,
  GroupMember,
  LocSpan,
  LocView,
  Me,
  Message,
  MessageKind,
  NearbyGroup,
  NotifyPrefs,
  PasskeyInfo,
  PollState,
  PublicUser,
  Room,
  RoomNotice,
  RoomPatch,
  Visibility,
} from '../shared/types';

fs.mkdirSync(DATA_DIR, { recursive: true });

export const db: Driver = DATABASE_URL
  ? (await import('./sql/postgres')).openPostgres(DATABASE_URL, PG_POOL)
  : openSqlite(path.join(DATA_DIR, 'app.db'));

const tx = db.tx.bind(db);
const has = async (sql: string, ...params: Param[]) => !!(await db.get(sql, ...params));
const count = async (sql: string, ...params: Param[]) => (await db.get<{ c: number }>(sql, ...params))?.c ?? 0;

// ───────── 모아 쓰기
// 접속 기록처럼 "곧 적히면 되는" 쓰기는 모았다가 한 번에 적는다.
// 프로세스 여러 개가 한 줄씩 따로 쓰면 서로 차례를 기다리느라 요청 처리가 밀린다.

interface Deferred {
  run: (c: Conn) => Promise<unknown>;
  then?: () => unknown;
}
let deferred: Deferred[] = [];
let flushing: Promise<void> | null = null;

/** run 은 다음 묶음에서 실행된다. then 은 그 묶음이 적힌 뒤에 불린다 */
export function later(run: Deferred['run'], then?: Deferred['then']): void {
  deferred.push({ run, then });
}

/** 모아 둔 쓰기를 한 번에 적는다. 작업 프로세스가 짧은 간격으로 부른다 */
export function flush(): Promise<void> {
  // 앞 묶음이 아직 적히는 중이면 기다린다 — 같은 연결의 '접속'과 '끊김'이 뒤바뀌면 안 된다
  if (flushing || !deferred.length) return flushing ?? Promise.resolve();
  flushing = writeDeferred().finally(() => (flushing = null));
  return flushing;
}

async function writeDeferred(): Promise<void> {
  const items = deferred;
  deferred = [];
  try {
    await tx(async (c) => {
      for (const it of items) await it.run(c);
    });
  } catch (e) {
    if (db.isBusy(e)) {
      deferred = items.concat(deferred); // 다른 프로세스가 오래 쓰는 중 — 다음에 다시
      return;
    }
    // 한 건이 잘못됐다 → 하나씩 적어서 잘못된 것만 버린다
    for (const it of items) {
      try {
        await it.run(db);
      } catch (err) {
        console.error('[모아 쓰기]', err);
        it.then = undefined;
      }
    }
  }
  for (const it of items) {
    try {
      await it.then?.();
    } catch (err) {
      console.error('[모아 쓰기 뒤처리]', err);
    }
  }
}

/** 이 서버가 꺼질 때 정리되지 못한 잠깐 쓰는 상태를 비운다. 서버를 켤 때 주 프로세스만 부른다 */
export async function resetEphemeral(): Promise<void> {
  await online.clearNode(NODE_NAME);
  await db.run('DELETE FROM worker_stats WHERE node = $1', NODE_NAME);
  // 통화와 위치 기록은 어느 서버의 것인지 적혀 있지 않다 → 이제 아무도 접속해 있지 않은 것만 닫는다
  await db.run(
    'DELETE FROM calls WHERE from_socket NOT IN (SELECT socket_id FROM online) AND (to_socket IS NULL OR to_socket NOT IN (SELECT socket_id FROM online))',
  );
  await db.run('UPDATE location_logs SET ended_at = $1 WHERE ended_at IS NULL AND user_id NOT IN (SELECT user_id FROM online)', Date.now());
}

export const ping = () => db.get('SELECT 1 AS ok');

// ───────── 사용자

interface UserRow {
  id: string;
  phone_hash: string;
  phone_tail: string;
  nickname: string;
  bio: string;
  avatar: string | null;
  visibility: Visibility;
  tags: string;
  status: string;
  status_until: number;
  notify: string;
  birth_date: string | null;
  consent_version: string | null;
  suspended_until: number;
  suspended_reason: string | null;
  created_at: number;
  pin_hash: string | null;
  pin_reset_at: number | null;
  notice: string | null;
  totp_secret?: string | null;
  adult_from?: number | null;
  guarded?: number;
  totp_step?: number;
  caution_until?: number;
  passkey_n?: number;
}

/** 운영자 번호(환경 변수)의 해시. auth 가 시작할 때 채운다 */
export const adminPhoneHashes = new Set<string>();

function parse<T>(json: string | null | undefined, fallback: T): T {
  try {
    return json ? (JSON.parse(json) as T) : fallback;
  } catch {
    return fallback;
  }
}

const toPublic = (r: Pick<UserRow, 'id' | 'nickname' | 'bio' | 'avatar' | 'tags' | 'status' | 'status_until'> & Partial<Pick<UserRow, 'created_at' | 'caution_until'>>): PublicUser => {
  const live = r.status_until > Date.now();
  return {
    id: r.id,
    nickname: r.nickname,
    bio: r.bio,
    avatar: r.avatar,
    tags: parse<string[]>(r.tags, []).filter((t) => (INTERESTS as readonly string[]).includes(t)),
    status: live ? r.status : '',
    statusUntil: live ? r.status_until : 0,
    ...(r.created_at && Date.now() - r.created_at < FRESH_MS ? { fresh: true } : {}),
    ...(r.caution_until && r.caution_until > Date.now() ? { caution: true } : {}),
  };
};

const toNotify = (json: string): NotifyPrefs => {
  const p = parse<Partial<NotifyPrefs>>(json, {});
  return { preview: p.preview !== false, quiet: { on: false, from: 23 * 60, to: 7 * 60, tz: 'Asia/Seoul', ...p.quiet } };
};

/** 청소년 보호 대상인가. 생년월일을 아직 받지 못한 사람은 약관 화면에서 막혀 있으므로 여기서는 아니라고 본다 */
const isMinor = (r: { adult_from?: number | null }) => !!r.adult_from && r.adult_from > Date.now();

const toMe = (r: UserRow): Me => ({
  ...toPublic(r),
  visibility: r.visibility,
  notify: toNotify(r.notify),
  phoneTail: r.phone_tail,
  needsConsent: r.consent_version !== LEGAL_VERSION,
  needsBirthDate: !r.birth_date,
  hasPin: !!r.pin_hash,
  pinResetAt: r.pin_hash ? r.pin_reset_at : null,
  hasTotp: !!r.totp_secret,
  minor: isMinor(r),
  guarded: !!r.guarded,
  passkeys: Number(r.passkey_n ?? 0),
  isAdmin: adminPhoneHashes.has(r.phone_hash),
});

/** 내 정보를 만들 때 함께 읽는 것 */
const ME_EXTRA = '(SELECT COUNT(*) FROM passkeys k WHERE k.user_id = u.id) AS passkey_n';
const userRow = (id: string) => db.get<UserRow>(`SELECT u.*, ${ME_EXTRA} FROM users u WHERE u.id = $1`, id);

export interface NewUser {
  id: string;
  nickname: string;
  phoneHash: string;
  phoneTail: string;
  birthDate: string;
}

/** 생년월일은 잠가서 적는다. 나이를 확인한 뒤에는 다시 꺼내 볼 일이 없다 */
const sealBirth = (userId: string, birthDate: string) => keys.seal(birthDate, `birth:${userId}`);

const CONSENT_DOCS = ['terms', 'privacy', 'location', 'age14'] as const;

async function insertConsents(c: Conn, userId: string, now: number) {
  for (const doc of CONSENT_DOCS) {
    await c.run('INSERT INTO consents (user_id, doc, version, agreed_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', userId, doc, LEGAL_VERSION, now);
  }
}

export async function createUser(u: NewUser): Promise<void> {
  const now = Date.now();
  await tx(async (c) => {
    await c.run(
      'INSERT INTO users (id, phone_hash, phone_tail, nickname, birth_date, consent_version, created_at, adult_from) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      u.id, u.phoneHash, u.phoneTail, u.nickname, sealBirth(u.id, u.birthDate), LEGAL_VERSION, now, adultFrom(u.birthDate),
    );
    await insertConsents(c, u.id, now);
  });
}

/** 약관이 바뀌었거나 예전에 가입한 사람이 다시 동의할 때 */
export async function recordConsent(userId: string, birthDate: string | null): Promise<void> {
  await tx(async (c) => {
    await c.run(
      'UPDATE users SET consent_version = $1, birth_date = COALESCE($2, birth_date), adult_from = COALESCE($3, adult_from) WHERE id = $4',
      LEGAL_VERSION, birthDate && sealBirth(userId, birthDate), birthDate && adultFrom(birthDate), userId,
    );
    await insertConsents(c, userId, Date.now());
  });
}

export const getUserIdByPhone = async (phoneHash: string): Promise<string | null> =>
  (await db.get<{ id: string }>('SELECT id FROM users WHERE phone_hash = $1', phoneHash))?.id ?? null;

export interface Suspension {
  until: number;
  reason: string;
}

const toSuspension = (r: UserRow | undefined): Suspension | null =>
  r && r.suspended_until > Date.now() ? { until: r.suspended_until, reason: r.suspended_reason ?? '' } : null;

export const getSuspension = async (userId: string) => toSuspension(await userRow(userId));

export const setSuspension = (userId: string, until: number, reason: string | null) =>
  db.run('UPDATE users SET suspended_until = $1, suspended_reason = $2 WHERE id = $3', until, reason, userId);

/** 신고 처리로 정지한다. 이미 더 길게 정지돼 있으면 줄이지 않는다. 지금 적용된 기간을 돌려준다 */
export async function extendSuspension(userId: string, until: number, reason: string): Promise<Suspension | null> {
  await db.run('UPDATE users SET suspended_until = $1, suspended_reason = $2 WHERE id = $3 AND suspended_until < $1', until, reason, userId);
  return getSuspension(userId);
}

/** 탈퇴한 사람에게 건 이용 정지. 계정이 없으므로 번호를 섞은 값에 건다 */
export const phoneBans = {
  get: async (phoneHash: string): Promise<Suspension | null> =>
    (await db.get<Suspension>('SELECT until, reason FROM phone_bans WHERE phone_hash = $1 AND until > $2', phoneHash, Date.now())) ?? null,
  put: (phoneHash: string, until: number, reason: string) =>
    db.run(
      `INSERT INTO phone_bans (phone_hash, until, reason) VALUES ($1, $2, $3)
       ON CONFLICT (phone_hash) DO UPDATE SET until = excluded.until, reason = excluded.reason WHERE phone_bans.until < excluded.until`,
      phoneHash, until, reason,
    ),
  remove: (phoneHash: string) => db.run('DELETE FROM phone_bans WHERE phone_hash = $1', phoneHash),
  purge: () => db.run('DELETE FROM phone_bans WHERE until <= $1', Date.now()),
};

/** 화면에 뜰 때까지 남겨 두는 운영자의 경고 */
// ───────── 청소년 보호

/** 청소년 보호 대상인가 */
export const minorOf = async (userId: string) => isMinor((await db.get<{ adult_from: number | null }>('SELECT adult_from FROM users WHERE id = $1', userId)) ?? {});
export const guardedOf = async (userId: string) => !!(await db.get<{ guarded: number }>('SELECT guarded FROM users WHERE id = $1', userId))?.guarded;
/** 보호자의 요청으로 제한을 걸거나 푼다. 공개 범위도 친구까지로 좁힌다 */
export const setGuarded = (userId: string, on: boolean) =>
  db.run(`UPDATE users SET guarded = $1${on ? ", visibility = CASE WHEN visibility = 'all' THEN 'friends' ELSE visibility END" : ''} WHERE id = $2`, on ? 1 : 0, userId);

// ───────── 조치 기록과 이의 제기

interface SanctionRow {
  id: number;
  user_id: string;
  action: SanctionAction;
  reason: string;
  until: number;
  created_at: number;
  revoked_at: number | null;
}
const toSanction = (r: SanctionRow): Sanction => ({ id: r.id, action: r.action, reason: r.reason, createdAt: r.created_at, until: r.until, revoked: r.revoked_at !== null });
const YEAR_MS = 365 * 86_400_000;

export const sanctions = {
  add: async (s: { userId: string; action: SanctionAction; reason: string; reportId?: string; adminId: string; until: number }) => {
    await db.run(
      `INSERT INTO sanctions (user_id, phone_hash, action, reason, report_id, admin_id, until, created_at)
       VALUES ($1, (SELECT phone_hash FROM users WHERE id = $1), $2, $3, $4, $5, $6, $7)`,
      s.userId, s.action, s.reason, s.reportId ?? null, s.adminId, s.until, Date.now(),
    );
    await tally.add(`action:${s.action}`);
  },
  /** 최근 1년 동안 받은(취소되지 않은) 조치의 수. 탈퇴하고 같은 번호로 다시 가입해도 이어서 센다 */
  recent: (userId: string) =>
    count(
      `SELECT COUNT(*) AS c FROM sanctions WHERE revoked_at IS NULL AND created_at > $2
         AND (user_id = $1 OR phone_hash = (SELECT phone_hash FROM users WHERE id = $1))`,
      userId, Date.now() - YEAR_MS,
    ),
  of: async (userId: string): Promise<Sanction[]> =>
    (await db.all<SanctionRow>('SELECT * FROM sanctions WHERE user_id = $1 ORDER BY id DESC LIMIT 20', userId)).map(toSanction),
  /** 지금 걸려 있는 정지를 만든 조치 */
  current: async (userId: string): Promise<Sanction | null> => {
    const r = await db.get<SanctionRow>("SELECT * FROM sanctions WHERE user_id = $1 AND revoked_at IS NULL AND action <> 'warn' ORDER BY id DESC LIMIT 1", userId);
    return r ? toSanction(r) : null;
  },
  revoke: (id: number) => db.run('UPDATE sanctions SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL', Date.now(), id),
  purge: (cutoff: number) => db.run('DELETE FROM sanctions WHERE created_at < $1', cutoff),
};

interface AppealRow {
  id: number;
  user_id: string;
  sanction_id: number | null;
  body: string;
  status: Appeal['status'];
  answer: string | null;
  created_at: number;
  resolved_at: number | null;
  nickname?: string | null;
}
const appealAad = (userId: string) => `appeal:${userId}`;
const toAppeal = (r: AppealRow): Appeal => ({
  id: r.id, status: r.status, text: keys.open(r.body, appealAad(r.user_id)) ?? '', answer: r.answer, createdAt: r.created_at, resolvedAt: r.resolved_at,
});

export const appeals = {
  /** 같은 조치에는 한 번만 낼 수 있다. 이미 냈으면 null */
  add: (userId: string, sanctionId: number | null, text: string): Promise<Appeal | null> =>
    tx(async (c) => {
      const mine = await c.all<{ sanction_id: number | null; status: string }>('SELECT sanction_id, status FROM appeals WHERE user_id = $1', userId);
      if (mine.some((a) => a.status === 'open' || a.sanction_id === sanctionId)) return null;
      await c.run('INSERT INTO appeals (user_id, sanction_id, body, created_at) VALUES ($1, $2, $3, $4)', userId, sanctionId, keys.seal(text, appealAad(userId)), Date.now());
      await tally.add('appeal', 1, c);
      const r = await c.get<AppealRow>('SELECT * FROM appeals WHERE user_id = $1 ORDER BY id DESC LIMIT 1', userId);
      return r ? toAppeal(r) : null;
    }),
  latestOf: async (userId: string): Promise<Appeal | null> => {
    const r = await db.get<AppealRow>('SELECT * FROM appeals WHERE user_id = $1 ORDER BY id DESC LIMIT 1', userId);
    return r ? toAppeal(r) : null;
  },
  list: async (open: boolean): Promise<AdminAppeal[]> => {
    const rows = await db.all<AppealRow>(
      `SELECT a.*, u.nickname FROM appeals a LEFT JOIN users u ON u.id = a.user_id WHERE a.status ${open ? '=' : '<>'} 'open' ORDER BY a.id ${open ? 'ASC' : 'DESC'} LIMIT 100`,
    );
    const out: AdminAppeal[] = [];
    for (const r of rows) {
      const history = await sanctions.of(r.user_id);
      out.push({ ...toAppeal(r), userId: r.user_id, nickname: r.nickname ?? '탈퇴한 사람', sanction: history.find((s) => s.id === r.sanction_id) ?? null, history });
    }
    return out;
  },
  get: (id: number) => db.get<AppealRow>('SELECT * FROM appeals WHERE id = $1', id),
  resolve: async (id: number, status: 'accepted' | 'rejected', answer: string, adminId: string) =>
    (await db.run("UPDATE appeals SET status = $1, answer = $2, admin_id = $3, resolved_at = $4 WHERE id = $5 AND status = 'open'", status, answer, adminId, Date.now(), id)) === 1,
  purge: (cutoff: number) => db.run("DELETE FROM appeals WHERE status <> 'open' AND resolved_at < $1", cutoff),
};

// ───────── 서비스 설정, 차단한 사진, 달마다 세는 숫자

export const settings = {
  get: async <T>(key: string): Promise<T | null> => {
    const r = await db.get<{ value: string }>('SELECT value FROM settings WHERE key = $1', key);
    return r ? parse<T | null>(r.value, null) : null;
  },
  set: (key: string, value: unknown) =>
    value === null
      ? db.run('DELETE FROM settings WHERE key = $1', key)
      : db.run(
          'INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
          key, JSON.stringify(value), Date.now(),
        ),
};
export const serviceNotice = () => settings.get<ServiceNotice>('service');

export const blockedFiles = {
  has: (hash: string) => has('SELECT 1 AS x FROM blocked_files WHERE hash = $1', hash),
  add: (hash: string, note: string, adminId: string) =>
    db.run('INSERT INTO blocked_files (hash, note, admin_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (hash) DO NOTHING', hash, note.slice(0, 80), adminId, Date.now()),
  count: () => count('SELECT COUNT(*) AS c FROM blocked_files'),
};

/** 한국 시각으로 이번 달 */
const monthOf = (at = Date.now()) => new Date(at + 9 * 3600_000).toISOString().slice(0, 7);

export const tally = {
  add: (key: string, n = 1, c: Pick<Conn, 'run'> = db) =>
    c.run('INSERT INTO tally (month, key, n) VALUES ($1, $2, $3) ON CONFLICT (month, key) DO UPDATE SET n = tally.n + excluded.n', monthOf(), key, n),
  /** 최근 달부터. 숫자가 하나도 없는 달은 나오지 않는다 */
  months: async (limit = 12): Promise<TransparencyMonth[]> => {
    const rows = await db.all<{ month: string; key: string; n: number }>('SELECT month, key, n FROM tally ORDER BY month DESC');
    const by = new Map<string, TransparencyMonth>();
    for (const r of rows) {
      let m = by.get(r.month);
      if (!m) {
        if (by.size >= limit) break;
        m = { month: r.month, reports: 0, byReason: {}, actions: {}, appeals: 0, appealsAccepted: 0, blockedUploads: 0, agencyRequests: 0, agencyProvided: 0 };
        by.set(r.month, m);
      }
      const n = Number(r.n);
      const [kind, sub] = r.key.split(':');
      if (kind === 'report') {
        m.reports += n;
        (m.byReason as Record<string, number>)[sub] = n;
      } else if (kind === 'action') (m.actions as Record<string, number>)[sub] = n;
      else if (r.key === 'appeal') m.appeals = n;
      else if (r.key === 'appeal:accepted') m.appealsAccepted = n;
      else if (r.key === 'blocked') m.blockedUploads = n;
      else if (kind === 'agency') {
        m.agencyRequests += n;
        if (sub === 'provided') m.agencyProvided = n;
      }
    }
    return [...by.values()];
  },
};

export const agency = {
  add: async (r: { agency: string; basis: string; scope: string; result: 'provided' | 'refused' }) => {
    await db.run('INSERT INTO agency_requests (agency, basis, scope, result, created_at) VALUES ($1, $2, $3, $4, $5)', r.agency, r.basis, r.scope, r.result, Date.now());
    await tally.add(`agency:${r.result}`);
  },
  list: () => db.all<{ id: number; agency: string; basis: string; scope: string; result: string; created_at: number }>('SELECT * FROM agency_requests ORDER BY id DESC LIMIT 100'),
};

export const notices = {
  get: async (userId: string) => (await db.get<{ notice: string | null }>('SELECT notice FROM users WHERE id = $1', userId))?.notice ?? null,
  set: (userId: string, text: string | null) => db.run('UPDATE users SET notice = $1 WHERE id = $2', text, userId),
  /** 아직 보지 못한 다른 알림이 있으면 덮어쓰지 않는다 */
  setIfEmpty: (userId: string, text: string) => db.run('UPDATE users SET notice = $1 WHERE id = $2 AND notice IS NULL', text, userId),
};

export async function getMe(id: string): Promise<Me | null> {
  const r = await userRow(id);
  return r ? toMe(r) : null;
}

export async function getPublicUser(id: string): Promise<PublicUser | null> {
  const r = await userRow(id);
  return r ? toPublic(r) : null;
}

export async function getPublicUsers(ids: string[]): Promise<PublicUser[]> {
  if (!ids.length) return [];
  return (await db.all<UserRow>(`SELECT * FROM users WHERE id IN (${slots(ids.length)})`, ...ids)).map(toPublic);
}

export type UserPatch = Partial<Pick<Me, 'nickname' | 'bio' | 'avatar' | 'visibility' | 'tags' | 'status' | 'statusUntil' | 'notify'>>;
const COLUMN_OF: Record<keyof UserPatch, string> = {
  nickname: 'nickname', bio: 'bio', avatar: 'avatar', visibility: 'visibility', tags: 'tags', status: 'status', statusUntil: 'status_until', notify: 'notify',
};

/**
 * 바꾸려는 칸만 적고, 바꾸기 전과 뒤를 돌려준다. 읽어 둔 값을 통째로 되적으면, 그 사이 다른 기기에서
 * "비공개"로 바꾼 것이 옛 값으로 되돌아가 위치가 다시 드러난다.
 */
export const saveUser = (userId: string, patch: UserPatch): Promise<{ before: Me; after: Me } | null> =>
  tx(async (c) => {
    await c.run('UPDATE users SET id = id WHERE id = $1', userId); // 같은 사람의 저장이 겹치면 차례로
    const row = () => c.get<UserRow>(`SELECT u.*, ${ME_EXTRA} FROM users u WHERE u.id = $1`, userId);
    const was = await row();
    if (!was) return null;
    const keysIn = (Object.keys(COLUMN_OF) as (keyof UserPatch)[]).filter((k) => patch[k] !== undefined);
    if (keysIn.length) {
      const values = keysIn.map((k) => (k === 'tags' || k === 'notify' ? JSON.stringify(patch[k]) : (patch[k] as string | number | null)));
      await c.run(`UPDATE users SET ${keysIn.map((k, i) => `${COLUMN_OF[k]} = $${i + 2}`).join(', ')} WHERE id = $1`, userId, ...values);
    }
    return { before: toMe(was), after: toMe((await row())!) };
  });

export interface DeletedUser {
  /** 함께 사라진 두 사람 대화방 */
  rooms: { id: string; members: string[] }[];
  /** 나가게 된 단체방 */
  groups: string[];
  /** 함께 지울 사진·음성 파일 주소 */
  files: string[];
}

/** 대화방·대화·친구·요청·차단·동의 기록이 함께 지워진다 */
export async function deleteUser(id: string): Promise<DeletedUser> {
  return tx(async (c) => {
    const mine = await c.all<{ id: string; kind: string }>('SELECT r.id, r.kind FROM rooms r JOIN room_members m ON m.room_id = r.id WHERE m.user_id = $1', id);
    const direct = mine.filter((r) => r.kind === 'direct').map((r) => r.id);
    const groups = mine.filter((r) => r.kind === 'group').map((r) => r.id);
    const out: DeletedUser = { rooms: [], groups, files: [] };
    for (const roomId of direct) {
      out.rooms.push({ id: roomId, members: (await c.all<{ user_id: string }>('SELECT user_id FROM room_members WHERE room_id = $1', roomId)).map((m) => m.user_id) });
      out.files.push(...(await filesIn(c, roomId)));
      await c.run('DELETE FROM rooms WHERE id = $1', roomId);
    }
    for (const roomId of groups) {
      out.files.push(...filesOf(await c.all<BodyRow>('DELETE FROM messages WHERE room_id = $1 AND sender_id = $2 RETURNING room_id, sender_id, kind, body', roomId, id)));
      await dropMember(c, roomId, id);
    }
    await c.run('DELETE FROM users WHERE id = $1', id);
    return out;
  });
}

// ───────── 로그인한 기기

/** pinned: 2단계 비밀번호까지 확인하고 들어왔는가 */
export const createSession = (tokenHash: string, id: string, userId: string, device: string, pinned = false) => {
  const now = Date.now();
  return db.run(
    'INSERT INTO sessions (token_hash, id, user_id, device, created_at, last_seen_at, pin_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    tokenHash, id, userId, device, now, now, pinned ? now : 0,
  );
};

export interface Session {
  me: Me;
  sessionId: string;
  suspended: Suspension | null;
  /** 이 기기에서 2단계 비밀번호를 마지막으로 확인한 시각. 확인한 적이 없으면 0 */
  pinAt: number;
  /** 이 기기가 로그인한 시각 */
  since: number;
}

/** 열쇠의 주인과 정지 여부. 오래 쓰지 않아 만료된 열쇠는 없는 것으로 친다 */
export async function getSession(tokenHash: string): Promise<Session | null> {
  const now = Date.now();
  const r = await db.get<UserRow & { session_id: string; pin_at: number; session_at: number }>(
    `SELECT u.*, ${ME_EXTRA}, s.id AS session_id, s.pin_at, s.created_at AS session_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.last_seen_at > $2 AND s.created_at > $3`,
    tokenHash, now - SESSION_KEEP_MS, now - SESSION_MAX_MS,
  );
  return r ? { me: toMe(r), sessionId: r.session_id, suspended: toSuspension(r), pinAt: r.pin_at, since: r.session_at } : null;
}

export const sessions = {
  /** 마지막으로 쓴 시각을 적는다. 이름을 모르던 기기(예전에 로그인한 기기)면 이름도 채운다 */
  touch: (c: Conn, id: string, device = '') =>
    c.run("UPDATE sessions SET last_seen_at = $1, device = CASE WHEN device = '' THEN $2 ELSE device END WHERE id = $3", Date.now(), device, id),
  list: async (userId: string, current: string): Promise<Device[]> =>
    (await db.all('SELECT id, device, created_at, last_seen_at FROM sessions WHERE user_id = $1 AND last_seen_at > $2 ORDER BY last_seen_at DESC', userId, Date.now() - SESSION_KEEP_MS))
      .map((r) => ({ id: r.id, name: r.device || '알 수 없는 기기', current: r.id === current, createdAt: r.created_at, lastSeenAt: r.last_seen_at }))
      .sort((a, b) => Number(b.current) - Number(a.current)),
  /** 그 기기의 로그인과 푸시 구독을 함께 지운다. 지운 기기의 번호를 돌려준다 */
  remove: (userId: string, ids: string[]): Promise<string[]> =>
    tx(async (c) => {
      if (!ids.length) return [];
      const gone = await c.all<{ id: string }>(`DELETE FROM sessions WHERE user_id = $1 AND id IN (${slots(ids.length, 2)}) RETURNING id`, userId, ...ids);
      if (gone.length) await c.run(`DELETE FROM push_subs WHERE session_id IN (${slots(gone.length)})`, ...gone.map((g) => g.id));
      return gone.map((g) => g.id);
    }),
  setPinned: (id: string) => db.run('UPDATE sessions SET pin_at = $1 WHERE id = $2', Date.now(), id),
  /** 비밀번호가 바뀌었다. 다른 기기에서 예전에 확인한 것은 무효로 한다 */
  unpinOthers: (userId: string, keep: string) => db.run('UPDATE sessions SET pin_at = 0 WHERE user_id = $1 AND id <> $2', userId, keep),
  /** 이 가운데 아직 살아 있는 로그인 */
  alive: async (ids: string[]) =>
    ids.length ? (await db.all<{ id: string }>(`SELECT id FROM sessions WHERE id IN (${slots(ids.length)})`, ...ids)).map((r) => r.id) : [],
  /** 오래된 로그인을 지운다. 그 기기의 알림도 함께 끊는다 — 남에게 준 옛 휴대폰에 대화가 계속 뜨면 안 된다 */
  purge: async () => {
    await db.run('DELETE FROM sessions WHERE last_seen_at < $1 OR created_at < $2', Date.now() - SESSION_KEEP_MS, Date.now() - SESSION_MAX_MS);
    await db.run('DELETE FROM push_subs WHERE session_id IS NULL OR session_id NOT IN (SELECT id FROM sessions)');
  },
};

// ───────── 2단계 비밀번호

export const pins = {
  get: async (userId: string) => {
    const r = await db.get<{ pin_hash: string | null; pin_reset_at: number | null; pin_set_at: number; pin_by_at: number }>(
      'SELECT pin_hash, pin_reset_at, pin_set_at, pin_by_at FROM users WHERE id = $1',
      userId,
    );
    return r?.pin_hash ? { hash: r.pin_hash, resetAt: r.pin_reset_at, setAt: r.pin_set_at, byAt: r.pin_by_at } : null;
  },
  /** 처음 정한다. 언제, 언제 로그인한 기기가 정했는지 남긴다. 그 사이 다른 기기가 먼저 정했으면 false */
  create: async (userId: string, hash: string, sessionSince: number) =>
    (await db.run(
      'UPDATE users SET pin_hash = $1, pin_tries = 0, pin_locked_until = 0, pin_reset_at = NULL, pin_set_at = $2, pin_by_at = $3 WHERE id = $4 AND pin_hash IS NULL',
      hash, Date.now(), sessionSince, userId,
    )) === 1,
  /** 바꾸거나(hash) 없앤다(null). 잠금과 초기화 예약도 함께 풀린다 */
  set: (userId: string, hash: string | null) =>
    tx(async (c) => {
      await c.run('UPDATE users SET pin_hash = $1, pin_tries = 0, pin_locked_until = 0, pin_reset_at = NULL WHERE id = $2', hash, userId);
      // 2단계를 없애면 그 위에 얹은 인증 앱과 패스키도 함께 없어진다
      if (hash === null) {
        await c.run('UPDATE users SET totp_secret = NULL, totp_step = 0 WHERE id = $1', userId);
        await c.run('DELETE FROM passkeys WHERE user_id = $1', userId);
      }
    }),
  /** 맞춰 보기 전에 횟수부터 올린다(한꺼번에 여러 번 보내 비켜 가지 못하게). 잠겨 있거나 횟수를 넘겼으면 null */
  addTry: async (userId: string) => {
    const r = await db.get<{ pin_hash: string; pin_tries: number }>(
      'UPDATE users SET pin_tries = pin_tries + 1 WHERE id = $1 AND pin_hash IS NOT NULL AND pin_locked_until <= $2 RETURNING pin_hash, pin_tries',
      userId, Date.now(),
    );
    return r && r.pin_tries <= PIN_MAX_TRIES ? { hash: r.pin_hash, left: PIN_MAX_TRIES - r.pin_tries } : null;
  },
  lock: (userId: string) => db.run('UPDATE users SET pin_locked_until = $1, pin_tries = 0 WHERE id = $2', Date.now() + PIN_LOCK_MS, userId),
  passed: (userId: string) => db.run('UPDATE users SET pin_tries = 0 WHERE id = $1', userId),
  cancelReset: (userId: string) => db.run('UPDATE users SET pin_reset_at = NULL WHERE id = $1', userId),
  /** 초기화를 예약한다. 이미 예약돼 있으면 그 시각 그대로 */
  askReset: async (userId: string, at: number) => {
    await db.run('UPDATE users SET pin_reset_at = $1 WHERE id = $2 AND pin_reset_at IS NULL', at, userId);
    return (await db.get<{ pin_reset_at: number }>('SELECT pin_reset_at FROM users WHERE id = $1', userId))!.pin_reset_at;
  },
};

// ───────── 푸시 알림 구독

export interface PushSub {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** 같은 기기에 다른 사람이 로그인하면 그 기기의 알림은 새 사람 것이 된다 */
export const savePushSub = async (userId: string, sessionId: string, sub: PushSub) => {
  await db.run(
    `INSERT INTO push_subs (endpoint, user_id, session_id, p256dh, auth, created_at) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, session_id = excluded.session_id, p256dh = excluded.p256dh, auth = excluded.auth`,
    sub.endpoint, userId, sessionId, sub.p256dh, sub.auth, Date.now(),
  );
  // 한 사람이 구독을 끝없이 쌓아 메시지 하나에 수많은 요청이 나가게 하지 못하도록 최근 것만 남긴다
  await db.run('DELETE FROM push_subs WHERE user_id = $1 AND endpoint NOT IN (SELECT endpoint FROM push_subs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10)', userId);
};

export const deletePushSub = (endpoint: string, userId?: string) =>
  userId
    ? db.run('DELETE FROM push_subs WHERE endpoint = $1 AND user_id = $2', endpoint, userId)
    : db.run('DELETE FROM push_subs WHERE endpoint = $1', endpoint);

/** 알림을 보낼 기기. 로그인이 살아 있고 이용이 정지되지 않은 사람의 것만 */
export const listPushSubs = (userId: string) =>
  db.all<PushSub>(
    `SELECT p.endpoint, p.p256dh, p.auth FROM push_subs p JOIN sessions s ON s.id = p.session_id AND s.user_id = p.user_id JOIN users u ON u.id = p.user_id
     WHERE p.user_id = $1 AND s.last_seen_at > $2 AND s.created_at > $3 AND u.suspended_until <= $4`,
    userId, Date.now() - SESSION_KEEP_MS, Date.now() - SESSION_MAX_MS, Date.now(),
  );

export const getNotify = async (userId: string): Promise<NotifyPrefs> =>
  toNotify((await db.get<{ notify: string }>('SELECT notify FROM users WHERE id = $1', userId))?.notify ?? '{}');

/** 이 대화방의 알림을 껐는가 */
export const isMuted = (roomId: string, userId: string) => has('SELECT 1 AS x FROM room_members WHERE room_id = $1 AND user_id = $2 AND muted = 1', roomId, userId);

/** 푸시를 보낼 사람들: 그 방에 있고, 알림을 끄지 않았고, 앱을 보고 있지 않고, 알림을 켠 기기가 있는 사람 */
export const pushTargets = async (roomId: string, exceptId: string, called: string[] = []): Promise<string[]> =>
  (
    await db.all<{ id: string }>(
      `SELECT m.user_id AS id FROM room_members m WHERE m.room_id = $1 AND m.user_id <> $2
         AND (m.muted = 0${called.length ? ` OR m.user_id IN (${slots(called.length, 3)})` : ''})
         AND NOT EXISTS (SELECT 1 FROM online o WHERE o.user_id = m.user_id AND o.visible = 1)
         AND EXISTS (SELECT 1 FROM push_subs p WHERE p.user_id = m.user_id)`,
      roomId, exceptId, ...called,
    )
  ).map((r) => r.id);

// ───────── 인증 앱과 패스키

const totpAad = (userId: string) => `totp:${userId}`;

export const second = {
  totp: async (userId: string) => {
    const r = await db.get<{ totp_secret: string | null; totp_step: number }>('SELECT totp_secret, totp_step FROM users WHERE id = $1', userId);
    const secret = r?.totp_secret ? keys.open(r.totp_secret, totpAad(userId)) : null;
    return secret ? { secret, step: r!.totp_step } : null;
  },
  setTotp: (userId: string, secret: string | null, step = 0) =>
    db.run('UPDATE users SET totp_secret = $1, totp_step = $2 WHERE id = $3', secret === null ? null : keys.seal(secret, totpAad(userId)), step, userId),
  /** 쓴 시간 칸을 적는다. 같은 코드를 동시에 두 번 내면 한쪽만 통과한다 */
  useTotpStep: async (userId: string, step: number) => (await db.run('UPDATE users SET totp_step = $1 WHERE id = $2 AND totp_step < $1', step, userId)) === 1,
  passkeys: async (userId: string): Promise<PasskeyInfo[]> =>
    (await db.all('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = $1 ORDER BY created_at', userId)).map((r) => ({
      id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at,
    })),
  passkeyIds: async (userId: string, rpId: string) =>
    (await db.all<{ id: string }>('SELECT id FROM passkeys WHERE user_id = $1 AND rp_id = $2', userId, rpId)).map((r) => r.id),
  passkey: (userId: string, id: string) =>
    db.get<{ id: string; rp_id: string; alg: number; public_key: string; counter: number }>('SELECT id, rp_id, alg, public_key, counter FROM passkeys WHERE user_id = $1 AND id = $2', userId, id),
  addPasskey: async (userId: string, k: { id: string; rpId: string; alg: number; publicKey: string; counter: number; name: string }) =>
    (await db.run(
      'INSERT INTO passkeys (id, user_id, rp_id, alg, public_key, counter, name, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING',
      k.id, userId, k.rpId, k.alg, k.publicKey, k.counter, k.name, Date.now(),
    )) === 1,
  usePasskey: (id: string, counter: number) => db.run('UPDATE passkeys SET counter = $1, last_used_at = $2 WHERE id = $3', counter, Date.now(), id),
  removePasskey: async (userId: string, id: string) => (await db.run('DELETE FROM passkeys WHERE user_id = $1 AND id = $2', userId, id)) === 1,
};

// ───────── 내 위치가 보인 기록

export const locViews = {
  /** 모아 둔 것을 한 번에 적는다. 그 사이 탈퇴한 사람의 것은 건너뛴다 */
  add: (rows: { owner: string; viewer: string; day: number; at: number }[]) =>
    tx(async (c) => {
      for (const r of rows) {
        await c.run(
          `INSERT INTO loc_views (owner_id, viewer_id, day, first_at)
           SELECT $1, $2, $3, $4 WHERE EXISTS (SELECT 1 FROM users WHERE id = $1) AND EXISTS (SELECT 1 FROM users WHERE id = $2)
           ON CONFLICT DO NOTHING`,
          r.owner, r.viewer, r.day, r.at,
        );
      }
    }),
  list: async (ownerId: string, since: number): Promise<LocView[]> =>
    (
      await db.all(
        `SELECT v.day, v.first_at, u.id, u.nickname, u.avatar FROM loc_views v LEFT JOIN users u ON u.id = v.viewer_id
         WHERE v.owner_id = $1 AND v.first_at >= $2 ORDER BY v.first_at DESC LIMIT 300`,
        ownerId, since,
      )
    ).map((r) => ({ day: r.day, at: r.first_at, viewer: r.id ? { id: r.id, nickname: r.nickname, avatar: r.avatar } : null })),
  spans: async (userId: string, since: number): Promise<LocSpan[]> =>
    (await db.all('SELECT started_at, ended_at FROM location_logs WHERE user_id = $1 AND started_at >= $2 ORDER BY started_at DESC LIMIT 100', userId, since)).map((r) => ({
      startedAt: r.started_at, endedAt: r.ended_at,
    })),
  purge: (cutoff: number) => db.run('DELETE FROM loc_views WHERE first_at < $1', cutoff),
};

// ───────── 비밀 메시지의 기기 열쇠

export const e2e = {
  put: (sessionId: string, userId: string, pub: string) =>
    db.run(
      'INSERT INTO e2e_keys (session_id, user_id, pub, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (session_id) DO UPDATE SET pub = EXCLUDED.pub, created_at = EXCLUDED.created_at',
      sessionId, userId, pub, Date.now(),
    ),
  /** 지금 로그인해 있는 기기들의 열쇠만 */
  of: async (userIds: string[]): Promise<E2eKey[]> =>
    (
      await db.all(
        `SELECT k.user_id, k.session_id, k.pub FROM e2e_keys k JOIN sessions s ON s.id = k.session_id AND s.user_id = k.user_id
         WHERE k.user_id IN (${slots(userIds.length)}) AND s.last_seen_at > $${userIds.length + 1} ORDER BY k.created_at`,
        ...userIds, Date.now() - SESSION_KEEP_MS,
      )
    ).map((r) => ({ userId: r.user_id, sessionId: r.session_id, pub: r.pub })),
  purge: () => db.run('DELETE FROM e2e_keys WHERE session_id NOT IN (SELECT id FROM sessions)'),
};

/** 최근에 서로 다른 몇 사람이 이 사람을 신고했는가 */
export const reportersOf = async (targetId: string, since: number) =>
  Number((await db.get<{ c: number }>('SELECT COUNT(DISTINCT reporter_id) AS c FROM reports WHERE target_id = $1 AND created_at > $2', targetId, since))?.c ?? 0);
export const setCaution = (userId: string, until: number) => db.run('UPDATE users SET caution_until = $1 WHERE id = $2', until, userId);

// ───────── 대화방과 대화

const COUNTED = "x.kind NOT IN ('system', 'deleted')";

interface MessageRow {
  id: number;
  room_id: string;
  sender_id: string;
  body: string;
  kind: MessageKind;
  created_at: number;
  client_id: string | null;
  reply_to: number | null;
  sec: number | null;
  fwd?: number;
  mentions?: string | null;
  p_sender?: string | null;
  p_kind?: MessageKind | null;
  p_body?: string | null;
  /** 이 사람에게는 인용한 글을 보여 주면 안 된다 (들어오기 전의 글이거나 차단한 사이의 글) */
  p_hidden?: number;
}

/** 두 사람이 차단한 사이가 아니다. 들어가는 값은 코드에 적힌 열 이름과 자리표뿐이다 */
const notBlocked = (x: string, y: string) =>
  `NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.user_id = ${x} AND b.blocked_id = ${y}) OR (b.user_id = ${y} AND b.blocked_id = ${x}))`;

// 본문은 잠가서 적는다. 어느 방의 누구 말인지를 함께 묶어 두어, 잠긴 채로 다른 방에 옮겨 붙이면 풀리지 않는다
type BodyRow = Pick<MessageRow, 'room_id' | 'sender_id' | 'kind' | 'body'>;
const bodyAad = (roomId: string, senderId: string) => `message:${roomId}:${senderId}`;
const openBody = (r: BodyRow) => (r.kind === 'deleted' ? '' : keys.open(r.body, bodyAad(r.room_id, r.sender_id)));
const isFile = (kind: MessageKind) => kind === 'image' || kind === 'voice';
const filesOf = (rows: BodyRow[]) => rows.filter((r) => isFile(r.kind)).map(openBody).filter((b) => b !== null);
const quote = (r: MessageRow) =>
  r.p_kind === 'text' ? [...(keys.open(r.p_body ?? '', bodyAad(r.room_id, r.p_sender ?? '')) ?? '')].slice(0, 80).join('') : '';

/** body 를 주면 방금 받은 글이라 풀 필요가 없다. 풀 수 없는 글은 지워진 것으로 보인다 */
const toMessage = (r: MessageRow, body = openBody(r)): Message => ({
  id: r.id,
  roomId: r.room_id,
  senderId: r.sender_id,
  kind: body === null ? 'deleted' : r.kind,
  body: body ?? '',
  createdAt: r.created_at,
  ...(r.sec ? { sec: r.sec } : {}),
  ...(r.client_id ? { clientId: r.client_id } : {}),
  ...(r.fwd ? { fwd: true } : {}),
  ...(r.mentions ? { mentions: parse<string[]>(r.mentions, []) } : {}),
  // 원래 메시지가 24시간이 지나 사라졌으면 지워진 것으로 보인다
  ...(r.reply_to
    ? { replyTo: { id: r.reply_to, senderId: r.p_sender ?? '', kind: r.p_hidden ? 'deleted' : (r.p_kind ?? 'deleted'), body: r.p_hidden ? '' : quote(r) } }
    : {}),
});

const MESSAGE_COLS = 'm.*, p.sender_id AS p_sender, p.kind AS p_kind, p.body AS p_body';
const MESSAGE_SELECT = `SELECT ${MESSAGE_COLS} FROM messages m LEFT JOIN messages p ON p.id = m.reply_to`;
/** $1 이 볼 수 있는 글만: 그 방에 들어온 뒤의 것이고, 차단한 사이의 말이 아니다 */
const VISIBLE_SELECT = `SELECT ${MESSAGE_COLS}, CASE WHEN p.created_at < me.joined_at OR NOT (${notBlocked('$1', 'p.sender_id')}) THEN 1 ELSE 0 END AS p_hidden
  FROM messages m LEFT JOIN messages p ON p.id = m.reply_to JOIN room_members me ON me.room_id = m.room_id AND me.user_id = $1
  WHERE m.created_at >= me.joined_at AND ${notBlocked('$1', 'm.sender_id')}`;

async function withReactions(c: Conn, list: Message[]): Promise<Message[]> {
  if (!list.length) return list;
  const rows = await c.all<{ message_id: number; user_id: string; emoji: string }>(
    `SELECT message_id, user_id, emoji FROM reactions WHERE message_id IN (${slots(list.length)}) ORDER BY created_at`,
    ...list.map((m) => m.id),
  );
  if (!rows.length) return list;
  const byId = new Map(list.map((m) => [m.id, m]));
  for (const r of rows) {
    const m = byId.get(r.message_id)!;
    ((m.reactions ??= {})[r.emoji] ??= []).push(r.user_id);
  }
  return list;
}

/** 투표가 지금 어떻게 되어 있는지 붙인다. mine 은 viewerId 가 고른 것 */
async function withPolls(c: Conn, list: Message[], viewerId: string): Promise<Message[]> {
  const ids = list.filter((m) => m.kind === 'poll').map((m) => m.id);
  if (!ids.length) return list;
  const state = new Map<number, PollState>();
  for (const p of await c.all<{ message_id: number; multi: number; options: number; closed: number }>(`SELECT * FROM polls WHERE message_id IN (${slots(ids.length)})`, ...ids)) {
    state.set(p.message_id, { multi: !!p.multi, closed: !!p.closed, counts: new Array(p.options).fill(0), voters: 0, mine: [] });
  }
  const seen = new Map<number, Set<string>>();
  for (const v of await c.all<{ message_id: number; user_id: string; choice: number }>(
    `SELECT message_id, user_id, choice FROM poll_votes WHERE message_id IN (${slots(ids.length)}) ORDER BY choice`,
    ...ids,
  )) {
    const s = state.get(v.message_id);
    if (!s || v.choice < 0 || v.choice >= s.counts.length) continue;
    s.counts[v.choice]++;
    (seen.get(v.message_id) ?? seen.set(v.message_id, new Set()).get(v.message_id)!).add(v.user_id);
    if (v.user_id === viewerId) s.mine.push(v.choice);
  }
  for (const m of list) {
    const s = state.get(m.id);
    if (s) m.poll = { ...s, voters: seen.get(m.id)?.size ?? 0 };
  }
  return list;
}

export const polls = {
  /** 표를 바꾼다. choices 가 비어 있으면 표를 거둔다. 마감됐거나 없는 투표면 null */
  vote: (messageId: number, userId: string, choices: number[]): Promise<PollState | null> =>
    tx(async (c) => {
      const p = await c.get<{ multi: number; options: number; closed: number }>('SELECT * FROM polls WHERE message_id = $1', messageId);
      if (!p || p.closed) return null;
      const picked = [...new Set(choices)].filter((n) => n >= 0 && n < p.options).slice(0, p.multi ? p.options : 1);
      await c.run('DELETE FROM poll_votes WHERE message_id = $1 AND user_id = $2', messageId, userId);
      for (const n of picked) await c.run('INSERT INTO poll_votes (message_id, user_id, choice) VALUES ($1, $2, $3)', messageId, userId, n);
      return (await withPolls(c, [{ id: messageId, kind: 'poll' } as Message], userId))[0].poll ?? null;
    }),
  /** 만든 사람이 마감한다 */
  close: async (messageId: number, senderId: string) =>
    (await db.run('UPDATE polls SET closed = 1 WHERE closed = 0 AND message_id IN (SELECT id FROM messages WHERE id = $1 AND sender_id = $2)', messageId, senderId)) === 1,
  stateFor: async (messageId: number, viewerId: string) => (await withPolls(db, [{ id: messageId, kind: 'poll' } as Message], viewerId))[0].poll ?? null,
};

const pairKey = (x: string, y: string) => (x < y ? `${x}:${y}` : `${y}:${x}`);

export interface RoomInfo {
  id: string;
  kind: 'direct' | 'group';
  title: string;
  ownerId: string | null;
  noticeId: number | null;
  members: string[];
  /** 두 사람이 모두 한 번 이상 말했는가 (두 사람 대화방만) */
  canFriend: boolean;
}

interface InfoRow {
  id: string;
  kind: 'direct' | 'group';
  title: string;
  owner_id: string | null;
  notice_id: number | null;
  user_id: string;
  spoke: number;
}

function toInfo(rows: InfoRow[]): RoomInfo | null {
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    ownerId: r.owner_id,
    noticeId: r.notice_id,
    members: rows.map((m) => m.user_id),
    canFriend: r.kind === 'direct' && rows.length === 2 && rows.every((m) => !!m.spoke),
  };
}

const INFO = 'SELECT r.id, r.kind, r.title, r.owner_id, r.notice_id, m.user_id, m.spoke FROM rooms r JOIN room_members m ON m.room_id = r.id';

export const getRoomInfo = async (roomId: string, c: Conn = db) => toInfo(await c.all<InfoRow>(`${INFO} WHERE r.id = $1 ORDER BY m.joined_at, m.user_id`, roomId));

export const getRoomBetween = async (x: string, y: string, c: Conn = db) => toInfo(await c.all<InfoRow>(`${INFO} WHERE r.pair_key = $1`, pairKey(x, y)));

/** 그 방에 있는 사람인지만 가볍게 본다 (입력 중 표시처럼 잦은 일에) */
export const roomMemberIds = async (roomId: string) =>
  (await db.all<{ user_id: string }>('SELECT user_id FROM room_members WHERE room_id = $1', roomId)).map((r) => r.user_id);

interface RoomViewRow {
  id: string;
  kind: 'direct' | 'group';
  title: string;
  owner_id: string | null;
  notice_id: number | null;
  created_by: string;
  created_at: number;
  last_activity_at: number;
  my_spoke: number;
  muted: number;
  peer_spoke: number | null;
  peer_read: number | null;
  u_id: string | null;
  nickname: string;
  bio: string;
  avatar: string | null;
  tags: string;
  status: string;
  status_until: number;
  members: number;
  unread: number;
  last_id: number | null;
}

async function roomViews(viewerId: string, roomId: string | null, c: Conn = db): Promise<Room[]> {
  const rows = await c.all<RoomViewRow>(
    `SELECT r.id, r.kind, r.title, r.owner_id, r.notice_id, r.created_by, r.created_at, r.last_activity_at,
       me.spoke AS my_spoke, me.muted, peer.spoke AS peer_spoke, peer.read_at AS peer_read,
       u.id AS u_id, u.nickname, u.bio, u.avatar, u.tags, u.status, u.status_until,
       (SELECT COUNT(*) FROM room_members n WHERE n.room_id = r.id) AS members,
       (SELECT COUNT(*) FROM messages x WHERE x.room_id = r.id AND x.sender_id <> $1 AND x.created_at > me.read_at AND ${COUNTED} AND ${notBlocked('$1', 'x.sender_id')}) AS unread,
       (SELECT MAX(x.id) FROM messages x WHERE x.room_id = r.id AND x.created_at >= me.joined_at AND ${notBlocked('$1', 'x.sender_id')}) AS last_id
     FROM room_members me JOIN rooms r ON r.id = me.room_id
     LEFT JOIN room_members peer ON r.kind = 'direct' AND peer.room_id = r.id AND peer.user_id <> me.user_id
     LEFT JOIN users u ON u.id = peer.user_id
     WHERE me.user_id = $1 ${roomId ? 'AND r.id = $2' : ''} ORDER BY r.last_activity_at DESC`,
    ...(roomId ? [viewerId, roomId] : [viewerId]),
  );
  const lastIds = rows.map((r) => r.last_id).filter((x): x is number => x !== null);
  const last = new Map<number, Message>();
  if (lastIds.length) {
    for (const m of await c.all<MessageRow>(`SELECT * FROM messages WHERE id IN (${slots(lastIds.length)})`, ...lastIds)) last.set(m.id, toMessage(m));
  }
  const notices = await noticesOf(c, viewerId, rows.map((r) => r.notice_id).filter((x): x is number => x !== null));
  return rows
    .filter((r) => r.kind === 'group' || r.u_id)
    .map((r) => ({
      id: r.id,
      kind: r.kind,
      peer: r.u_id ? toPublic({ ...r, id: r.u_id }) : null,
      title: r.title,
      memberCount: r.members,
      ownerId: r.owner_id,
      notice: (r.notice_id !== null && notices.get(r.notice_id)) || null,
      muted: !!r.muted,
      createdAt: r.created_at,
      lastActivityAt: r.last_activity_at,
      expiresAt: r.last_activity_at + TTL_MS,
      lastMessage: (r.last_id !== null && last.get(r.last_id)) || null,
      unread: r.unread,
      canFriend: r.kind === 'direct' && !!r.my_spoke && !!r.peer_spoke,
      peerReadAt: r.peer_read ?? 0,
      // 말이 한 번도 오가지 않은 방은 만든 사람에게만 보인다
      _hidden: r.kind === 'direct' && r.last_id === null && r.created_by !== viewerId,
    }))
    .map(({ _hidden, ...room }) => (_hidden && !roomId ? null : room))
    .filter((r): r is Room => r !== null);
}

/** 공지로 걸린 글들. 지워졌거나 24시간이 지났거나, 보는 사람과 차단한 사이의 글이면 빠진다 */
async function noticesOf(c: Conn, viewerId: string, ids: number[]): Promise<Map<number, RoomNotice>> {
  const out = new Map<number, RoomNotice>();
  if (!ids.length) return out;
  const rows = await c.all<MessageRow>(
    `SELECT n.* FROM messages n WHERE n.kind = 'text' AND n.created_at >= $2 AND ${notBlocked('$1', 'n.sender_id')} AND n.id IN (${slots(ids.length, 3)})`,
    viewerId, Date.now() - TTL_MS, ...ids,
  );
  for (const r of rows) out.set(r.id, { id: r.id, senderId: r.sender_id, body: [...(openBody(r) ?? '')].slice(0, NOTICE_MAX).join('') });
  return out;
}

export const noticeOf = async (roomId: string, viewerId: string): Promise<RoomNotice | null> => {
  const id = (await db.get<{ notice_id: number | null }>('SELECT notice_id FROM rooms WHERE id = $1', roomId))?.notice_id;
  return id ? ((await noticesOf(db, viewerId, [id])).get(id) ?? null) : null;
};

export const setNotice = (roomId: string, messageId: number | null) => db.run('UPDATE rooms SET notice_id = $1 WHERE id = $2', messageId, roomId);

export const getRoom = async (roomId: string, viewerId: string) => (await roomViews(viewerId, roomId))[0] ?? null;

/** 내가 만들었거나, 한 마디라도 오간 방만 목록에 보인다 (빈 방이 상대 목록에 쌓이지 않게) */
export const listRooms = (viewerId: string) => roomViews(viewerId, null);

/** 두 사람의 방을 찾거나 만든다. 두 프로세스가 동시에 만들려 해도 하나만 생긴다 (pair_key 가 유일) */
export function ensureRoom(newId: string, me: string, peer: string): Promise<RoomInfo> {
  return tx(async (c) => {
    const found = await getRoomBetween(me, peer, c);
    if (found) return found;
    const now = Date.now();
    const made = await c.run(
      "INSERT INTO rooms (id, kind, pair_key, created_by, created_at, last_activity_at) VALUES ($1, 'direct', $2, $3, $4, $5) ON CONFLICT DO NOTHING",
      newId, pairKey(me, peer), me, now, now,
    );
    if (made) {
      for (const id of [me, peer]) await c.run('INSERT INTO room_members (room_id, user_id, joined_at) VALUES ($1, $2, $3)', newId, id, now);
    }
    return (await getRoomBetween(me, peer, c))!;
  });
}

export interface Page {
  messages: Message[];
  /** 더 지난 대화가 있는가 */
  more: boolean;
}

/** 지난 대화를 최근 것부터 한 쪽씩. 단체방은 들어온 뒤의 대화만 보인다. 차단한 사이의 말은 빠진다 */
export async function listMessages(roomId: string, viewerId: string, before?: number, limit = HISTORY_PAGE): Promise<Page> {
  const rows = await db.all<MessageRow>(
    `${VISIBLE_SELECT} AND m.room_id = $2 AND m.created_at >= $3 ${before ? 'AND m.id < $5' : ''}
     ORDER BY m.id DESC LIMIT $4`,
    ...[viewerId, roomId, Date.now() - TTL_MS, limit + 1, ...(before ? [before] : [])],
  );
  const more = rows.length > limit;
  return { messages: await withPolls(db, await withReactions(db, rows.slice(0, limit).reverse().map((r) => toMessage(r))), viewerId), more };
}

/** 신고에 붙일 최근 대화 */
export const latestMessages = async (roomId: string, limit: number, senderId?: string): Promise<Message[]> =>
  (
    await db.all<MessageRow>(
      `SELECT * FROM messages WHERE room_id = $1 ${senderId ? 'AND sender_id = $3' : ''} ORDER BY id DESC LIMIT $2`,
      ...(senderId ? [roomId, limit, senderId] : [roomId, limit]),
    )
  )
    .reverse()
    .map((r) => toMessage(r));

/** 이 사람이 볼 수 있는 글일 때만 돌려준다. 번호는 차례대로 올라 짐작할 수 있으므로 번호로 찾는 길은 모두 이것을 거친다 */
export async function getMessageFor(viewerId: string, id: number): Promise<Message | null> {
  const r = await db.get<MessageRow>(`${VISIBLE_SELECT} AND m.id = $2 AND m.created_at >= $3`, viewerId, id, Date.now() - TTL_MS);
  return r ? (await withPolls(db, [toMessage(r)], viewerId))[0] : null;
}

/** 그 글을 볼 수 있는, 그 방의 사람들 */
export const viewersOf = async (messageId: number) =>
  (
    await db.all<{ user_id: string }>(
      `SELECT me.user_id FROM messages m JOIN room_members me ON me.room_id = m.room_id WHERE m.id = $1 AND m.created_at >= me.joined_at AND ${notBlocked('me.user_id', 'm.sender_id')}`,
      messageId,
    )
  ).map((r) => r.user_id);

export interface NewMessage {
  kind: MessageKind;
  body: string;
  clientId?: string | null;
  replyTo?: number | null;
  sec?: number | null;
  fwd?: boolean;
  mentions?: string[];
  /** 투표일 때: 여러 개를 고를 수 있는가, 고를 것이 몇 개인가 */
  poll?: { multi: boolean; options: number };
}

/** 이미 받은 메시지를 다시 보낸 것인가 (답이 돌아가기 전에 연결이 끊기면 기기는 같은 번호로 다시 보낸다) */
export async function findByClientId(roomId: string, senderId: string, clientId: string): Promise<Message | null> {
  const r = await db.get<MessageRow>(`${MESSAGE_SELECT} WHERE m.room_id = $1 AND m.sender_id = $2 AND m.client_id = $3`, roomId, senderId, clientId);
  return r ? toMessage(r) : null;
}

/** 글·사진·음성은 "말했다"로 치고(친구 추가 조건), 통화 기록과 안내는 치지 않는다. 이미 들어간 메시지면 null */
export function addMessage(roomId: string, senderId: string, m: NewMessage): Promise<Message | null> {
  const now = Date.now();
  const spoke = m.kind === 'call' || m.kind === 'system' ? 0 : 1;
  return tx(async (c) => {
    const row = await c.get<{ id: number }>(
      `INSERT INTO messages (room_id, sender_id, kind, body, file_key, created_at, client_id, reply_to, sec, fwd, mentions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT DO NOTHING RETURNING id`,
      roomId, senderId, m.kind, keys.seal(m.body, bodyAad(roomId, senderId)), isFile(m.kind) ? keys.hmac('file', m.body) : null, now, m.clientId ?? null, m.replyTo ?? null, m.sec ?? null,
      m.fwd ? 1 : 0, m.mentions?.length ? JSON.stringify(m.mentions) : null,
    );
    if (!row) return null;
    if (m.poll) await c.run('INSERT INTO polls (message_id, multi, options) VALUES ($1, $2, $3)', row.id, m.poll.multi ? 1 : 0, m.poll.options);
    await c.run('UPDATE rooms SET last_activity_at = $1 WHERE id = $2', now, roomId);
    // 말했다고 해서 그때까지 온 글을 읽은 것으로 치지 않는다. 끊긴 동안 써 둔 글이 나중에 저절로 올라가기도 한다. 읽음은 msg:read 로만 적는다
    if (spoke) await c.run('UPDATE room_members SET spoke = 1 WHERE room_id = $1 AND user_id = $2', roomId, senderId);
    if (m.replyTo) return toMessage((await c.get<MessageRow>(`${MESSAGE_SELECT} WHERE m.id = $1`, row.id))!);
    const made = toMessage(
      { id: row.id, room_id: roomId, sender_id: senderId, kind: m.kind, body: '', created_at: now, client_id: m.clientId ?? null, reply_to: null, sec: m.sec ?? null, fwd: m.fwd ? 1 : 0, mentions: m.mentions?.length ? JSON.stringify(m.mentions) : null },
      m.body,
    );
    if (m.poll) made.poll = { multi: m.poll.multi, closed: false, counts: new Array(m.poll.options).fill(0), voters: 0, mine: [] };
    return made;
  });
}

export const patchOf = (m: Message): RoomPatch => ({ id: m.roomId, lastMessage: m, lastActivityAt: m.createdAt, expiresAt: m.createdAt + TTL_MS });

/** 보낸 사람이 자기 메시지를 지운다. 지운 메시지의 원래 내용을 돌려준다(파일을 지우게). 지울 수 없으면 null */
export const eraseMessage = (id: number, senderId: string): Promise<(Message & { wasNotice: boolean }) | null> =>
  tx(async (c) => {
    const row = await c.get<MessageRow>("SELECT * FROM messages WHERE id = $1 AND sender_id = $2 AND kind IN ('text', 'image', 'voice', 'poll', 'secret')", id, senderId);
    if (!row) return null;
    await c.run("UPDATE messages SET kind = 'deleted', body = '', file_key = NULL, sec = NULL, reply_to = NULL, mentions = NULL, fwd = 0 WHERE id = $1", id);
    await c.run('DELETE FROM reactions WHERE message_id = $1', id);
    await c.run('DELETE FROM polls WHERE message_id = $1', id);
    const wasNotice = (await c.run('UPDATE rooms SET notice_id = NULL WHERE notice_id = $1', id)) > 0;
    return Object.assign(toMessage(row), { wasNotice });
  });

/** 같은 이모티콘을 다시 누르면 취소된다. 한 사람은 메시지마다 하나만 */
export const react = (messageId: number, userId: string, emoji: string): Promise<Record<string, string[]>> =>
  tx(async (c) => {
    const same = await c.run('DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3', messageId, userId, emoji);
    if (!same) {
      await c.run(
        `INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (message_id, user_id) DO UPDATE SET emoji = excluded.emoji, created_at = excluded.created_at`,
        messageId, userId, emoji, Date.now(),
      );
    }
    const out: Record<string, string[]> = {};
    for (const r of await c.all('SELECT user_id, emoji FROM reactions WHERE message_id = $1 ORDER BY created_at', messageId)) (out[r.emoji] ??= []).push(r.user_id);
    return out;
  });

export const markRead = (c: Conn, roomId: string, userId: string, at: number) =>
  c.run('UPDATE room_members SET read_at = $1 WHERE room_id = $2 AND user_id = $3 AND read_at < $1', at, roomId, userId);

/** 그 시각의 글을 아직 읽지 않은 사람들 */
export const unreadBy = async (roomId: string, at: number): Promise<Set<string>> =>
  new Set((await db.all<{ user_id: string }>('SELECT user_id FROM room_members WHERE room_id = $1 AND read_at < $2', roomId, at)).map((r) => r.user_id));

/** 다른 안 읽은 글이 없을 때만 읽은 것으로 적는다. 방금 끝낸 통화의 기록이 "안 읽은 대화"로 남지 않게 */
export const readIfCaughtUp = (roomId: string, userId: string, exceptId: number, at: number) =>
  db.run(
    `UPDATE room_members SET read_at = $1 WHERE room_id = $2 AND user_id = $3 AND NOT EXISTS (
       SELECT 1 FROM messages x WHERE x.room_id = $2 AND x.id <> $4 AND x.sender_id <> $3 AND x.created_at > room_members.read_at AND ${COUNTED})`,
    at, roomId, userId, exceptId,
  );

export const setMuted = (roomId: string, userId: string, muted: boolean) =>
  db.run('UPDATE room_members SET muted = $1 WHERE room_id = $2 AND user_id = $3', muted ? 1 : 0, roomId, userId);

/** 앱 아이콘에 붙일 안 읽은 대화 수. 알림을 끈 방은 세지 않는다 */
export const totalUnread = (userId: string) =>
  count(
    `SELECT COUNT(*) AS c FROM room_members me JOIN messages x ON x.room_id = me.room_id
     WHERE me.user_id = $1 AND me.muted = 0 AND x.sender_id <> $1 AND x.created_at > me.read_at AND ${COUNTED} AND ${notBlocked('$1', 'x.sender_id')}`,
    userId,
  );

const filesIn = async (c: Conn, roomId: string) =>
  filesOf(await c.all<BodyRow>('SELECT room_id, sender_id, kind, body FROM messages WHERE room_id = $1 AND file_key IS NOT NULL', roomId));

/** 방을 통째로 지우고, 함께 지울 파일 주소를 돌려준다 */
export const deleteRoom = (roomId: string): Promise<string[]> =>
  tx(async (c) => {
    const files = await filesIn(c, roomId);
    await c.run('DELETE FROM rooms WHERE id = $1', roomId);
    return files;
  });

/** 이 사진·음성을 볼 수 있는 사람인가: 그것이 올라온 대화방에 있는 사람만 */
export const canOpenFile = (url: string, userId: string) =>
  has(
    `SELECT 1 AS x FROM messages m JOIN room_members me ON me.room_id = m.room_id AND me.user_id = $2
     WHERE m.file_key = $1 AND m.created_at >= me.joined_at`,
    keys.hmac('file', url), userId,
  );

/** 이 가운데 어느 대화에도 붙어 있지 않은 파일. 저장한 뒤 메시지가 올라가지 못했거나, 지우다 만 것이다 */
export async function orphansOf(urls: string[]): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < urls.length; i += 200) {
    const part = new Map(urls.slice(i, i + 200).map((u) => [keys.hmac('file', u), u]));
    for (const r of await db.all<{ file_key: string }>(`SELECT file_key FROM messages WHERE file_key IN (${slots(part.size)})`, ...part.keys())) part.delete(r.file_key);
    out.push(...part.values());
  }
  return out;
}

export interface Purged {
  rooms: { id: string; members: string[] }[];
  files: string[];
}

/** 24시간 규칙: 오래된 대화를 지우고, 24시간 동안 말이 없던 방을 통째로 지운다. 단체방도 같다 */
export const purgeExpired = (): Promise<Purged> =>
  tx(async (c) => {
    const cutoff = Date.now() - TTL_MS;
    const files = filesOf(await c.all<BodyRow>('SELECT room_id, sender_id, kind, body FROM messages WHERE created_at < $1 AND file_key IS NOT NULL', cutoff));
    await c.run('DELETE FROM messages WHERE created_at < $1', cutoff);
    const rows = await c.all<{ id: string; user_id: string | null }>(
      'SELECT r.id, m.user_id FROM rooms r LEFT JOIN room_members m ON m.room_id = r.id WHERE r.last_activity_at < $1',
      cutoff,
    );
    const byId = new Map<string, string[]>();
    for (const r of rows) {
      const list = byId.get(r.id) ?? byId.set(r.id, []).get(r.id)!;
      if (r.user_id) list.push(r.user_id);
    }
    if (byId.size) await c.run('DELETE FROM rooms WHERE last_activity_at < $1', cutoff);
    return { files, rooms: [...byId].map(([id, members]) => ({ id, members })) };
  });

// ───────── 동네 단체방

export const groups = {
  create: (g: { id: string; title: string; owner: string; lat: number; lng: number; minor: boolean }) =>
    tx(async (c) => {
      const now = Date.now();
      await c.run(
        "INSERT INTO rooms (id, kind, title, owner_id, lat, lng, created_by, created_at, last_activity_at, minor) VALUES ($1, 'group', $2, $3, $4, $5, $3, $6, $6, $7)",
        g.id, g.title, g.owner, g.lat, g.lng, now, g.minor ? 1 : 0,
      );
      await c.run('INSERT INTO room_members (room_id, user_id, joined_at, read_at) VALUES ($1, $2, $3, $3)', g.id, g.owner, now);
    }),
  ownedBy: (userId: string) => count("SELECT COUNT(*) AS c FROM rooms WHERE kind = 'group' AND owner_id = $1", userId),
  spot: (roomId: string) => db.get<{ lat: number; lng: number; minor: number }>("SELECT lat, lng, minor FROM rooms WHERE id = $1 AND kind = 'group'", roomId),
  /** 이 네모 안의 방들. 거리는 부른 쪽에서 잰다 */
  within: async (viewerId: string, box: { s: number; n: number; w: number; e: number }, minor: boolean): Promise<(Omit<NearbyGroup, 'distance'> & { lat: number; lng: number })[]> =>
    (
      await db.all(
        `SELECT r.id, r.title, r.lat, r.lng, r.last_activity_at,
           (SELECT COUNT(*) FROM room_members n WHERE n.room_id = r.id) AS members,
           (SELECT COUNT(*) FROM room_members n WHERE n.room_id = r.id AND n.user_id = $1) AS joined
         FROM rooms r WHERE r.kind = 'group' AND r.lat BETWEEN $2 AND $3 AND r.lng BETWEEN $4 AND $5 AND r.minor = $6
           AND NOT EXISTS (SELECT 1 FROM room_bans b WHERE b.room_id = r.id AND b.user_id = $1)
         ORDER BY r.last_activity_at DESC LIMIT 100`,
        viewerId, box.s, box.n, box.w, box.e, minor ? 1 : 0,
      )
    ).map((r) => ({ id: r.id, title: r.title, lat: r.lat, lng: r.lng, memberCount: r.members, joined: !!r.joined, lastActivityAt: r.last_activity_at })),
  isBanned: (roomId: string, userId: string) => has('SELECT 1 AS x FROM room_bans WHERE room_id = $1 AND user_id = $2', roomId, userId),
  /** 자리가 있으면 들어간다. joined: 새로 들어옴, already: 이미 있음, full: 자리가 없음 */
  join: (roomId: string, userId: string, max: number): Promise<'joined' | 'already' | 'full'> =>
    tx(async (c) => {
      // 방 줄을 먼저 고쳐 잡아 두면(값은 그대로) 동시에 들어오려는 사람들이 한 명씩 차례로 센다
      await c.run('UPDATE rooms SET title = title WHERE id = $1', roomId);
      if (await c.get('SELECT 1 AS x FROM room_members WHERE room_id = $1 AND user_id = $2', roomId, userId)) return 'already';
      const n = (await c.get<{ c: number }>('SELECT COUNT(*) AS c FROM room_members WHERE room_id = $1', roomId))!.c;
      if (n >= max) return 'full';
      const now = Date.now();
      await c.run('INSERT INTO room_members (room_id, user_id, joined_at, read_at) VALUES ($1, $2, $3, $3)', roomId, userId, now);
      return 'joined';
    }),
  /** 나간다(또는 내보낸다). 마지막 사람이 나가면 방도 사라진다 */
  leave: (roomId: string, userId: string, ban = false): Promise<{ deleted: boolean; files: string[] }> =>
    tx(async (c) => {
      const files = await filesIn(c, roomId);
      if (ban) await c.run('INSERT INTO room_bans (room_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', roomId, userId);
      const deleted = await dropMember(c, roomId, userId);
      return { deleted, files: deleted ? files : [] };
    }),
  members: async (roomId: string): Promise<GroupMember[]> =>
    (
      await db.all<UserRow & { owner_id: string }>(
        'SELECT u.*, r.owner_id FROM room_members m JOIN users u ON u.id = m.user_id JOIN rooms r ON r.id = m.room_id WHERE m.room_id = $1 ORDER BY m.joined_at',
        roomId,
      )
    ).map((r) => ({ ...toPublic(r), owner: r.owner_id === r.id })),
};

/** 한 사람을 방에서 뺀다. 방장이 나가면 가장 먼저 들어온 사람이 이어받고, 아무도 없으면 방을 지운다(true) */
async function dropMember(c: Conn, roomId: string, userId: string): Promise<boolean> {
  await c.run('UPDATE rooms SET title = title WHERE id = $1', roomId); // 마지막 두 사람이 함께 나가도 한 명씩 차례로 센다
  await c.run('DELETE FROM room_members WHERE room_id = $1 AND user_id = $2', roomId, userId);
  const next = await c.get<{ user_id: string }>('SELECT user_id FROM room_members WHERE room_id = $1 ORDER BY joined_at LIMIT 1', roomId);
  if (!next) {
    await c.run('DELETE FROM rooms WHERE id = $1', roomId);
    return true;
  }
  await c.run('UPDATE rooms SET owner_id = $1 WHERE id = $2 AND owner_id = $3', next.user_id, roomId, userId);
  return false;
}

// ───────── 친구

export const listFriends = async (userId: string): Promise<Friend[]> =>
  (
    await db.all<UserRow & { since: number }>(
      'SELECT u.*, f.created_at AS since FROM friends f JOIN users u ON u.id = f.friend_id WHERE f.user_id = $1 ORDER BY LOWER(u.nickname)',
      userId,
    )
  ).map((r) => ({ ...toPublic(r), since: r.since }));

export const listFriendIds = async (userId: string) =>
  (await db.all<{ friend_id: string }>('SELECT friend_id FROM friends WHERE user_id = $1', userId)).map((r) => r.friend_id);

export const isFriend = (x: string, y: string) => has('SELECT 1 AS x FROM friends WHERE user_id = $1 AND friend_id = $2', x, y);
export const hasRequest = (from: string, to: string) => has('SELECT 1 AS x FROM friend_requests WHERE from_id = $1 AND to_id = $2', from, to);

export const listRequestsIn = async (userId: string) =>
  (await db.all<UserRow>('SELECT u.* FROM friend_requests r JOIN users u ON u.id = r.from_id WHERE r.to_id = $1 ORDER BY r.created_at DESC', userId)).map(toPublic);

export const listRequestsOut = async (userId: string) =>
  (await db.all<{ to_id: string }>('SELECT to_id FROM friend_requests WHERE from_id = $1', userId)).map((r) => r.to_id);

export const addRequest = (from: string, to: string) =>
  db.run('INSERT INTO friend_requests (from_id, to_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', from, to, Date.now());

const DELETE_REQUEST = 'DELETE FROM friend_requests WHERE from_id = $1 AND to_id = $2';
const DELETE_FRIEND = 'DELETE FROM friends WHERE user_id = $1 AND friend_id = $2';

export const removeRequest = (from: string, to: string) => db.run(DELETE_REQUEST, from, to);

export const makeFriends = (x: string, y: string): Promise<number> =>
  tx(async (c) => {
    const now = Date.now();
    for (const [me, other] of [[x, y], [y, x]]) {
      await c.run('INSERT INTO friends (user_id, friend_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', me, other, now);
      await c.run(DELETE_REQUEST, me, other);
    }
    return now;
  });

export const removeFriends = (x: string, y: string) =>
  tx(async (c) => {
    await c.run(DELETE_FRIEND, x, y);
    await c.run(DELETE_FRIEND, y, x);
  });

// ───────── 차단

export const listBlocked = async (userId: string) =>
  (await db.all<UserRow>('SELECT u.* FROM blocks b JOIN users u ON u.id = b.blocked_id WHERE b.user_id = $1 ORDER BY b.created_at DESC', userId)).map(toPublic);

/** 내가 차단했거나 나를 차단한 사람들 — 지도에서도 단체방에서도 서로 보이지 않는다 */
export const listHiddenIds = async (userId: string) =>
  (
    await db.all<{ id: string }>('SELECT blocked_id AS id FROM blocks WHERE user_id = $1 UNION SELECT user_id AS id FROM blocks WHERE blocked_id = $1', userId)
  ).map((r) => r.id);

export const isBlockedEither = (x: string, y: string) =>
  has('SELECT 1 AS x FROM blocks WHERE (user_id = $1 AND blocked_id = $2) OR (user_id = $2 AND blocked_id = $1)', x, y);

export const block = (me: string, target: string): Promise<{ roomId: string | null; files: string[] }> =>
  tx(async (c) => {
    await c.run('INSERT INTO blocks (user_id, blocked_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', me, target, Date.now());
    for (const [x, y] of [[me, target], [target, me]]) {
      await c.run(DELETE_FRIEND, x, y);
      await c.run(DELETE_REQUEST, x, y);
    }
    const room = await getRoomBetween(me, target, c);
    if (!room) return { roomId: null, files: [] };
    const files = await filesIn(c, room.id);
    await c.run('DELETE FROM rooms WHERE id = $1', room.id);
    return { roomId: room.id, files };
  });

export const unblock = (me: string, target: string) => db.run('DELETE FROM blocks WHERE user_id = $1 AND blocked_id = $2', me, target);

// 접속 여부를 알아도 되는 사이: 친구이거나, 상대가 나에게 한 번이라도 말했거나, 상대가 위치를 모두에게 공개한 경우.
// 대화방은 혼자서도 열 수 있으므로 "대화방이 있다"는 것만으로는 아는 사이가 아니다.

/** $1 의 접속 여부를 알려 줄, 지금 접속해 있는 사람들 */
export const listWatchers = async (userId: string) =>
  (
    await db.all<{ id: string }>(
      `SELECT DISTINCT o.user_id AS id FROM online o WHERE o.user_id IN (
         SELECT friend_id FROM friends WHERE user_id = $1
         UNION SELECT y.user_id FROM room_members x JOIN rooms r ON r.id = x.room_id AND r.kind = 'direct' JOIN users u ON u.id = x.user_id
           JOIN room_members y ON y.room_id = x.room_id AND y.user_id <> $1 WHERE x.user_id = $1 AND (x.spoke = 1 OR u.visibility = 'all'))`,
      userId,
    )
  ).map((r) => r.id);

/** 지금 접속해 있는 사람 가운데 $1 이 그것을 알아도 되는 사람들 */
export const listOnlineFor = async (userId: string) =>
  (
    await db.all<{ id: string }>(
      `SELECT DISTINCT o.user_id AS id FROM online o WHERE o.user_id IN (
         SELECT friend_id FROM friends WHERE user_id = $1
         UNION SELECT y.user_id FROM room_members x JOIN rooms r ON r.id = x.room_id AND r.kind = 'direct'
           JOIN room_members y ON y.room_id = x.room_id AND y.user_id <> $1 JOIN users u ON u.id = y.user_id
           WHERE x.user_id = $1 AND (y.spoke = 1 OR u.visibility = 'all'))`,
      userId,
    )
  ).map((r) => r.id);

export const mayKnowOnline = async (viewer: string, target: string) =>
  viewer === target ||
  (await has(
    `SELECT 1 AS x FROM users u WHERE u.id = $2 AND (u.visibility = 'all'
       OR EXISTS (SELECT 1 FROM friends f WHERE f.user_id = $1 AND f.friend_id = $2)
       OR EXISTS (SELECT 1 FROM rooms r JOIN room_members y ON y.room_id = r.id AND y.user_id = $2 AND y.spoke = 1 WHERE r.pair_key = $3))`,
    viewer, target, pairKey(viewer, target),
  ));

/** 프로필이 바뀌었을 때 알려 줄 상대: 지금 접속해 있는 친구와 대화방 상대 */
export const listOnlinePeerIds = async (userId: string) =>
  (
    await db.all<{ id: string }>(
      `SELECT DISTINCT o.user_id AS id FROM online o WHERE o.user_id IN (
         SELECT friend_id FROM friends WHERE user_id = $1
         UNION SELECT y.user_id FROM room_members x JOIN rooms r ON r.id = x.room_id AND r.kind = 'direct'
           JOIN room_members y ON y.room_id = x.room_id AND y.user_id <> $1 WHERE x.user_id = $1)`,
      userId,
    )
  ).map((r) => r.id);

// ───────── 접속 상태 (모든 작업 프로세스가 함께 본다)

export const online = {
  add: (c: Conn, socketId: string, userId: string, worker: number) =>
    c.run('INSERT INTO online (socket_id, user_id, node, worker, visible) VALUES ($1, $2, $3, $4, 1) ON CONFLICT (socket_id) DO NOTHING', socketId, userId, NODE_NAME, worker),
  remove: (c: Conn, socketId: string) => c.run('DELETE FROM online WHERE socket_id = $1', socketId),
  setVisible: (c: Conn, socketId: string, visible: boolean) => c.run('UPDATE online SET visible = $1 WHERE socket_id = $2', visible ? 1 : 0, socketId),
  has: (userId: string) => has('SELECT 1 AS x FROM online WHERE user_id = $1 LIMIT 1', userId),
  hasSocket: (socketId: string) => has('SELECT 1 AS x FROM online WHERE socket_id = $1', socketId),
  hasOther: (userId: string, socketId: string) => has('SELECT 1 AS x FROM online WHERE user_id = $1 AND socket_id <> $2 LIMIT 1', userId, socketId),
  /** 이 가운데 지금 접속해 있는 사람들 */
  among: async (ids: string[]) =>
    ids.length ? new Set((await db.all<{ user_id: string }>(`SELECT DISTINCT user_id FROM online WHERE user_id IN (${slots(ids.length)})`, ...ids)).map((r) => r.user_id)) : new Set<string>(),
  /** 앱 화면을 보고 있는 기기가 하나라도 있는가 */
  watching: (userId: string) => has('SELECT 1 AS x FROM online WHERE user_id = $1 AND visible = 1 LIMIT 1', userId),
  count: async () => (await db.get<{ users: number; sockets: number }>('SELECT COUNT(DISTINCT user_id) AS users, COUNT(*) AS sockets FROM online'))!,
  countOf: (userId: string) => count('SELECT COUNT(*) AS c FROM online WHERE user_id = $1', userId),
  /** 죽은 작업 프로세스가 맡고 있던 연결을 지우고 돌려준다 */
  clearWorker: (node: string, worker: number) =>
    db.all<{ socket_id: string; user_id: string }>('DELETE FROM online WHERE node = $1 AND worker = $2 RETURNING socket_id, user_id', node, worker),
  clearNode: (node: string) => db.all<{ socket_id: string; user_id: string }>('DELETE FROM online WHERE node = $1 RETURNING socket_id, user_id', node),
  /** 상태 보고가 끊긴 다른 서버들 (서버가 통째로 죽었다) */
  deadNodes: async (silentMs: number) =>
    (
      await db.all<{ node: string }>(
        'SELECT DISTINCT o.node FROM online o WHERE o.node <> $1 AND NOT EXISTS (SELECT 1 FROM worker_stats w WHERE w.node = o.node AND w.at > $2)',
        NODE_NAME, Date.now() - silentMs,
      )
    ).map((r) => r.node),
};

// ───────── 통화

export interface CallRow {
  id: string;
  from_id: string;
  to_id: string;
  kind: CallKind;
  state: 'ringing' | 'active';
  from_socket: string;
  to_socket: string | null;
  created_at: number;
  accepted_at: number | null;
  from_gone_at: number | null;
  to_gone_at: number | null;
}

class Busy extends Error {
  constructor(public userId: string) {
    super('busy');
  }
}

export const calls = {
  /** 누가 이미 통화 중이면 그 사람 id 를, 만들었으면 null 을 돌려준다 */
  create: (c: { id: string; from: string; to: string; kind: CallKind; fromSocket: string }): Promise<string | null> =>
    tx(async (t) => {
      await t.run(
        "INSERT INTO calls (id, from_id, to_id, kind, state, from_socket, created_at) VALUES ($1, $2, $3, $4, 'ringing', $5, $6)",
        c.id, c.from, c.to, c.kind, c.fromSocket, Date.now(),
      );
      // 두 사람이 동시에 서로에게 걸어도 엇갈려 기다리지 않게 늘 같은 순서로 자리를 잡는다
      for (const id of [c.from, c.to].sort()) {
        if (!(await t.run('INSERT INTO call_parties (user_id, call_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', id, c.id))) throw new Busy(id);
      }
      return null;
    }).catch((e) => {
      if (e instanceof Busy) return e.userId;
      throw e;
    }),
  get: (id: string) => db.get<CallRow>('SELECT * FROM calls WHERE id = $1', id),
  accept: async (id: string, toSocket: string) =>
    (await db.run("UPDATE calls SET state = 'active', to_socket = $1, accepted_at = $2 WHERE id = $3 AND state = 'ringing'", toSocket, Date.now(), id)) === 1,
  /** 끝낸 쪽만 줄을 돌려받는다 — 두 프로세스가 동시에 끝내도 뒤처리는 한 번만 */
  end: (id: string) => db.get<CallRow>('DELETE FROM calls WHERE id = $1 RETURNING *', id),
  /** 아직 울리는 중일 때만 끝낸다 (그 사이 받았으면 건드리지 않는다) */
  endIfRinging: (id: string) => db.get<CallRow>("DELETE FROM calls WHERE id = $1 AND state = 'ringing' RETURNING *", id),
  /** 끊긴 사람이 정해진 시각까지 돌아오지 않았을 때만 끝낸다 */
  endIfGone: (id: string, cutoff: number) => db.get<CallRow>('DELETE FROM calls WHERE id = $1 AND (from_gone_at <= $2 OR to_gone_at <= $2) RETURNING *', id, cutoff),
  ofSocket: (socketId: string) => db.all<CallRow>('SELECT * FROM calls WHERE from_socket = $1 OR to_socket = $1', socketId),
  ofUser: (userId: string) => db.get<CallRow>('SELECT c.* FROM call_parties p JOIN calls c ON c.id = p.call_id WHERE p.user_id = $1', userId),
  ringingFor: (userId: string) => db.get<CallRow>("SELECT * FROM calls WHERE to_id = $1 AND state = 'ringing'", userId),
  stale: (cutoff: number) => db.all<CallRow>("SELECT * FROM calls WHERE state = 'ringing' AND created_at < $1", cutoff),
  /** 통화 중에 연결이 끊긴 채 오래된 것 */
  gone: (cutoff: number) => db.all<CallRow>('SELECT * FROM calls WHERE from_gone_at <= $1 OR to_gone_at <= $1', cutoff),
  /** 통화 중인데 어느 한쪽의 연결이 접속 목록에 없는 것. 끊긴 것을 아무도 처리하지 못했다 */
  adrift: () =>
    db.all<CallRow>(
      `SELECT * FROM calls WHERE state = 'active' AND (
         (from_gone_at IS NULL AND from_socket NOT IN (SELECT socket_id FROM online)) OR (to_gone_at IS NULL AND to_socket NOT IN (SELECT socket_id FROM online)))`,
    ),
  /** 통화 중이던 연결이 끊겼다. 다시 붙을 시간을 준다 */
  markGone: (id: string, socketId: string) =>
    db.run(
      `UPDATE calls SET from_gone_at = CASE WHEN from_socket = $2 THEN $3 ELSE from_gone_at END,
         to_gone_at = CASE WHEN to_socket = $2 THEN $3 ELSE to_gone_at END WHERE id = $1`,
      id, socketId, Date.now(),
    ),
  /** 다시 붙은 연결로 통화를 이어받는다 */
  resume: async (id: string, userId: string, socketId: string) =>
    (await db.run(
      `UPDATE calls SET from_socket = CASE WHEN from_id = $2 THEN $3 ELSE from_socket END,
         to_socket = CASE WHEN to_id = $2 THEN $3 ELSE to_socket END,
         from_gone_at = CASE WHEN from_id = $2 THEN NULL ELSE from_gone_at END,
         to_gone_at = CASE WHEN to_id = $2 THEN NULL ELSE to_gone_at END
       WHERE id = $1 AND state = 'active' AND (from_id = $2 OR to_id = $2)`,
      id, userId, socketId,
    )) === 1,
};

// ───────── 인증번호 (auth.ts 가 쓴다)

export interface CodeRow {
  phone_hash: string;
  code_hash: string;
  expires_at: number;
  sent_at: number;
  tries: number;
}

interface TicketRow {
  phone_hash: string;
  phone_tail: string;
  expires_at: number;
  user_id: string | null;
}

const recentSends = (key: string, windowMs: number) => count('SELECT COUNT(*) AS c FROM auth_sends WHERE key = $1 AND at > $2', key, Date.now() - windowMs);
const markSend = (key: string) => db.run('INSERT INTO auth_sends (key, at) VALUES ($1, $2)', key, Date.now());

export const authStore = {
  /** 마지막으로 적힌 시각. 정해진 시간 안에 없으면 0 */
  lastAt: async (key: string, windowMs: number) =>
    (await db.get<{ at: number | null }>('SELECT MAX(at) AS at FROM auth_sends WHERE key = $1 AND at > $2', key, Date.now() - windowMs))?.at ?? 0,
  putCode: (phoneHash: string, codeHash: string, expiresAt: number) =>
    db.run(
      `INSERT INTO auth_codes (phone_hash, code_hash, expires_at, sent_at, tries) VALUES ($1, $2, $3, $4, 0)
       ON CONFLICT (phone_hash) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, sent_at = excluded.sent_at, tries = 0`,
      phoneHash, codeHash, expiresAt, Date.now(),
    ),
  /** 시도 횟수를 하나 올리고 올린 뒤의 줄을 돌려준다. 동시에 여러 번 시도해도 빠짐없이 센다 */
  addTry: (phoneHash: string) => db.get<CodeRow>('UPDATE auth_codes SET tries = tries + 1 WHERE phone_hash = $1 RETURNING *', phoneHash),
  /** 지웠으면 true — 같은 인증번호로 동시에 두 번 들어와도 한쪽만 통과한다 */
  deleteCode: async (phoneHash: string) => (await db.run('DELETE FROM auth_codes WHERE phone_hash = $1', phoneHash)) === 1,
  /** 정해진 시간 안에 max 번을 넘었으면 true, 아니면 이번 것을 적고 false */
  tooMany: async (key: string, max: number, windowMs: number) => {
    // 먼저 적고 센다. 여러 요청이 한꺼번에 와도 한도를 넘지 못한다
    const at = Date.now();
    await db.run('INSERT INTO auth_sends (key, at) VALUES ($1, $2)', key, at);
    if ((await recentSends(key, windowMs)) <= max) return false;
    await db.run('DELETE FROM auth_sends WHERE key = $1 AND at = $2', key, at);
    return true;
  },
  putTicket: (ticketHash: string, phoneHash: string, phoneTail: string, expiresAt: number, userId: string | null) =>
    db.run('INSERT INTO auth_tickets (ticket_hash, phone_hash, phone_tail, expires_at, user_id) VALUES ($1, $2, $3, $4, $5)', ticketHash, phoneHash, phoneTail, expiresAt, userId),
  getTicket: (ticketHash: string) => db.get<TicketRow>('SELECT * FROM auth_tickets WHERE ticket_hash = $1', ticketHash),
  deleteTicket: async (ticketHash: string) => (await db.run('DELETE FROM auth_tickets WHERE ticket_hash = $1', ticketHash)) === 1,
  sweep: async () => {
    const now = Date.now();
    await db.run('DELETE FROM auth_codes WHERE expires_at < $1', now);
    await db.run('DELETE FROM auth_tickets WHERE expires_at < $1', now);
    await db.run('DELETE FROM auth_sends WHERE at < $1', now - 25 * 60 * 60_000);
  },
  /** 횟수 제한 없이 적어만 둔다 / 최근에 적힌 횟수 */
  mark: markSend,
  forget: (key: string) => db.run('DELETE FROM auth_sends WHERE key = $1', key),
  recent: recentSends,
};

// ───────── 위치정보 수집·이용·제공 사실 확인자료

export const locLog = {
  /** 프로세스가 죽어 끝난 시각을 적지 못한 기록을 닫는다 */
  closeFor: async (userIds: string[]) => {
    for (let i = 0; i < userIds.length; i += 500) {
      const part = userIds.slice(i, i + 500);
      await db.run(`UPDATE location_logs SET ended_at = $1 WHERE ended_at IS NULL AND user_id IN (${slots(part.length, 2)})`, Date.now(), ...part);
    }
  },
  start: async (c: Conn, userId: string) => (await c.get<{ id: number }>('INSERT INTO location_logs (user_id, started_at) VALUES ($1, $2) RETURNING id', userId, Date.now()))!.id,
  end: (c: Conn, id: number) => c.run('UPDATE location_logs SET ended_at = $1 WHERE id = $2', Date.now(), id),
  purge: (cutoff: number) => db.run('DELETE FROM location_logs WHERE started_at < $1', cutoff),
};

// ───────── 신고

export interface ReportEvidence {
  senderId: string;
  kind: MessageKind;
  body: string;
  createdAt: number;
}

export interface ReportRow {
  id: string;
  reporter_id: string;
  target_id: string;
  reporter_name: string;
  target_name: string;
  reason: string;
  detail: string;
  evidence: string;
  status: 'open' | 'resolved' | 'dismissed';
  action: string | null;
  note: string | null;
  created_at: number;
  resolved_at: number | null;
  resolved_by: string | null;
  target_hash: string | null;
}

const REPORT_COLUMNS = 'id, reporter_id, target_id, reporter_name, target_name, reason, detail, status, action, note, created_at, resolved_at, resolved_by, target_hash';

// 신고 내용과 붙은 대화도 잠가서 적는다
const reportAad = (id: string) => `report:${id}`;
const openReport = <T extends { id: string; detail: string; note: string | null; evidence?: string }>(r: T): T => {
  const text = (v: string) => keys.open(v, reportAad(r.id)) ?? '';
  return { ...r, detail: text(r.detail), note: r.note === null ? null : text(r.note), ...(r.evidence === undefined ? {} : { evidence: text(r.evidence) || '[]' }) };
};

export const reports = {
  add: (r: { id: string; reporterId: string; targetId: string; reporterName: string; targetName: string; reason: string; detail: string; evidence: ReportEvidence[] }) =>
    db.run(
      'INSERT INTO reports (id, reporter_id, target_id, reporter_name, target_name, reason, detail, evidence, created_at, target_hash) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, (SELECT phone_hash FROM users WHERE id = $3))',
      r.id, r.reporterId, r.targetId, r.reporterName, r.targetName, r.reason, keys.seal(r.detail, reportAad(r.id)), keys.seal(JSON.stringify(r.evidence), reportAad(r.id)), Date.now(),
    ),
  hasOpen: (reporterId: string, targetId: string) => has("SELECT 1 AS x FROM reports WHERE reporter_id = $1 AND target_id = $2 AND status = 'open'", reporterId, targetId),
  countBy: (reporterId: string, since: number) => count('SELECT COUNT(*) AS c FROM reports WHERE reporter_id = $1 AND created_at > $2', reporterId, since),
  list: async (open: boolean) =>
    (
      await db.all<Omit<ReportRow, 'evidence'>>(
        open
          ? `SELECT ${REPORT_COLUMNS} FROM reports WHERE status = 'open' ORDER BY created_at DESC LIMIT 100`
          : `SELECT ${REPORT_COLUMNS} FROM reports WHERE status <> 'open' ORDER BY resolved_at DESC LIMIT 100`,
      )
    ).map((r) => openReport(r)),
  get: async (id: string) => {
    const r = await db.get<ReportRow>('SELECT * FROM reports WHERE id = $1', id);
    return r && openReport(r);
  },
  resolve: async (id: string, status: 'resolved' | 'dismissed', action: string, note: string, by: string) =>
    (await db.run("UPDATE reports SET status = $1, action = $2, note = $3, resolved_at = $4, resolved_by = $5 WHERE id = $6 AND status = 'open'", status, action, keys.seal(note, reportAad(id)), Date.now(), by, id)) === 1,
  /** 처리한 지 오래된 신고를 지우고 그 증거 파일의 주소를 돌려준다 */
  purgeOld: async (cutoff: number): Promise<string[]> =>
    (await db.all<{ id: string; evidence: string }>("DELETE FROM reports WHERE status <> 'open' AND resolved_at < $1 RETURNING id, evidence", cutoff)).flatMap((r) =>
      parse<ReportEvidence[]>(keys.open(r.evidence, reportAad(r.id)), [])
        // 이 신고에 복사해 둔 파일만. 글로 적힌 주소까지 믿으면 남의 프로필 사진이 지워진다
        .filter((e) => (e.kind === 'image' || e.kind === 'voice') && e.body.startsWith(`/uploads/reports/${r.id}/`))
        .map((e) => e.body),
    ),
};

// ───────── 운영자 기록

export const adminLogs = {
  add: (adminId: string, action: string, target: string) =>
    db.run('INSERT INTO admin_logs (admin_id, action, target, at) VALUES ($1, $2, $3, $4)', adminId, action, target.slice(0, 80), Date.now()),
  list: async (): Promise<AdminLog[]> =>
    (await db.all('SELECT l.*, u.nickname FROM admin_logs l LEFT JOIN users u ON u.id = l.admin_id ORDER BY l.id DESC LIMIT 200')).map((r) => ({
      id: r.id, admin: r.nickname ?? '탈퇴한 운영자', action: r.action, target: r.target, at: r.at,
    })),
  purge: (cutoff: number) => db.run('DELETE FROM admin_logs WHERE at < $1', cutoff),
};

// ───────── 프로필 사진 검수

export const photos = {
  add: (userId: string, url: string) =>
    tx(async (c) => {
      await c.run("DELETE FROM photo_reviews WHERE user_id = $1 AND status IN ('pending', 'replaced')", userId);
      await c.run('INSERT INTO photo_reviews (user_id, url, created_at) VALUES ($1, $2, $3)', userId, url, Date.now());
    }),
  pending: () =>
    db.all<{ id: number; url: string; created_at: number; user_id: string; nickname: string }>(
      `SELECT p.id, p.url, p.created_at, u.id AS user_id, u.nickname FROM photo_reviews p JOIN users u ON u.id = p.user_id
       WHERE p.status = 'pending' ORDER BY p.id DESC LIMIT 60`,
    ),
  get: (id: number) => db.get<{ id: number; user_id: string; url: string; status: string }>('SELECT * FROM photo_reviews WHERE id = $1', id),
  set: (id: number, status: 'ok' | 'removed') => db.run('UPDATE photo_reviews SET status = $1 WHERE id = $2', status, id),
  /** 그 사진이 아직 프로필에 걸려 있을 때만 내린다 */
  clearAvatar: async (userId: string, url: string) => (await db.run('UPDATE users SET avatar = NULL WHERE id = $1 AND avatar = $2', userId, url)) === 1,
};

// ───────── 금지어

export const words = {
  list: async () => (await db.all<{ word: string }>('SELECT word FROM banned_words ORDER BY word')).map((r) => r.word),
  add: (word: string) => db.run('INSERT INTO banned_words (word, created_at) VALUES ($1, $2) ON CONFLICT DO NOTHING', word, Date.now()),
  remove: (word: string) => db.run('DELETE FROM banned_words WHERE word = $1', word),
};

// ───────── 화면 오류

export const clientErrors = {
  /** 로그인하지 않아도 보낼 수 있으므로 가짓수를 묶는다. 넘으면 이미 있는 것의 횟수만 늘린다 */
  add: async (e: { hash: string; message: string; stack: string; screen: string; agent: string }) => {
    if ((await count('SELECT COUNT(*) AS c FROM client_errors')) >= 500 && !(await has('SELECT 1 AS x FROM client_errors WHERE hash = $1', e.hash))) return;
    await db.run(
      `INSERT INTO client_errors (hash, message, stack, screen, agent, first_at, last_at) VALUES ($1, $2, $3, $4, $5, $6, $6)
       ON CONFLICT (hash) DO UPDATE SET count = client_errors.count + 1, last_at = excluded.last_at, agent = excluded.agent, screen = excluded.screen`,
      e.hash, e.message, e.stack, e.screen, e.agent, Date.now(),
    );
  },
  list: async (): Promise<AdminError[]> =>
    (await db.all('SELECT * FROM client_errors ORDER BY last_at DESC LIMIT 100')).map((r) => ({
      id: r.id, message: r.message, stack: r.stack, screen: r.screen, agent: r.agent, count: r.count, firstAt: r.first_at, lastAt: r.last_at,
    })),
  remove: (id: number) => db.run('DELETE FROM client_errors WHERE id = $1', id),
  purge: (cutoff: number) => db.run('DELETE FROM client_errors WHERE last_at < $1', cutoff),
};

// ───────── 운영 현황

async function toAdminUsers(rows: UserRow[]): Promise<AdminUser[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const on = await online.among(ids);
  const against = new Map(
    (await db.all<{ target_id: string; c: number }>(`SELECT target_id, COUNT(*) AS c FROM reports WHERE target_id IN (${slots(ids.length)}) GROUP BY target_id`, ...ids)).map((r) => [r.target_id, r.c]),
  );
  return rows.map((r) => ({
    ...toPublic(r),
    phoneTail: r.phone_tail,
    createdAt: r.created_at,
    suspendedUntil: r.suspended_until > Date.now() ? r.suspended_until : 0,
    suspendedReason: r.suspended_reason,
    reports: against.get(r.id) ?? 0,
    online: on.has(r.id),
  }));
}

export async function searchUsers(query: string): Promise<AdminUser[]> {
  const s = query.trim();
  if (!s) return toAdminUsers(await db.all<UserRow>('SELECT * FROM users ORDER BY created_at DESC LIMIT 40'));
  const like = `%${s.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return toAdminUsers(
    await db.all<UserRow>("SELECT * FROM users WHERE LOWER(nickname) LIKE $1 ESCAPE '\\' OR phone_tail = $2 OR id = $2 ORDER BY created_at DESC LIMIT 40", like, s),
  );
}

export async function getAdminUser(id: string): Promise<AdminUser | null> {
  const r = await userRow(id);
  return r ? (await toAdminUsers([r]))[0] : null;
}

export interface WorkerStat {
  node: string;
  slot: number;
  pid: number;
  at: number;
  sockets: number;
  lag_ms: number;
  rss_mb: number;
  messages: number;
  started_at: number;
}

export const stats = {
  put: (s: { slot: number; pid: number; sockets: number; lagMs: number; rssMb: number; messages: number; startedAt: number }) =>
    db.run(
      `INSERT INTO worker_stats (node, slot, pid, at, sockets, lag_ms, rss_mb, messages, started_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (node, slot) DO UPDATE SET pid = excluded.pid, at = excluded.at, sockets = excluded.sockets, lag_ms = excluded.lag_ms,
         rss_mb = excluded.rss_mb, messages = excluded.messages, started_at = excluded.started_at`,
      NODE_NAME, s.slot, s.pid, Date.now(), s.sockets, s.lagMs, s.rssMb, s.messages, s.startedAt,
    ),
  workers: () => db.all<WorkerStat>('SELECT * FROM worker_stats WHERE at > $1 ORDER BY node, slot', Date.now() - 20_000),
  forget: (node: string) => db.run('DELETE FROM worker_stats WHERE node = $1', node),
  totals: async () => {
    const now = Date.now();
    const on = await online.count();
    return {
      users: await count('SELECT COUNT(*) AS c FROM users'),
      suspended: await count('SELECT COUNT(*) AS c FROM users WHERE suspended_until > $1', now),
      openReports: await count("SELECT COUNT(*) AS c FROM reports WHERE status = 'open'"),
      pendingPhotos: await count("SELECT COUNT(*) AS c FROM photo_reviews WHERE status = 'pending'"),
      openErrors: await count('SELECT COUNT(*) AS c FROM client_errors'),
      online: on.users,
      sockets: on.sockets,
      messagesLastMin: await count('SELECT COUNT(*) AS c FROM messages WHERE created_at > $1', now - 60_000),
    };
  },
};
