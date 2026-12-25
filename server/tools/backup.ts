// 지금 바로 백업한다: npm run backup
import { runBackup } from '../backup';

runBackup().then(
  (dir) => {
    console.log(`백업했습니다: ${dir}`);
    process.exit(0);
  },
  (e) => {
    console.error('백업하지 못했습니다:', e);
    process.exit(1);
  },
);
