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
    historial: document.getElementById('historial'),
    historialVacio: document.getElementById('historial-vacio')
  };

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

  function mostrarError(mensaje) {
    el.alerta.textContent = mensaje;
    el.alerta.hidden = false;
    el.conexion.textContent = 'Sin conexión con el servidor';
  }

  function ocultarError() {
    el.alerta.hidden = true;
    el.alerta.textContent = '';
  }

  function pintarDispositivos(lecturas) {
    var tarjetas = document.createDocumentFragment();
    lecturas.forEach(function (lectura) {
      var tarjeta = el.plantillaDispositivo.content.cloneNode(true);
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
    el.dispositivos.replaceChildren(tarjetas);
    el.espera.hidden = lecturas.length > 0;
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
})();
