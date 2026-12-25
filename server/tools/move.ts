// 자료를 PostgreSQL 로 옮긴다. DATABASE_URL 에 적은 빈 DB 로 들어간다.
//   DATABASE_URL=postgres://… npm run move                     지금 쓰는 SQLite(DATA_DIR/app.db)에서
//   DATABASE_URL=postgres://… npm run move -- 백업/db.jsonl.gz   PostgreSQL 백업 파일에서
// 옮기는 동안 새 대화가 빠지지 않도록 서버를 멈추고 한다. 원래 자료는 읽기만 하고 그대로 둔다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATABASE_URL, DATA_DIR } from '../config';
import { exportTo, importFrom } from '../dump';
import { MIGRATIONS, history, migrate } from '../sql/migrations';
import { openPostgres } from '../sql/postgres';
import { openSqlite } from '../sql/sqlite';

async function main() {
  if (!DATABASE_URL) throw new Error('옮겨 갈 곳(DATABASE_URL)을 적어 주세요');
  const to = openPostgres(DATABASE_URL, 2);
  await migrate(to);

  let file = process.argv[2];
  let temp = '';
  if (!file) {
    const src = path.join(DATA_DIR, 'app.db');
    if (!fs.existsSync(src)) throw new Error(`${src} 가 없습니다`);
    const from = openSqlite(src);
    if ((await history(from)).at(-1)?.id !== MIGRATIONS.at(-1)!.id) throw new Error('SQLite 자료의 구조가 예전 것입니다. 먼저 npm run migrate 를 (DATABASE_URL 없이) 해 주세요');
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gyeot-move-'));
    file = path.join(temp, 'db.jsonl.gz');
    await exportTo(from, file);
    await from.close();
  }
  try {
    const n = await importFrom(to, file);
    console.log(`옮겼습니다: ${n.toLocaleString()}줄. 사진은 따로 옮겨야 합니다 (data/uploads 를 저장소의 같은 자리로).`);
  } finally {
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
    await to.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
