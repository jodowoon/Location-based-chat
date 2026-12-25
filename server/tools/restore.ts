// 서버 밖에 올려 둔 백업을 꺼내 푼다. 쓰고 있는 자료를 덮어쓰지 않도록 새 폴더에만 푼다.
//   npm run restore -- list                      올려 둔 백업 목록
//   npm run restore -- latest 풀어둘폴더          가장 최근 백업
//   npm run restore -- 이름 또는 파일 풀어둘폴더
// 저장소(BACKUP_S3_*)와 암호(BACKUP_PASSPHRASE)는 백업할 때와 같은 값이어야 한다.
import fs from 'node:fs';
import path from 'node:path';
import { BACKUP_PASSPHRASE } from '../config';
import { fetchRemote, remoteBackups, unseal } from '../backup';

const [what = 'list', out] = process.argv.slice(2);

async function main() {
  if (what === 'list') {
    const list = await remoteBackups();
    console.log(list.length ? list.join('\n') : '올려 둔 백업이 없습니다.');
    return;
  }
  if (!out) throw new Error('풀어 둘 폴더를 적어 주세요. 예: npm run restore -- latest restored');
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`${out} 폴더가 비어 있지 않습니다. 새 폴더를 적어 주세요`);
  if (!BACKUP_PASSPHRASE) throw new Error('BACKUP_PASSPHRASE 를 적어 주세요');

  fs.mkdirSync(out, { recursive: true });
  let file = what;
  if (!fs.existsSync(what)) {
    const key = what === 'latest' ? (await remoteBackups()).at(-1) : what;
    const body = key ? await fetchRemote(key) : null;
    if (!body) throw new Error('그런 백업이 없습니다. npm run restore -- list 로 목록을 볼 수 있습니다');
    file = path.join(out, '.fetched');
    fs.writeFileSync(file, body, { mode: 0o600 });
  }
  try {
    await unseal(file, out, BACKUP_PASSPHRASE);
  } finally {
    if (file !== what) fs.rmSync(file, { force: true });
  }
  const dated = fs.readdirSync(out).filter((n) => /^\d{4}-/.test(n))[0];
  console.log(`풀었습니다: ${path.join(out, dated ?? '')}`);
  console.log('쓰려면 서버를 멈추고, 그 폴더의 app.db 와 keys/ 의 secret.key·vapid.json 을 data/ 로, uploads/ 의 사진을 data/uploads/ 로 옮긴 뒤 다시 켜세요.');
  console.log('(db.jsonl.gz 가 들어 있으면 PostgreSQL 백업입니다: npm run move -- 그파일)');
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
