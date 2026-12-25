// 푸시 알림(웹 푸시). 앱이 꺼져 있거나 화면에 없을 때 새 대화를 알린다.
import fs from 'node:fs';
import * as webpush from 'web-push';
import { PUSH_HOSTS, VAPID_PRIVATE_KEY, VAPID_PUBLIC_KEY, VAPID_SUBJECT } from './config';
import * as db from './db';
import { keyFile } from './keys';
import type { NotifyPrefs } from '../shared/types';

function loadKeys(): { publicKey: string; privateKey: string } {
  if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) return { publicKey: VAPID_PUBLIC_KEY, privateKey: VAPID_PRIVATE_KEY };
  const file = keyFile('vapid.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // 이 열쇠가 바뀌면 기존 구독이 모두 무효가 되므로 한 번 만들어 계속 쓴다
    const made = webpush.generateVAPIDKeys();
    fs.writeFileSync(file, JSON.stringify(made), { mode: 0o600 });
    return made;
  }
}
const keys = loadKeys();
webpush.setVapidDetails(VAPID_SUBJECT, keys.publicKey, keys.privateKey);

export const publicKey = keys.publicKey;

/**
 * 구독 주소는 기기가 알려 주는 것이라 그대로 믿으면 안 된다. 아무 주소나 받으면 서버가 안쪽 망(다른 서버, 클라우드 관리 주소)에
 * 대신 요청을 보내 주는 도구가 된다. 실제 푸시 서비스의 주소만 받는다.
 */
const PUSH_SERVICES = /^(fcm\.googleapis\.com|android\.googleapis\.com|(.+\.)?push\.apple\.com|(.+\.)?push\.services\.mozilla\.com|(.+\.)?notify\.windows\.com)$/;
export function isPushService(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > 1000) return false;
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.username && !u.password && (PUSH_HOSTS.includes(u.host) || (!u.port && PUSH_SERVICES.test(u.hostname)));
  } catch {
    return false;
  }
}

export interface PushPayload {
  title: string;
  body: string;
  /** 같은 tag 의 알림은 새것이 옛것을 덮는다 (대화방마다 알림 하나) */
  tag: string;
  /** 알림을 누르면 열 주소 */
  url: string;
  icon?: string;
  /** 알림 내용을 숨겨 둔 사람에게 대신 보일 말 */
  plain: string;
  /** 걸려 온 전화: 사용자가 누르거나 닫을 때까지 알림을 띄워 둔다 */
  call?: boolean;
}

export interface PushOptions {
  /** 기기가 꺼져 있는 동안 쌓인 같은 topic 의 알림은 마지막 하나만 전달된다 */
  topic?: string;
  /** 이 시간(초) 안에 전달되지 않으면 버린다. 기본 한 시간 */
  ttl?: number;
  /** 보안 알림처럼 방해 금지 시간에도 보내야 하는 것 */
  always?: boolean;
}

/** 푸시 서비스가 받는 topic 꼴(영문·숫자·-_ 32자 이내)로 */
export const topicOf = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);

const clocks = new Map<string, Intl.DateTimeFormat>();

/** 지금이 그 사람의 방해 금지 시간인가 */
export function isQuiet(n: NotifyPrefs, now = Date.now()): boolean {
  const { on, from, to, tz } = n.quiet;
  if (!on || from === to) return false;
  let clock = clocks.get(tz);
  if (!clock) {
    try {
      clock = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    } catch {
      clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    }
    clocks.set(tz, clock);
  }
  const [h, m] = clock.format(now).split(':').map(Number);
  const t = h * 60 + m;
  return from < to ? t >= from && t < to : t >= from || t < to; // 밤 11시~아침 7시처럼 자정을 넘기면 양쪽
}

/** 그 사람이 알림을 켠 모든 기기로 보낸다. 방해 금지 시간이면 보내지 않고, 내용을 숨겨 두었으면 숨겨서 보낸다 */
export async function pushToUser(userId: string, payload: PushPayload, opts: PushOptions = {}): Promise<void> {
  try {
    const subs = await db.listPushSubs(userId);
    if (!subs.length) return;
    const notify = await db.getNotify(userId);
    if (!opts.always && isQuiet(notify)) return;
    const { plain, ...full } = payload;
    const shown = notify.preview ? full : { ...full, title: '곁', body: plain, icon: undefined };
    const body = JSON.stringify({ ...shown, badge: await db.totalUnread(userId) });
    await Promise.all(
      subs.map(async (s) => {
        if (!isPushService(s.endpoint)) return;
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, {
            TTL: opts.ttl ?? 60 * 60,
            urgency: 'high',
            ...(opts.topic ? { topic: opts.topic } : {}),
          });
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode;
          // 사용자가 알림을 껐거나 앱을 지웠다 → 구독을 지운다
          if (status === 404 || status === 410) await db.deletePushSub(s.endpoint);
          else console.error('[push]', status ?? e);
        }
      }),
    );
  } catch (e) {
    console.error('[push]', e);
  }
}
