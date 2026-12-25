// 저장소. 여러 작업 프로세스가 같은 SQLite 파일을 함께 쓴다(WAL: 읽기는 동시에, 쓰기는 차례로).
// 프로세스끼리 맞춰야 하는 상태(누가 접속 중인지, 통화, 인증번호)도 여기에 둔다 — 어느 프로세스가 받아도 같은 답을 하도록.
import Database from 'better-sqlite3';
import cluster from 'node:cluster';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, TTL_MS, UPLOAD_DIR } from './config';
import type { AdminUser, CallKind, Friend, Me, Message, MessageKind, PublicUser, Room } from '../shared/types';
import { LEGAL_VERSION } from '../shared/types';

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const dbFile = path.join(DATA_DIR, 'app.db');

export const db = new Database(dbFile);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');
db.pragma('cache_size = -32000');

/**
 * 쓰기 묶음은 시작할 때 쓰기 차례를 잡는다(BEGIN IMMEDIATE).
 * 읽고 나서 쓰는 묶음을 그냥 시작하면, 그 사이에 다른 프로세스가 쓴 경우 기다려 주지 않고 바로 "database is locked" 로 실패한다.
 */
const tx = <A extends unknown[], R>(fn: (...args: A) => R): ((...args: A) => R) => db.transaction(fn).immediate as (...args: A) => R;

// ───────── 모아 쓰기
// 접속 기록처럼 "곧 적히면 되는" 쓰기는 모았다가 한 번에 적는다.
// 프로세스 여러 개가 한 줄씩 따로 쓰면 서로 차례를 기다리느라 요청 처리가 밀린다.

interface Deferred {
  run: () => void;
  then?: () => void;
}
let deferred: Deferred[] = [];
const runDeferred = tx((items: Deferred[]) => {
  for (const it of items) it.run();
});

/** run 은 다음 묶음에서 실행된다. then 은 그 묶음이 적힌 뒤에 불린다 */
export function later(run: () => void, then?: () => void): void {
  deferred.push({ run, then });
}

/** 모아 둔 쓰기를 한 번에 적는다. 작업 프로세스가 짧은 간격으로 부른다 */
export function flush(): void {
  if (!deferred.length) return;
  const items = deferred;
  deferred = [];
  try {
    runDeferred(items);
  } catch (e) {
    if ((e as { code?: string }).code === 'SQLITE_BUSY') {
      deferred = items.concat(deferred); // 다른 프로세스가 오래 쓰는 중 — 다음에 다시
      return;
    }
    // 한 건이 잘못됐다 → 하나씩 적어서 잘못된 것만 버린다
    for (const it of items) {
      try {
        it.run();
      } catch (err) {
        console.error('[모아 쓰기]', err);
        it.then = undefined;
      }
    }
  }
  for (const it of items) {
    try {
      it.then?.();
    } catch (err) {
      console.error('[모아 쓰기 뒤처리]', err);
    }
  }
}

// 구조 만들기·고치기는 한 프로세스(주 프로세스)만 한다
if (!cluster.isWorker) migrate();

function migrate() {
  db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  phone_hash TEXT NOT NULL UNIQUE,
  phone_tail TEXT NOT NULL,
  nickname TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  avatar TEXT,
  share_location INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

-- 로그인한 기기마다 한 줄. 한 사람이 여러 기기에서 쓸 수 있다.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

-- 푸시 알림을 켠 기기
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS push_subs_user ON push_subs(user_id);

-- 두 사람 사이의 대화방. user_a < user_b 로 정렬해 한 쌍에 방이 하나만 생기게 한다.
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  user_a TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  a_spoke INTEGER NOT NULL DEFAULT 0,
  b_spoke INTEGER NOT NULL DEFAULT 0,
  a_read_at INTEGER NOT NULL DEFAULT 0,
  b_read_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE (user_a, user_b)
);
CREATE INDEX IF NOT EXISTS rooms_b ON rooms(user_b);
CREATE INDEX IF NOT EXISTS rooms_activity ON rooms(last_activity_at);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id, id);
CREATE INDEX IF NOT EXISTS messages_created ON messages(created_at);

