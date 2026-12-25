// DB 내용을 줄마다 JSON 하나인 파일로 내보내고 들여온다. SQLite 와 PostgreSQL 이 같은 꼴을 쓰므로
// PostgreSQL 백업과, SQLite 에서 PostgreSQL 로 옮기는 데 함께 쓴다.
import fs from 'node:fs';
import readline from 'node:readline';
import { once } from 'node:events';
import { createGunzip, createGzip } from 'node:zlib';
import type { Driver, Param } from './sql/driver';
import { MIGRATIONS } from './sql/migrations';

/** 다른 표가 가리키는 표가 먼저 오도록 늘어놓았다. 접속 상태·통화·인증번호처럼 잠깐 쓰는 것은 옮기지 않는다 */
const TABLES: [name: string, order: string][] = [
  ['users', 'id'], ['sessions', 'token_hash'], ['push_subs', 'endpoint'], ['consents', 'user_id, doc, version'],
  ['rooms', 'id'], ['room_members', 'room_id, user_id'], ['room_bans', 'room_id, user_id'], ['messages', 'id'], ['reactions', 'message_id, user_id'],
  ['friends', 'user_id, friend_id'], ['friend_requests', 'from_id, to_id'], ['blocks', 'user_id, blocked_id'],
  ['reports', 'id'], ['photo_reviews', 'id'], ['banned_words', 'word'], ['location_logs', 'id'], ['client_errors', 'id'],
  ['admin_logs', 'id'], ['phone_bans', 'phone_hash'],
];
const NUMBERED = ['messages', 'photo_reviews', 'location_logs', 'client_errors', 'admin_logs'];
/** 24시간이면 사라지는 대화. 백업에 넣으면 지운 뒤에도 남게 되므로 옮길 때만 담는다 */
const CHATS = new Set(['rooms', 'room_members', 'room_bans', 'messages', 'reactions']);
const PAGE = 2000;

export async function exportTo(db: Driver, file: string, opts: { chats: boolean } = { chats: true }): Promise<number> {
  const gz = createGzip();
  const out = gz.pipe(fs.createWriteStream(file, { mode: 0o600 }));
  gz.write(`${JSON.stringify({ format: 'gyeot-dump', schema: MIGRATIONS.at(-1)!.id })}\n`);
  let n = 0;
  // 한 묶음 안에서 읽어 표끼리 어긋나지 않게 한다
  await db.tx(async (c) => {
    if (db.dialect === 'postgres') await c.run('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    for (const [t, order] of TABLES) {
      if (!opts.chats && CHATS.has(t)) continue;
      for (let at = 0; ; at += PAGE) {
        const rows = await c.all(`SELECT * FROM ${t} ORDER BY ${order} LIMIT ${PAGE} OFFSET ${at}`);
        for (const r of rows) if (!gz.write(`${JSON.stringify({ t, r })}\n`)) await once(gz, 'drain');
        n += rows.length;
        if (rows.length < PAGE) break;
      }
    }
  });
  gz.end();
  await once(out, 'finish');
  return n;
}

/** 빈 DB 에만 들여온다. 구조는 미리 만들어져 있어야 한다 */
export async function importFrom(db: Driver, file: string): Promise<number> {
  if (await db.get('SELECT 1 AS x FROM users LIMIT 1')) throw new Error('이미 자료가 들어 있는 DB 에는 들여올 수 없습니다');
  const lines = readline.createInterface({ input: fs.createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  let n = 0;
  await db.tx(async (c) => {
    for await (const line of lines) {
      if (!line) continue;
      const d = JSON.parse(line) as { format?: string; schema?: number; t?: string; r?: Record<string, Param> };
      if (d.format) {
        if (d.schema !== MIGRATIONS.at(-1)!.id) throw new Error(`구조가 다른 자료입니다 (자료 ${d.schema}, 지금 ${MIGRATIONS.at(-1)!.id})`);
        continue;
      }
      if (!d.t || !d.r || !TABLES.some(([t]) => t === d.t)) continue;
      const cols = Object.keys(d.r).filter((k) => /^[a-z_0-9]+$/.test(k));
      await c.run(`INSERT INTO ${d.t} (${cols.join(', ')}) VALUES (${cols.map((_k, i) => `$${i + 1}`).join(', ')})`, ...cols.map((k) => d.r![k]));
      n++;
    }
    // 번호를 저절로 매기는 표는 옮겨 온 마지막 번호 다음부터 이어 가게 한다
    if (db.dialect === 'postgres') {
      for (const t of NUMBERED) await c.get(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), COALESCE((SELECT MAX(id) FROM ${t}), 0) + 1, false)`);
    }
  });
  return n;
}
