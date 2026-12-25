// 시작점. 주 프로세스는 접속을 받지 않고 작업 프로세스들을 띄우고 지켜본다.
import cluster from 'node:cluster';

if (cluster.isPrimary) await import('./primary');
else await import('./worker');
