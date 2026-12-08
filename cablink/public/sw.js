'use strict';

// CabLink サービスワーカー：プッシュ通知の受信と表示
// 通知は本文なしで届くので、受信時にサーバーから最新の未読内容を取得して表示する。

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  // 0.24.4〜0.25.0 の調査用に端末へ残した記録を消す
  try { await caches.delete('cablink-diag'); } catch (e) { /* 無視 */ }
  await self.clients.claim();
})()));

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let title = 'CabLink';
    let body = '新着メッセージがあります。開いて確認してください。';
    // 通知に中身（送った人・本文）が入っていれば、そのまま表示する（サーバーへの問い合わせは要らない）
    let data = null;
    try { data = event.data ? event.data.json() : null; } catch (e) { data = null; }
    if (data && data.body) {
      title = data.title || title;
      body = data.body;
    } else {
      // 中身のない通知：サーバーに最新の未読を問い合わせる。
      // 裏に回っている端末では通信が止められて、問い合わせが返らないことがある（Android の Chrome など）。
      // 待ち続けると通知が出ないので、4秒で打ち切って汎用の文面で知らせる
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
      try {
        const res = await fetch('api.php?action=notify_summary', {
          credentials: 'same-origin', cache: 'no-store', signal: ctrl ? ctrl.signal : undefined,
        });
        if (res.ok) {
          const d = await res.json();
          title = d.title || title;
          body = d.body || body;
        }
      } catch (e) {
        // 取得できない・時間切れのときは汎用の文面を表示する
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    const options = {
      body,
      tag: 'cablink-message',
      renotify: true,
      data: { url: self.registration.scope },
    };
    // Android では通知のアイコン画像を読み込まない。裏で通信が止められていると、画像の読み込みを待って
    // 通知が出ないことがあるため（小さいアイコンは Chrome・アプリのものが使われる）
    const ua = self.navigator.userAgent;
    if (!/Android/.test(ua)) {
      options.icon = 'assets/icon-192.png';
      options.badge = 'assets/icon-192.png';
    }
    // パソコン（Windows など）では、押すか閉じるまで画面に出したままにする（数秒で消えると見落とすため）。
    // スマホは通知の一覧に残るので指定しない。CabLink の画面を開くと、出たままの通知は自動で閉じる（app.js）
    if (!/Android|iPhone|iPad|iPod/.test(ua)) {
      options.requireInteraction = true;
    }
    await self.registration.showNotification(title, options);
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of list) {
      if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
        return client.focus();
      }
    }
    return self.clients.openWindow(event.notification.data.url);
  })());
});
