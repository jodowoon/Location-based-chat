// 서비스 전체에 걸리는 알림 띠와 점검. 프로세스마다 기억해 두고, 바뀌면 서로 알린다.
import * as db from '../db';
import type { ServiceNotice } from '../../shared/types';
import { io } from './io';

let current: ServiceNotice | null = null;

export const service = () => current;
export const inMaintenance = () => !!current?.maintenance;

/** 이 프로세스에 붙은 사람들에게 알리고, 점검이면 운영자가 아닌 사람을 내보낸다 */
export function setService(next: ServiceNotice | null) {
  current = next;
  io.local.emit('service', next);
  if (!next?.maintenance) return;
  for (const s of io.of('/').sockets.values()) if (!s.data.admin) setTimeout(() => s.disconnect(true), 200);
}

export async function loadService() {
  try {
    current = await db.serviceNotice();
  } catch (e) {
    console.error('[service]', e instanceof Error ? e.message.slice(0, 200) : e);
  }
}

io.on('service', (next: ServiceNotice | null) => setService(next));
await loadService();
