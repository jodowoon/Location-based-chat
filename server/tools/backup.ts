// 지금 바로 백업한다: npm run backup
import { runBackup } from '../backup';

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
