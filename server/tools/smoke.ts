// 서버 규칙을 화면 없이 확인한다.
//   npm test           SQLite 를 쓰는 서버 한 대 (작업 프로세스 셋)
//   npm run test:pg    PostgreSQL·Redis·S3 를 함께 쓰는 서버 두 대. 접속할 때마다 번갈아 붙는다
// 24시간을 6초로 줄인 서버에서 처음부터 있던 규칙을, 넉넉한 서버에서 나중에 더한 기능을 본다.
import { NODES, PG, fail, finish, openStage, type Stage } from './test/harness';
import { core } from './test/core';
import { extra } from './test/extra';
import { storageChecks } from './test/storage';

async function stage(port: number, env: NodeJS.ProcessEnv, run: (s: Stage) => Promise<void>) {
  const s = await openStage(port, env);
  try {
    await run(s);
  } catch (e) {
    fail(`실행 중 오류: ${(e as Error)?.stack ?? e}`);
  } finally {
    await s.stop();
  }
}

console.log(PG ? `서버 ${NODES}대 (PostgreSQL·Redis·S3)\n` : '서버 한 대 (SQLite)\n');
const ttl = PG ? 9000 : 6000;
if (!process.argv.includes('extra')) await stage(3985, { TTL_MS: String(ttl) }, (s) => core(s, ttl));
if (!process.argv.includes('core')) {
  await stage(3995, { CALL_GRACE_MS: '1500' }, async (s) => {
    await extra(s);
    await storageChecks(s);
  });
}
finish();
