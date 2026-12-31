import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import type { MapTiles } from '../shared/types';

// 서버가 만드는 모든 파일(대화 DB, 열쇠, 사진, 백업)은 이 컴퓨터의 다른 계정이 읽지 못하게 한다
process.umask(0o077);

const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

export const PORT = num(process.env.PORT, 3000);
/** 0 이면 HTTPS 를 열지 않는다 */
export const HTTPS_PORT = num(process.env.HTTPS_PORT, 3443);
/** 어느 폴더에서 실행하든 같은 곳을 보도록 프로젝트 폴더를 기준으로 삼는다 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
/** 열쇠(secret.key, 푸시 열쇠, 인증서)를 두는 곳. 자료와 다른 디스크나 볼륨에 두면, 자료만 새어 나갔을 때 내용을 풀 수 없다 */
export const KEY_DIR = process.env.KEY_DIR ? path.resolve(process.env.KEY_DIR) : DATA_DIR;
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
/** 화면 파일이 있는 곳. 검사할 때는 켜져 있는 서버의 화면을 건드리지 않도록 다른 곳을 쓴다 */
export const DIST_DIR = process.env.DIST_DIR ? path.resolve(process.env.DIST_DIR) : path.join(ROOT, 'client/dist');

/** 대화와 대화방이 살아 있는 시간. 규칙: 24시간 */
export const TTL_MS = num(process.env.TTL_MS, 24 * 60 * 60 * 1000);
export const PURGE_INTERVAL_MS = num(process.env.PURGE_INTERVAL_MS, 60 * 1000);

/** 주인 없는 대화 파일을 찾아보는 간격 */
export const FILE_SWEEP_MS = num(process.env.FILE_SWEEP_MS, 60 * 60 * 1000);

/** 접속이 끊긴 뒤에도 지도에 남겨 두는 시간 */
export const OFFLINE_LINGER_MS = num(process.env.OFFLINE_LINGER_MS, 10 * 60 * 1000);
export const MAP_TICK_MS = 1000;
export const MAP_MAX_USERS = 200;
export const CALL_RING_MS = 35 * 1000;

export const IS_PROD = process.env.NODE_ENV === 'production';

/** 통화 중에 연결이 끊긴 사람이 다시 붙기를 기다리는 시간 */
export const CALL_GRACE_MS = num(process.env.CALL_GRACE_MS, 25_000);

/** 로그인한 채로 이만큼 쓰지 않은 기기는 다시 인증해야 한다 */
export const SESSION_KEEP_MS = num(process.env.SESSION_KEEP_DAYS, 90) * 86_400_000;

/** 계속 쓰고 있어도 이만큼 지난 로그인은 다시 인증해야 한다 */
export const SESSION_MAX_MS = 365 * 86_400_000;

// ───────── 접속을 받는 주소