-- 친구는 24시간 규칙과 무관하게 남는다. 한 친구 관계에 줄이 둘(양방향).
CREATE TABLE IF NOT EXISTS friends (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, friend_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS friend_requests (
  from_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (from_id, to_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS friend_requests_to ON friend_requests(to_id);

CREATE TABLE IF NOT EXISTS blocks (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, blocked_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS blocks_blocked ON blocks(blocked_id);
`);

  const version = db.pragma('user_version', { simple: true }) as number;
  if (version < 2) {
    db.exec(`
BEGIN;
ALTER TABLE users ADD COLUMN birth_date TEXT;
ALTER TABLE users ADD COLUMN consent_version TEXT;
ALTER TABLE users ADD COLUMN suspended_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN suspended_reason TEXT;
-- text: 글, image: 사진(body 는 파일 주소), call: 통화 기록(body 는 JSON)
ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text';

-- 약관 동의 기록 (어느 문서의 어느 판에 언제 동의했는지)
CREATE TABLE consents (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  doc TEXT NOT NULL,
  version TEXT NOT NULL,
  agreed_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, doc, version)
) WITHOUT ROWID;

-- 신고. 대화는 24시간 뒤 사라지므로 신고 시점의 대화를 evidence 에 따로 담아 둔다.
-- 신고한 사람이나 당한 사람이 탈퇴해도 처리 기록은 남긴다(그래서 users 와 묶지 않는다).
CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_name TEXT NOT NULL,
  reporter_name TEXT NOT NULL,
  reason TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  action TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT
);
CREATE INDEX reports_status ON reports(status, created_at);
CREATE INDEX reports_target ON reports(target_id);

-- 새로 올라온 프로필 사진: 운영자가 훑어보고 문제 있는 것을 내린다
CREATE TABLE photo_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL
);
CREATE INDEX photo_reviews_status ON photo_reviews(status, id);

-- 운영자가 추가한 금지어 (기본 목록은 코드에 있다)
CREATE TABLE banned_words (
  word TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;

-- 여기부터는 프로세스끼리 맞춰야 하는 잠깐 쓰는 상태. 서버를 켤 때 비운다.
CREATE TABLE online (
  socket_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  worker INTEGER NOT NULL,
  visible INTEGER NOT NULL DEFAULT 1
) WITHOUT ROWID;
CREATE INDEX online_user ON online(user_id);

CREATE TABLE calls (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'ringing',
  from_socket TEXT NOT NULL,
  to_socket TEXT,
  created_at INTEGER NOT NULL,
  accepted_at INTEGER
) WITHOUT ROWID;
-- 한 사람은 한 번에 한 통화만: user_id 가 기본 키라 두 번째 통화는 들어가지 못한다
CREATE TABLE call_parties (
  user_id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE auth_codes (
  phone_hash TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE TABLE auth_sends (key TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX auth_sends_key ON auth_sends(key, at);
CREATE TABLE auth_tickets (
  ticket_hash TEXT PRIMARY KEY,
  phone_hash TEXT NOT NULL,
  phone_tail TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;

-- 위치정보 수집·이용·제공 사실 확인자료: 누가 언제부터 언제까지 위치를 지도에 올렸는가 (위치 자체는 적지 않는다)
CREATE TABLE location_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX location_logs_started ON location_logs(started_at);

-- 작업 프로세스마다 5초에 한 번 적는 상태 (운영자 화면과 감시용)
CREATE TABLE worker_stats (
  slot INTEGER PRIMARY KEY,
  pid INTEGER NOT NULL,
  at INTEGER NOT NULL,
  sockets INTEGER NOT NULL,
  lag_ms REAL NOT NULL,
  rss_mb REAL NOT NULL,
  messages INTEGER NOT NULL,
  started_at INTEGER NOT NULL
) WITHOUT ROWID;

PRAGMA user_version = 2;
COMMIT;
`);
  }

}

/** 서버가 꺼질 때 정리되지 못한 잠깐 쓰는 상태를 비운다. 서버를 켤 때 주 프로세스만 부른다 */
export function resetEphemeral(): void {
  db.exec('DELETE FROM online; DELETE FROM calls; DELETE FROM worker_stats;');
  db.prepare('UPDATE location_logs SET ended_at = ? WHERE ended_at IS NULL').run(Date.now());
}

// ───────── 사용자

interface UserRow {
  id: string;
  phone_hash: string;
  phone_tail: string;
  nickname: string;
  bio: string;
  avatar: string | null;
  share_location: number;
  birth_date: string | null;
  consent_version: string | null;
  suspended_until: number;
  suspended_reason: string | null;
  created_at: number;
}

interface RoomRow {
  id: string;
  user_a: string;
  user_b: string;
  created_by: string;
  created_at: number;
  last_activity_at: number;
  a_spoke: number;
  b_spoke: number;
  a_read_at: number;
  b_read_at: number;
}

interface MessageRow {
  id: number;
  room_id: string;
  sender_id: string;
  body: string;
  kind: MessageKind;
  created_at: number;
}

/** 운영자 번호(환경 변수)의 해시. auth 가 시작할 때 채운다 */
export const adminPhoneHashes = new Set<string>();

const toPublic = (r: UserRow): PublicUser => ({ id: r.id, nickname: r.nickname, bio: r.bio, avatar: r.avatar });
const toMe = (r: UserRow): Me => ({
  ...toPublic(r),
  shareLocation: !!r.share_location,
  phoneTail: r.phone_tail,
  needsConsent: r.consent_version !== LEGAL_VERSION,
  needsBirthDate: !r.birth_date,
  isAdmin: adminPhoneHashes.has(r.phone_hash),
});
const toMessage = (r: MessageRow): Message => ({
  id: r.id,
  roomId: r.room_id,
  senderId: r.sender_id,
  kind: r.kind,
  body: r.body,
  createdAt: r.created_at,
});

const q = {
  insertUser: db.prepare(
    'INSERT INTO users (id, phone_hash, phone_tail, nickname, birth_date, consent_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ),
  userByToken: db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?'),
  userIdByPhone: db.prepare('SELECT id FROM users WHERE phone_hash = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  updateUser: db.prepare('UPDATE users SET nickname = ?, bio = ?, avatar = ?, share_location = ? WHERE id = ?'),
  setConsent: db.prepare('UPDATE users SET consent_version = ?, birth_date = COALESCE(?, birth_date) WHERE id = ?'),
  insertConsent: db.prepare('INSERT OR IGNORE INTO consents (user_id, doc, version, agreed_at) VALUES (?, ?, ?, ?)'),
  setSuspended: db.prepare('UPDATE users SET suspended_until = ?, suspended_reason = ? WHERE id = ?'),
  clearAvatar: db.prepare('UPDATE users SET avatar = NULL WHERE id = ? AND avatar = ?'),
  deleteUser: db.prepare('DELETE FROM users WHERE id = ?'),
  countUsers: db.prepare('SELECT COUNT(*) AS c FROM users'),
  countSuspended: db.prepare('SELECT COUNT(*) AS c FROM users WHERE suspended_until > ?'),
  searchUsers: db.prepare(
    `SELECT * FROM users WHERE nickname LIKE @like ESCAPE '\\' OR phone_tail = @tail OR id = @id
     ORDER BY created_at DESC LIMIT 40`,
  ),
  recentUsers: db.prepare('SELECT * FROM users ORDER BY created_at DESC LIMIT 40'),

  insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at) VALUES (?, ?, ?)'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),

  upsertPushSub: db.prepare(
    `INSERT INTO push_subs (endpoint, user_id, p256dh, auth, created_at) VALUES (@endpoint, @userId, @p256dh, @auth, @now)
     ON CONFLICT(endpoint) DO UPDATE SET user_id = @userId, p256dh = @p256dh, auth = @auth`,
  ),
  deletePushSub: db.prepare('DELETE FROM push_subs WHERE endpoint = ?'),
  deletePushSubOf: db.prepare('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?'),
  pushSubsOf: db.prepare('SELECT endpoint, p256dh, auth FROM push_subs WHERE user_id = ?'),

  roomByPair: db.prepare('SELECT * FROM rooms WHERE user_a = ? AND user_b = ?'),
  roomById: db.prepare('SELECT * FROM rooms WHERE id = ?'),
  insertRoom: db.prepare(
    'INSERT INTO rooms (id, user_a, user_b, created_by, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?, ?)',
  ),
  roomsOf: db.prepare('SELECT * FROM rooms WHERE user_a = @x OR user_b = @x ORDER BY last_activity_at DESC'),
  deleteRoom: db.prepare('DELETE FROM rooms WHERE id = ?'),
  expiredRooms: db.prepare('SELECT * FROM rooms WHERE last_activity_at < ?'),
  touchRoomA: db.prepare('UPDATE rooms SET last_activity_at = @x, a_spoke = MAX(a_spoke, @spoke), a_read_at = @x WHERE id = @y'),
  touchRoomB: db.prepare('UPDATE rooms SET last_activity_at = @x, b_spoke = MAX(b_spoke, @spoke), b_read_at = @x WHERE id = @y'),
  readA: db.prepare('UPDATE rooms SET a_read_at = ? WHERE id = ?'),
  readB: db.prepare('UPDATE rooms SET b_read_at = ? WHERE id = ?'),

  insertMessage: db.prepare('INSERT INTO messages (room_id, sender_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)'),
  lastMessage: db.prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 1'),
  unread: db.prepare('SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND sender_id != ? AND created_at > ?'),
  history: db.prepare(
    'SELECT * FROM (SELECT * FROM messages WHERE room_id = ? AND created_at >= ? ORDER BY id DESC LIMIT 500) ORDER BY id ASC',
  ),
  latest: db.prepare('SELECT * FROM (SELECT * FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC'),
  expiredImages: db.prepare("SELECT body FROM messages WHERE created_at < ? AND kind = 'image'"),
  purgeMessages: db.prepare('DELETE FROM messages WHERE created_at < ?'),

  friendsOf: db.prepare(
    `SELECT u.*, f.created_at AS since FROM friends f JOIN users u ON u.id = f.friend_id
     WHERE f.user_id = ? ORDER BY u.nickname COLLATE NOCASE`,
  ),
  isFriend: db.prepare('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?'),
  insertFriend: db.prepare('INSERT OR IGNORE INTO friends (user_id, friend_id, created_at) VALUES (?, ?, ?)'),
  deleteFriend: db.prepare('DELETE FROM friends WHERE user_id = ? AND friend_id = ?'),

  requestsIn: db.prepare(
    `SELECT u.* FROM friend_requests r JOIN users u ON u.id = r.from_id WHERE r.to_id = ? ORDER BY r.created_at DESC`,
  ),
  requestsOut: db.prepare('SELECT to_id FROM friend_requests WHERE from_id = ?'),
  hasRequest: db.prepare('SELECT 1 FROM friend_requests WHERE from_id = ? AND to_id = ?'),
  insertRequest: db.prepare('INSERT OR IGNORE INTO friend_requests (from_id, to_id, created_at) VALUES (?, ?, ?)'),
  deleteRequest: db.prepare('DELETE FROM friend_requests WHERE from_id = ? AND to_id = ?'),

  blockedBy: db.prepare(
    `SELECT u.* FROM blocks b JOIN users u ON u.id = b.blocked_id WHERE b.user_id = ? ORDER BY b.created_at DESC`,
  ),
  hiddenIds: db.prepare(
    'SELECT blocked_id AS id FROM blocks WHERE user_id = @x UNION SELECT user_id AS id FROM blocks WHERE blocked_id = @x',
  ),
  isBlockedEither: db.prepare(
    'SELECT 1 FROM blocks WHERE (user_id = @x AND blocked_id = @y) OR (user_id = @y AND blocked_id = @x)',
  ),
  insertBlock: db.prepare('INSERT OR IGNORE INTO blocks (user_id, blocked_id, created_at) VALUES (?, ?, ?)'),
  deleteBlock: db.prepare('DELETE FROM blocks WHERE user_id = ? AND blocked_id = ?'),

  // 접속 상태나 프로필 변경을 알려 줄 상대: 친구와 대화방 상대
  peersOf: db.prepare(
    `SELECT friend_id AS id FROM friends WHERE user_id = @x
     UNION SELECT user_b AS id FROM rooms WHERE user_a = @x
     UNION SELECT user_a AS id FROM rooms WHERE user_b = @x`,
  ),
  onlinePeersOf: db.prepare(
    `SELECT DISTINCT o.user_id AS id FROM online o WHERE o.user_id IN (
       SELECT friend_id FROM friends WHERE user_id = @x
       UNION SELECT user_b FROM rooms WHERE user_a = @x
       UNION SELECT user_a FROM rooms WHERE user_b = @x)`,
  ),

  // 접속 상태
  onlineAdd: db.prepare('INSERT OR REPLACE INTO online (socket_id, user_id, worker, visible) VALUES (?, ?, ?, 1)'),
  onlineRemove: db.prepare('DELETE FROM online WHERE socket_id = ?'),
  onlineVisible: db.prepare('UPDATE online SET visible = ? WHERE socket_id = ?'),
  isOnline: db.prepare('SELECT 1 FROM online WHERE user_id = ? LIMIT 1'),
  isWatching: db.prepare('SELECT 1 FROM online WHERE user_id = ? AND visible = 1 LIMIT 1'),
  onlineCount: db.prepare('SELECT COUNT(DISTINCT user_id) AS users, COUNT(*) AS sockets FROM online'),
  onlineClearWorker: db.prepare('DELETE FROM online WHERE worker = ? RETURNING socket_id, user_id'),
  onlineCountOf: db.prepare('SELECT COUNT(*) AS c FROM online WHERE user_id = ?'),

  // 통화
  callBusy: db.prepare('SELECT user_id FROM call_parties WHERE user_id IN (?, ?)'),
  callInsert: db.prepare(
    "INSERT INTO calls (id, from_id, to_id, kind, state, from_socket, created_at) VALUES (@id, @from, @to, @kind, 'ringing', @fromSocket, @now)",
  ),
  callParty: db.prepare('INSERT INTO call_parties (user_id, call_id) VALUES (?, ?)'),
  callGet: db.prepare('SELECT * FROM calls WHERE id = ?'),
  callAccept: db.prepare(
    "UPDATE calls SET state = 'active', to_socket = ?, accepted_at = ? WHERE id = ? AND state = 'ringing'",
  ),
  callEnd: db.prepare('DELETE FROM calls WHERE id = ? RETURNING *'),
  callEndRinging: db.prepare("DELETE FROM calls WHERE id = ? AND state = 'ringing' RETURNING *"),
  callsOfSocket: db.prepare('SELECT * FROM calls WHERE from_socket = @s OR to_socket = @s'),
  callRingingFor: db.prepare("SELECT * FROM calls WHERE to_id = ? AND state = 'ringing'"),
  callOfUser: db.prepare('SELECT c.* FROM call_parties p JOIN calls c ON c.id = p.call_id WHERE p.user_id = ?'),
  callsStale: db.prepare("SELECT * FROM calls WHERE state = 'ringing' AND created_at < ?"),

  // 인증번호
  codeGet: db.prepare('SELECT * FROM auth_codes WHERE phone_hash = ?'),
  codePut: db.prepare(
    'INSERT OR REPLACE INTO auth_codes (phone_hash, code_hash, expires_at, sent_at, tries) VALUES (?, ?, ?, ?, 0)',
  ),
  codeTry: db.prepare('UPDATE auth_codes SET tries = tries + 1 WHERE phone_hash = ?'),
  codeDelete: db.prepare('DELETE FROM auth_codes WHERE phone_hash = ?'),
  sendCount: db.prepare('SELECT COUNT(*) AS c FROM auth_sends WHERE key = ? AND at > ?'),
  sendAdd: db.prepare('INSERT INTO auth_sends (key, at) VALUES (?, ?)'),
  ticketPut: db.prepare('INSERT INTO auth_tickets (ticket_hash, phone_hash, phone_tail, expires_at) VALUES (?, ?, ?, ?)'),
  ticketGet: db.prepare('SELECT * FROM auth_tickets WHERE ticket_hash = ?'),
  ticketDelete: db.prepare('DELETE FROM auth_tickets WHERE ticket_hash = ?'),
  authSweep1: db.prepare('DELETE FROM auth_codes WHERE expires_at < ?'),
  authSweep2: db.prepare('DELETE FROM auth_tickets WHERE expires_at < ?'),
  authSweep3: db.prepare('DELETE FROM auth_sends WHERE at < ?'),

  locStart: db.prepare('INSERT INTO location_logs (user_id, started_at) VALUES (?, ?)'),
  locEnd: db.prepare('UPDATE location_logs SET ended_at = ? WHERE id = ?'),
  locPurge: db.prepare('DELETE FROM location_logs WHERE started_at < ?'),
  msgCountSince: db.prepare('SELECT COUNT(*) AS c FROM messages WHERE created_at > ?'),

  // 신고와 사진 검수
  reportInsert: db.prepare(
    `INSERT INTO reports (id, reporter_id, target_id, reporter_name, target_name, reason, detail, evidence, created_at)
     VALUES (@id, @reporterId, @targetId, @reporterName, @targetName, @reason, @detail, @evidence, @now)`,
  ),
  reportOpenBy: db.prepare("SELECT 1 FROM reports WHERE reporter_id = ? AND target_id = ? AND status = 'open'"),
  reportCountBy: db.prepare('SELECT COUNT(*) AS c FROM reports WHERE reporter_id = ? AND created_at > ?'),
  reportList: db.prepare(
    `SELECT id, reporter_id, target_id, reporter_name, target_name, reason, detail, status, action, note, created_at, resolved_at
     FROM reports WHERE status = ? ORDER BY created_at DESC LIMIT 100`,
  ),
  reportListDone: db.prepare(
    `SELECT id, reporter_id, target_id, reporter_name, target_name, reason, detail, status, action, note, created_at, resolved_at
     FROM reports WHERE status != 'open' ORDER BY resolved_at DESC LIMIT 100`,
  ),
  reportGet: db.prepare('SELECT * FROM reports WHERE id = ?'),
  reportResolve: db.prepare(
    "UPDATE reports SET status = ?, action = ?, note = ?, resolved_at = ?, resolved_by = ? WHERE id = ? AND status = 'open'",
  ),
  reportCountOpen: db.prepare("SELECT COUNT(*) AS c FROM reports WHERE status = 'open'"),
  reportCountTarget: db.prepare('SELECT COUNT(*) AS c FROM reports WHERE target_id = ?'),
  reportsOld: db.prepare("SELECT id FROM reports WHERE status != 'open' AND resolved_at < ?"),
  reportDelete: db.prepare('DELETE FROM reports WHERE id = ?'),

  photoAdd: db.prepare('INSERT INTO photo_reviews (user_id, url, created_at) VALUES (?, ?, ?)'),
  photoPending: db.prepare(
    `SELECT p.id, p.url, p.created_at, u.id AS user_id, u.nickname FROM photo_reviews p JOIN users u ON u.id = p.user_id
     WHERE p.status = 'pending' ORDER BY p.id DESC LIMIT 60`,
  ),
  photoGet: db.prepare('SELECT * FROM photo_reviews WHERE id = ?'),
  photoSet: db.prepare('UPDATE photo_reviews SET status = ? WHERE id = ?'),
  photoCountPending: db.prepare("SELECT COUNT(*) AS c FROM photo_reviews WHERE status = 'pending'"),
  photoSupersede: db.prepare("UPDATE photo_reviews SET status = 'replaced' WHERE user_id = ? AND status = 'pending'"),

  words: db.prepare('SELECT word FROM banned_words ORDER BY word'),
  wordAdd: db.prepare('INSERT OR IGNORE INTO banned_words (word, created_at) VALUES (?, ?)'),
  wordRemove: db.prepare('DELETE FROM banned_words WHERE word = ?'),

  statPut: db.prepare(
    `INSERT OR REPLACE INTO worker_stats (slot, pid, at, sockets, lag_ms, rss_mb, messages, started_at)
     VALUES (@slot, @pid, @at, @sockets, @lagMs, @rssMb, @messages, @startedAt)`,
  ),
  statAll: db.prepare('SELECT * FROM worker_stats WHERE at > ? ORDER BY slot'),
};

export interface NewUser {
  id: string;
  nickname: string;
  phoneHash: string;
  phoneTail: string;
  birthDate: string;
}

const CONSENT_DOCS = ['terms', 'privacy', 'location', 'age14'] as const;

export const createUser = tx((u: NewUser): Me => {
  const now = Date.now();
  q.insertUser.run(u.id, u.phoneHash, u.phoneTail, u.nickname, u.birthDate, LEGAL_VERSION, now);
  for (const doc of CONSENT_DOCS) q.insertConsent.run(u.id, doc, LEGAL_VERSION, now);
  return getMe(u.id)!;
});

/** 약관이 바뀌었거나 예전에 가입한 사람이 다시 동의할 때 */
export const recordConsent = tx((userId: string, birthDate: string | null): void => {
  const now = Date.now();
  q.setConsent.run(LEGAL_VERSION, birthDate, userId);
  for (const doc of CONSENT_DOCS) q.insertConsent.run(userId, doc, LEGAL_VERSION, now);
});

export function getUserIdByPhone(phoneHash: string): string | null {
  return (q.userIdByPhone.get(phoneHash) as { id: string } | undefined)?.id ?? null;
}

export function createSession(tokenHash: string, userId: string): void {
  q.insertSession.run(tokenHash, userId, Date.now());
}

export function deleteSession(tokenHash: string): void {
  q.deleteSession.run(tokenHash);
}

export interface Suspension {
  until: number;
  reason: string;
}

export function getSuspension(userId: string): Suspension | null {
  const r = q.userById.get(userId) as UserRow | undefined;
  return r && r.suspended_until > Date.now() ? { until: r.suspended_until, reason: r.suspended_reason ?? '' } : null;
}

export function setSuspension(userId: string, until: number, reason: string | null): void {
  q.setSuspended.run(until, reason, userId);
}

// ───────── 푸시 알림 구독

export interface PushSub {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** 같은 기기에 다른 사람이 로그인하면 그 기기의 알림은 새 사람 것이 된다 */
export function savePushSub(userId: string, sub: PushSub): void {
  q.upsertPushSub.run({ ...sub, userId, now: Date.now() });
}

export function deletePushSub(endpoint: string, userId?: string): void {
  if (userId) q.deletePushSubOf.run(endpoint, userId);
  else q.deletePushSub.run(endpoint);
}

export function listPushSubs(userId: string): PushSub[] {
  return q.pushSubsOf.all(userId) as PushSub[];
}

export function getMeByToken(tokenHash: string): Me | null {
  const r = q.userByToken.get(tokenHash) as UserRow | undefined;
  return r ? toMe(r) : null;
}

export function getMe(id: string): Me | null {
  const r = q.userById.get(id) as UserRow | undefined;
  return r ? toMe(r) : null;
}

export function getPublicUser(id: string): PublicUser | null {
  const r = q.userById.get(id) as UserRow | undefined;
  return r ? toPublic(r) : null;
}

export function saveUser(me: Pick<Me, 'id' | 'nickname' | 'bio' | 'avatar' | 'shareLocation'>): void {
  q.updateUser.run(me.nickname, me.bio, me.avatar, me.shareLocation ? 1 : 0, me.id);
}

export function deleteUser(id: string): void {
  q.deleteUser.run(id);
}

// ───────── 대화방과 대화

const pair = (x: string, y: string): [string, string] => (x < y ? [x, y] : [y, x]);

function roomFor(row: RoomRow, viewerId: string): Room | null {
  const isA = row.user_a === viewerId;
  const peer = getPublicUser(isA ? row.user_b : row.user_a);
  if (!peer) return null;
  const last = q.lastMessage.get(row.id) as MessageRow | undefined;
  const myRead = isA ? row.a_read_at : row.b_read_at;
  const unread = (q.unread.get(row.id, viewerId, myRead) as { c: number }).c;
  return {
    id: row.id,
    peer,
    createdAt: row.created_at,
    lastActivityAt: row.last_activity_at,
    expiresAt: row.last_activity_at + TTL_MS,
    lastMessage: last ? toMessage(last) : null,
    unread,
    canFriend: !!row.a_spoke && !!row.b_spoke,
    peerReadAt: isA ? row.b_read_at : row.a_read_at,
  };
}

export interface RoomMembers {
  id: string;
  a: string;
  b: string;
  canFriend: boolean;
}

const members = (row: RoomRow): RoomMembers => ({
  id: row.id,
  a: row.user_a,
  b: row.user_b,
  canFriend: !!row.a_spoke && !!row.b_spoke,
});

export function getRoomMembers(roomId: string): RoomMembers | null {
  const row = q.roomById.get(roomId) as RoomRow | undefined;
  return row ? members(row) : null;
}

export function getRoomBetween(x: string, y: string): RoomMembers | null {
  const row = q.roomByPair.get(...pair(x, y)) as RoomRow | undefined;
  return row ? members(row) : null;
}

export function getRoom(roomId: string, viewerId: string): Room | null {
  const row = q.roomById.get(roomId) as RoomRow | undefined;
  if (!row || (row.user_a !== viewerId && row.user_b !== viewerId)) return null;
  return roomFor(row, viewerId);
}

/** 두 사람의 방을 찾거나 만든다 */
export function ensureRoom(newId: string, me: string, peer: string): RoomMembers {
  const [a, b] = pair(me, peer);
  let row = q.roomByPair.get(a, b) as RoomRow | undefined;
  if (!row) {
    const now = Date.now();
    // 두 프로세스가 동시에 만들려 해도 하나만 들어간다 (user_a, user_b 가 유일)
    try {
      q.insertRoom.run(newId, a, b, me, now, now);
    } catch {
      /* 방금 다른 쪽에서 만들었다 */
    }
    row = q.roomByPair.get(a, b) as RoomRow;
  }
  return members(row);
}

export function openRoom(newId: string, me: string, peer: string): Room {
  return getRoom(ensureRoom(newId, me, peer).id, me)!;
}

/** 내가 만들었거나, 한 마디라도 오간 방만 목록에 보인다 (빈 방이 상대 목록에 쌓이지 않게) */
export function listRooms(viewerId: string): Room[] {
  const rows = q.roomsOf.all({ x: viewerId }) as RoomRow[];
  const out: Room[] = [];
  for (const row of rows) {
    const room = roomFor(row, viewerId);
    if (!room) continue;
    if (room.lastMessage || row.created_by === viewerId) out.push(room);
  }
  return out;
}

export function listRoomIds(userId: string): string[] {
  return (q.roomsOf.all({ x: userId }) as RoomRow[]).map((r) => r.id);
}

export function listMessages(roomId: string): Message[] {
  return (q.history.all(roomId, Date.now() - TTL_MS) as MessageRow[]).map(toMessage);
}

export function latestMessages(roomId: string, limit: number): Message[] {
  return (q.latest.all(roomId, limit) as MessageRow[]).map(toMessage);
}

/** 글·사진은 "말했다"로 치고(친구 추가 조건), 통화 기록은 치지 않는다 */
export const addMessage = tx((room: RoomMembers, senderId: string, kind: MessageKind, body: string): Message => {
  const now = Date.now();
  const info = q.insertMessage.run(room.id, senderId, kind, body, now);
  (room.a === senderId ? q.touchRoomA : q.touchRoomB).run({ x: now, y: room.id, spoke: kind === 'call' ? 0 : 1 });
  return { id: Number(info.lastInsertRowid), roomId: room.id, senderId, kind, body, createdAt: now };
});

export function markRead(room: RoomMembers, userId: string, now = Date.now()): number {
  (room.a === userId ? q.readA : q.readB).run(now, room.id);
  return now;
}

export function deleteRoom(roomId: string): void {
  q.deleteRoom.run(roomId);
}

export interface Purged {
  rooms: RoomMembers[];
  /** 함께 지워야 할 사진 파일 주소 */
  images: string[];
}

/** 24시간 규칙: 오래된 대화를 지우고, 24시간 동안 말이 없던 방을 통째로 지운다 */
export const purgeExpired = tx((): Purged => {
  const cutoff = Date.now() - TTL_MS;
  const images = (q.expiredImages.all(cutoff) as { body: string }[]).map((r) => r.body);
  q.purgeMessages.run(cutoff);
  const rows = q.expiredRooms.all(cutoff) as RoomRow[];
  for (const row of rows) q.deleteRoom.run(row.id);
  return { rooms: rows.map(members), images };
});

// ───────── 친구

export function listFriends(userId: string): Friend[] {
  return (q.friendsOf.all(userId) as (UserRow & { since: number })[]).map((r) => ({ ...toPublic(r), since: r.since }));
}

export const isFriend = (x: string, y: string): boolean => !!q.isFriend.get(x, y);
export const hasRequest = (from: string, to: string): boolean => !!q.hasRequest.get(from, to);

export function listRequestsIn(userId: string): PublicUser[] {
  return (q.requestsIn.all(userId) as UserRow[]).map(toPublic);
}

export function listRequestsOut(userId: string): string[] {
  return (q.requestsOut.all(userId) as { to_id: string }[]).map((r) => r.to_id);
}

export function addRequest(from: string, to: string): void {
  q.insertRequest.run(from, to, Date.now());
}

export function removeRequest(from: string, to: string): void {
  q.deleteRequest.run(from, to);
}

export const makeFriends = tx((x: string, y: string): number => {
  const now = Date.now();
  q.insertFriend.run(x, y, now);
  q.insertFriend.run(y, x, now);
  q.deleteRequest.run(x, y);
  q.deleteRequest.run(y, x);
  return now;
});

export const removeFriends = tx((x: string, y: string): void => {
  q.deleteFriend.run(x, y);
  q.deleteFriend.run(y, x);
});

// ───────── 차단

export function listBlocked(userId: string): PublicUser[] {
  return (q.blockedBy.all(userId) as UserRow[]).map(toPublic);
}

/** 내가 차단했거나 나를 차단한 사람들 — 지도에서 서로 보이지 않는다 */
export function listHiddenIds(userId: string): string[] {
  return (q.hiddenIds.all({ x: userId }) as { id: string }[]).map((r) => r.id);
}

export const isBlockedEither = (x: string, y: string): boolean => !!q.isBlockedEither.get({ x, y });

export const block = tx((me: string, target: string): string | null => {
  q.insertBlock.run(me, target, Date.now());
  q.deleteFriend.run(me, target);
  q.deleteFriend.run(target, me);
  q.deleteRequest.run(me, target);
  q.deleteRequest.run(target, me);
  const row = q.roomByPair.get(...pair(me, target)) as RoomRow | undefined;
  if (row) q.deleteRoom.run(row.id);
  return row?.id ?? null;
});

export function unblock(me: string, target: string): void {
  q.deleteBlock.run(me, target);
}

export function listPeerIds(userId: string): string[] {
  return (q.peersOf.all({ x: userId }) as { id: string }[]).map((r) => r.id);
}

export function listOnlinePeerIds(userId: string): string[] {
  return (q.onlinePeersOf.all({ x: userId }) as { id: string }[]).map((r) => r.id);
}

// ───────── 접속 상태 (모든 작업 프로세스가 함께 본다)

export const online = {
  add: (socketId: string, userId: string, worker: number) => void q.onlineAdd.run(socketId, userId, worker),
  remove: (socketId: string) => void q.onlineRemove.run(socketId),
  setVisible: (socketId: string, visible: boolean) => void q.onlineVisible.run(visible ? 1 : 0, socketId),
  has: (userId: string): boolean => !!q.isOnline.get(userId),
  /** 앱 화면을 보고 있는 기기가 하나라도 있는가 */
  watching: (userId: string): boolean => !!q.isWatching.get(userId),
  count: () => q.onlineCount.get() as { users: number; sockets: number },
  /** 죽은 작업 프로세스가 맡고 있던 연결을 지우고 돌려준다 */
  clearWorker: (worker: number) => q.onlineClearWorker.all(worker) as { socket_id: string; user_id: string }[],
  countOf: (userId: string): number => (q.onlineCountOf.get(userId) as { c: number }).c,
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
}

export const calls = {
  /** 누가 이미 통화 중이면 그 사람 id 를, 만들었으면 null 을 돌려준다 */
  create: tx((c: { id: string; from: string; to: string; kind: CallKind; fromSocket: string }): string | null => {
    const busy = q.callBusy.get(c.from, c.to) as { user_id: string } | undefined;
    if (busy) return busy.user_id;
    q.callInsert.run({ ...c, now: Date.now() });
    q.callParty.run(c.from, c.id);
    q.callParty.run(c.to, c.id);
    return null;
  }),
  get: (id: string) => q.callGet.get(id) as CallRow | undefined,
  accept: (id: string, toSocket: string): boolean => q.callAccept.run(toSocket, Date.now(), id).changes === 1,
  /** 끝낸 쪽만 줄을 돌려받는다 — 두 프로세스가 동시에 끝내도 뒤처리는 한 번만 */
  end: (id: string) => q.callEnd.get(id) as CallRow | undefined,
  /** 아직 울리는 중일 때만 끝낸다 (그 사이 받았으면 건드리지 않는다) */
  endIfRinging: (id: string) => q.callEndRinging.get(id) as CallRow | undefined,
  ofSocket: (socketId: string) => q.callsOfSocket.all({ s: socketId }) as CallRow[],
  ofUser: (userId: string) => q.callOfUser.get(userId) as CallRow | undefined,
  ringingFor: (userId: string) => q.callRingingFor.get(userId) as CallRow | undefined,
  stale: (cutoff: number) => q.callsStale.all(cutoff) as CallRow[],
};

// ───────── 인증번호 (auth.ts 가 쓴다)

export interface CodeRow {
  phone_hash: string;
  code_hash: string;
  expires_at: number;
  sent_at: number;
  tries: number;
}

export const authStore = {
  getCode: (phoneHash: string) => q.codeGet.get(phoneHash) as CodeRow | undefined,
  putCode: (phoneHash: string, codeHash: string, expiresAt: number) =>
    void q.codePut.run(phoneHash, codeHash, expiresAt, Date.now()),
  addTry: (phoneHash: string) => void q.codeTry.run(phoneHash),
  deleteCode: (phoneHash: string) => void q.codeDelete.run(phoneHash),
  /** 정해진 시간 안에 max 번을 넘었으면 true, 아니면 이번 것을 적고 false */
  tooMany: tx((key: string, max: number, windowMs: number): boolean => {
    const now = Date.now();
    if ((q.sendCount.get(key, now - windowMs) as { c: number }).c >= max) return true;
    q.sendAdd.run(key, now);
    return false;
  }),
  putTicket: (ticketHash: string, phoneHash: string, phoneTail: string, expiresAt: number) =>
    void q.ticketPut.run(ticketHash, phoneHash, phoneTail, expiresAt),
  getTicket: (ticketHash: string) =>
    q.ticketGet.get(ticketHash) as { phone_hash: string; phone_tail: string; expires_at: number } | undefined,
  deleteTicket: (ticketHash: string) => void q.ticketDelete.run(ticketHash),
  sweep: () => {
    const now = Date.now();
    q.authSweep1.run(now);
    q.authSweep2.run(now);
    q.authSweep3.run(now - 25 * 60 * 60_000);
  },
  /** 횟수 제한 없이 적어만 둔다 / 최근에 적힌 횟수 */
  mark: (key: string) => void q.sendAdd.run(key, Date.now()),
  recent: (key: string, windowMs: number): number => (q.sendCount.get(key, Date.now() - windowMs) as { c: number }).c,
};

// ───────── 위치정보 수집·이용·제공 사실 확인자료

export const locLog = {
  start: (userId: string): number => Number(q.locStart.run(userId, Date.now()).lastInsertRowid),
  end: (id: number) => void q.locEnd.run(Date.now(), id),
  purge: (cutoff: number) => void q.locPurge.run(cutoff),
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
}

export const reports = {
  add: (r: {
    id: string;
    reporterId: string;
    targetId: string;
    reporterName: string;
    targetName: string;
    reason: string;
    detail: string;
    evidence: ReportEvidence[];
  }) => void q.reportInsert.run({ ...r, evidence: JSON.stringify(r.evidence), now: Date.now() }),
  hasOpen: (reporterId: string, targetId: string): boolean => !!q.reportOpenBy.get(reporterId, targetId),
  countBy: (reporterId: string, since: number): number => (q.reportCountBy.get(reporterId, since) as { c: number }).c,
  list: (open: boolean) => (open ? q.reportList.all('open') : q.reportListDone.all()) as Omit<ReportRow, 'evidence'>[],
  get: (id: string) => q.reportGet.get(id) as ReportRow | undefined,
  resolve: (id: string, status: 'resolved' | 'dismissed', action: string, note: string, by: string): boolean =>
    q.reportResolve.run(status, action, note, Date.now(), by, id).changes === 1,
  countOpen: (): number => (q.reportCountOpen.get() as { c: number }).c,
  countAgainst: (targetId: string): number => (q.reportCountTarget.get(targetId) as { c: number }).c,
  /** 처리한 지 오래된 신고를 지우고 그 id 를 돌려준다 (증거 파일도 지우게) */
  purgeOld: tx((cutoff: number): string[] => {
    const ids = (q.reportsOld.all(cutoff) as { id: string }[]).map((r) => r.id);
    for (const id of ids) q.reportDelete.run(id);
    return ids;
  }),
};

// ───────── 프로필 사진 검수

export const photos = {
  add: tx((userId: string, url: string) => {
    q.photoSupersede.run(userId);
    q.photoAdd.run(userId, url, Date.now());
  }),
  pending: () => q.photoPending.all() as { id: number; url: string; created_at: number; user_id: string; nickname: string }[],
  get: (id: number) => q.photoGet.get(id) as { id: number; user_id: string; url: string; status: string } | undefined,
  set: (id: number, status: 'ok' | 'removed') => void q.photoSet.run(status, id),
  countPending: (): number => (q.photoCountPending.get() as { c: number }).c,
  /** 그 사진이 아직 프로필에 걸려 있을 때만 내린다 */
  clearAvatar: (userId: string, url: string): boolean => q.clearAvatar.run(userId, url).changes === 1,
};

// ───────── 금지어

export const words = {
  list: (): string[] => (q.words.all() as { word: string }[]).map((r) => r.word),
  add: (word: string) => void q.wordAdd.run(word, Date.now()),
  remove: (word: string) => void q.wordRemove.run(word),
};

// ───────── 운영 현황


const toAdminUser = (r: UserRow): AdminUser => ({
  ...toPublic(r),
  phoneTail: r.phone_tail,
  createdAt: r.created_at,
  suspendedUntil: r.suspended_until > Date.now() ? r.suspended_until : 0,
  suspendedReason: r.suspended_reason,
  reports: reports.countAgainst(r.id),
  online: online.has(r.id),
});

export function searchUsers(query: string): AdminUser[] {
  const s = query.trim();
  if (!s) return (q.recentUsers.all() as UserRow[]).map(toAdminUser);
  const like = `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return (q.searchUsers.all({ like, tail: s, id: s }) as UserRow[]).map(toAdminUser);
}

export function getAdminUser(id: string): AdminUser | null {
  const r = q.userById.get(id) as UserRow | undefined;
  return r ? toAdminUser(r) : null;
}

export interface WorkerStat {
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
    void q.statPut.run({ ...s, at: Date.now() }),
  workers: (): WorkerStat[] => q.statAll.all(Date.now() - 20_000) as WorkerStat[],
  totals: () => ({
    users: (q.countUsers.get() as { c: number }).c,
    suspended: (q.countSuspended.get(Date.now()) as { c: number }).c,
    openReports: reports.countOpen(),
    pendingPhotos: photos.countPending(),
    online: online.count().users,
    sockets: online.count().sockets,
    messagesLastMin: (q.msgCountSince.get(Date.now() - 60_000) as { c: number }).c,
  }),
};
