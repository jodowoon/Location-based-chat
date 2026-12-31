// 서버와 화면이 함께 쓰는 자료 모양

export interface PublicUser {
  id: string;
  nickname: string;
  bio: string;
  avatar: string | null;
  /** 관심사 (INTERESTS 안에서 고른 것) */
  tags: string[];
  /** 지금 상태를 알리는 짧은 글. 쓴 지 24시간이 지나면 사라진다 */
  status: string;
  /** status 가 사라지는 시각. 상태가 없으면 0 */
  statusUntil: number;
  /** 가입한 지 사흘이 안 됐다 */
  fresh?: boolean;
  /** 최근에 여러 사람에게 신고를 받았다 */
  caution?: boolean;
}

/** 내 위치를 누구에게 보일까. all: 모두에게, friends: 친구에게만, none: 비공개 */
export type Visibility = 'all' | 'friends' | 'none';

/** 알림 설정. 계정에 저장되어 모든 기기에 똑같이 적용된다 */
export interface NotifyPrefs {
  /** 알림에 보낸 사람과 내용을 보인다. 끄면 "새 메시지가 왔어요"만 뜬다 */
  preview: boolean;
  /** 방해 금지 시간. from·to 는 그날 0시부터의 분(0~1439). 자정을 넘겨도 된다 */
  quiet: { on: boolean; from: number; to: number; tz: string };
}

export interface Me extends PublicUser {
  visibility: Visibility;
  notify: NotifyPrefs;
  /** 가입한 휴대폰 번호의 끝 4자리 (번호 전체는 서버에도 없다) */
  phoneTail: string | null;
  /** 지금 판의 약관에 아직 동의하지 않았다 — 동의하기 전에는 앱을 쓸 수 없다 */
  needsConsent: boolean;
  /** 생년월일을 아직 받지 못했다 (약관 동의 화면에서 함께 받는다) */
  needsBirthDate: boolean;
  /** 2단계 비밀번호를 정해 두었는가 */
  hasPin: boolean;
  /** 누군가 2단계 비밀번호를 초기화해 달라고 했다면 풀리는 시각 */
  pinResetAt: number | null;
  /** 인증 앱을 이어 두었다 */
  hasTotp: boolean;
  /** 청소년 보호 대상(성인이 되기 전)인가. 본인에게만 알려 준다 */
  minor: boolean;
  /** 보호자의 요청으로 제한이 걸려 있다 */
  guarded: boolean;
  /** 등록한 패스키의 수 */
  passkeys: number;
  isAdmin: boolean;
}

/** 등록해 둔 패스키 하나 */
export interface PasskeyInfo {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number;
}

/** 내 위치가 보인 기록 하루치의 한 사람 */
export interface LocView {
  day: number;
  at: number;
  /** 탈퇴한 사람이면 null */
  viewer: Pick<PublicUser, 'id' | 'nickname' | 'avatar'> | null;
}

/** 내가 위치를 내보낸 시간 */
export interface LocSpan {
  startedAt: number;
  endedAt: number | null;
}

/** 비밀 메시지를 받을 수 있는 기기의 공개 열쇠 */
export interface E2eKey {
  userId: string;
  sessionId: string;
  pub: string;
}

/** 비밀 메시지 봉투. 서버는 이 안의 글을 읽을 수 없다 */
export interface SecretEnvelope {
  v: 1;
  /** 보낸 기기와 그 공개 열쇠 */
  sid: string;
  spk: string;
  /** 이 메시지에만 쓴 열쇠 */
  epk: string;
  iv: string;
  ct: string;
  /** 받는 기기마다: 내용 열쇠를 그 기기만 풀 수 있게 감싼 것 */
  to: Record<string, string>;
}

/** 새 계정 표시가 붙는 기간 */
export const FRESH_MS = 3 * 86_400_000;

/**
 * text: 글, image: 사진(body 는 주소), voice: 음성 메시지(body 는 주소, sec 는 길이),
 * call: 통화 기록(body 는 CallLog 를 JSON 으로 적은 것), system: 들어옴·나감 안내, deleted: 보낸 사람이 지운 메시지,
 * poll: 단체방 투표(body 는 PollBody 를 JSON 으로 적은 것),
 * secret: 비밀 메시지(body 는 SecretEnvelope 를 JSON 으로 적은 것. 받는 기기에서만 풀린다)
 */
export type MessageKind = 'text' | 'image' | 'voice' | 'call' | 'system' | 'deleted' | 'poll' | 'secret';

/** 투표의 질문과 고를 것들 */
export interface PollBody {
  q: string;
  options: string[];
}

