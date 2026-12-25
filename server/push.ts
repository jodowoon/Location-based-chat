// 푸시 알림(웹 푸시). 앱이 꺼져 있거나 화면에 없을 때 새 대화를 알린다.
import fs from 'node:fs';
import path from 'node:path';
import * as webpush from 'web-push';
import { DATA_DIR, VAPID_SUBJECT } from './config';
import * as db from './db';

const keyFile = path.join(DATA_DIR, 'vapid.json');
let keys: { publicKey: string; privateKey: string };
try {
  keys = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
} catch {
  // 이 열쇠가 바뀌면 기존 구독이 모두 무효가 되므로 한 번 만들어 계속 쓴다
  keys = webpush.generateVAPIDKeys();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(keyFile, JSON.stringify(keys), { mode: 0o600 });
}
webpush.setVapidDetails(VAPID_SUBJECT, keys.publicKey, keys.privateKey);

export const publicKey = keys.publicKey;

export interface PushPayload {
  title: string;
  body: string;
  /** 같은 tag 의 알림은 새것이 옛것을 덮는다 (대화방마다 알림 하나) */
  tag: string;
  /** 알림을 누르면 열 주소 */
  url: string;
  icon?: string;
  /** 걸려 온 전화: 사용자가 누르거나 닫을 때까지 알림을 띄워 둔다 */
  call?: boolean;
}

export interface PushOptions {
  /** 기기가 꺼져 있는 동안 쌓인 같은 topic 의 알림은 마지막 하나만 전달된다 */
  topic?: string;
  /** 이 시간(초) 안에 전달되지 않으면 버린다. 기본 한 시간 */
  ttl?: number;
}

/** 푸시 서비스가 받는 topic 꼴(영문·숫자·-_ 32자 이내)로 */
export const topicOf = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);

export async function pushToUser(userId: string, payload: PushPayload, opts: PushOptions = {}): Promise<void> {
  const subs = db.listPushSubs(userId);
  if (!subs.length) return;
  const body = JSON.stringify(payload);
  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, {
          TTL: opts.ttl ?? 60 * 60,
          urgency: 'high',
          ...(opts.topic ? { topic: opts.topic } : {}),
        });
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode;
        // 사용자가 알림을 껐거나 앱을 지웠다 → 구독을 지운다
        if (status === 404 || status === 410) db.deletePushSub(s.endpoint);
        else console.error('[push]', status ?? e);
      }
    }),
  );
}