/** 이 서비스의 주소(쉼표로 구분, 예: gyeot.example.com). 주면 이 이름으로 온 요청만 받는다. 비어 있으면 집 안 주소와 localhost 만(운영에서는 모두) */
export const PUBLIC_HOSTS = (process.env.PUBLIC_HOSTS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

/** 휴대폰 인증번호 */
export const OTP_TTL_MS = 3 * 60 * 1000;
export const OTP_RESEND_MS = 30 * 1000;
export const OTP_MAX_TRIES = 5;
/** 한 번호가 한 곳에서 하루에 받을 수 있는 인증번호 수 (번호 전체로는 이것의 세 배) */
export const OTP_PER_DAY = 10;
/** 2단계 비밀번호: 잇달아 틀릴 수 있는 횟수와, 넘었을 때 기다리는 시간 */
export const PIN_MAX_TRIES = 5;
export const PIN_LOCK_MS = 60 * 60 * 1000;
/** 2단계 비밀번호를 잊어 초기화를 부탁한 뒤 풀리기까지. 그동안 본인의 다른 기기에 알린다 */
export const PIN_RESET_MS = num(process.env.PIN_RESET_MS, 7 * 86_400_000);
/** 운영자는 2단계 비밀번호를 확인한 뒤 이만큼만 운영자 화면을 쓸 수 있다 */
export const ADMIN_PIN_MS = 12 * 60 * 60 * 1000;
/** 인증 뒤 닉네임을 정하기까지 주는 시간 */
export const SIGNUP_TICKET_MS = 10 * 60 * 1000;

/** 푸시 서비스(구글·애플)가 문제가 생겼을 때 연락할 운영자 주소. 출시 전에 실제 주소로 바꾼다 */
export const VAPID_SUBJECT = process.env.VAPID_SUBJECT ?? 'mailto:admin@example.com';

/** 푸시를 보내도 되는 곳을 더할 때 (주소:포트, 쉼표로 구분). 구글·애플·모질라·마이크로소프트는 늘 허락한다 */
export const PUSH_HOSTS = (process.env.PUSH_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** 비정상 입력 검사(npm test -- fuzz)에서만: 횟수 제한에 가려 안쪽 코드까지 닿지 못하는 일이 없게 끈다. 시험 환경이 아니면 듣지 않는다 */
export const NO_LIMITS = process.env.NODE_ENV === 'test' && process.env.NO_LIMITS === '1';

// ───────── 여러 프로세스

/** 작업 프로세스 수. 운영에서는 코어 수만큼(최대 16), 개발에서는 둘 — 프로세스가 나뉘어야만 드러나는 문제를 개발 때 보기 위해 */
export const WORKERS = Math.max(1, Math.floor(num(process.env.WORKERS, IS_PROD ? Math.min(os.availableParallelism(), 16) : 2)));
/** 이 작업 프로세스의 번호 (주 프로세스는 -1) */
export const WORKER_SLOT = num(process.env.WORKER_SLOT, -1);
/** 앞단(Caddy, nginx 등)을 몇 겹 거쳐 들어오는가. 접속한 사람의 실제 주소를 알아내는 데 쓴다 */
export const TRUST_PROXY = num(process.env.TRUST_PROXY, 0);
/** 한 계정이 동시에 열 수 있는 연결 수 */
export const MAX_SOCKETS_PER_USER = 5;

// ───────── 여러 서버 (한 대로 쓸 때는 비워 둔다)

/** 이 서버의 이름. 서버마다 달라야 한다 */
export const NODE_NAME = process.env.NODE_NAME || 'main';
/** 다른 서버의 상태 보고가 이만큼 끊기면 멈춘 것으로 본다 */
export const NODE_SILENT_MS = num(process.env.NODE_SILENT_MS, 45_000);
/** PostgreSQL 주소. 비어 있으면 DATA_DIR 의 SQLite 파일을 쓴다 */
export const DATABASE_URL = process.env.DATABASE_URL ?? '';
/** 작업 프로세스 하나가 PostgreSQL 에 여는 연결 수 */
export const PG_POOL = num(process.env.PG_POOL, 6);
/** Redis 주소. 서버끼리 실시간 소식을 주고받는다. 비어 있으면 이 서버 안에서만 주고받는다 */
export const REDIS_URL = process.env.REDIS_URL ?? '';
/** 서버 비밀 열쇠. 비어 있으면 DATA_DIR/secret.key 를 만들어 쓴다. 서버가 여러 대면 모두 같은 값을 줘야 한다 */
export const SECRET_KEY = process.env.SECRET_KEY ?? '';
/** 푸시 열쇠. 비어 있으면 DATA_DIR/vapid.json 을 만들어 쓴다 */
export const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY ?? '';
export const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY ?? '';

/** S3 와 같은 방식으로 쓰는 저장소(AWS S3, Cloudflare R2, 네이버 클라우드 Object Storage 등) */
export interface S3Config {
  endpoint: string;
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
}
function s3Config(prefix: string): S3Config | null {
  const v = (name: string) => process.env[`${prefix}_${name}`] ?? '';
  if (!v('ENDPOINT') || !v('BUCKET')) return null;
  return { endpoint: v('ENDPOINT').replace(/\/$/, ''), bucket: v('BUCKET'), region: v('REGION') || 'auto', accessKey: v('ACCESS_KEY'), secretKey: v('SECRET_KEY') };
}
/** 사진·음성을 둘 곳. 비어 있으면 DATA_DIR/uploads. 서버가 여러 대면 모두가 함께 보는 곳이어야 한다 */
export const UPLOAD_S3 = s3Config('UPLOAD_S3');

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

/**
 * 통화는 원래 두 기기가 직접 이어져 서로의 인터넷 주소(IP)가 드러난다. 중계 서버가 있으면 늘 그것을 거치게 해 감춘다.
 * CALL_DIRECT=1 이면 직접 잇는 것을 허락한다(중계 비용은 줄지만 상대에게 주소가 보인다).
 */
export const CALL_RELAY_ONLY = TURN_URLS.length > 0 && !!(TURN_SECRET || TURN_USERNAME) && process.env.CALL_DIRECT !== '1';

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
/** 운영자가 무엇을 열어 보고 처리했는지 적은 기록을 보관하는 기간 */
export const ADMIN_LOG_KEEP_MS = 365 * 86_400_000;
/** 위치정보 수집·이용·제공 사실 확인자료 보관 기간 (위치정보법: 6개월 이상) */
export const LOCATION_LOG_KEEP_MS = num(process.env.LOCATION_LOG_KEEP_DAYS, 186) * 86_400_000;

export const BACKUP_DIR = process.env.BACKUP_DIR ? path.resolve(process.env.BACKUP_DIR) : path.join(DATA_DIR, 'backups');
/** 날마다 백업할 시각(0~23시, 서버 시각). -1 이면 자동 백업을 하지 않는다 */
export const BACKUP_HOUR = num(process.env.BACKUP_HOUR, 4);
export const BACKUP_KEEP = num(process.env.BACKUP_KEEP, 7);

/** 백업을 서버 밖에도 보관할 곳. 비어 있으면 이 서버에만 둔다 */
export const BACKUP_S3 = s3Config('BACKUP_S3');
/** 밖으로 내보내는 백업을 잠그는 암호. 이것이 없으면 내보내지 않는다. 잃어버리면 백업을 열 수 없다 */
export const BACKUP_PASSPHRASE = process.env.BACKUP_PASSPHRASE ?? '';
export const BACKUP_REMOTE_KEEP = num(process.env.BACKUP_REMOTE_KEEP, 30);

/** /metrics 를 읽을 때 필요한 암호. 비어 있으면 /metrics 를 닫아 둔다 */
export const METRICS_TOKEN = process.env.METRICS_TOKEN ?? '';
/** 장애를 알릴 곳(슬랙 등 {"text": "..."} 를 받는 웹훅 주소). 비어 있으면 서버 기록에만 남긴다 */
export const ALERT_WEBHOOK_URL = process.env.ALERT_WEBHOOK_URL ?? '';

/** 플레이스토어용 앱(TWA)과 이 사이트를 잇는 값. deploy/android 참고 */
export const TWA_PACKAGE = process.env.TWA_PACKAGE ?? '';
export const TWA_SHA256 = (process.env.TWA_SHA256 ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** 메시지 번역: deepl | libre | (비우면 끔). translate.ts 참고 */
export const TRANSLATE_PROVIDER = process.env.NODE_ENV !== 'test' && process.env.TRANSLATE_PROVIDER === 'test' ? '' : (process.env.TRANSLATE_PROVIDER ?? '');
export const TRANSLATE_KEY = process.env.TRANSLATE_KEY ?? '';
export const TRANSLATE_URL = process.env.TRANSLATE_URL ?? '';

/** 내 위치가 누구에게 보였는지 모아 둔 것을 DB 에 적는 사이 */
export const LOC_VIEW_FLUSH_MS = num(process.env.LOC_VIEW_FLUSH_MS, 30_000);

/** 올라오는 사진을 바깥 검사 서비스에 보내 본다 (불법 촬영물 표준 필터 등을 붙이는 자리). 비워 두면 서버의 차단 목록만 본다 */
export const SCAN_URL = process.env.SCAN_URL ?? '';
export const SCAN_TOKEN = process.env.SCAN_TOKEN ?? '';
/** 검사 서비스가 답하지 않을 때: 'block' 이면 사진을 받지 않고, 아니면 받는다 */
export const SCAN_FAIL = process.env.SCAN_FAIL === 'block' ? 'block' : 'pass';
