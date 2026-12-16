'use strict';

const PAUSA_DESDE = '2026-12-20';
const PAUSA_HASTA = '2027-01-05';
const ZONA_HORARIA = 'America/Bogota';
const MENSAJE_PAUSA = 'Del 20 de diciembre al 5 de enero no estaremos agendando servicios. Retomamos los agendamientos a partir del 6 de enero.';

let fechaPrueba = null;

function fijarFechaPrueba(fecha) {
  fechaPrueba = fecha || null;
}

function fechaColombia(ahora) {
  if (typeof ahora === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(ahora)) return ahora;
  const base = ahora instanceof Date ? ahora : new Date();
  try {
    return base.toLocaleDateString('en-CA', { timeZone: ZONA_HORARIA });
  } catch (_) {
    return base.toISOString().slice(0, 10);
  }
}

function estado(ahora) {
  const hoy = fechaColombia(ahora !== undefined ? ahora : (fechaPrueba || new Date()));
  const activa = hoy >= PAUSA_DESDE && hoy <= PAUSA_HASTA;
  return {
    activa: activa,
    desde: PAUSA_DESDE,
    hasta: PAUSA_HASTA,
    hoy: hoy,
    mensaje: MENSAJE_PAUSA,
  };
}

function renderBanner(info) {
  const datos = info || estado();
  if (!datos.activa) return '';
  return '<div id="fs-pausa-banner" class="fs-pausa-banner" role="status" aria-live="polite">' +
    '<span class="fs-pausa-orn" aria-hidden="true">✦</span>' +
    '<span class="fs-pausa-texto"><strong>Aviso de agenda:</strong> ' + datos.mensaje + '</span>' +
    '<span class="fs-pausa-orn" aria-hidden="true">✦</span>' +
    '</div>';
}

function inyectarEnHtml(html, info) {
  const datos = info || estado();
  if (!datos.activa || typeof html !== 'string') return html;
  const banner = renderBanner(datos);
  return html.replace(/<body([^>]*)>/i, function (_m, attrs) {
    return '<body' + attrs + ' data-agendamiento-pausado="1">' + banner;
  });
}

module.exports = {
  PAUSA_DESDE,
  PAUSA_HASTA,
  MENSAJE_PAUSA,
  estado,
  renderBanner,
  inyectarEnHtml,
  fijarFechaPrueba,
};
