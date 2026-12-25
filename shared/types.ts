// 서버와 화면이 함께 쓰는 자료 모양

export interface PublicUser {
  id: string;
  nickname: string;
  bio: string;
  avatar: string | null;
}

export interface Me extends PublicUser {
  shareLocation: boolean;
  /** 가입한 휴대폰 번호의 끝 4자리 (번호 전체는 서버에도 없다) */
  phoneTail: string | null;
  /** 지금 판의 약관에 아직 동의하지 않았다 — 동의하기 전에는 앱을 쓸 수 없다 */
  needsConsent: boolean;
  /** 생년월일을 아직 받지 못했다 (약관 동의 화면에서 함께 받는다) */
  needsBirthDate: boolean;
  isAdmin: boolean;
}

/** text: 글, image: 사진(body 는 사진 주소), call: 통화 기록(body 는 CallLog 를 JSON 으로 적은 것) */
export type MessageKind = 'text' | 'image' | 'call';

export interface CallLog {
  kind: CallKind;
  /** missed: 받지 않음(시간 초과·건 쪽이 끊음), rejected: 거절, ended: 통화함 */
  result: 'missed' | 'rejected' | 'ended';
  /** 통화한 시간(초) */
  sec: number;
}

export interface Message {
  id: number;
  roomId: string;
  senderId: string;
  kind: MessageKind;
  body: string;
  createdAt: number;
}

export interface Room {
  id: string;
  peer: PublicUser;
  createdAt: number;
  lastActivityAt: number;
  /** 이 시각이 지나면 대화방이 통째로 지워진다 */
  expiresAt: number;
  lastMessage: Message | null;
  unread: number;
  /** 두 사람이 모두 한 번 이상 말했는가 — 친구 추가가 열리는 조건 */
  canFriend: boolean;
  peerReadAt: number;
}

export interface Friend extends PublicUser {
  since: number;
}

export type CallKind = 'audio' | 'video';

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface InitPayload {
  me: Me;
  rooms: Room[];
  friends: Friend[];
  requestsIn: PublicUser[];
  requestsOut: string[];
  blocked: PublicUser[];
  online: string[];
  serverTime: number;
  ttlMs: number;
  iceServers: IceServer[];
  /** 푸시 알림 구독에 쓰는 서버 공개 열쇠 */
  pushKey: string;
  mapTiles: MapTiles;
  /** 걸려 온 채 아직 울리고 있는 전화 (푸시 알림을 눌러 들어왔을 때 바로 받을 수 있게) */
  ringing: { callId: string; from: PublicUser; kind: CallKind } | null;
}

export interface MapTiles {
  url: string;
  attribution: string;
  maxZoom: number;
}

export interface Suspended {
  until: number;
  reason: string;
}

export interface MapUser {
  id: string;
  lat: number;
  lng: number;
  on: boolean;
  /** 처음 보이거나 프로필이 바뀌었을 때만 실린다 */
  p?: PublicUser;
}

export interface MapDelta {
  reset?: boolean;
  /** 새로 보이는 사람, 프로필이나 접속 상태가 바뀐 사람 */
  up: MapUser[];
  rm: string[];
  /** 자리만 옮긴 사람: [id, 위도, 경도] 가 차례로 이어진 배열. 가장 자주 오가는 내용이라 짧게 보낸다 */
  mv?: (string | number)[];
}

/** [위도, 경도, 사람 수] */
export type Cluster = [number, number, number];

export interface MapView {
  s: number;
  w: number;
  n: number;
  e: number;
  zoom: number;
}

/** 이 확대 단계부터 사람이 한 명씩 보인다 */
export const USERS_MIN_ZOOM = 13;
/** 이 확대 단계부터 이름과 소개가 지도 위에 펼쳐진다 */
export const PROFILE_MIN_ZOOM = 16;

export const NICKNAME_MAX = 12;
export const BIO_MAX = 30;
export const MESSAGE_MAX = 1000;
/** 대화로 보내는 사진 한 장의 최대 크기(바이트) */
export const PHOTO_MAX_BYTES = 480_000;

/** 약관 판. 약관 내용을 바꾸면 이 값을 올린다 — 모든 사람이 다음 접속 때 다시 동의하게 된다 */
export const LEGAL_VERSION = '2026-12-25';
/** 가입할 수 있는 가장 어린 나이(만) */
export const MIN_AGE = 14;
/** 이 날짜가 지나면 사실상 풀리지 않는 정지(영구 정지)를 뜻한다 */
export const FOREVER = 253402300799000;

export const REPORT_REASONS = {
  abuse: '욕설·괴롭힘',
  sexual: '음란·성적인 내용',
  spam: '광고·도배',
  scam: '사기·금전 요구',
  minor: '미성년자 관련',
  fake: '사칭·가짜 프로필',
  etc: '그 밖의 문제',
} as const;
export type ReportReason = keyof typeof REPORT_REASONS;

/** 만 나이. 날짜가 잘못됐으면 null */
export function ageOf(birthDate: string, now = new Date()): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  if (y < 1900) return null;
  // 한국 시각 기준의 오늘
  const k = new Date(now.getTime() + 9 * 3600_000);
  let age = k.getUTCFullYear() - y;
  if (k.getUTCMonth() + 1 < mo || (k.getUTCMonth() + 1 === mo && k.getUTCDate() < d)) age--;
  return age >= 0 ? age : null;
}

// ───────── 운영자 화면

export interface AdminUser extends PublicUser {
  phoneTail: string;
  createdAt: number;
  suspendedUntil: number;
  suspendedReason: string | null;
  reports: number;
  online: boolean;
}

export interface AdminReport {
  id: string;
  reporterId: string;
  reporterName: string;
  targetId: string;
  targetName: string;
  reason: ReportReason;
  detail: string;
  status: 'open' | 'resolved' | 'dismissed';
  action: string | null;
  note: string | null;
  createdAt: number;
  resolvedAt: number | null;
  /** 상세를 열었을 때만 실린다: 신고 시점의 대화 */
  evidence?: { senderId: string; kind: MessageKind; body: string; createdAt: number }[];
  target?: AdminUser | null;
}

export interface AdminPhoto {
  id: number;
  url: string;
  userId: string;
  nickname: string;
  createdAt: number;
}

export interface AdminStats {
  users: number;
  online: number;
  sockets: number;
  suspended: number;
  openReports: number;
  pendingPhotos: number;
  workers: { slot: number; sockets: number; lagMs: number; rssMb: number; upSec: number }[];
  messagesPerMin: number;
}

export type AdminAction = 'none' | 'warn' | 'suspend7' | 'suspend30' | 'ban';
