// 서버 규칙을 화면 없이 확인한다.
//   npm test           SQLite 를 쓰는 서버 한 대 (작업 프로세스 셋)
//   npm run test:pg    PostgreSQL·Redis·S3 를 함께 쓰는 서버 두 대. 접속할 때마다 번갈아 붙는다
// 24시간을 6초로 줄인 서버에서 처음부터 있던 규칙을, 넉넉한 서버에서 나중에 더한 기능을 본다.
import './test/env';
import { NODES, PG, fail, finish, openStage, type Stage } from './test/harness';
import { core } from './test/core';
import { extra } from './test/extra';
import { bugs } from './test/bugs';
import { chat2 } from './test/chat2';
import { sec2 } from './test/sec2';
import { ops } from './test/ops';
import { fuzz } from './test/fuzz';
import { security } from './test/security';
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
// npm test -- core | extra | security | bugs | fuzz 로 하나만 돌릴 수 있다
const only = ['core', 'security', 'extra', 'bugs', 'fuzz', 'chat2', 'sec2', 'ops'].find((n) => process.argv.includes(n));
if (!only || only === 'core') await stage(3985, { TTL_MS: String(ttl) }, (s) => core(s, ttl));
if (!only || only === 'security') await stage(3985, { HTTPS_PORT: PG ? '0' : '3986' }, (s) => security(s, PG ? 0 : 3986));
if (!only || only === 'extra') {
  await stage(3995, { CALL_GRACE_MS: '1500' }, async (s) => {
    await extra(s);
    await storageChecks(s);
  });
}
if (!only || only === 'bugs') await stage(3995, { FILE_SWEEP_MS: '700', CALL_GRACE_MS: '1500', TURN_URLS: 'turn:127.0.0.1:3478', TURN_SECRET: 'turn-test-secret' }, bugs);
if (!only || only === 'fuzz') await stage(3985, { TRUST_PROXY: '1', NO_LIMITS: '1' }, fuzz);
if (!only || only === 'chat2') await stage(3975, { TRANSLATE_PROVIDER: 'test' }, chat2);
if (!only || only === 'sec2') await stage(3975, { PUBLIC_HOSTS: 'gyeot.test', LOC_VIEW_FLUSH_MS: '300' }, sec2);
if (!only || only === 'ops') await stage(3975, {}, ops);
finish();