/** 투표가 지금 어떻게 되어 있는지. 누가 무엇을 골랐는지는 알려 주지 않는다 */
export interface PollState {
  /** 여러 개를 고를 수 있다 */
  multi: boolean;
  closed: boolean;
  /** 고를 것마다 받은 표 */
  counts: number[];
  /** 투표한 사람 수 */
  voters: number;
  /** 내가 고른 것 */
  mine: number[];
}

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
  /** 음성 메시지의 길이(초) */
  sec?: number;
  /** 보낸 기기가 붙인 번호. 다시 보내도 두 번 올라가지 않게 한다 */
  clientId?: string;
  replyTo?: ReplyRef;
  /** 공감: 이모티콘 → 누른 사람들 */
  reactions?: Record<string, string[]>;
  /** 다른 대화에서 전달해 온 메시지 */
  fwd?: boolean;
  /** 단체방에서 @ 로 부른 사람들 */
  mentions?: string[];
  poll?: PollState;
}

/** 단체방 맨 위에 걸어 둔 공지 */
export interface RoomNotice {
  id: number;
  senderId: string;
  body: string;
}

/** 답장이 가리키는 원래 메시지 */
export interface ReplyRef {
  id: number;
  senderId: string;
  kind: MessageKind;
  body: string;
}

export interface Room {
  id: string;
  /** direct: 두 사람의 대화방, group: 동네 단체 대화방 */
  kind: 'direct' | 'group';
  /** 두 사람 대화방의 상대. 단체방이면 null */
  peer: PublicUser | null;
  /** 단체방 이름. 두 사람 대화방이면 '' */
  title: string;
  /** 단체방에 들어와 있는 사람 수 */
  memberCount: number;
  /** 단체방을 만든(또는 넘겨받은) 사람 */
  ownerId: string | null;
  /** 방장이 걸어 둔 공지. 그 글이 지워지거나 24시간이 지나면 함께 사라진다 */
  notice: RoomNotice | null;
  /** 이 대화방의 알림을 껐는가 (나에게만 적용) */
  muted: boolean;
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

/** 새 메시지가 왔을 때 대화방에서 바뀌는 것 (단체방은 사람마다 따로 계산하지 않고 이것만 보낸다) */
export interface RoomPatch {
  id: string;
  lastMessage: Message;
  lastActivityAt: number;
  expiresAt: number;
}

export interface GroupMember extends PublicUser {
  owner: boolean;
}

/** 주변에서 찾은 단체방 */
export interface NearbyGroup {
  id: string;
  title: string;
  memberCount: number;
  /** 나와의 거리(m). 방의 위치는 약 1km 단위로 뭉뚱그려져 있다 */
  distance: number;
  joined: boolean;
  lastActivityAt: number;
}

export interface NearbyPerson {
  user: PublicUser;
  /** 나와의 거리(m) */
  distance: number;
  online: boolean;
  friend: boolean;
}

/** 로그인해 둔 기기 */
export interface Device {
  id: string;
  name: string;
  current: boolean;
  createdAt: number;
  lastSeenAt: number;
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
  /** 통화를 늘 중계 서버로 이어 서로의 인터넷 주소를 감춘다 */
  relayOnly: boolean;
  /** 푸시 알림 구독에 쓰는 서버 공개 열쇠 */
  pushKey: string;
  /** 서비스 알림 띠 */
  service?: ServiceNotice | null;
  mapTiles: MapTiles;
  /** 번역을 쓸 수 있다 (서버에 번역 서비스가 이어져 있다) */
  translate: boolean;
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
  /** 이의를 제기할 때 내는 표 (로그인하지 못한 채로도 낼 수 있게) */
  appealTicket?: string;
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
  /** 이 관심사를 하나라도 가진 사람만 본다. 비어 있으면 모두 */
  tags?: string[];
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
/** 음성 메시지의 최대 크기(바이트)와 길이(초) */
export const VOICE_MAX_BYTES = 480_000;
export const VOICE_MAX_SEC = 60;
export const STATUS_MAX = 20;
export const GROUP_TITLE_MAX = 20;
export const GROUP_MAX_MEMBERS = 50;
/** 단체방을 찾고 들어갈 수 있는 거리(m) */
export const GROUP_RADIUS_M = 3000;
/** 주변 목록에서 볼 수 있는 가장 먼 거리(m) */
export const NEARBY_RADIUS_M = 5000;
/** 한 번에 불러오는 지난 대화 수 */
export const HISTORY_PAGE = 60;

/** 투표: 질문과 고를 것의 길이, 고를 것의 수 */
export const POLL_Q_MAX = 60;
export const POLL_OPTION_MAX = 30;
export const POLL_MAX_OPTIONS = 6;
/** 한 메시지에서 부를 수 있는 사람 수 */
export const MENTION_MAX = 10;
/** 한 번에 전달할 수 있는 대화방 수 */
export const FORWARD_MAX = 5;
/** 공지로 보여 주는 글의 길이 */
export const NOTICE_MAX = 120;
/** 번역해 받을 수 있는 말 */
export const TRANSLATE_LANGS = {
  ko: '한국어', en: 'English', ja: '日本語', zh: '中文', vi: 'Tiếng Việt', th: 'ไทย', id: 'Bahasa Indonesia',
  ru: 'Русский', es: 'Español', fr: 'Français', de: 'Deutsch', mn: 'Монгол', uz: 'Oʻzbekcha', ne: 'नेपाली',
} as const;
export type TranslateLang = keyof typeof TRANSLATE_LANGS;

export function parsePoll(body: string): PollBody | null {
  try {
    const p = JSON.parse(body);
    return typeof p?.q === 'string' && Array.isArray(p.options) && p.options.every((o: unknown) => typeof o === 'string') ? p : null;
  } catch {
    return null;
  }
}

export const REACTIONS = ['❤️', '👍', '😂', '😮', '😢', '🙏'] as const;

/** 2단계 비밀번호는 숫자 여섯 자리 */
export const PIN_LENGTH = 6;

export const TAGS_MAX = 5;
export const INTERESTS = [
  '커피', '맛집', '산책', '러닝', '등산', '자전거', '운동', '헬스',
  '독서', '영화', '음악', '게임', '여행', '사진', '요리', '술 한잔',
  '반려견', '반려묘', '공부', '개발', '외국어', '육아', '봉사', '동네 친구',
] as const;

/** 약관 판. 약관 내용을 바꾸면 이 값을 올린다 — 모든 사람이 다음 접속 때 다시 동의하게 된다 */
export const LEGAL_VERSION = '2026-12-31.1';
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
  illegal: '불법 촬영물·성착취물',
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
  openErrors: number;
  workers: { node: string; slot: number; sockets: number; lagMs: number; rssMb: number; upSec: number }[];
  messagesPerMin: number;
}

/** 운영자가 한 일. 운영자끼리 서로 볼 수 있다 */
export interface AdminLog {
  id: number;
  admin: string;
  action: string;
  target: string;
  at: number;
}

export type AdminAction = 'none' | 'warn' | 'suspend1' | 'suspend7' | 'suspend30' | 'ban';

/** 조치는 가벼운 것부터 차례로 올라간다. 최근 1년 동안 받은 조치의 수만큼 다음 칸으로 간다 */
export const SANCTION_STEPS = ['warn', 'suspend1', 'suspend7', 'suspend30', 'ban'] as const;
export type SanctionAction = (typeof SANCTION_STEPS)[number];
export const SANCTION_NAMES: Record<AdminAction, string> = { none: '문제없음', warn: '경고', suspend1: '1일 정지', suspend7: '7일 정지', suspend30: '30일 정지', ban: '영구 정지' };
export const SANCTION_DAYS: Record<SanctionAction, number> = { warn: 0, suspend1: 1, suspend7: 7, suspend30: 30, ban: -1 };
export const nextSanction = (past: number): SanctionAction => SANCTION_STEPS[Math.min(Math.max(0, past), SANCTION_STEPS.length - 1)];

export interface Sanction {
  id: number;
  action: SanctionAction;
  reason: string;
  createdAt: number;
  until: number;
  revoked: boolean;
}

export const APPEAL_MAX = 500;
export interface Appeal {
  id: number;
  status: 'open' | 'accepted' | 'rejected';
  text: string;
  answer: string | null;
  createdAt: number;
  resolvedAt: number | null;
}
/** 운영자가 보는 이의 제기 */
export interface AdminAppeal extends Appeal {
  userId: string;
  nickname: string;
  sanction: Sanction | null;
  /** 그 사람이 받은 조치들 */
  history: Sanction[];
}

/** 모든 사람에게 보이는 알림 띠. maintenance: 점검 중 (운영자만 들어올 수 있다) */
export interface ServiceNotice {
  text: string;
  maintenance: boolean;
  at: number;
}
export const SERVICE_NOTICE_MAX = 120;

/** 달마다 센 운영 숫자 */
export interface TransparencyMonth {
  month: string;
  reports: number;
  byReason: Partial<Record<ReportReason, number>>;
  actions: Partial<Record<AdminAction, number>>;
  appeals: number;
  appealsAccepted: number;
  blockedUploads: number;
  agencyRequests: number;
  agencyProvided: number;
}

/** 청소년 보호법의 기준: 만 19세가 되는 해의 1월 1일(한국 시각)부터 성인으로 본다 */
export function adultFrom(birthDate: string): number | null {
  const m = /^(\d{4})-\d{2}-\d{2}$/.exec(birthDate);
  return m ? Date.UTC(Number(m[1]) + 19, 0, 1) - 9 * 3600_000 : null;
}

/** 사용자 화면에서 난 오류. 같은 오류는 한 줄로 모인다 */
export interface AdminError {
  id: number;
  message: string;
  stack: string;
  screen: string;
  agent: string;
  count: number;
  firstAt: number;
  lastAt: number;
}
