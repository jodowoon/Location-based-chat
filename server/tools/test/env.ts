// 검사하는 쪽 프로세스도 서버 코드(열쇠, 인증서, 구조 이력)를 불러 쓴다. 쓰고 있는 자료의 열쇠를 건드리지 않게 가장 먼저 임시 폴더로 돌려놓는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'locchat-check-'));
process.env.DATA_DIR = dir;
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
