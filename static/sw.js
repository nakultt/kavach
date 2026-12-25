// Shows a scam alert on the family contact's phone, even when the page is closed.
self.addEventListener('push', event => {
  const m = event.data ? event.data.json() : {};
  event.waitUntil(self.registration.showNotification(m.title || 'Kavach', {
    body: m.text || '', tag: 'kavach', renotify: true, requireInteraction: true, vibrate: [300, 100, 300, 100, 300], data: { url: m.url || '/' },
  }));
});
self.addEventListener('notificationclick', event => {
  const { url } = event.notification.data;
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(open => {
    const page = open.find(c => new URL(c.url).pathname === url);
    return page ? page.focus() : self.clients.openWindow(url);
  }));
});
