// DB 구조 변경 이력.
//   npm run migrate            아직 적용하지 않은 것을 적용한다 (서버를 켤 때도 저절로 된다)
//   npm run migrate -- status  무엇이 언제 적용됐는지만 본다
import { db } from '../db';
import { MIGRATIONS, history, migrate } from '../sql/migrations';

async function main() {
  if (process.argv[2] !== 'status') {
    const done = await migrate(db, console.log);
    if (!done.length) console.log('적용할 것이 없습니다. 이미 최신입니다.');
    return;
  }
  const applied = new Map((await history(db)).map((r) => [r.id, r.applied_at]));
  for (const m of MIGRATIONS) {
    const at = applied.get(m.id);
    console.log(`${String(m.id).padStart(3)}  ${at ? new Date(at).toLocaleString('ko-KR') : '아직 적용하지 않음'}  ${m.name}`);
  }
}

main()
  .then(() => db.close())
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
