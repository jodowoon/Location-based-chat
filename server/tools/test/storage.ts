// 자료를 다루는 도구: DB 구조 변경 이력, 서버 밖 백업과 복원, PostgreSQL 로 옮기기.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as keys from '../../keys';
import { exportTo, importFrom } from '../../dump';
import { MIGRATIONS, history, migrate, toPostgres } from '../../sql/migrations';
import { openSqlite } from '../../sql/sqlite';
import type { Driver } from '../../sql/driver';
import { PASSPHRASE, PG, PG_SPARE, check, runTool, type Stage } from './harness';

/** 예전 판(2번까지 적용된) DB 에 있던 자료 */
const OLD_DATA = `
INSERT INTO users (id, phone_hash, phone_tail, nickname, bio, share_location, created_at) VALUES ('u1', 'h1', '1111', '하나', '소개', 1, 5), ('u2', 'h2', '2222', '둘', '', 0, 6);
INSERT INTO sessions (token_hash, user_id, created_at) VALUES ('t1', 'u1', 5);
INSERT INTO rooms (id, user_a, user_b, created_by, created_at, last_activity_at, a_spoke, b_spoke, a_read_at, b_read_at) VALUES ('r1', 'u1', 'u2', 'u2', 10, 20, 1, 0, 15, 0);
INSERT INTO messages (room_id, sender_id, body, created_at) VALUES ('r1', 'u1', '옛 대화', 12);
INSERT INTO friends (user_id, friend_id, created_at) VALUES ('u1', 'u2', 7), ('u2', 'u1', 7);
`;

async function checkUpgraded(db: Driver, where: string) {
  const members = await db.all('SELECT user_id, spoke, read_at FROM room_members WHERE room_id = $1 ORDER BY user_id', 'r1');
  const room = await db.get('SELECT * FROM rooms WHERE id = $1', 'r1');
  const body = (await db.get('SELECT body FROM messages')).body;
  const kept = body.startsWith('v1.') && keys.open(body, 'message:r1:u1') === '옛 대화' && (await db.get('SELECT COUNT(*) AS c FROM friends')).c === 2;
  const users = await db.all('SELECT id, visibility FROM users ORDER BY id');
  check(`예전 자료의 구조를 바꿔도 대화·친구가 그대로 남는다 (${where})`, kept && room.pair_key === 'u1:u2' && members.length === 2 && members[0].spoke === 1 && members[0].read_at === 15, { room, members });
  check(`위치 공유를 꺼 두었던 사람은 비공개로 이어진다 (${where})`, users[0].visibility === 'all' && users[1].visibility === 'none', users);
  check(`로그인해 둔 기기는 다시 인증하지 않아도 된다 (${where})`, (await db.get('SELECT id, last_seen_at FROM sessions')).last_seen_at > Date.now() - 60_000);
}

