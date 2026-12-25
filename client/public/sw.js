// 푸시 알림(새 대화·걸려 온 전화·친구 요청)을 받아 띄우고, 누르면 해당 화면으로 연다. 화면 파일은 저장해 두지 않는다(항상 최신·실시간).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    /* 내용이 깨져도 알림은 띄운다 */
  }
  if (Number.isInteger(data.badge) && self.navigator.setAppBadge) {
    event.waitUntil((data.badge ? self.navigator.setAppBadge(data.badge) : self.navigator.clearAppBadge()).catch(() => undefined));
  }
  event.waitUntil(
    self.registration.showNotification(data.title || '곁', {
      body: data.body || '새 대화가 왔어요',
      tag: data.tag,
      renotify: Boolean(data.tag),
      icon: data.icon || '/icon-180.png',
      badge: '/badge-96.png',
      // 걸려 온 전화는 누르거나 닫을 때까지 떠 있고, 길게 울린다
      requireInteraction: Boolean(data.call),
      vibrate: data.call ? [300, 200, 300, 200, 300] : [80],
      data: { url: data.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        // 앱이 이미 열려 있으면 새로 띄우지 않고 그 창에서 대화방을 연다
        client.postMessage({ type: 'open', url });
        if ('focus' in client) return client.focus();
      }
      return self.clients.openWindow(url);
    })(),
  );
});
