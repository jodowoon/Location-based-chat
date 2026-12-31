// 지금 바로 백업한다:            npm run backup
// 가장 최근 백업이 쓸 만한지 본다: npm run backup -- verify
//   백업 파일이 열리는지, 깨지지 않았는지, 지금의 열쇠로 잠긴 자료가 풀리는지, 얼마나 오래된 것인지 확인한다.
//   백업은 해 두는 것보다 되살릴 수 있는지가 중요하다 — 달마다 한 번은 돌려 보기를 권한다.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import { BACKUP_DIR } from '../config';

async function verify(): Promise<void> {
  const dated = fs.existsSync(BACKUP_DIR)
    ? fs.readdirSync(BACKUP_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(d.name)).map((d) => d.name).sort()
    : [];
  const latest = dated.at(-1);
  if (!latest) throw new Error('백업이 하나도 없습니다. 먼저 npm run backup 을 실행하세요');
  const dir = path.join(BACKUP_DIR, latest);
  const at = Date.parse(`${latest.slice(0, 13)}:${latest.slice(14)}:00Z`);
  const hours = Math.round((Date.now() - at) / 3_600_000);
  console.log(`가장 최근 백업: ${dir} (${hours}시간 전)`);
  const problems: string[] = [];
  if (hours > 36) problems.push(`백업이 ${hours}시간 전 것입니다. 날마다 도는 백업이 멈췄는지 확인하세요`);

  const file = path.join(dir, 'app.db');
  if (fs.existsSync(file)) {
    const raw = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const check = raw.pragma('integrity_check', { simple: true });
      if (check !== 'ok') problems.push(`파일이 손상되었습니다: ${String(check).slice(0, 120)}`);
      const n = (t: string) => (raw.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c;
      console.log(`계정 ${n('users')}개, 친구 ${n('friends')}쌍, 열려 있는 신고 ${(raw.prepare("SELECT COUNT(*) AS c FROM reports WHERE status = 'open'").get() as { c: number }).c}건`);
      if (n('messages') > 0) problems.push('백업에 대화가 들어 있습니다. 대화는 백업하지 않기로 한 자료입니다');
      // 잠긴 자료가 지금의 열쇠로 풀리는가 (열쇠를 잃으면 백업이 있어도 되살릴 수 없다)
      const sealed = raw.prepare('SELECT id, birth_date FROM users WHERE birth_date IS NOT NULL LIMIT 1').get() as { id: string; birth_date: string } | undefined;
      if (sealed) {
        const keys = await import('../keys');
        if (keys.open(sealed.birth_date, `birth:${sealed.id}`) === null) problems.push('지금의 열쇠(secret.key)로 백업의 잠긴 자료가 풀리지 않습니다. 열쇠가 바뀌었는지 확인하세요');
        else console.log('잠긴 자료가 지금의 열쇠로 풀립니다');
      }
    } finally {
      raw.close();
    }
  } else if (fs.existsSync(path.join(dir, 'db.jsonl.gz'))) {
    const lines = zlib.gunzipSync(fs.readFileSync(path.join(dir, 'db.jsonl.gz'))).toString('utf8').split('\n').filter(Boolean);
    let bad = 0;
    for (const l of lines) {
      try {
        JSON.parse(l);
      } catch {
        bad++;
      }
    }
    console.log(`자료 ${lines.length}줄`);
    if (bad) problems.push(`읽을 수 없는 줄이 ${bad}개 있습니다`);
  } else problems.push('백업 폴더에 자료 파일이 없습니다');

  if (problems.length) throw new Error(problems.join('\n'));
  console.log('백업이 쓸 만합니다.');
}

if (process.argv[2] === 'verify') {
  verify().then(
    () => process.exit(0),
    (e) => {
      console.error('백업에 문제가 있습니다:\n' + (e instanceof Error ? e.message : e));
      process.exit(1);
    },
  );
} else {
  const { runBackup } = await import('../backup');
  runBackup().then(
    (r) => {
      console.log(`백업했습니다: ${r.dir}`);
      if (r.remote) console.log(`서버 밖에도 올렸습니다: ${r.remote}`);
      process.exit(0);
    },
    (e) => {
      console.error('백업하지 못했습니다:', e instanceof Error ? e.message : e);
      process.exit(1);
    },
  );
}