export async function storageChecks(stage: Stage) {
  console.log('DB 구조 변경 이력');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'locchat-store-'));
  const old = openSqlite(path.join(dir, 'old.db'));
  await old.exec(MIGRATIONS[0].sql + MIGRATIONS[1].sql + OLD_DATA);
  await old.exec('PRAGMA user_version = 2');
  const done = await migrate(old);
  check('이력을 적기 전에 만든 DB 는 어디까지 됐는지 알아보고 나머지만 적용한다', done.map((m) => m.id).join() === MIGRATIONS.slice(2).map((m) => m.id).join() && (await history(old)).length === MIGRATIONS.length);
  await checkUpgraded(old, 'SQLite');
  check('두 번 적용해도 아무 일도 일어나지 않는다', (await migrate(old)).length === 0);
  const status = await runTool(stage, 'migrate.ts', ['status']);
  check('무엇이 적용됐는지 볼 수 있다', status.code === 0 && !status.out.includes('아직') && MIGRATIONS.every((m) => status.out.includes(m.name)), status.out);

  console.log('서버 밖 백업');
  const run = await runTool(stage, 'backup.ts');
  check('백업을 암호로 잠가 밖의 저장소에 올린다', run.code === 0 && /\.tar\.gz\.enc/.test(run.out), run.out.slice(-300));
  const wrong = await runTool(stage, 'restore.ts', ['latest', path.join(dir, 'wrong')], { BACKUP_PASSPHRASE: `${PASSPHRASE}x` });
  check('암호가 틀리면 열리지 않는다', wrong.code === 1 && /암호가 맞지 않거나/.test(wrong.out) && !fs.readdirSync(path.join(dir, 'wrong')).length, wrong.out);
  const back = path.join(dir, 'back');
  const restored = await runTool(stage, 'restore.ts', ['latest', back]);
  const dated = restored.code === 0 ? fs.readdirSync(back).find((n) => /^\d{4}-/.test(n)) : undefined;
  check('잠근 파일에는 열쇠가 함께 있어 이것과 암호만으로 되살릴 수 있다', PG || fs.readFileSync(path.join(back, 'keys', 'secret.key'), 'utf8') === fs.readFileSync(path.join(stage.dirs[0], 'secret.key'), 'utf8'));
  const now = (await stage.peek.get('SELECT COUNT(*) AS c FROM users')).c;
  const copy = openSqlite(PG ? path.join(dir, 'copy.db') : path.join(back, dated ?? '', 'app.db'));
  if (PG && dated) {
    await migrate(copy);
    await importFrom(copy, path.join(back, dated, 'db.jsonl.gz'));
  }
  const inside = dated ? (await copy.get('SELECT COUNT(*) AS c FROM users')).c : 0;
  const chats = (await copy.get('SELECT COUNT(*) AS c FROM messages')).c + (await copy.get('SELECT COUNT(*) AS c FROM rooms')).c;
  check('24시간 뒤 사라질 대화는 백업에 들어 있지 않다', chats === 0 && (await stage.peek.get('SELECT COUNT(*) AS c FROM messages')).c > 0, chats);
  await copy.close();
  check('올려 둔 백업을 풀면 자료가 온전히 들어 있다', inside === now && now > 5, { inside, now, out: restored.out.slice(-300) });
  const noPass = await runTool(stage, 'backup.ts', [], { BACKUP_PASSPHRASE: '' });
  check('암호를 정하지 않으면 밖으로 내보내지 않는다', noPass.code === 1 && /BACKUP_PASSPHRASE/.test(noPass.out), noPass.out);

  if (PG) {
    console.log('PostgreSQL 로 옮기기');
    const { openPostgres } = await import('../../sql/postgres');
    const to = openPostgres(PG_SPARE, 1);
    const dump = path.join(dir, 'move.jsonl.gz');
    const n = await exportTo(old, dump);
    await migrate(to);
    check('SQLite 자료를 PostgreSQL 로 옮긴다', (await importFrom(to, dump)) === n && (await to.get('SELECT nickname FROM users WHERE id = $1', 'u2')).nickname === '둘');
    const next = await to.get("INSERT INTO messages (room_id, sender_id, body, created_at) VALUES ('r1', 'u1', '새 대화', 30) RETURNING id");
    check('옮긴 뒤 새 대화의 번호가 겹치지 않는다', next.id > 1, next);
    check('자료가 있는 DB 에는 덮어쓰지 않는다', await importFrom(to, dump).then(() => false, () => true));
    // 예전 구조에서 올라오는 길도 PostgreSQL 에서 본다
    await to.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    for (const m of MIGRATIONS.slice(0, 2)) await to.exec(toPostgres(m.sql));
    await to.exec(OLD_DATA);
    await history(to);
    for (const m of MIGRATIONS.slice(0, 2)) await to.run('INSERT INTO schema_migrations (id, name, applied_at) VALUES ($1, $2, $3)', m.id, m.name, 1);
    await migrate(to);
    await checkUpgraded(to, 'PostgreSQL');
    await to.close();
  }
  await old.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
