// 앱 아이콘의 안 읽은 개수. 앱이 꺼져 있을 때는 푸시를 받은 sw.js 가 같은 일을 한다.
import { useStore } from './store';

let shown = -1;

useStore.subscribe((s) => {
  if (!s.ready && s.signedIn) return; // 아직 개수를 모른다
  const n = Object.values(s.rooms).reduce((sum, r) => sum + (r.muted ? 0 : r.unread), 0);
  if (n === shown) return;
  shown = n;
  const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  void (n ? nav.setAppBadge?.(n) : nav.clearAppBadge?.())?.catch(() => undefined);
});
