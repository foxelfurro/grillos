(function () {
  'use strict';

  var INTERVALO_MS = 10000;
  var LOCALE = 'es-MX';

  var el = {
    conexion: document.getElementById('conexion'),
    alerta: document.getElementById('alerta'),
    dispositivos: document.getElementById('dispositivos'),
    plantillaDispositivo: document.getElementById('plantilla-dispositivo'),
    espera: document.getElementById('espera'),
    resumen: document.getElementById('resumen'),
    historial: document.getElementById('historial'),
    historialVacio: document.getElementById('historial-vacio')
  };

  // Escalas de las barras de nivel. Solo son visuales; las alertas usan sus propios umbrales en el servidor.
  var ESCALA = { temperatura: [0, 50], humedad: [0, 100], mq135: [0, 1023] };

  var primeraVez = true;

  var formatoNumero = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 1 });
  var formatoFecha = new Intl.DateTimeFormat(LOCALE, { dateStyle: 'medium', timeStyle: 'medium' });

  function formatearFecha(iso) {
    var fecha = new Date(iso);
    return Number.isNaN(fecha.getTime()) ? String(iso) : formatoFecha.format(fecha);
  }

  function numeroOGuion(valor, unidad) {
    return typeof valor === 'number' && Number.isFinite(valor)
      ? formatoNumero.format(valor) + (unidad || '')
      : '—';
  }

  function consultarJSON(url) {
    return fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } }).then(
      function (respuesta) {
        if (!respuesta.ok) {
          throw new Error('HTTP ' + respuesta.status + ' en ' + url);
        }
        return respuesta.json();
      }
    );
  }

  function nivel(valor, escala) {
    if (typeof valor !== 'number' || !Number.isFinite(valor)) return 0;
    return Math.min(1, Math.max(0, (valor - escala[0]) / (escala[1] - escala[0])));
  }

  function mostrarError(mensaje) {
    el.alerta.textContent = mensaje;
    el.alerta.hidden = false;
    el.conexion.textContent = 'Sin conexión con el servidor';
    el.conexion.dataset.estado = 'error';
  }

  function ocultarError() {
    el.alerta.hidden = true;
    el.alerta.textContent = '';
  }

  function pintarDispositivos(lecturas) {
    var tarjetas = document.createDocumentFragment();
    var sinDatos = 0;
    lecturas.forEach(function (lectura, i) {
      var tarjeta = el.plantillaDispositivo.content.cloneNode(true);
      var articulo = tarjeta.querySelector('.tarjeta');
      articulo.classList.toggle('sin-datos', Boolean(lectura.sin_datos_recientes));
      articulo.style.setProperty('--i', String(i));
      if (lectura.sin_datos_recientes) sinDatos += 1;
      ['temperatura', 'humedad', 'mq135'].forEach(function (campo) {
        var barra = tarjeta.querySelector('.' + campo).parentNode.querySelector('.barra span');
        barra.style.setProperty('--nivel', String(nivel(lectura[campo], ESCALA[campo])));
      });
      tarjeta.querySelector('.dispositivo').textContent = lectura.dispositivo;
      tarjeta.querySelector('.temperatura').textContent = numeroOGuion(lectura.temperatura, ' °C');
      tarjeta.querySelector('.humedad').textContent = numeroOGuion(lectura.humedad, ' %');
      tarjeta.querySelector('.mq135').textContent = numeroOGuion(lectura.mq135);
      tarjeta.querySelector('.sin-datos-recientes').hidden = !lectura.sin_datos_recientes;
      var fecha = tarjeta.querySelector('.fecha');
      fecha.dateTime = lectura.capturado_en;
      fecha.textContent = formatearFecha(lectura.capturado_en);
      tarjetas.appendChild(tarjeta);
    });
    el.dispositivos.classList.toggle('entrando', primeraVez);
    el.dispositivos.replaceChildren(tarjetas);
    el.dispositivos.removeAttribute('aria-busy');
    el.espera.hidden = lecturas.length > 0;
    primeraVez = false;

    if (lecturas.length === 0) {
      el.resumen.textContent = '';
    } else {
      var activos = lecturas.length - sinDatos;
      el.resumen.textContent =
        activos + (activos === 1 ? ' activo' : ' activos') +
        (sinDatos > 0 ? ' · ' + sinDatos + ' sin datos recientes' : '');
    }
  }

  function pintarHistorial(lecturas) {
    // textContent evita inyectar HTML desde los datos del servidor.
    el.historial.textContent = '';

    lecturas.forEach(function (lectura) {
      var fila = document.createElement('tr');
      [
        formatearFecha(lectura.capturado_en),
        lectura.dispositivo,
        numeroOGuion(lectura.temperatura),
        numeroOGuion(lectura.humedad),
        numeroOGuion(lectura.mq135)
      ].forEach(function (texto) {
        var celda = document.createElement('td');
        celda.textContent = texto;
        fila.appendChild(celda);
      });
      el.historial.appendChild(fila);
    });

    el.historialVacio.hidden = lecturas.length > 0;
  }

  function actualizar() {
    return Promise.all([
      consultarJSON('/api/dispositivos/ultimas'),
      consultarJSON('/api/lecturas')
    ])
      .then(function (resultados) {
        var dispositivos = Array.isArray(resultados[0]) ? resultados[0] : [];
        var historial = Array.isArray(resultados[1]) ? resultados[1] : [];

        pintarDispositivos(dispositivos);
        pintarHistorial(historial);
        ocultarError();
        el.conexion.textContent = 'Actualizado ' + new Date().toLocaleTimeString(LOCALE);
        el.conexion.dataset.estado = 'ok';
      })
      .catch(function (err) {
        mostrarError('No se pudo consultar el servidor: ' + err.message + '. Reintentando…');
      });
  }

  // Encadenado con setTimeout: una consulta nueva empieza solo cuando termina la anterior.
  function ciclo() {
    actualizar().then(function () {
      window.setTimeout(ciclo, INTERVALO_MS);
    });
  }

  ciclo();

  // ---------------------------------------------------------------------------
  // PWA y alertas push
  // ---------------------------------------------------------------------------

  var avisos = {
    seccion: document.getElementById('avisos'),
    estado: document.getElementById('avisos-estado'),
    boton: document.getElementById('avisos-boton')
  };
  var accionAvisos = null;

  function mostrarAvisos(texto, boton) {
    avisos.seccion.hidden = false;
    avisos.estado.textContent = texto;
    avisos.boton.disabled = false;
    if (boton) {
      avisos.boton.textContent = boton.texto;
      avisos.boton.classList.toggle('secundario', Boolean(boton.secundario));
      avisos.boton.hidden = false;
      accionAvisos = boton.accion;
    } else {
      avisos.boton.hidden = true;
      accionAvisos = null;
    }
  }

  avisos.boton.addEventListener('click', function () {
    if (!accionAvisos) return;
    avisos.boton.disabled = true;
    accionAvisos();
  });

  // La clave VAPID llega en base64url; pushManager.subscribe() la necesita en bytes.
  function claveEnBytes(base64url) {
    var relleno = '='.repeat((4 - (base64url.length % 4)) % 4);
    var binario = window.atob((base64url + relleno).replace(/-/g, '+').replace(/_/g, '/'));
    var bytes = new Uint8Array(binario.length);
    for (var i = 0; i < binario.length; i += 1) bytes[i] = binario.charCodeAt(i);
    return bytes;
  }

  function bytesEnBase64url(buffer) {
    var binario = String.fromCharCode.apply(null, new Uint8Array(buffer));
    return window.btoa(binario).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function enviarSuscripcion(metodo, cuerpo) {
    return fetch('/api/push/suscripciones', {
      method: metodo,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cuerpo)
    }).then(function (respuesta) {
      if (!respuesta.ok && respuesta.status !== 204) {
        return respuesta.json().catch(function () { return {}; }).then(function (datos) {
          throw new Error(datos.error || 'HTTP ' + respuesta.status);
        });
      }
    });
  }

  function pedirPermiso() {
    // Safari antiguo usa callback en lugar de promesa.
    return new Promise(function (resolver) {
      var resultado = window.Notification.requestPermission(resolver);
      if (resultado && typeof resultado.then === 'function') resultado.then(resolver);
    });
  }

  function configurarAvisos(registro, claveServidor) {
    function pintar(suscripcion) {
      if (window.Notification.permission === 'denied') {
        mostrarAvisos('Las notificaciones están bloqueadas para este sitio. Actívalas en los ajustes del navegador.');
      } else if (suscripcion) {
        mostrarAvisos('Activas: recibirás un aviso si sube la temperatura o la humedad, o si un sensor deja de reportar.', {
          texto: 'Desactivar',
          secundario: true,
          accion: desactivar
        });
      } else {
        mostrarAvisos('Recibe un aviso en este dispositivo cuando un sensor pase el límite o deje de reportar.', {
          texto: 'Activar alertas',
          accion: activar
        });
      }
    }

    function fallo(err) {
      registro.pushManager.getSubscription().then(pintar);
      avisos.estado.textContent = 'No se pudieron cambiar las alertas: ' + err.message;
    }

    function activar() {
      pedirPermiso()
        .then(function (permiso) {
          if (permiso !== 'granted') return null;
          return registro.pushManager
            .subscribe({ userVisibleOnly: true, applicationServerKey: claveEnBytes(claveServidor) })
            .then(function (suscripcion) {
              return enviarSuscripcion('POST', suscripcion.toJSON()).then(function () { return suscripcion; });
            });
        })
        .then(pintar)
        .catch(fallo);
    }

    function desactivar() {
      registro.pushManager
        .getSubscription()
        .then(function (suscripcion) {
          if (!suscripcion) return null;
          var endpoint = suscripcion.endpoint;
          return suscripcion.unsubscribe().then(function () {
            return enviarSuscripcion('DELETE', { endpoint: endpoint });
          });
        })
        .then(function () { pintar(null); })
        .catch(fallo);
    }

    registro.pushManager.getSubscription().then(function (suscripcion) {
      // Si el servidor cambió de claves, la suscripción vieja ya no sirve.
      var claveActual = suscripcion && suscripcion.options && suscripcion.options.applicationServerKey;
      if (claveActual && bytesEnBase64url(claveActual) !== claveServidor.replace(/=+$/, '')) {
        return suscripcion.unsubscribe().then(function () { pintar(null); });
      }
      pintar(suscripcion);
      // Vuelve a registrar la suscripción por si el servidor la había borrado.
      if (suscripcion) enviarSuscripcion('POST', suscripcion.toJSON()).catch(function () {});
    });
  }

  function iniciarPwa() {
    if (!('serviceWorker' in navigator)) return;

    navigator.serviceWorker.register('/sw.js').then(function (registro) {
      var esIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      var instalada = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

      if (!('PushManager' in window) || !('Notification' in window)) {
        if (esIOS && !instalada) {
          mostrarAvisos('Para recibir alertas en iPhone, instala primero la app: toca Compartir y luego "Agregar a inicio". Ábrela desde el ícono.');
        }
        return;
      }

      consultarJSON('/api/push/clave')
        .then(function (datos) { configurarAvisos(registro, datos.clave); })
        .catch(function () { /* El servidor no tiene alertas configuradas: no se muestra la sección. */ });
    }).catch(function (err) {
      console.warn('No se pudo registrar el service worker:', err);
    });
  }

  iniciarPwa();
})();
