import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import type { MapTiles } from '../shared/types';

const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

export const PORT = num(process.env.PORT, 3000);
/** 0 이면 HTTPS 를 열지 않는다 */
export const HTTPS_PORT = num(process.env.HTTPS_PORT, 3443);
/** 어느 폴더에서 실행하든 같은 곳을 보도록 프로젝트 폴더를 기준으로 삼는다 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
/** 화면 파일이 있는 곳. 검사할 때는 켜져 있는 서버의 화면을 건드리지 않도록 다른 곳을 쓴다 */
export const DIST_DIR = process.env.DIST_DIR ? path.resolve(process.env.DIST_DIR) : path.join(ROOT, 'client/dist');

/** 대화와 대화방이 살아 있는 시간. 규칙: 24시간 */
export const TTL_MS = num(process.env.TTL_MS, 24 * 60 * 60 * 1000);
export const PURGE_INTERVAL_MS = num(process.env.PURGE_INTERVAL_MS, 60 * 1000);

/** 접속이 끊긴 뒤에도 지도에 남겨 두는 시간 */
export const OFFLINE_LINGER_MS = num(process.env.OFFLINE_LINGER_MS, 10 * 60 * 1000);
export const MAP_TICK_MS = 1000;
export const MAP_MAX_USERS = 200;
export const CALL_RING_MS = 35 * 1000;

export const IS_PROD = process.env.NODE_ENV === 'production';

/** 휴대폰 인증번호 */
export const OTP_TTL_MS = 3 * 60 * 1000;
export const OTP_RESEND_MS = 30 * 1000;
export const OTP_MAX_TRIES = 5;
/** 인증 뒤 닉네임을 정하기까지 주는 시간 */
export const SIGNUP_TICKET_MS = 10 * 60 * 1000;

/** 푸시 서비스(구글·애플)가 문제가 생겼을 때 연락할 운영자 주소. 출시 전에 실제 주소로 바꾼다 */
export const VAPID_SUBJECT = process.env.VAPID_SUBJECT ?? 'mailto:admin@example.com';

// ───────── 여러 프로세스

/** 작업 프로세스 수. 운영에서는 코어 수만큼(최대 16), 개발에서는 둘 — 프로세스가 나뉘어야만 드러나는 문제를 개발 때 보기 위해 */
export const WORKERS = Math.max(1, Math.floor(num(process.env.WORKERS, IS_PROD ? Math.min(os.availableParallelism(), 16) : 2)));
/** 이 작업 프로세스의 번호 (주 프로세스는 -1) */
export const WORKER_SLOT = num(process.env.WORKER_SLOT, -1);
/** 앞단(Caddy, nginx 등)을 몇 겹 거쳐 들어오는가. 접속한 사람의 실제 주소를 알아내는 데 쓴다 */
export const TRUST_PROXY = num(process.env.TRUST_PROXY, 0);
/** 한 계정이 동시에 열 수 있는 연결 수 */
export const MAX_SOCKETS_PER_USER = 5;

// ───────── 통화 중계(TURN)

export const STUN_URLS = (process.env.STUN_URLS ?? 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
/** 예) turn:turn.example.com:3478,turns:turn.example.com:5349 */
export const TURN_URLS = (process.env.TURN_URLS ?? process.env.TURN_URL ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
/** coturn 의 static-auth-secret 과 같은 값. 있으면 접속할 때마다 잠깐만 쓸 수 있는 이름·암호를 만들어 준다 */
export const TURN_SECRET = process.env.TURN_SECRET ?? '';
export const TURN_USERNAME = process.env.TURN_USERNAME ?? '';
export const TURN_CREDENTIAL = process.env.TURN_CREDENTIAL ?? '';

// ───────── 지도

export const MAP_TILES: MapTiles = {
  url: process.env.MAP_TILE_URL ?? 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  attribution:
    process.env.MAP_TILE_ATTRIBUTION ?? '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  maxZoom: num(process.env.MAP_TILE_MAX_ZOOM, 19),
};

// ───────── 운영

/** 운영자 휴대폰 번호(쉼표로 구분). 이 번호로 로그인한 사람에게만 운영자 화면이 보인다 */
export const ADMIN_PHONES = (process.env.ADMIN_PHONES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
/** 처리한 신고와 그 증거를 보관하는 기간 */
export const REPORT_KEEP_MS = num(process.env.REPORT_KEEP_DAYS, 90) * 86_400_000;
/** 위치정보 수집·이용·제공 사실 확인자료 보관 기간 (위치정보법: 6개월 이상) */
export const LOCATION_LOG_KEEP_MS = num(process.env.LOCATION_LOG_KEEP_DAYS, 186) * 86_400_000;

export const BACKUP_DIR = process.env.BACKUP_DIR ? path.resolve(process.env.BACKUP_DIR) : path.join(DATA_DIR, 'backups');
/** 날마다 백업할 시각(0~23시, 서버 시각). -1 이면 자동 백업을 하지 않는다 */
export const BACKUP_HOUR = num(process.env.BACKUP_HOUR, 4);
export const BACKUP_KEEP = num(process.env.BACKUP_KEEP, 7);

/** /metrics 를 읽을 때 필요한 암호. 비어 있으면 /metrics 를 닫아 둔다 */
export const METRICS_TOKEN = process.env.METRICS_TOKEN ?? '';
/** 장애를 알릴 곳(슬랙 등 {"text": "..."} 를 받는 웹훅 주소). 비어 있으면 서버 기록에만 남긴다 */
export const ALERT_WEBHOOK_URL = process.env.ALERT_WEBHOOK_URL ?? '';

/** 플레이스토어용 앱(TWA)과 이 사이트를 잇는 값. deploy/android 참고 */
export const TWA_PACKAGE = process.env.TWA_PACKAGE ?? '';
export const TWA_SHA256 = (process.env.TWA_SHA256 ?? '').split(',').map((s) => s.trim()).filter(Boolean);
