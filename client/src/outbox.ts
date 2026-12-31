// 보내는 메시지의 줄. 연결이 끊기거나 앱을 닫아도 잃어버리지 않고, 다시 연결되면 쓴 차례대로 보낸다.
// 같은 메시지를 두 번 보내도 서버는 clientId 를 보고 한 번만 올린다.
import type { Message, Room } from '../../shared/types';
import { keepMedia } from './media';
import { ask } from './socket';
import * as st from './store';
import { useStore, type Unsent } from './store';

const KEY = 'locchat.outbox';

// ───────── 기기에 남겨 두기

/** 앱을 켰을 때 남아 있던 것 (아래의 저장이 덮어쓰기 전에 먼저 읽어 둔다) */
let left = localStorage.getItem(KEY);
let saved: Unsent[] = [];

useStore.subscribe((s) => {
  if (s.unsent === saved || !s.me) return;
  saved = s.unsent;
  try {
    if (saved.length) localStorage.setItem(KEY, JSON.stringify({ userId: s.me.id, list: saved }));
    else localStorage.removeItem(KEY);
  } catch {
    // 사진이 커서 다 담지 못하면 글만이라도 남긴다
    try {
      localStorage.setItem(KEY, JSON.stringify({ userId: s.me.id, list: saved.filter((m) => m.kind === 'text') }));
    } catch {
      /* 저장할 수 없는 기기면 앱을 닫기 전까지만 남는다 */
    }
  }
});

/** 처음 접속했을 때: 지난번에 못 보낸 것을 되살린다 */
export function restoreOutbox() {
  const { me, rooms, unsent } = useStore.getState();
  if (!me || !left) return;
  try {
    const box = JSON.parse(left) as { userId: string; list: Unsent[] };
    const list = box.userId === me.id ? box.list.filter((m) => rooms[m.roomId]) : [];
    tempId = Math.min(tempId, ...list.map((m) => m.id));
    if (list.length) useStore.setState({ unsent: [...list, ...unsent] });
  } catch {
    /* 읽을 수 없으면 버린다 */
  }
  left = null;
}

export function clearOutbox() {
  left = null;
  localStorage.removeItem(KEY);
}

// ───────── 보내기

let tempId = 0;
let working = false;

const newClientId = () => {
  const b = crypto.getRandomValues(new Uint8Array(12));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
};

export function enqueue(roomId: string, m: Pick<Message, 'kind' | 'body' | 'sec' | 'replyTo' | 'mentions'>) {
  const me = useStore.getState().me;
  if (!me) return;
  const item: Unsent = { ...m, id: --tempId, roomId, senderId: me.id, createdAt: st.serverNow(), clientId: newClientId(), state: 'sending' };
  useStore.setState((s) => ({ unsent: [...s.unsent, item] }));
  void flush();
}

const patch = (clientId: string, change: Partial<Unsent>) =>
  useStore.setState((s) => ({ unsent: s.unsent.map((m) => (m.clientId === clientId ? { ...m, ...change } : m)) }));

/** 줄에 선 것을 하나씩 보낸다. 앞의 것이 올라간 다음에 뒤의 것을 보내 차례를 지킨다 */
export async function flush() {
  if (working) return;
  working = true;
  try {
    for (;;) {
      const { unsent, connected, ready } = useStore.getState();
      const m = unsent.find((x) => x.state === 'sending');
      if (!m || !connected || !ready) return; // 다시 연결되면 이어서 보낸다
      const file = m.kind !== 'text';
      try {
        const { message, room } = await ask<{ message: Message; room: Room }>(
          'msg:send',
          { roomId: m.roomId, clientId: m.clientId, replyTo: m.replyTo?.id, ...(file ? { kind: m.kind, data: m.body, sec: m.sec } : { body: m.body, mentions: m.mentions }) },
          file ? 40_000 : 8000,
        );
        if (file) keepMedia(message.body, m.body);
        if (useStore.getState().rooms[m.roomId]) st.upsertRoom(room);
        st.addMessage(message);
        st.dropUnsent(m.clientId);
      } catch (e) {
        if (!useStore.getState().connected) return;
        patch(m.clientId, { state: 'failed', why: (e as Error).message });
      }
    }
  } finally {
    working = false;
  }
}

export function retry(clientId: string) {
  patch(clientId, { state: 'sending', why: undefined });
  void flush();
}

/** 다시 연결됐다: 답을 받지 못해 멈춘 것까지 다시 보낸다 */
export function resumeOutbox() {
  useStore.setState((s) => (s.unsent.length ? { unsent: s.unsent.map((m) => ({ ...m, state: 'sending' as const, why: undefined })) } : s));
  void flush();
}
