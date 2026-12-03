/* Service worker del panel: abre sin conexión y muestra las alertas push. */
'use strict';

// Cambia la versión cuando cambien los archivos del panel para renovar la caché.
var CACHE = 'rancho-v2';
var ARCHIVOS = [
  '/',
  '/styles.css',
  '/app.js',
  '/manifest.webmanifest',
  '/fuentes/Geist.woff2',
  '/fuentes/GeistMono.woff2',
  '/iconos/icono-192.png',
  '/iconos/insignia-96.png'
];

self.addEventListener('install', function (evento) {
  evento.waitUntil(
    caches.open(CACHE).then(function (cache) {
      return cache.addAll(ARCHIVOS);
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', function (evento) {
  evento.waitUntil(
    caches
      .keys()
      .then(function (nombres) {
        return Promise.all(
          nombres
            .filter(function (nombre) { return nombre !== CACHE; })
            .map(function (nombre) { return caches.delete(nombre); })
        );
      })
      .then(function () { return self.clients.claim(); })
  );
});

// Archivos del panel: primero la red (para ver siempre la versión nueva) y,
// sin conexión, la copia guardada. La API no se guarda: sus datos deben ser actuales.
self.addEventListener('fetch', function (evento) {
  var peticion = evento.request;
  var url = new URL(peticion.url);
  if (peticion.method !== 'GET' || url.origin !== self.location.origin || url.pathname.indexOf('/api/') === 0) {
    return;
  }

  evento.respondWith(
    fetch(peticion)
      .then(function (respuesta) {
        if (respuesta.ok) {
          var copia = respuesta.clone();
          caches.open(CACHE).then(function (cache) { cache.put(peticion, copia); });
        }
        return respuesta;
      })
      .catch(function () {
        return caches.match(peticion).then(function (guardada) {
          return guardada || (peticion.mode === 'navigate' ? caches.match('/') : Response.error());
        });
      })
  );
});

self.addEventListener('push', function (evento) {
  var datos = {};
  try {
    datos = evento.data ? evento.data.json() : {};
  } catch (err) {
    datos = { cuerpo: evento.data ? evento.data.text() : '' };
  }

  evento.waitUntil(
    self.registration.showNotification(datos.titulo || 'Telemetría del rancho', {
      body: datos.cuerpo || '',
      // La misma etiqueta reemplaza el aviso anterior: "Temperatura normal" sustituye a "Temperatura alta".
      tag: datos.etiqueta || undefined,
      renotify: Boolean(datos.etiqueta),
      icon: '/iconos/icono-192.png',
      badge: '/iconos/insignia-96.png',
      lang: 'es-MX',
      data: { url: '/' }
    })
  );
});

self.addEventListener('notificationclick', function (evento) {
  evento.notification.close();
  var destino = new URL((evento.notification.data && evento.notification.data.url) || '/', self.location.origin).href;

  evento.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (ventanas) {
      for (var i = 0; i < ventanas.length; i += 1) {
        if (ventanas[i].url.indexOf(self.location.origin) === 0 && 'focus' in ventanas[i]) {
          return ventanas[i].focus();
        }
      }
      return self.clients.openWindow(destino);
    })
  );
});
