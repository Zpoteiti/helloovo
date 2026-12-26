self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: "helloovo", body: event.data ? event.data.text() : "" };
  }
  const title = typeof payload.title === "string" ? payload.title : "helloovo";
  const body = typeof payload.body === "string" ? payload.body : "";
  const targetUrl = typeof payload.url === "string" ? payload.url : "/";
  const kind = payload.kind || "message";
  const tag = typeof payload.tag === "string" ? payload.tag : undefined;

  event.waitUntil(
    (async () => {
      if (kind === "message" && payload.conversationId) {
        const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        const focusedSame = list.some((client) => {
          try {
            return (
              client.focused &&
              new URL(client.url).pathname.includes(`/c/${payload.conversationId}`)
            );
          } catch {
            return false;
          }
        });
        if (focusedSame) return;
      }
      await self.registration.showNotification(title, {
        body,
        icon: "/ovo-logo.png",
        badge: "/favicon.png",
        tag,
        requireInteraction: Boolean(payload.requireInteraction || kind === "approval"),
        data: { url: targetUrl },
        actions: kind === "approval" ? [{ action: "open", title: "Review" }] : [],
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    (async () => {
      const clientsList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const absUrl = new URL(targetUrl, self.location.origin).href;
      for (const client of clientsList) {
        try {
          if (new URL(client.url).origin === self.location.origin && "focus" in client) {
            await client.focus();
            if ("navigate" in client) {
              await client.navigate(absUrl);
            }
            return;
          }
        } catch {
          // ignore
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(absUrl);
      }
    })(),
  );
});
