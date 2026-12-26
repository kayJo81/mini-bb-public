// 미니 블벅 시장 모니터 — 폰 푸시 받는 서비스 워커 (알림 표시·누르면 모니터 열기만 함, 화면 캐시는 하지 않음)
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data.json(); } catch (x) {}
  e.waitUntil(self.registration.showNotification(d.title || "시장 모니터", { body: d.body || "", tag: d.tag || undefined, icon: "/icon-192.png", data: { url: d.url || "/monitor" } }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const u = (e.notification.data && e.notification.data.url) || "/monitor";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((l) => {
    for (const c of l) if ("focus" in c) return c.focus();
    return self.clients.openWindow(u);
  }));
});
