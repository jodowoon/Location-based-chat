// 화면에서 난 오류를 서버에 알린다. 누구인지, 무슨 대화를 했는지는 보내지 않는다.
import { useStore } from './store';

const sent = new Set<string>();
/** 한 번 켜서 보내는 최대 가짓수 */
const MAX = 10;

function where(): string {
  const s = useStore.getState();
  if (!s.signedIn) return '가입·로그인';
  if (s.call) return '통화';
  if (s.adminOpen) return '운영자';
  if (s.openRoomId) return '대화방';
  return { map: '지도', chats: '채팅', friends: '친구', me: '내 정보' }[s.tab];
}

export function reportError(e: unknown) {
  const err = e instanceof Error ? e : new Error(String(e));
  const message = `${err.name}: ${err.message}`.slice(0, 300);
  if (sent.has(message) || sent.size >= MAX) return;
  sent.add(message);
  void fetch('/api/client-error', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, stack: (err.stack ?? '').slice(0, 3000), screen: where() }),
    keepalive: true,
  }).catch(() => undefined);
}

window.addEventListener('error', (e) => {
  // 확장 프로그램이나 다른 곳의 스크립트에서 난 오류는 내용이 비어 있다
  if (e.error) reportError(e.error);
});
window.addEventListener('unhandledrejection', (e) => reportError(e.reason));
