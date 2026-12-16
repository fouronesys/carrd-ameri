'use strict';

const express = require('express');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const db = require('./lib/db');
const { crearColaAvisos } = require('./lib/avisos-realizado');
const { crearProcesadorSeguimientos } = require('./lib/seguimientos');
const mailer = require('./lib/mailer');
const notificaciones = require('./lib/notificaciones');
const templates = require('./lib/templates');
const exportar = require('./lib/exportar');
const catalogoUtil = require('./lib/catalogo');
const catalogoCompra = require('./lib/catalogo-compra');
const catalogoPrecios = require('./lib/catalogo-precios');
const { versionarScripts } = require('./lib/version-assets');
const pausaAgendamiento = require('./lib/pausa-agendamiento');
const { crearClienteWompi } = require('./lib/wompi');
const { crearDivisas } = require('./lib/divisas');
const { crearCotizaciones, datosBooking, huellaCotizacion } = require('./lib/cotizaciones');
const { tipoServicio, tipoPanel } = require('./lib/tipo-servicio');
const ingresos = require('./lib/ingresos');
const { esAdelantoIndependiente: esRecargoAdelanto } = require('./lib/adelanto-independiente');

const app = express();
const PORT = parseInt(process.env.PORT || '5000', 10);
const ROOT = __dirname;
const SERVICIOS_ESTATICOS = catalogoCompra.cargarEstaticos(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'));
const ORIGINALES_PRECIOS = catalogoPrecios.originales(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'));
const confirmarPrecios = catalogoPrecios.crearConfirmaciones(process.env.SESSION_SECRET);
async function resolverServicioCompra(raw) {
  if (!raw.catalogo_id) {
    const original = [...ORIGINALES_PRECIOS.values()].find(i => i.nombre === raw.nombre &&
      i.precio_cop === Number(raw.precio_cop) && i.precio_usd === Number(raw.precio_usd || 0));
    if (original) {
      const editado = await db.obtenerCatalogoPorId(original.id);
      if (editado && (editado.precio_cop !== Number(raw.precio_cop) ||
          Number(editado.precio_usd || 0) !== Number(raw.precio_usd || 0))) return null;
    }
  }
  return catalogoCompra.resolverCompra(raw, SERVICIOS_ESTATICOS, db.obtenerCatalogoPorId);
}
// El adelanto independiente es un artículo fijo, no una bandera que permita
// convertir cualquier servicio (incluido uno oculto) en una compra más barata.
function esAdelantoIndependiente(raw) {
  return !String(raw.catalogo_id || '').trim() &&
    String(raw.nombre || '').trim() === 'Adelanto (urgencia)' &&
    Number(raw.precio_cop) === ADELANTO_COP &&
    Number(raw.precio_usd) === Number(ADELANTO_USD);
}
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ASSISTANT_PASSWORD = process.env.ASSISTANT_PASSWORD || '';
const WOMPI_PUBLIC_KEY = (process.env.WOMPI_PUBLIC_KEY || 'pub_test_gjhaZFqRwKaZMBcAEBYOjYNGqzGUyPXx').trim();
const wompi = crearClienteWompi({ publicKey: WOMPI_PUBLIC_KEY, privateKey: process.env.WOMPI_PRIVATE_KEY });
// Secreto de integridad de Wompi (dashboard → Desarrolladores). Necesario para
// firmar el checkout: Wompi rechaza la transacción sin `signature:integrity`.
const WOMPI_INTEGRITY_SECRET = process.env.WOMPI_INTEGRITY_SECRET || '';
// Secreto de eventos de Wompi (dashboard → Desarrolladores → Eventos). Sirve para
// validar la firma de los webhooks. Es opcional: aunque no esté, el webhook
// reverifica cada transacción contra la API de Wompi antes de agendar.
const WOMPI_EVENTS_SECRET = process.env.WOMPI_EVENTS_SECRET || '';

// Firma de integridad Wompi = SHA256(referencia + montoEnCentavos + moneda + secreto).
function firmaIntegridadWompi(referencia, montoCentavos, moneda) {
  if (!WOMPI_INTEGRITY_SECRET) return '';
  const cadena = String(referencia) + String(montoCentavos) + String(moneda) + WOMPI_INTEGRITY_SECRET;
  return crypto.createHash('sha256').update(cadena).digest('hex');
}

// Usuario de Telegram para el contacto público de Fresatanika.
const CONTACTO_TELEGRAM = (process.env.TELEGRAM_USERNAME || 'archiveslucifer')
  .trim().replace(/^@/, '');

// Programa de fidelidad "Círculo íntimo": cada consulta pagada suma un sello y,
// al alcanzar el objetivo, el cliente desbloquea una recompensa.
const FIDELIDAD_OBJETIVO = 5;
const FIDELIDAD_RECOMPENSA = 'Una lectura corta de regalo ✦';

// Adelanto (urgencia): recargo fijo para entrega en un máximo de 3 días.
// Debe coincidir con el valor mostrado en el catálogo y en assets/wompi.js.
const ADELANTO_COP = 28000;
const ADELANTO_USD = '10';

// --- Comisión de Wompi (tarjetas): 2,65% + $700 COP + IVA (19% sobre la comisión). ---
// Se cobra al cliente calculando el bruto para que el negocio reciba el precio neto.
const WOMPI_COM_PCT = 0.0265;
const WOMPI_COM_FIJO = 700;
const WOMPI_IVA = 0.19;
function conComisionWompi(baseCop) {
  const factor = 1 - WOMPI_COM_PCT * (1 + WOMPI_IVA); // ≈ 0.968465
  const fijo = WOMPI_COM_FIJO * (1 + WOMPI_IVA);      // = 833
  return Math.ceil((baseCop + fijo) / factor);
}

// Formatea un monto en dólares: entero sin decimales, o con dos decimales.
function formatUsd(n) {
  const r = Math.round(n * 100) / 100;
  return Number.isInteger(r) ? String(r) : r.toFixed(2);
}

// Nota: los pagos en dólares (USD) NO pasan por Wompi (que solo cobra en COP);
// se verifican manualmente mediante comprobante de transferencia.

// Precios válidos: se extraen del catálogo (index.html) para evitar montos manipulados.
function cargarPreciosValidos() {
  try {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const re = /\$\s*([0-9]{1,3}(?:\.[0-9]{3})+)/g;
    const set = new Set();
    let m;
    while ((m = re.exec(html)) !== null) {
      const val = parseInt(m[1].replace(/\./g, ''), 10);
      if (val > 999) set.add(val);
    }
    return set;
  } catch (e) {
    return new Set();
  }
}
const PRECIOS_BASE = cargarPreciosValidos();
const PRECIOS_VALIDOS = new Set(PRECIOS_BASE);

// Precios en dólares válidos del catálogo (para validar los pagos en USD, que se
// verifican mediante comprobante). Evita que se manipule el monto en dólares.
function cargarUsdValidos() {
  try {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const re = /([0-9]+(?:[.,][0-9]+)?)\s*USD/gi;
    const set = new Set();
    let m;
    while ((m = re.exec(html)) !== null) {
      const val = parseFloat(m[1].replace(',', '.'));
      if (val > 0) set.add(Math.round(val * 100) / 100);
    }
    return set;
  } catch (e) {
    return new Set();
  }
}
const USD_BASE = cargarUsdValidos();
const USD_VALIDOS = new Set(USD_BASE);

/* ---------- Catálogo de hechizos (para promociones/descuentos) ---------- */
// Los descuentos aplican SOLO a los hechizos. Se parsea la sección
// #hechizos-section de index.html para conocer cada hechizo y su precio base.
function decodificarEntidades(str) {
  return String(str || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

// Limpia el nombre del hechizo quitando iconos decorativos, para poder
// identificarlo de forma estable entre el frontend y el servidor.
function limpiarNombreHechizo(raw) {
  return decodificarEntidades(raw)
    .replace(/<[^>]+>/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ෆ⟡⊹˚꒦ᶻ𝗓𐰁ೀ𖥔ꗯಎ☼𝜗᭪𐙚✩✦ᵎ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cargarHechizos() {
  const mapa = {};
  const lista = [];
  try {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const ini = html.indexOf('id="hechizos-section"');
    const fin = html.indexOf('id="lecturas-section"');
    if (ini === -1) return { mapa: mapa, lista: lista };
    const seccion = html.slice(ini, fin === -1 ? html.length : fin);
    const reSpan = /<span class="p">([\s\S]*?)<\/span>/g;
    let m;
    while ((m = reSpan.exec(seccion)) !== null) {
      const contenido = m[1];
      const nombreMatch = contenido.match(/<strong>([\s\S]*?)<\/strong>/);
      const precioMatch = contenido.match(/\$\s*([0-9]{1,3}(?:\.[0-9]{3})+)/);
      if (!nombreMatch || !precioMatch) continue;
      const nombre = limpiarNombreHechizo(nombreMatch[1]);
      const precio = parseInt(precioMatch[1].replace(/\./g, ''), 10);
      if (!nombre || !precio || precio < 1000) continue;
      const clave = nombre.toLowerCase();
      if (mapa[clave]) {
        // Un mismo hechizo puede tener varios precios (variantes); se acumulan.
        if (mapa[clave].precios.indexOf(precio) === -1) mapa[clave].precios.push(precio);
        continue;
      }
      const hechizo = { clave: clave, nombre: nombre, precio_cop: precio, precios: [precio] };
      mapa[clave] = hechizo;
      lista.push(hechizo);
    }
  } catch (e) {
    /* noop */
  }
  return { mapa: mapa, lista: lista };
}
const HECHIZOS_BASE = cargarHechizos();
const HECHIZOS = { mapa: Object.assign({}, HECHIZOS_BASE.mapa), lista: HECHIZOS_BASE.lista.slice() };

function claveCatalogo(nombre) {
  return String(nombre || '').trim().toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);
}

async function refrescarCatalogoValidado() {
  PRECIOS_VALIDOS.clear();
  PRECIOS_BASE.forEach(function (p) { PRECIOS_VALIDOS.add(p); });
  USD_VALIDOS.clear();
  USD_BASE.forEach(function (p) { USD_VALIDOS.add(p); });
  HECHIZOS.mapa = Object.assign({}, HECHIZOS_BASE.mapa);
  HECHIZOS.lista = HECHIZOS_BASE.lista.slice();

  const items = await db.listarCatalogoActivo();
  items.forEach(function (item) {
    const cop = parseInt(item.precio_cop, 10) || 0;
    const usd = Number(item.precio_usd) || 0;
    if (cop >= 1000) PRECIOS_VALIDOS.add(cop);
    if (usd > 0) USD_VALIDOS.add(Math.round(usd * 100) / 100);
    if (item.tipo === 'hechizo' && cop >= 1000) {
      const clave = item.clave || claveCatalogo(item.nombre);
      const h = { clave: clave, nombre: item.nombre, precio_cop: cop, precios: [cop], dinamico: true };
      HECHIZOS.mapa[clave] = h;
      const indice = HECHIZOS.lista.findIndex(i => i.clave === clave);
      if (indice >= 0) HECHIZOS.lista[indice] = h;
      else HECHIZOS.lista.push(h);
    }
  });
  return items;
}

// Fecha actual (YYYY-MM-DD) en horario de Colombia para comparar ventanas.
function hoyBogota() {
  try {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
  } catch (e) {
    return new Date().toISOString().slice(0, 10);
  }
}

function enVentana(desde, hasta, hoy) {
  if (desde && hoy < desde) return false;
  if (hasta && hoy > hasta) return false;
  return true;
}

function objetivoIncluye(objetivo, clave) {
  if (objetivo === 'todos' || !objetivo) return true;
  return Array.isArray(objetivo) && objetivo.indexOf(clave) !== -1;
}

function aplicarDescuento(base, pct) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  return Math.round(base * (1 - p / 100));
}

// Descuento por promociones de fecha activas para un hechizo (auto-aplicadas).
async function descuentoFechaPara(clave) {
  const hoy = hoyBogota();
  let mejor = 0;
  const promos = await db.listarPromos();
  promos.forEach(function (p) {
    if (p.activa === false) return;
    if (!enVentana(p.desde, p.hasta, hoy)) return;
    if (!objetivoIncluye(p.objetivo, clave)) return;
    const pct = Number(p.porcentaje) || 0;
    if (pct > mejor) mejor = pct;
  });
  return mejor;
}

// Valida un código para un hechizo y devuelve su porcentaje (0 si no aplica).
async function codigoDescuentoPara(clave, codigoStr) {
  const cod = String(codigoStr || '').trim().toLowerCase();
  if (!cod) return { pct: 0, valido: false, codigo: '' };
  const hoy = hoyBogota();
  let encontrado = null;
  const codigos = await db.listarCodigos();
  codigos.forEach(function (c) {
    if (String(c.codigo || '').trim().toLowerCase() !== cod) return;
    if (c.activo === false) return;
    if (!enVentana(c.desde, c.hasta, hoy)) return;
    if (!objetivoIncluye(c.objetivo, clave)) return;
    encontrado = c;
  });
  if (!encontrado) return { pct: 0, valido: false, codigo: '' };
  const limite = Number(encontrado.limite_usos) || 0;
  if (limite > 0 && (await db.contarUsosCodigo(encontrado.codigo)) >= limite) {
    return { pct: 0, valido: false, codigo: '', agotado: true };
  }
  return { pct: Number(encontrado.porcentaje) || 0, valido: true, codigo: encontrado.codigo };
}

// Calcula el mejor descuento aplicable a un hechizo (no se acumulan: se toma el mayor).
// `base` es el precio base validado (algunos hechizos comparten nombre con precios
// distintos, por eso se usa el precio base recibido y no un mapa fijo).
async function calcularDescuentoHechizo(clave, codigoStr, base, autorizado) {
  const h = autorizado && autorizado.tipo === 'hechizo'
    ? { precios: [autorizado.precio_cop] }
    : HECHIZOS.mapa[clave];
  if (!h) return null;
  // El precio base debe corresponder realmente a este hechizo; así se evita
  // que un servicio que no es hechizo obtenga descuento enviando una clave válida.
  if (Array.isArray(h.precios) && h.precios.indexOf(base) === -1) return null;
  const pctFecha = await descuentoFechaPara(clave);
  const cod = await codigoDescuentoPara(clave, codigoStr);
  const pct = Math.max(pctFecha, cod.pct);
  const usaCodigo = cod.valido && cod.pct >= pctFecha && cod.pct > 0;
  const final = pct > 0 ? aplicarDescuento(base, pct) : base;
  return {
    base: base,
    pct: pct,
    final: final,
    fuente: pct === 0 ? '' : (usaCodigo ? 'codigo' : 'fecha'),
    codigoValido: cod.valido,
    codigoAplicado: usaCodigo ? cod.codigo : '',
  };
}

// Tipos de imagen permitidos (se excluye SVG para evitar XSS almacenado).
const TIPOS_IMAGEN = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

/* ---------- Secreto de sesión ---------- */
// En producción DEBE venir de la variable de entorno SESSION_SECRET: con varias
// instancias detrás del balanceador todas tienen que firmar la cookie con el
// mismo secreto, y un secreto por archivo/aleatorio invalidaría las sesiones al
// reiniciar o entre instancias. El respaldo por archivo se permite solo en
// desarrollo para no tener que configurar nada localmente.
function obtenerSecretoSesion() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET es obligatorio en producción; configúralo como variable de entorno.');
  }
  const archivo = path.join(db.DATA_DIR, '.session_secret');
  try {
    return fs.readFileSync(archivo, 'utf8');
  } catch (e) {
    const secreto = crypto.randomBytes(32).toString('hex');
    try { fs.writeFileSync(archivo, secreto); } catch (err) { /* noop */ }
    return secreto;
  }
}

/* ---------- Cuentas de cliente: hashing de contraseñas (Node core) ---------- */
// Se usa scrypt de la librería `crypto` de Node (JavaScript puro, sin dependencias
// nativas como bcrypt). El hash y la sal se guardan en hexadecimal.
function hashearPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), s, 64).toString('hex');
  return { salt: s, hash: hash };
}

function verificarPassword(password, salt, hashEsperado) {
  if (!salt || !hashEsperado) return false;
  let hash;
  try {
    hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  } catch (e) { return false; }
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(hashEsperado, 'hex');
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}

function emailValido(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

// Cliente autenticado en la sesión (independiente del acceso de administrador).
function clienteSesion(req) {
  return (req.session && req.session.cliente) || null;
}

// URL base pública (protocolo + host) para construir enlaces absolutos.
function baseUrlDe(req) {
  return req.protocol + '://' + req.get('host');
}

// Correo del cliente registrado dueño de un agendamiento (vacío si es invitado).
async function emailDelCliente(reg) {
  if (!reg || !reg.cliente_id) return '';
  try {
    const c = await db.obtenerClientePorId(reg.cliente_id);
    return (c && c.email) || '';
  } catch (e) {
    return '';
  }
}

// Aviso automático de estado a un cliente registrado (un solo servicio).
// Usa una bandera por estado para no repetir el mismo aviso.
async function notificarEstadoCliente(ref, estado) {
  const reg = await db.obtenerPorRef(ref);
  if (!reg) return;
  const to = await emailDelCliente(reg);
  if (!to) return;
  const bandera = 'cliente_aviso_' + estado;
  if (reg[bandera]) return;
  try {
    const r = await mailer.enviarEstadoCliente(estado, reg, to);
    if (r && r.enviado) {
      const cambios = {};
      cambios[bandera] = new Date().toISOString();
      await db.actualizarPorRef(ref, cambios);
    }
  } catch (e) {
    console.error('[mailer] Falló el aviso de estado al cliente:', e.message);
  }
}

// Aviso automático de estado para un pedido completo (carrito, varios servicios).
// Envía un único correo al cliente y marca todos los servicios del pedido.
async function notificarEstadoPedido(pedidoRef, estado) {
  const registros = await db.obtenerPorPedido(pedidoRef);
  if (!registros.length) return;
  const primero = registros[0];
  const to = await emailDelCliente(primero);
  if (!to) return;
  const bandera = 'cliente_aviso_' + estado;
  if (primero[bandera]) return;
  const datos = Object.assign({}, primero, {
    producto: registros.length > 1 ? ('Pedido de ' + registros.length + ' servicios') : primero.producto,
    precio_texto: '',
    ref: primero.pedido_ref,
  });
  try {
    const r = await mailer.enviarEstadoCliente(estado, datos, to);
    if (r && r.enviado) {
      const cambios = {};
      cambios[bandera] = new Date().toISOString();
      await db.actualizarPorPedido(pedidoRef, cambios);
    }
  } catch (e) {
    console.error('[mailer] Falló el aviso de estado (pedido) al cliente:', e.message);
  }
}

// Normaliza y sanea un ítem del carrito para almacenarlo/procesarlo.
function sanitizarItemCarrito(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const nombre = (raw.nombre || '').toString().trim();
  if (!nombre) return null;
  const precio = parseInt(raw.precio_cop, 10) || 0;
  const id = (raw.id || '').toString().slice(0, 60) ||
    (Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
  return {
    id: id,
    catalogo_id: (raw.catalogo_id || '').toString().trim().slice(0, 80),
    nombre: nombre.slice(0, 200),
    precio_cop: precio,
    precio_usd: (raw.precio_usd || '').toString().slice(0, 20),
    precio_texto: (raw.precio_texto || '').toString().slice(0, 120),
    es_hechizo: !!raw.es_hechizo,
    hechizo_clave: (raw.hechizo_clave || '').toString().trim().toLowerCase().slice(0, 120),
    es_extra: !!raw.es_extra,
    es_adelanto: !!raw.es_adelanto,
  };
}

function sanitizarCarrito(lista) {
  if (!Array.isArray(lista)) return [];
  return lista.map(sanitizarItemCarrito).filter(Boolean).slice(0, 30);
}

// Vista pública del cliente para el frontend (sin datos sensibles).
function clientePublico(cliente) {
  if (!cliente) return null;
  return {
    email: cliente.email,
    nombre: cliente.nombre || '',
    carrito: Array.isArray(cliente.carrito) ? cliente.carrito : [],
  };
}

// Evidencia visible para el dueño del agendamiento (fotos + notas + enlace
// público). Devuelve null si aún no hay evidencia cargada.
function evidenciaPublica(reg, baseUrl) {
  if (!reg || !reg.evidencia_en || !reg.evidencia_token) return null;
  const fotos = (Array.isArray(reg.evidencia_fotos) ? reg.evidencia_fotos : []).map(function (nombre) {
    return baseUrl + '/evidencia-foto/' + encodeURIComponent(reg.ref) + '/' + reg.evidencia_token + '/' + encodeURIComponent(nombre);
  });
  return {
    fotos: fotos,
    notas: reg.evidencia_notas || '',
    enlace: baseUrl + '/evidencia/' + encodeURIComponent(reg.ref) + '/' + reg.evidencia_token,
    en: reg.evidencia_en,
  };
}

// Construye el historial "Mis consultas" del cliente: agrupa los agendamientos
// por pedido (o por referencia individual), resume estado, trabajo realizado y
// evidencias, y calcula el progreso del programa de fidelidad "Círculo íntimo".
async function construirConsultas(clienteId, baseUrl) {
  const registros = await db.listarPorCliente(clienteId);
  const grupos = [];
  const indicePorClave = {};

  registros.forEach(function (reg) {
    const clave = reg.pedido_ref || reg.ref;
    let grupo = indicePorClave[clave];
    if (!grupo) {
      grupo = {
        clave: clave,
        pedido_ref: reg.pedido_ref || '',
        ref: reg.ref,
        creado_en: reg.creado_en || '',
        estado: reg.estado || 'agendado',
        metodo: reg.metodo || '',
        total_cop: reg.pedido_ref ? (parseInt(reg.pedido_total_cop, 10) || 0) : (parseInt(reg.precio_cop, 10) || 0),
        servicios: [],
      };
      indicePorClave[clave] = grupo;
      grupos.push(grupo);
    }
    grupo.servicios.push({
      producto: reg.producto || 'Servicio',
      precio_texto: reg.precio_texto || ('$' + (reg.precio_cop || 0).toLocaleString('es-CO') + ' COP'),
      trabajo_hecho: !!reg.trabajo_hecho,
      evidencia: evidenciaPublica(reg, baseUrl),
    });
  });

  // Estado y "trabajo realizado" a nivel de grupo: realizado solo cuando TODOS
  // los servicios del pedido están hechos.
  grupos.forEach(function (g) {
    g.trabajo_hecho = g.servicios.length > 0 && g.servicios.every(function (s) { return s.trabajo_hecho; });
    g.tiene_evidencia = g.servicios.some(function (s) { return s.evidencia; });
  });

  // Fidelidad: un sello por cada servicio con el pago confirmado (agendado).
  const sellos = registros.filter(function (r) { return r.estado === 'agendado'; }).length;
  const objetivo = FIDELIDAD_OBJETIVO;
  const desbloqueada = sellos >= objetivo;
  const fidelidad = {
    sellos: sellos,
    objetivo: objetivo,
    faltan: Math.max(0, objetivo - sellos),
    desbloqueada: desbloqueada,
    recompensa: FIDELIDAD_RECOMPENSA,
  };

  // Persiste el progreso en el registro del cliente (para tenerlo a mano y poder
  // reconocer la recompensa desde el panel si hiciera falta).
  try {
    await db.actualizarClientePorId(clienteId, {
      sellos: sellos,
      recompensa_desbloqueada: desbloqueada,
    });
  } catch (e) { /* el progreso es informativo; un fallo aquí no rompe la vista */ }

  return { grupos: grupos, fidelidad: fidelidad };
}

app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false }));
app.use('/admin/catalogo/precios', express.json({ limit: '512kb' }));
app.use(express.json());
app.use(session({
  name: 'fresa.sid',
  store: new pgSession({ pool: db.pool, tableName: 'session', createTableIfMissing: true }),
  secret: obtenerSecretoSesion(),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 1000 * 60 * 60 * 8,
  },
}));

/* ---------- Subida de fotos ---------- */
const storage = multer.diskStorage({
  destination: function (req, file, cb) { cb(null, db.UPLOADS_DIR); },
  filename: function (req, file, cb) {
    const ext = TIPOS_IMAGEN[file.mimetype] || '.jpg';
    cb(null, Date.now() + '-' + crypto.randomBytes(6).toString('hex') + ext);
  },
});
const upload = multer({
  storage: storage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: function (req, file, cb) {
    if (TIPOS_IMAGEN[file.mimetype]) cb(null, true);
    else cb(new Error('Formato no permitido. Sube una imagen JPG, PNG o WEBP.'));
  },
});

// Proteger desde antes de crear el primer archivo hasta que termina el callback
// (no hasta cerrar HTTP: el cliente puede desconectarse antes del COMMIT).
function cargaProtegida(subir) {
  return async function (req, res, callback) {
    let proteccion;
    try {
      proteccion = await db.protegerCarga();
    } catch (_) {
      return res.status(503).json({ ok: false, error: 'No se pudo iniciar la carga. Intenta de nuevo.' });
    }
    await new Promise(resolve => {
      subir(req, res, async function (err) {
        try {
          proteccion.comprobar();
          await callback(err);
        } catch (e) {
          console.error('[uploads] No se pudo completar la carga.');
          if (!res.headersSent) res.status(503).json({ ok: false, error: 'No se pudo confirmar la carga. Intenta de nuevo.' });
        } finally {
          await proteccion.liberar();
          resolve();
        }
      });
    });
  };
}

/* ---------- Verificación de la transacción en Wompi ---------- */
async function verificarTransaccionWompi(txId) {
  return wompi.transaccion(txId);
}

// Busca transacciones por REFERENCIA (sin conocer el id). Sirve para
// reconciliar pagos que el cliente completó en Wompi pero cuyo regreso al
// sitio o cuyo webhook nunca llegaron (pestaña cerrada, red caída, webhook no
// entregado): así se agendan igual, en vez de quedar "pendiente_pago" para
// siempre y terminar borrados por la limpieza automática.
// Devuelve un array de transacciones (posiblemente vacío) si la consulta a
// Wompi tuvo éxito, o `null` si falló (API caída, red, respuesta no OK). La
// distinción es CRÍTICA: un array vacío significa "no hay pago"; `null` significa
// "no se sabe". Nunca se debe borrar un pendiente cuando el estado es "no se
// sabe", para no perder un pago real durante una caída de Wompi.
async function buscarTransaccionesPorReferencia(referencia) {
  return wompi.porReferencia(referencia);
}

function validarPagoWompi(tx, referencia, montoCop) {
  const esperado = Number(montoCop) * 100;
  const montoOk = Number.isSafeInteger(esperado) && esperado > 0 && Number(tx.amount_in_cents) === esperado;
  const monedaOk = tx.currency === 'COP';
  const refOk = tx.reference === referencia;
  if (!montoOk || !monedaOk || !refOk) {
    wompi.registrar('pago_no_coincide', { referenciaCoincide: refOk, montoCoincide: montoOk, monedaCoincide: monedaOk });
    return false;
  }
  return true;
}

/* ---------- Confirmación de pago (compartida por el regreso web y el webhook) ---------- */
// Reverifica la transacción contra Wompi y, si está aprobada y coincide con el
// registro (referencia, monto, moneda), lo agenda y notifica. Es idempotente:
// si ya está agendado o es un pago manual en verificación, no hace nada.
async function confirmarPagoRef(ref, txId) {
  const registro = await db.obtenerPorRef(ref);
  if (!registro) return { encontrado: false };
  // Un servicio individual ampliado por administración conserva la referencia
  // que se firmó, aunque ahora tenga varios servicios asociados.
  if (registro.pedido_ref === ref) return confirmarPagoPedido(ref, txId);
  if (registro.estado === 'agendado') return { encontrado: true, yaAgendado: true };
  if (registro.metodo !== 'wompi' || registro.estado === 'pendiente_verificacion') return { encontrado: true, manual: true };
  if (!txId) return { encontrado: true };

  const tx = await verificarTransaccionWompi(txId);
  if (!validarPagoWompi(tx, ref, registro.cobro_original_cop ?? registro.precio_cop)) return { encontrado: true, discrepancia: true };
  if (tx.status === 'APPROVED') {
    const ganadores = await db.actualizarEstadoWompi(ref, {
      estado: 'agendado',
      wompi_tx: txId,
      pagado_en: new Date().toISOString(),
    }, false);
    if (!ganadores.length) return { encontrado: true, yaAgendado: (await db.obtenerPorRef(ref))?.estado === 'agendado' };
    const actualizado = ganadores[0];
    wompi.registrar('pago_confirmado', { tipo: 'individual' });
    if (!registro.correo_enviado) {
      try {
        const r = await mailer.enviarNotificacion(actualizado);
        if (r.enviado) await db.actualizarPorRef(ref, { correo_enviado: true });
      } catch (e) {
        console.error('[mailer] Falló el envío de la notificación:', e.message);
      }
    }
    await notificarEstadoCliente(ref, 'agendado');
    return { encontrado: true, agendado: true };
  }
  // Pago fallido definitivo (rechazado, error o anulado): se marca como
  // 'rechazado' para que NO quede como "pendiente_pago" (donde, además, la
  // limpieza de 48h lo borraría). También exige referencia, monto y moneda
  // correctos. No bloquea un reintento posterior: si más tarde llega
  // una transacción APROBADA con la misma referencia, el guardado de arriba
  // permite pasar de 'rechazado' a 'agendado'.
  if (['DECLINED', 'ERROR', 'VOIDED'].indexOf(tx.status) !== -1) {
    if (registro.estado !== 'rechazado') {
      const cambiados = await db.actualizarEstadoWompi(ref, {
        estado: 'rechazado',
        wompi_tx: txId,
        wompi_estado: tx.status,
        pago_rechazado_en: new Date().toISOString(),
      }, false);
      if (!cambiados.length) return { encontrado: true, yaAgendado: (await db.obtenerPorRef(ref))?.estado === 'agendado' };
    }
    wompi.registrar('pago_rechazado', { tipo: 'individual' });
    return { encontrado: true, rechazado: true };
  }
  wompi.registrar(tx.status === 'PENDING' ? 'pago_pendiente' : 'estado_desconocido', { tipo: 'individual' });
  return { encontrado: true };
}

// Igual que confirmarPagoRef pero para un pedido completo (varios servicios, un
// solo pago). Al confirmarse, vacía el carrito guardado del cliente.
async function confirmarPagoPedido(pedidoRef, txId) {
  let registros = await db.obtenerPorPedido(pedidoRef);
  if (!registros.length) return { encontrado: false };
  const primero = registros[0];
  if (primero.estado === 'agendado') return { encontrado: true, yaAgendado: true, registros: registros };
  if (primero.metodo !== 'wompi' || primero.estado === 'pendiente_verificacion') return { encontrado: true, manual: true, registros: registros };
  if (!txId) return { encontrado: true, registros: registros };

  const totalPedido = Number(primero.pedido_total_cop);
  const tx = await verificarTransaccionWompi(txId);
  if (!validarPagoWompi(tx, pedidoRef, totalPedido)) return { encontrado: true, discrepancia: true, registros };
  if (tx.status === 'APPROVED') {
    const ganadores = await db.actualizarEstadoWompi(pedidoRef, {
      estado: 'agendado',
      wompi_tx: txId,
      pagado_en: new Date().toISOString(),
    }, true);
    if (!ganadores.length) {
      registros = await db.obtenerPorPedido(pedidoRef);
      return { encontrado: true, yaAgendado: registros.every(r => r.estado === 'agendado'), registros };
    }
    wompi.registrar('pago_confirmado', { tipo: 'pedido', servicios: ganadores.length });
    if (primero.cliente_id) {
      try { await db.guardarCarritoCliente(primero.cliente_id, []); } catch (e) { /* noop */ }
    }
    registros = await db.obtenerPorPedido(pedidoRef);
    if (!primero.correo_enviado) {
      try {
        const r = await mailer.enviarNotificacionPedido(registros, totalPedido);
        if (r.enviado) await db.actualizarPorPedido(pedidoRef, { correo_enviado: true });
      } catch (e) {
        console.error('[mailer] Falló la notificación del pedido:', e.message);
      }
    }
    await notificarEstadoPedido(pedidoRef, 'agendado');
    return { encontrado: true, agendado: true, registros: registros };
  }
  // Pago fallido definitivo del pedido: se marca 'rechazado' (ver confirmarPagoRef).
  if (['DECLINED', 'ERROR', 'VOIDED'].indexOf(tx.status) !== -1) {
    if (primero.estado !== 'rechazado') {
      const cambiados = await db.actualizarEstadoWompi(pedidoRef, {
        estado: 'rechazado',
        wompi_tx: txId,
        wompi_estado: tx.status,
        pago_rechazado_en: new Date().toISOString(),
      }, true);
      registros = await db.obtenerPorPedido(pedidoRef);
      if (!cambiados.length) return { encontrado: true, yaAgendado: registros.every(r => r.estado === 'agendado'), registros };
    }
    wompi.registrar('pago_rechazado', { tipo: 'pedido' });
    return { encontrado: true, rechazado: true, registros: registros };
  }
  wompi.registrar(tx.status === 'PENDING' ? 'pago_pendiente' : 'estado_desconocido', { tipo: 'pedido' });
  return { encontrado: true, registros: registros };
}

/* ---------- Config pública para el frontend ---------- */
const divisas = crearDivisas();
const cotizaciones = crearCotizaciones({
  divisas, resolver: resolverServicioCompra, comision: conComisionWompi,
  secreto: process.env.SESSION_SECRET,
  adelanto: raw => !raw || esAdelantoIndependiente(raw)
    ? { nombre: 'Adelanto (urgencia)', tipo: 'extra', precio_cop: ADELANTO_COP, precio_usd: Number(ADELANTO_USD) } : null,
  descuento: async (item, codigo) => {
    const info = await calcularDescuentoHechizo(item.clave, codigo, item.precio_cop, item);
    return info ? info.pct : 0;
  },
});
app.get('/api/divisas', async function (req, res) {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await divisas.obtener());
  } catch (e) { res.status(503).json({ ok: false, error: e.message }); }
});
app.post('/api/cotizacion', mismoOrigen, async function (req, res) {
  const pausa = pausaAgendamiento.estado();
  if (pausa.activa) {
    res.set('Cache-Control', 'no-store');
    return res.status(503).json({ ok: false, pausa: true, error: pausa.mensaje });
  }
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await cotizaciones.crear(req.body || {}));
  } catch (e) { res.status(e.status || 503).json({ ok: false, error: e.status ? e.message : 'No se pudo obtener una tasa vigente. Intenta nuevamente.' }); }
});
app.get('/api/config', function (req, res) {
  res.set('Cache-Control', 'no-store');
  res.json({
    wompiPublicKey: WOMPI_PUBLIC_KEY,
    comision: { pct: WOMPI_COM_PCT, fijo: WOMPI_COM_FIJO, iva: WOMPI_IVA },
    telegram: CONTACTO_TELEGRAM,
    pausaAgendamiento: pausaAgendamiento.estado(),
  });
});

/* ---------- Promociones activas por fecha (para mostrar precios rebajados) ---------- */
app.get('/api/promociones', async function (req, res) {
  const descuentos = {};
  for (const h of HECHIZOS.lista) {
    const pct = await descuentoFechaPara(h.clave);
    if (pct > 0) descuentos[h.clave] = pct;
  }
  res.json({ descuentos: descuentos });
});

/* ---------- Validar un código promocional para un hechizo ---------- */
app.post('/api/codigo', async function (req, res) {
  const b = req.body || {};
  const clave = (b.hechizo_clave || '').toString().trim().toLowerCase();
  const codigo = (b.codigo || '').toString().trim();
  if (!clave || !HECHIZOS.mapa[clave]) {
    return res.status(400).json({ ok: false, error: 'Los códigos solo aplican a los hechizos.' });
  }
  const cod = await codigoDescuentoPara(clave, codigo);
  if (!cod.valido || cod.pct <= 0) {
    const msg = cod.agotado
      ? 'Este código ya alcanzó su límite de usos.'
      : 'El código no es válido o no aplica a este hechizo.';
    return res.status(400).json({ ok: false, error: msg });
  }
  res.json({ ok: true, porcentaje: cod.pct });
});

/* ---------- Cuentas de cliente (correo + contraseña) ---------- */
// Estado de la sesión del cliente (para que el frontend sepa si hay sesión y
// recupere el carrito guardado en el servidor).
app.get('/api/cuenta', async function (req, res) {
  const sesion = clienteSesion(req);
  if (!sesion) return res.json({ autenticado: false });
  const cliente = await db.obtenerClientePorId(sesion.id);
  if (!cliente) {
    delete req.session.cliente;
    return res.json({ autenticado: false });
  }
  res.json({ autenticado: true, cliente: clientePublico(cliente) });
});

app.post('/api/cuenta/registro', mismoOrigen, async function (req, res) {
  const b = req.body || {};
  const email = db.normalizarEmail(b.email);
  const password = (b.password || '').toString();
  const nombre = (b.nombre || '').toString().trim().slice(0, 160);
  if (!emailValido(email)) {
    return res.status(400).json({ ok: false, error: 'Escribe un correo electrónico válido.' });
  }
  if (password.length < 6) {
    return res.status(400).json({ ok: false, error: 'La contraseña debe tener al menos 6 caracteres.' });
  }
  if (await db.obtenerClientePorEmail(email)) {
    return res.status(409).json({ ok: false, error: 'Ya existe una cuenta con este correo. Inicia sesión.' });
  }
  const cred = hashearPassword(password);
  // El carrito enviado por el navegador (invitado) se conserva al crear la cuenta.
  const carrito = sanitizarCarrito(b.carrito);
  const cliente = await db.crearCliente({
    id: 'cli-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex'),
    email: email,
    nombre: nombre,
    pass_hash: cred.hash,
    pass_salt: cred.salt,
    carrito: carrito,
    creado_en: new Date().toISOString(),
  });
  req.session.cliente = { id: cliente.id, email: cliente.email, nombre: cliente.nombre };
  res.json({ ok: true, cliente: clientePublico(cliente) });
});

app.post('/api/cuenta/login', mismoOrigen, async function (req, res) {
  const b = req.body || {};
  const email = db.normalizarEmail(b.email);
  const password = (b.password || '').toString();
  const cliente = await db.obtenerClientePorEmail(email);
  if (!cliente || !verificarPassword(password, cliente.pass_salt, cliente.pass_hash)) {
    return res.status(401).json({ ok: false, error: 'Correo o contraseña incorrectos.' });
  }
  // Al iniciar sesión se fusiona el carrito del navegador con el guardado en el
  // servidor (sin duplicar ítems idénticos). El resultado se persiste.
  const delNavegador = sanitizarCarrito(b.carrito);
  const guardado = Array.isArray(cliente.carrito) ? cliente.carrito : [];
  const fusion = guardado.slice();
  const firma = function (it) {
    return [it.nombre, it.precio_cop, it.hechizo_clave, it.es_extra, it.es_adelanto].join('|');
  };
  const vistos = {};
  fusion.forEach(function (it) { vistos[firma(it)] = true; });
  delNavegador.forEach(function (it) {
    if (!vistos[firma(it)]) { fusion.push(it); vistos[firma(it)] = true; }
  });
  const actualizado = (await db.guardarCarritoCliente(cliente.id, fusion)) || cliente;
  req.session.cliente = { id: cliente.id, email: cliente.email, nombre: cliente.nombre };
  res.json({ ok: true, cliente: clientePublico(actualizado) });
});

app.post('/api/cuenta/logout', mismoOrigen, function (req, res) {
  // Solo cierra la sesión del cliente; no afecta la sesión de administrador.
  if (req.session) delete req.session.cliente;
  res.json({ ok: true });
});

// Guarda (reemplaza) el carrito del cliente autenticado en el servidor.
app.put('/api/carrito', mismoOrigen, async function (req, res) {
  const sesion = clienteSesion(req);
  if (!sesion) return res.status(401).json({ ok: false, error: 'Inicia sesión para guardar tu carrito.' });
  const carrito = sanitizarCarrito((req.body || {}).carrito);
  const actualizado = await db.guardarCarritoCliente(sesion.id, carrito);
  if (!actualizado) return res.status(404).json({ ok: false, error: 'Cuenta no encontrada.' });
  res.json({ ok: true, carrito: actualizado.carrito || [] });
});

// Historial "Mis consultas" del cliente autenticado: pedidos con su estado,
// evidencias y el progreso del programa de fidelidad.
app.get('/api/cuenta/consultas', async function (req, res) {
  const sesion = clienteSesion(req);
  if (!sesion) return res.status(401).json({ ok: false, error: 'Inicia sesión para ver tus consultas.' });
  try {
    const datos = await construirConsultas(sesion.id, baseUrlDe(req));
    res.json({ ok: true, grupos: datos.grupos, fidelidad: datos.fidelidad });
  } catch (e) {
    console.error('[consultas]', e.message);
    res.status(500).json({ ok: false, error: 'No se pudieron cargar tus consultas.' });
  }
});

/* ---------- Registrar agendamiento (antes de pagar) ---------- */
const subirArchivos = cargaProtegida(upload.fields([
  { name: 'objetivo_foto', maxCount: 1 },
  { name: 'comprobante', maxCount: 1 },
]));

app.post('/api/booking', function (req, res) {
  const pausa = pausaAgendamiento.estado();
  if (pausa.activa) {
    res.set('Cache-Control', 'no-store');
    return res.status(503).json({ ok: false, pausa: true, error: pausa.mensaje });
  }
  subirArchivos(req, res, async function (err) {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'La imagen es demasiado grande (máximo 8 MB).'
        : (err.message || 'No se pudo subir la imagen.');
      return res.status(400).json({ error: msg });
    }
    try {
      const b = req.body || {};
      const fotoFile = req.files && req.files.objetivo_foto && req.files.objetivo_foto[0];
      const comprobanteFile = req.files && req.files.comprobante && req.files.comprobante[0];

      const clienteNombre = (b.cliente_nombre || '').toString().trim();
      if (!clienteNombre) return res.status(400).json({ error: 'Escribe tu nombre y apellido.' });

      const esTransferencia = (b.metodo || '').toString().trim() === 'transferencia';
      const moneda = 'cop';
      // Manual = transferencia (se verifica el comprobante a mano). El pago en
      // dólares por transferencia se verifica manualmente; en dólares por
      // Wompi se cobra el precio en pesos del catálogo (Wompi solo cobra COP).
      const esManual = esTransferencia;
      // Las divisas del catálogo son de referencia; el nuevo cobro es en COP.
      const usdManual = false;

      // Falla en seguro: sin el secreto de integridad, Wompi rechazaría el pago.
      // Evitamos crear un agendamiento y redirigir a un checkout que dará error.
      if (!esManual && !WOMPI_INTEGRITY_SECRET) {
        console.error('[booking] WOMPI_INTEGRITY_SECRET no configurado');
        return res.status(503).json({ error: 'El pago con tarjeta no está disponible por ahora. Intenta con transferencia o escríbenos.' });
      }

      // --- Servicios extra (complementos de los hechizos): formulario corto ---
      // Adelanto/urgencia, velación, ocultamiento, velita... Solo se piden el
      // nombre del cliente y los hechizos (máximo 3) a los que se aplica el extra.
      // No se piden datos de la persona ni de contacto.
      const esAdelantoSolo = (b.adelanto || '').toString().trim() === 'solo';
      const esExtra = esAdelantoSolo || (b.tipo || '').toString().trim() === 'extra';
      if (esExtra) {
        const hechizosTexto = (b.info_extra || '').toString().trim();
        if (!hechizosTexto) {
          return res.status(400).json({ error: 'Escribe a cuál(es) hechizo(s) se aplica este extra.' });
        }
        if (esManual && !comprobanteFile) {
          return res.status(400).json({ error: 'Sube el comprobante de tu pago.' });
        }

        // Precio del extra: para el adelanto es un valor fijo del servidor; para
        // los demás extras debe corresponder a un precio real del catálogo.
        let baseExtra, usdExtra, nombreExtra;
        if (esAdelantoSolo) {
          if (!esAdelantoIndependiente({ ...b, nombre: b.producto })) {
            return res.status(400).json({ error: 'Los datos del adelanto no coinciden con el catálogo.' });
          }
          baseExtra = ADELANTO_COP;
          usdExtra = parseFloat(ADELANTO_USD);
          nombreExtra = 'Adelanto (urgencia)';
        } else {
          const autorizado = await resolverServicioCompra({
            catalogo_id: b.catalogo_id, nombre: b.producto,
            precio_cop: b.precio_cop, precio_usd: b.precio_usd,
          });
          if (!autorizado || autorizado.tipo !== 'extra') {
            return res.status(400).json({ error: 'Los datos del extra no coinciden con el catálogo.' });
          }
          baseExtra = autorizado.precio_cop;
          usdExtra = autorizado.precio_usd;
          nombreExtra = autorizado.nombre;
        }

        let totalExtra, precioTextoExtra, precioUsdExtra;
        if (usdManual) {
          // Rama histórica de transferencia en dólares, sin conversión.
          if (isNaN(usdExtra)) {
            return res.status(400).json({ error: 'Este extra no tiene precio en dólares. Paga en pesos (COP).' });
          }
          if (!esAdelantoSolo && USD_VALIDOS.size && !USD_VALIDOS.has(Math.round(usdExtra * 100) / 100)) {
            return res.status(400).json({ error: 'El precio en dólares no corresponde a ningún servicio del catálogo.' });
          }
          totalExtra = 0;
          precioUsdExtra = formatUsd(usdExtra);
          precioTextoExtra = '$' + precioUsdExtra + ' USD';
        } else {
          totalExtra = !esTransferencia ? conComisionWompi(baseExtra) : baseExtra;
          precioUsdExtra = isNaN(usdExtra) ? '' : formatUsd(usdExtra);
          precioTextoExtra = '$' + baseExtra.toLocaleString('es-CO') + ' COP' +
            (!esTransferencia ? ' · Total $' + totalExtra.toLocaleString('es-CO') + ' COP (incluye comisión Wompi)' : '');
        }

        const cotizacion = cotizaciones.validar(b.cotizacion, datosBooking(b));
        totalExtra = cotizacion.total_cop;
        precioUsdExtra = formatUsd(cotizacion.items[0].usd);
        precioTextoExtra = '$' + totalExtra.toLocaleString('es-CO') + ' COP · ' + precioUsdExtra + ' USD base' +
          (!esManual ? ' (incluye comisión Wompi)' : '');
        const refA = 'FRESA-' + Date.now() + '-' + Math.floor(Math.random() * 9999);
        const registroA = {
          ...huellaCotizacion(cotizacion),
          finanzas_compra: ingresos.desdeCotizacion(cotizacion),
          cobro_original_cop: totalExtra,
          tipo_servicio: 'trabajo',
          catalogo_id: b.catalogo_id || '',
          ref: refA,
          producto: nombreExtra,
          precio_cop: totalExtra,
          precio_usd: precioUsdExtra,
          precio_texto: precioTextoExtra.slice(0, 180),
          precio_original: '',
          descuento_pct: '',
          codigo_promo: '',
          metodo: esManual ? 'transferencia' : 'wompi',
          cliente_id: clienteSesion(req) ? clienteSesion(req).id : '',
          cliente_nombre: clienteNombre.slice(0, 160),
          contacto: '',
          objetivo_nombre: '',
          objetivo_fecha_nac: '',
          objetivo_foto: '',
          comprobante: comprobanteFile ? comprobanteFile.filename : '',
          info_extra: hechizosTexto.slice(0, 2000),
          adelanto: esAdelantoSolo || nombreExtra === 'Adelanto (urgencia)' ? 'solo' : 'extra',
          estado: esManual ? 'pendiente_verificacion' : 'pendiente_pago',
          wompi_tx: '',
          correo_enviado: false,
          creado_en: new Date().toISOString(),
          pagado_en: '',
        };
        await db.crearAgendamiento(registroA);
        return res.json({
          ok: true, ref: refA, precio_cop: totalExtra, precio_texto: registroA.precio_texto,
          signature: esManual ? '' : firmaIntegridadWompi(refA, totalExtra * 100, 'COP'),
        });
      }

      const contacto = (b.contacto || '').toString().trim();
      if (!contacto) return res.status(400).json({ error: 'Escribe tu usuario de Telegram o red social para entregarte la evidencia.' });

      const itemAutorizado = await resolverServicioCompra({
        catalogo_id: b.catalogo_id, nombre: b.producto,
        precio_cop: b.precio_cop, precio_usd: b.precio_usd,
      });
      if (!itemAutorizado || itemAutorizado.tipo === 'extra') {
        return res.status(400).json({ error: 'Este servicio ya no está disponible o sus datos cambiaron.' });
      }
      const base = itemAutorizado.precio_cop;

      // Precio autoritativo: para hechizos se aplica el descuento (promoción por
      // fecha o código) sobre el precio base, recalculado siempre en el servidor.
      const claveEnviada = itemAutorizado.tipo === 'hechizo' ? itemAutorizado.clave : '';
      const codigoEnviado = (b.codigo || '').toString().trim();
      const info = claveEnviada ? await calcularDescuentoHechizo(claveEnviada, codigoEnviado, base, itemAutorizado) : null;

      // El precio en USD se recalcula en paralelo al COP para reflejar el descuento
      // y el adelanto. Es el monto cobrado si se paga en dólares por transferencia
      // manualmente; en pesos o por Wompi es solo informativo.
      let usdNum = Number(itemAutorizado.precio_usd || 0);
      const usdBase = usdNum; // valor base en USD (antes de descuento/adelanto)
      let precioUsd = usdNum > 0 ? String(usdNum) : '';
      const fmtUsd = (n) => {
        const r = Math.round(n * 100) / 100;
        return Number.isInteger(r) ? String(r) : r.toFixed(2);
      };

      let precio = base;
      let precioTexto;
      let precioOriginal = 0;
      let descuentoPct = 0;
      let codigoAplicado = '';
      if (info && info.pct > 0) {
        precio = info.final;
        precioOriginal = info.base;
        descuentoPct = info.pct;
        codigoAplicado = info.codigoAplicado;
        precioTexto = '$' + precio.toLocaleString('es-CO') + ' COP (-' + info.pct + '%)';
        if (!isNaN(usdNum)) {
          usdNum = usdNum * (1 - info.pct / 100);
          precioTexto += ' · ' + fmtUsd(usdNum) + ' USD';
        }
      } else {
        precioTexto = (b.precio_texto || ('$' + precio + ' COP')).toString().slice(0, 80);
      }

      // Adelanto (urgencia) añadido a un hechizo: recargo fijo sobre el total.
      // Solo aplica a hechizos reales del catálogo (info != null exige que la
      // clave y el precio base coincidan con un hechizo existente). Si llega la
      // marca sin un hechizo válido, se rechaza para no aceptar datos manipulados.
      let adelanto = '';
      if ((b.incluye_adelanto || '').toString().trim() === '1') {
        if (!info) {
          return res.status(400).json({ error: 'El adelanto solo está disponible para los hechizos.' });
        }
        precio += ADELANTO_COP;
        adelanto = 'incluido';
        precioTexto = '$' + precio.toLocaleString('es-CO') + ' COP' +
          (descuentoPct ? ' (-' + descuentoPct + '% + adelanto)' : ' (incluye adelanto)');
        if (!isNaN(usdNum)) {
          usdNum += parseFloat(ADELANTO_USD);
          precioTexto += ' · ' + fmtUsd(usdNum) + ' USD';
        }
      }
      if (!isNaN(usdNum)) precioUsd = fmtUsd(usdNum);

      const objNombre = (b.objetivo_nombre || '').toString().trim();
      const objFecha = (b.objetivo_fecha_nac || '').toString().trim();
      const tieneFoto = !!fotoFile;
      if (!objNombre && !objFecha && !tieneFoto) {
        return res.status(400).json({ error: 'Proporciona el nombre o la fecha de nacimiento de la persona, o sube una foto.' });
      }

      if (esManual && !comprobanteFile) {
        return res.status(400).json({ error: 'Sube el comprobante de tu pago.' });
      }

      if (usdManual) {
        if (!Number.isFinite(usdBase) || usdBase <= 0) {
          return res.status(400).json({ error: 'Este servicio no tiene precio en dólares. Paga en pesos (COP).' });
        }
      }
      let totalCop, precioTextoFinal;
      if (usdManual) {
        // Rama histórica de transferencia en dólares, sin conversión.
        totalCop = 0;
        precioTextoFinal = '$' + precioUsd + ' USD';
      } else {
        totalCop = !esTransferencia ? conComisionWompi(precio) : precio;
        precioTextoFinal = precioTexto +
          (!esTransferencia ? ' · Total $' + totalCop.toLocaleString('es-CO') + ' COP (incluye comisión Wompi)' : '');
      }

      const cotizacion = cotizaciones.validar(b.cotizacion, datosBooking(b));
      totalCop = cotizacion.total_cop;
      precioUsd = String(cotizacion.items[0].usd);
      descuentoPct = cotizacion.items[0].descuento_pct;
      precioOriginal = descuentoPct ? cotizacion.items[0].base_cop : 0;
      precioTextoFinal = '$' + totalCop.toLocaleString('es-CO') + ' COP · ' + precioUsd + ' USD base' +
        (!esManual ? ' (incluye comisión Wompi)' : '');
      const ref = 'FRESA-' + Date.now() + '-' + Math.floor(Math.random() * 9999);
      const registro = {
        ...huellaCotizacion(cotizacion),
        finanzas_compra: ingresos.desdeCotizacion(cotizacion),
        cobro_original_cop: totalCop,
        tipo_servicio: cotizacion.items[0].tipo,
        ref: ref,
        producto: itemAutorizado.nombre,
        catalogo_id: b.catalogo_id || '',
        precio_cop: totalCop,
        precio_usd: precioUsd,
        precio_texto: precioTextoFinal.slice(0, 180),
        precio_original: precioOriginal || '',
        descuento_pct: descuentoPct || '',
        codigo_promo: codigoAplicado || '',
        metodo: esManual ? 'transferencia' : 'wompi',
        cliente_id: clienteSesion(req) ? clienteSesion(req).id : '',
        cliente_nombre: clienteNombre.slice(0, 160),
        contacto: contacto.slice(0, 200),
        objetivo_nombre: objNombre.slice(0, 200),
        objetivo_fecha_nac: objFecha.slice(0, 40),
        objetivo_foto: fotoFile ? fotoFile.filename : '',
        comprobante: comprobanteFile ? comprobanteFile.filename : '',
        info_extra: (b.info_extra || '').toString().trim().slice(0, 2000),
        adelanto: adelanto,
        estado: esManual ? 'pendiente_verificacion' : 'pendiente_pago',
        wompi_tx: '',
        correo_enviado: false,
        creado_en: new Date().toISOString(),
        pagado_en: '',
      };
      await db.crearAgendamiento(registro);
      res.json({
        ok: true, ref: ref, precio_cop: totalCop, precio_texto: registro.precio_texto,
        signature: esManual ? '' : firmaIntegridadWompi(ref, totalCop * 100, 'COP'),
      });
    } catch (e) {
      if (!e.status) console.error('[booking] No se pudo registrar la solicitud.');
      res.status(e.status || 500).json({ error: e.status ? e.message : 'No se pudo registrar. Intenta de nuevo.' });
    }
  });
});

/* ---------- Regreso desde Wompi: verifica pago, agenda y notifica ---------- */
app.get('/gracias/:ref', async function (req, res) {
  const ref = req.params.ref;
  const registro = await db.obtenerPorRef(ref);
  if (!registro) {
    return res.status(404).send(templates.paginaGracias({ estado: 'no_encontrado' }));
  }

  const txId = req.query.id;
  let estado;
  if (registro.estado === 'agendado') estado = 'agendado';
  else if (registro.estado === 'pendiente_verificacion') estado = 'comprobante_recibido';
  else if (registro.estado === 'rechazado') estado = 'rechazado';
  else estado = 'verificando';

  if (txId && registro.estado !== 'agendado' && registro.estado !== 'pendiente_verificacion') {
    try {
      const r = await confirmarPagoRef(ref, txId);
      if (r.agendado || r.yaAgendado) estado = 'agendado';
      else if (r.rechazado) estado = 'rechazado';
    } catch (e) {
      console.error('[wompi] Falló la verificación:', e.message);
    }
  }

  const regActual = (await db.obtenerPorRef(ref)) || registro;
  res.send(templates.paginaGracias({ estado: estado, reg: regActual, telegram: CONTACTO_TELEGRAM }));
});

/* ---------- Checkout combinado del carrito (varios servicios, un solo pago) ---------- */
// Acepta nombres de archivo dinámicos (foto_0, foto_1, ... y comprobante).
const subirArchivosCheckout = cargaProtegida(upload.any());

app.post('/api/checkout', function (req, res) {
  const pausa = pausaAgendamiento.estado();
  if (pausa.activa) {
    res.set('Cache-Control', 'no-store');
    return res.status(503).json({ ok: false, pausa: true, error: pausa.mensaje });
  }
  subirArchivosCheckout(req, res, async function (err) {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'Una de las imágenes es demasiado grande (máximo 8 MB).'
        : (err.message || 'No se pudo subir una imagen.');
      return res.status(400).json({ ok: false, error: msg });
    }
    try {
      const b = req.body || {};
      const archivos = Array.isArray(req.files) ? req.files : [];
      const archivoPorCampo = {};
      archivos.forEach(function (f) { archivoPorCampo[f.fieldname] = f; });

      let items;
      try {
        items = JSON.parse(b.items || '[]');
      } catch (e) {
        return res.status(400).json({ ok: false, error: 'El carrito no es válido.' });
      }
      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ ok: false, error: 'Tu carrito está vacío.' });
      }
      if (items.length > 30) {
        return res.status(400).json({ ok: false, error: 'Demasiados servicios en el carrito.' });
      }

      const clienteNombre = (b.cliente_nombre || '').toString().trim();
      if (!clienteNombre) return res.status(400).json({ ok: false, error: 'Escribe tu nombre y apellido.' });

      const contacto = (b.contacto || '').toString().trim();
      const esTransferencia = (b.metodo || '').toString().trim() === 'transferencia';
      const esManual = esTransferencia;

      // Falla en seguro: sin secreto de integridad, Wompi rechazaría el pago.
      if (!esManual && !WOMPI_INTEGRITY_SECRET) {
        console.error('[checkout] WOMPI_INTEGRITY_SECRET no configurado');
        return res.status(503).json({ ok: false, error: 'El pago con tarjeta no está disponible por ahora. Intenta con transferencia o escríbenos.' });
      }

      const comprobanteFile = archivoPorCampo['comprobante'];
      if (esManual && !comprobanteFile) {
        return res.status(400).json({ ok: false, error: 'Sube el comprobante de tu pago.' });
      }

      // Se requiere contacto si hay algún servicio que no sea un extra (los extras
      // no necesitan datos de la persona ni de contacto).
      const hayServicioNormal = items.some(function (it) { return !it.es_extra && !it.es_adelanto; });
      if (hayServicioNormal && !contacto) {
        return res.status(400).json({ ok: false, error: 'Escribe tu usuario de Telegram o red social para entregarte la evidencia.' });
      }

      // --- Validación y cálculo de precios AUTORITATIVO en el servidor ---
      const preparados = [];
      let totalNeto = 0;
      for (let i = 0; i < items.length; i++) {
        const it = items[i] || {};
        const esAdelanto = !!it.es_adelanto;
        let esExtra = esAdelanto;

        let base, nombre, precioUsd, itemAutorizado = null;
        if (esAdelanto) {
          if (!esAdelantoIndependiente(it)) {
            return res.status(400).json({ ok: false, error: 'Los datos del adelanto no coinciden con el catálogo.' });
          }
          base = ADELANTO_COP;
          nombre = 'Adelanto (urgencia)';
          precioUsd = ADELANTO_USD;
        } else {
          itemAutorizado = await resolverServicioCompra(it);
          if (!itemAutorizado) {
            return res.status(400).json({ ok: false, error: 'Uno de los servicios ya no está disponible o sus datos cambiaron.' });
          }
          base = itemAutorizado.precio_cop;
          nombre = itemAutorizado.nombre;
          precioUsd = String(itemAutorizado.precio_usd || '');
          esExtra = itemAutorizado.tipo === 'extra';
        }

        // Descuentos automáticos por fecha SOLO para hechizos reales (no se piden
        // códigos en el carrito; cada servicio conserva su precio de catálogo).
        let precioNeto = base;
        let descuentoPct = 0;
        let precioOriginal = 0;
        if (!esExtra && itemAutorizado && itemAutorizado.tipo === 'hechizo') {
          const info = await calcularDescuentoHechizo(
            itemAutorizado.clave, '', base, itemAutorizado);
          if (info && info.pct > 0) {
            precioNeto = info.final;
            descuentoPct = info.pct;
            precioOriginal = info.base;
          }
        }

        let precioTexto = '$' + precioNeto.toLocaleString('es-CO') + ' COP' +
          (descuentoPct ? ' (-' + descuentoPct + '%)' : '');

        // Datos por servicio (recogidos en el checkout).
        let objNombre = '', objFecha = '', infoExtra = '', fotoFile = null;
        if (esExtra) {
          infoExtra = (it.info_extra || '').toString().trim().slice(0, 2000);
          if (!infoExtra) {
            return res.status(400).json({ ok: false, error: 'Indica a cuál(es) hechizo(s) se aplica: ' + nombre + '.' });
          }
        } else {
          objNombre = (it.objetivo_nombre || '').toString().trim().slice(0, 200);
          objFecha = (it.objetivo_fecha_nac || '').toString().trim().slice(0, 40);
          infoExtra = (it.info_extra || '').toString().trim().slice(0, 2000);
          const campoFoto = (it.foto_campo || '').toString();
          fotoFile = campoFoto ? archivoPorCampo[campoFoto] : null;
          if (!objNombre && !objFecha && !fotoFile) {
            return res.status(400).json({ ok: false, error: 'Faltan los datos de la persona para: ' + nombre + '.' });
          }
        }

        totalNeto += precioNeto;
        preparados.push({
          nombre: nombre,
          catalogoId: it.catalogo_id || '',
          precioNeto: precioNeto,
          precioUsd: precioUsd,
          precioTexto: precioTexto,
          precioOriginal: precioOriginal,
          descuentoPct: descuentoPct,
          esAdelanto: esAdelanto,
          esExtra: esExtra,
          objNombre: objNombre,
          objFecha: objFecha,
          infoExtra: infoExtra,
          fotoFile: fotoFile,
        });
      }

      if (preparados.some(function (p) { return !p.esExtra; }) && !contacto) {
        return res.status(400).json({ ok: false, error: 'Escribe tu usuario de Telegram o red social para entregarte la evidencia.' });
      }

      // La comisión de Wompi se aplica UNA sola vez sobre el total (no por servicio).
      const cotizacion = cotizaciones.validar(b.cotizacion, { items, metodo: b.metodo, codigo: '' });
      preparados.forEach((p, i) => {
        const linea = cotizacion.items[i];
        p.precioNeto = linea.cop;
        p.precioUsd = String(linea.usd);
        p.precioOriginal = linea.descuento_pct ? linea.base_cop : 0;
        p.descuentoPct = linea.descuento_pct;
        p.tipoServicio = linea.tipo;
        p.precioTexto = '$' + linea.cop.toLocaleString('es-CO') + ' COP · ' + linea.usd + ' USD base';
      });
      const totalCobro = cotizacion.total_cop;
      const pedidoRef = 'FRESA-PED-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
      const creadoEn = new Date().toISOString();
      // Se guarda el cliente dueño del pedido (si hay sesión) para vaciar su
      // carrito guardado SOLO cuando el pago quede confirmado.
      const sesionCheckout = clienteSesion(req);
      const clienteId = sesionCheckout ? sesionCheckout.id : '';

      for (let i = 0; i < preparados.length; i++) {
        const p = preparados[i];
        const registro = {
          ...huellaCotizacion(cotizacion),
          finanzas_compra: ingresos.desdeCotizacion(cotizacion, i),
          tipo_servicio: p.tipoServicio,
          ref: pedidoRef + '-' + (i + 1),
          pedido_ref: pedidoRef,
          pedido_total_cop: totalCobro,
          pedido_total_servicios_cop: cotizacion.items.reduce((s, item) => s + item.cop, 0),
          cliente_id: clienteId,
          producto: p.nombre,
          catalogo_id: p.catalogoId,
          precio_cop: p.precioNeto,
          precio_usd: p.precioUsd,
          precio_texto: p.precioTexto.slice(0, 180),
          precio_original: p.precioOriginal || '',
          descuento_pct: p.descuentoPct || '',
          codigo_promo: '',
          metodo: esManual ? 'transferencia' : 'wompi',
          cliente_nombre: clienteNombre.slice(0, 160),
          contacto: p.esExtra ? '' : contacto.slice(0, 200),
          objetivo_nombre: p.objNombre,
          objetivo_fecha_nac: p.objFecha,
          objetivo_foto: p.fotoFile ? p.fotoFile.filename : '',
          // El comprobante (uno por pedido) se guarda en el primer servicio.
          comprobante: (i === 0 && comprobanteFile) ? comprobanteFile.filename : '',
          info_extra: p.infoExtra,
          adelanto: p.esAdelanto || (p.esExtra && p.nombre === 'Adelanto (urgencia)') ? 'solo' : (p.esExtra ? 'extra' : ''),
          estado: esManual ? 'pendiente_verificacion' : 'pendiente_pago',
          wompi_tx: '',
          correo_enviado: false,
          creado_en: creadoEn,
          pagado_en: '',
        };
        await db.crearAgendamiento(registro);
      }

      // NO se vacía el carrito aquí: el pedido aún no está pagado. Se vacía solo
      // cuando el pago queda confirmado (Wompi APROBADO en /pedido o aprobación
      // manual de la transferencia en el panel), para no perder el carrito si el
      // pago se rechaza o se abandona.

      res.json({
        ok: true,
        pedido_ref: pedidoRef,
        total_cop: totalCobro,
        signature: esManual ? '' : firmaIntegridadWompi(pedidoRef, totalCobro * 100, 'COP'),
      });
    } catch (e) {
      if (!e.status) console.error('[checkout] No se pudo procesar el pedido.');
      res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'No se pudo procesar el pedido. Intenta de nuevo.' });
    }
  });
});

/* ---------- Regreso desde Wompi para un pedido: verifica y agenda todo ---------- */
app.get('/pedido/:pedidoRef', async function (req, res) {
  const pedidoRef = req.params.pedidoRef;
  let registros = await db.obtenerPorPedido(pedidoRef);
  if (!registros.length) {
    return res.status(404).send(templates.paginaGracias({ estado: 'no_encontrado' }));
  }

  const primero = registros[0];
  const totalPedido = parseInt(primero.pedido_total_cop, 10) || 0;
  const txId = req.query.id;
  let estado;
  if (primero.estado === 'agendado') estado = 'agendado';
  else if (primero.estado === 'pendiente_verificacion') estado = 'comprobante_recibido';
  else if (primero.estado === 'rechazado') estado = 'rechazado';
  else estado = 'verificando';

  if (txId && primero.estado !== 'agendado' && primero.estado !== 'pendiente_verificacion') {
    try {
      const r = await confirmarPagoPedido(pedidoRef, txId);
      if (r.agendado || r.yaAgendado) estado = 'agendado';
      else if (r.rechazado) estado = 'rechazado';
    } catch (e) {
      console.error('[wompi] Falló la verificación del pedido:', e.message);
    }
  }

  registros = await db.obtenerPorPedido(pedidoRef);
  res.send(templates.paginaGraciasPedido({
    estado: estado,
    registros: registros,
    pedidoRef: pedidoRef,
    total: totalPedido,
    metodo: primero.metodo,
    telegram: CONTACTO_TELEGRAM,
  }));
});

/* ---------- Webhook de eventos de Wompi (confirmación asíncrona) ---------- */
// Wompi llama aquí cuando una transacción cambia de estado, aunque el cliente no
// regrese al sitio tras pagar (cierra la pestaña, pierde conexión, etc.). Así el
// pedido se agenda igual. La seguridad se garantiza reverificando la transacción
// contra la API de Wompi (servidor a servidor) antes de agendar cualquier cosa.
function firmaEventoValida(evento) {
  try {
    if (!WOMPI_EVENTS_SECRET) return false;
    const sig = (evento && evento.signature) || {};
    const props = sig.properties || [];
    let concat = '';
    props.forEach(function (ruta) {
      const val = String(ruta).split('.').reduce(function (obj, clave) {
        return (obj == null) ? undefined : obj[clave];
      }, evento.data);
      concat += (val == null ? '' : String(val));
    });
    concat += String(evento.timestamp) + WOMPI_EVENTS_SECRET;
    const hash = crypto.createHash('sha256').update(concat).digest('hex');
    return hash === String(sig.checksum || '').toLowerCase();
  } catch (e) {
    return false;
  }
}

app.post('/wompi/webhook', async function (req, res) {
  try {
    const evento = req.body || {};
    // Si hay secreto de eventos configurado, exige una firma válida.
    if (WOMPI_EVENTS_SECRET && !firmaEventoValida(evento)) {
      wompi.registrar('webhook_firma_invalida');
      return res.status(401).json({ ok: false });
    }
    const tx = evento.data && evento.data.transaction;
    if (!tx || typeof tx.id !== 'string' || typeof tx.reference !== 'string') {
      wompi.registrar('webhook_ignorado');
      return res.status(200).json({ ok: true });
    }

    const referencia = tx.reference || '';
    wompi.registrar('webhook_recibido', { tipo: /^FRESA-PED-/.test(referencia) ? 'pedido' : 'individual' });
    let resultado;
    if (/^FRESA-PED-/.test(referencia)) {
      resultado = await confirmarPagoPedido(referencia, tx.id);
    } else if (referencia) {
      resultado = await confirmarPagoRef(referencia, tx.id);
    }
    wompi.registrar('webhook_procesado', { resultado: !resultado?.encontrado ? 'sin_registro' :
      resultado.agendado ? 'confirmado' : resultado.yaAgendado ? 'ya_confirmado' :
      resultado.rechazado ? 'rechazado' : resultado.discrepancia ? 'discrepancia' : resultado.manual ? 'manual' : 'pendiente' });
    return res.status(200).json({ ok: true });
  } catch (e) {
    wompi.registrar('webhook_reintentable', { motivo: e.codigo || 'error_interno' });
    // 500 → Wompi reintentará el evento más tarde.
    return res.status(500).json({ ok: false });
  }
});

/* ---------- Autenticación del panel ---------- */
function comparaSegura(entrada, esperado) {
  if (!esperado) return false;
  const a = Buffer.from(String(entrada || ''));
  const b = Buffer.from(esperado);
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}

// Devuelve el rol correspondiente a la contraseña, o null si no coincide.
function rolPorPassword(entrada) {
  if (comparaSegura(entrada, ADMIN_PASSWORD)) return 'admin';
  if (comparaSegura(entrada, ASSISTANT_PASSWORD)) return 'asistente';
  return null;
}

function requiereAdmin(req, res, next) {
  if (req.session && req.session.admin) return next();
  return res.redirect('/admin');
}

// Solo el rol 'admin' puede pasar (asistentes bloqueados).
function soloAdmin(req, res, next) {
  if (req.session && req.session.admin && req.session.rol === 'admin') return next();
  return res.status(403).send('Solo el administrador puede realizar esta acción.');
}

function mismoOrigen(req, res, next) {
  const origen = req.get('origin') || req.get('referer') || '';
  const host = req.get('host') || '';
  try {
    if (origen && new URL(origen).host === host) return next();
  } catch (e) { /* origen inválido */ }
  return res.status(403).send('Solicitud no permitida.');
}

// Guarda el acceso en la auditoría y envía la alerta por correo en segundo plano
// (sin bloquear el inicio de sesión). Se llama en cada intento, correcto o no.
async function registrarYalertarAcceso(req, info) {
  const evento = {
    id: 'acc-' + Date.now() + '-' + Math.floor(Math.random() * 9999),
    usuario: (info.usuario || '').toString().slice(0, 120),
    rol: info.rol || '',
    exito: !!info.exito,
    ip: (req.ip || '').toString().slice(0, 60),
    agente: (req.get('user-agent') || '').toString().slice(0, 300),
    cuando: new Date().toISOString(),
  };
  try { await db.registrarAcceso(evento); } catch (e) { console.error('[auditoria]', e.message); }
  mailer.enviarAlertaLogin(evento).catch(function (e) {
    console.error('[mailer] Falló la alerta de inicio de sesión:', e.message);
  });
  return evento;
}

// Solo totales: no generar tablas, recuperar entregados ni crear vistas paginadas.
app.get('/admin/resumen', async function (req, res) {
  res.set('Cache-Control', 'no-store');
  res.vary('Cookie');
  if (!req.session?.admin) return res.status(401).json({ ok: false, error: 'Sesión caducada' });
  const tipo = tipoPanel(req.query.tipo || 'trabajo');
  res.json({ ok: true, tipo, resumen: await db.resumenPanel(tipo) });
});

app.get('/admin', async function (req, res) {
  if (req.query.comprobar_agenda === '1') {
    res.set('Cache-Control', 'no-store');
    if (!req.session?.admin) return res.status(401).json({ error: 'Sesión caducada' });
    return res.json(await db.listarAgendaPanel({
      ...req.query, tipo: tipoPanel(req.query.tipo || 'trabajo'), sesion: req.sessionID, comprobar: true,
    }));
  }
  if (req.session && req.session.admin) {
    const esAdmin = req.session.rol === 'admin';
    const permitidas = esAdmin ? ['agenda', 'realizados', 'catalogo', 'promos', 'usuarios', 'eliminados', 'correos_evidencia'] : ['agenda', 'realizados'];
    const tab = permitidas.includes(req.query.tab) ? req.query.tab : 'agenda';
    const tipo = tipoPanel(req.query.tipo || 'trabajo');
    let correosFiltrados = null;
    if (esAdmin && tab === 'correos_evidencia') {
      res.set('Cache-Control', 'no-store');
      try {
        correosFiltrados = await db.listarCorreosEvidenciaPendientes(req.query.ev_pagina, req.query.ev_vista, {
          ref: req.query.ev_ref, desde: req.query.ev_desde, hasta: req.query.ev_hasta, cuenta: req.query.ev_cuenta,
        });
      } catch (e) {
        if (e.status === 400) return res.status(400).send(e.message);
        throw e;
      }
    }
    const [registros, promos, codigos, usuarios, accesos, eliminados, realizados, catalogo, resumen, destinatarios, historialCatalogo, correosEvidencia, serviciosEntrega] = await Promise.all([
      tab === 'agenda' ? db.listarAgendaPanel({ ...req.query, tipo, sesion: req.sessionID }) : null,
      tab === 'promos' ? db.listarPromos() : [],
      tab === 'promos' ? db.listarCodigosConUsos() : [],
      tab === 'usuarios' ? db.listarUsuariosAdmin() : [],
      tab === 'usuarios' ? db.listarAccesos(80) : [],
      tab === 'eliminados' ? db.listarEliminados(tipo) : [],
      tab === 'realizados' ? db.listarRealizados(tipo) : [],
      tab === 'catalogo' ? db.listarCatalogo() : [],
      db.resumenPanel(tipo),
      tab === 'usuarios' ? db.listarDestinatariosNotificaciones() : [],
      esAdmin && tab === 'catalogo' ? db.listarHistorialCatalogo(req.query) : null,
      correosFiltrados,
      tab === 'agenda' && tipo === 'trabajo' ? db.listarServiciosEntrega() : [],
    ]);
    res.set('Cache-Control', 'no-store');
    return res.send(templates.adminDashboard({
      registros: registros ? registros.registros : [],
      agenda: registros,
      tipoPanel: tipo,
      eliminados: eliminados,
      realizados: realizados,
      rol: req.session.rol || 'admin',
      baseUrl: baseUrlDe(req),
      hechizos: HECHIZOS.lista,
      promos: promos,
      codigos: codigos,
      usuario: req.session.usuario || '',
      usuarioId: req.session.usuario_id || '',
      usuarios: usuarios,
      destinatarios: destinatarios,
      accesos: accesos,
      catalogo: catalogo.filter(i => i.origen !== 'original'),
      historialCatalogo: historialCatalogo,
      correosEvidencia,
      resumen: resumen,
      serviciosEntrega: serviciosEntrega,
      resumenCatalogo: tab === 'catalogo' ? catalogoUtil.resumen(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'), catalogo) : {},
      cargaPorPestana: true,
      tabActiva: tab,
      mensaje: String(req.query.ok || '').slice(0, 120),
    }));
  }
  res.send(templates.adminLogin({ noConfig: !ADMIN_PASSWORD }));
});

app.post('/admin/login', mismoOrigen, async function (req, res) {
  if (!ADMIN_PASSWORD) {
    return res.status(500).send(templates.adminLogin({ noConfig: true }));
  }
  const cuerpo = req.body || {};
  const usuarioIngresado = String(cuerpo.usuario || '').trim().toLowerCase();
  const password = cuerpo.password;

  // 1) Usuario con nombre creado por el administrador (verificación con hash).
  if (usuarioIngresado) {
    const u = await db.obtenerUsuarioAdmin(usuarioIngresado);
    if (u && verificarPassword(password, u.salt, u.hash)) {
      req.session.admin = true;
      req.session.rol = u.rol;
      req.session.usuario = u.usuario;
      req.session.usuario_id = u.id;
      try { await db.actualizarUsuarioAdmin(u.id, { ultimo_acceso: new Date().toISOString() }); } catch (e) { /* no crítico */ }
      await registrarYalertarAcceso(req, { usuario: u.usuario, rol: u.rol, exito: true });
      return res.redirect('/admin');
    }
    await registrarYalertarAcceso(req, { usuario: usuarioIngresado, rol: '', exito: false });
    return res.status(401).send(templates.adminLogin({ error: 'Usuario o contraseña incorrectos.' }));
  }

  // 2) Compatibilidad: acceso solo con la contraseña de entorno (sin usuario).
  const rol = rolPorPassword(password);
  if (rol) {
    req.session.admin = true;
    req.session.rol = rol;
    req.session.usuario = rol === 'admin' ? 'administrador' : 'asistente';
    await registrarYalertarAcceso(req, { usuario: req.session.usuario, rol: rol, exito: true });
    return res.redirect('/admin');
  }
  await registrarYalertarAcceso(req, { usuario: '(contraseña directa)', rol: '', exito: false });
  res.status(401).send(templates.adminLogin({ error: 'Usuario o contraseña incorrectos.' }));
});

app.post('/admin/logout', mismoOrigen, function (req, res) {
  req.session.destroy(function () { res.redirect('/admin'); });
});

app.get('/admin/exportar/excel', requiereAdmin, async function (req, res) {
  try {
    // Exportación completa de la agenda activa, no solo los confirmados:
    // conservar cliente_id/pedido_ref para contar compradores sin usar nombres.
    const registros = await db.listarAgendamientos();
    const buf = exportar.generarExcel(registros);
    const nombre = 'fresatanika-agendamientos-' + new Date().toISOString().slice(0, 10) + '.xlsx';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="' + nombre + '"');
    res.send(buf);
  } catch (e) {
    console.error('[exportar/excel]', e);
    res.status(500).send('Error al generar el Excel.');
  }
});

app.get('/admin/exportar/pdf', requiereAdmin, async function (req, res) {
  try {
    // Mismo conjunto que Excel: excluye trabajos entregados o eliminados.
    const registros = await db.listarAgendamientos();
    const nombre = 'fresatanika-agendamientos-' + new Date().toISOString().slice(0, 10) + '.pdf';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="' + nombre + '"');
    exportar.generarPDF(registros, res);
  } catch (e) {
    console.error('[exportar/pdf]', e);
    res.status(500).send('Error al generar el PDF.');
  }
});

app.get('/admin/exportar/entrega', requiereAdmin, async function (req, res) {
  res.set('Cache-Control', 'private, no-store');
  res.vary('Cookie');
  const servicio = typeof req.query.servicio === 'string' ? req.query.servicio.trim() : '';
  if (!servicio || servicio.length > 200) {
    return res.status(400).type('text').send('Selecciona un servicio válido para preparar la lista.');
  }
  try {
    const registros = await db.listarTrabajosEntrega(servicio);
    if (!registros.length) {
      return res.status(404).type('text').send('No quedan trabajos pagados pendientes para ese servicio. Actualiza la agenda e inténtalo de nuevo.');
    }
    const pdf = await exportar.generarPDFEntrega(registros, servicio, db.UPLOADS_DIR);
    const slug = servicio.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'servicio';
    const fecha = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="fresatanika-entrega-' + slug + '-' + fecha + '.pdf"');
    res.send(pdf);
  } catch (e) {
    if (e.status === 400) return res.status(400).type('text').send(e.message);
    console.error('[exportar/entrega]', e);
    res.status(500).type('text').send('No se pudo preparar la lista de entrega.');
  }
});

function volverPanel(req, res, destino = '/admin') {
  const url = new URL(destino, 'http://panel.interno');
  let tipo = (req.body || {}).tipo_servicio;
  try { tipo = tipo || new URL(req.get('referer')).searchParams.get('tipo'); } catch { /* Sin Referer: conserva la ruta original. */ }
  if (['lectura', 'trabajo', 'todos'].includes(tipo)) url.searchParams.set('tipo', tipo);
  return res.redirect(url.pathname + url.search);
}

app.post('/admin/trabajo/:ref', mismoOrigen, requiereAdmin, async function (req, res) {
  const reg = await db.obtenerPorRef(req.params.ref);
  if (!reg) {
    if (req.get('accept') === 'application/json') return res.status(404).json({ ok: false, error: 'Trabajo no encontrado.' });
    return res.redirect('/admin');
  }

  const accion = (req.body || {}).accion;
  if (accion !== 'marcar' && accion !== 'desmarcar') {
    return res.status(400).json({ ok: false, error: 'Selecciona marcar o desmarcar el trabajo.' });
  }
  const marcarComoHecho = accion === 'marcar';

  if (marcarComoHecho) {
    if (esRecargoAdelanto(reg)) {
      const error = 'El adelanto independiente es un recargo, no un trabajo por entregar. Vincúlalo al servicio correspondiente.';
      return req.get('accept') === 'application/json'
        ? res.status(400).json({ ok: false, error }) : res.status(400).send(error);
    }
    // Validar que el trabajo tenga pago confirmado (estado 'agendado')
    if (reg.estado !== 'agendado') {
      if (req.get('accept') === 'application/json') {
        return res.status(400).json({ ok: false, error: 'Solo se pueden entregar trabajos con pago confirmado.' });
      }
      return res.status(400).send('Solo se pueden marcar como realizados los trabajos con pago confirmado (agendados).');
    }
    
    const actualizado = await db.marcarTrabajoRealizado(req.params.ref);
    if (!actualizado) return res.status(409).json({ ok: false, error: 'El trabajo ya no está disponible para entregar.' });
    // Persistir antes de responder; SMTP nunca bloquea esta petición.
    colaAvisos.despertar();
  } else {
    // Desmarcar: limpiar banderas de seguimiento y aviso de entrega
    await db.actualizarPorRef(req.params.ref, {
      trabajo_hecho: false,
      trabajo_hecho_en: '',
      seguimiento_5s_en: '',
      seguimiento_4m_en: '',
      aviso_entrega_en: '',
      aviso_entrega_claves: [],
    });
  }

  if (req.get('accept') === 'application/json') {
    return res.json({
      ok: true,
      ref: req.params.ref,
      realizado: marcarComoHecho,
      trabajo_hecho_en: marcarComoHecho ? new Date().toISOString() : '',
    });
  }
  volverPanel(req, res);
});

app.post('/admin/aprobar/:ref', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const reg = await db.obtenerPorRef(req.params.ref);
  if (reg && reg.estado === 'pendiente_verificacion') {
    const pagadoEn = new Date().toISOString();
    if (reg.pedido_ref) {
      // Pedido de carrito: se aprueban todos los servicios del pedido a la vez.
      await db.actualizarPorPedido(reg.pedido_ref, { estado: 'agendado', pagado_en: pagadoEn });
      // Pago confirmado manualmente: recién ahora se vacía el carrito del cliente.
      if (reg.cliente_id) {
        try { await db.guardarCarritoCliente(reg.cliente_id, []); } catch (e) { /* noop */ }
      }
      if (!reg.correo_enviado) {
        try {
          const registros = await db.obtenerPorPedido(reg.pedido_ref);
          const total = parseInt(reg.pedido_total_cop, 10) || 0;
          const r = await mailer.enviarNotificacionPedido(registros, total);
          if (r.enviado) await db.actualizarPorPedido(reg.pedido_ref, { correo_enviado: true });
        } catch (e) {
          console.error('[mailer] Falló la notificación del pedido:', e.message);
        }
      }
      await notificarEstadoPedido(reg.pedido_ref, 'agendado');
    } else {
      const actualizado = await db.actualizarPorRef(req.params.ref, { estado: 'agendado', pagado_en: pagadoEn });
      if (actualizado && !actualizado.correo_enviado) {
        try {
          const r = await mailer.enviarNotificacion(actualizado);
          if (r.enviado) await db.actualizarPorRef(req.params.ref, { correo_enviado: true });
        } catch (e) {
          console.error('[mailer] Falló el envío de la notificación:', e.message);
        }
      }
      await notificarEstadoCliente(req.params.ref, 'agendado');
    }
  }
  volverPanel(req, res);
});

app.post('/admin/rechazar/:ref', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const reg = await db.obtenerPorRef(req.params.ref);
  if (reg && reg.estado === 'pendiente_verificacion') {
    if (reg.pedido_ref) {
      await db.actualizarPorPedido(reg.pedido_ref, { estado: 'rechazado' });
      await notificarEstadoPedido(reg.pedido_ref, 'rechazado');
    } else {
      await db.actualizarPorRef(req.params.ref, { estado: 'rechazado' });
      await notificarEstadoCliente(req.params.ref, 'rechazado');
    }
  }
  volverPanel(req, res);
});

app.post('/admin/eliminar/:ref', mismoOrigen, requiereAdmin, async function (req, res) {
  const reg = await db.obtenerPorRef(req.params.ref);
  if (!reg) {
    return res.redirect('/admin');
  }
  // Idempotencia: si ya está eliminado, redirigir sin error
  if (reg.eliminado_en) {
    return res.redirect('/admin');
  }
  // Las asistentes no pueden eliminar agendamientos ya marcados como realizados.
  if (reg.trabajo_hecho && req.session.rol !== 'admin') {
    return res.status(403).send('Solo el administrador puede eliminar un agendamiento marcado como realizado.');
  }
  await db.eliminarPorRef(req.params.ref);
  res.redirect('/admin');
});

app.post('/admin/restaurar/:ref', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const reg = await db.obtenerPorRef(req.params.ref);
  if (!reg) {
    return res.redirect('/admin?tab=eliminados');
  }
  // Idempotencia: si no está eliminado, redirigir sin error
  if (!reg.eliminado_en) {
    return res.redirect('/admin?tab=eliminados');
  }
  const restaurado = await db.restaurarPorRef(req.params.ref);
  // La recuperación ya está persistida; no esperar la confirmación SMTP.
  if (restaurado?.trabajo_hecho) colaAvisos.despertar();
  res.redirect('/admin?tab=eliminados');
});

app.post('/admin/eliminar-definitivo/:ref', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const reg = await db.obtenerPorRef(req.params.ref);
  if (!reg) {
    return res.redirect('/admin?tab=eliminados');
  }
  // Idempotencia: si ya no existe (fue eliminado definitivamente), redirigir sin error
  await db.eliminarDefinitivamentePorRef(req.params.ref);
  res.redirect('/admin?tab=eliminados');
});

/* ---------- Edición de pedidos (solo administrador) ---------- */
const ESTADOS_VALIDOS = ['pendiente_pago', 'pendiente_verificacion', 'agendado', 'rechazado'];

// El subtotal administrativo puede cambiar; el cobro Wompi firmado no.
// En históricos se conserva exactamente el importe almacenado, sin inferir
// comisiones ni reconstruir cotizaciones con el catálogo actual.
async function recalcularTotalPedido(pedidoRef) {
  if (!pedidoRef) return 0;
  const registros = await db.obtenerPorPedido(pedidoRef);
  const total = registros.reduce(function (s, r) { return s + (parseInt(r.precio_cop, 10) || 0); }, 0);
  const cambios = { pedido_total_servicios_cop: total };
  if (registros.every(r => r.metodo !== 'wompi')) cambios.pedido_total_cop = total;
  await db.actualizarPorPedido(pedidoRef, cambios);
  return total;
}

// El administrador puede corregir el servicio, su precio y el estado de pago.
app.get('/admin/adelanto/:ref', requiereAdmin, soloAdmin, async function (req, res) {
  const adelanto = await db.obtenerPorRef(req.params.ref);
  if (!adelanto) return res.status(404).send('Adelanto no encontrado.');
  if (!esRecargoAdelanto(adelanto)) return res.status(400).send('Este registro no es un adelanto independiente.');
  // Asociación e historial provienen de la misma lectura, incluso con otra sesión activa.
  const actual = adelanto.adelanto_servicio_ref || '';
  const candidatos = await db.candidatosAdelanto(adelanto.ref);
  const servicioActual = actual ? await db.obtenerPorRef(actual) : null;
  res.set('Cache-Control', 'no-store');
  res.send(templates.panelAdelanto({ adelanto, actual, candidatos, servicioActual }));
});

app.post('/admin/adelanto/:ref', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const b = req.body || {};
  if (typeof b.servicio_ref !== 'string' || typeof b.anterior !== 'string' ||
      b.servicio_ref.length > 200 || b.anterior.length > 200) {
    return res.status(400).send('Selecciona un servicio o la opción para desvincular.');
  }
  try {
    await db.vincularAdelanto(req.params.ref, b.servicio_ref.trim(), b.anterior, {
      usuario: req.session.usuario, usuario_id: req.session.usuario_id, rol: req.session.rol,
    });
    res.redirect('/admin?tab=agenda&tipo=todos&buscar=' + encodeURIComponent(req.params.ref) +
      '&ok=' + encodeURIComponent(b.servicio_ref ? 'Vinculación guardada' : 'Adelanto desvinculado'));
  } catch (e) {
    if (e.status) return res.status(e.status).type('text').send(e.message);
    throw e;
  }
});

app.post('/admin/editar/:ref', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const reg = await db.obtenerPorRef(req.params.ref);
  if (!reg) return res.status(404).send('Agendamiento no encontrado.');
  const b = req.body || {};
  const cambios = {};
  // Conservar también el cobro de individuales antiguos antes de editarlos.
  if (!reg.pedido_ref && reg.metodo === 'wompi' && reg.cobro_original_cop == null) {
    cambios.cobro_original_cop = reg.precio_cop;
  }
  if (['trabajo', 'lectura'].includes(b.tipo_servicio)) cambios.tipo_servicio = b.tipo_servicio;

  const producto = (b.producto || '').toString().trim();
  if (producto) cambios.producto = producto.slice(0, 200);

  if (b.precio_cop !== undefined && String(b.precio_cop).trim() !== '') {
    const precio = parseInt(b.precio_cop, 10);
    if (!isNaN(precio) && precio >= 0) {
      cambios.precio_cop = precio;
      cambios.precio_texto = '$' + precio.toLocaleString('es-CO') + ' COP';
    }
  }

  const estado = (b.estado || '').toString().trim();
  if (estado && ESTADOS_VALIDOS.indexOf(estado) !== -1) cambios.estado = estado;

  await db.actualizarPorRef(req.params.ref, cambios);

  // Actualiza solo la valoración administrativa, nunca el importe Wompi.
  if (reg.pedido_ref) await recalcularTotalPedido(reg.pedido_ref);

  volverPanel(req, res);
});

// Agrega un servicio a un agendamiento. Si era individual, lo convierte en un
// pedido para poder agrupar varios servicios bajo una misma referencia.
app.post('/admin/servicio/:ref', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const reg = await db.obtenerPorRef(req.params.ref);
  if (!reg) return res.status(404).send('Agendamiento no encontrado.');
  const b = req.body || {};
  const producto = (b.producto || '').toString().trim();
  const precio = parseInt(b.precio_cop, 10);
  if (!producto || isNaN(precio) || precio < 0) {
    return res.status(400).send('Datos del servicio incompletos.');
  }

  let pedidoRef = reg.pedido_ref;
  let totalCobro = reg.pedido_total_cop;
  if (!pedidoRef) {
    // No cambiar la referencia de un checkout Wompi ya emitido.
    pedidoRef = reg.metodo === 'wompi' ? reg.ref :
      'FRESA-PED-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
    totalCobro = reg.cobro_original_cop ?? reg.precio_cop;
    await db.actualizarPorRef(reg.ref, { pedido_ref: pedidoRef, pedido_total_cop: totalCobro });
  } else {
    // Todos los servicios del pedido deben llevar el mismo cobro, incluido el
    // añadido, ya que obtenerPorPedido puede devolverlo en primer lugar.
    const registros = await db.obtenerPorPedido(pedidoRef);
    totalCobro = registros[0].pedido_total_cop;
  }

  const nuevoRef = 'FRESA-' + Date.now() + '-' + Math.floor(Math.random() * 9999);
  await db.crearAgendamiento({
    ref: nuevoRef,
    // Un ajuste administrativo no constituye un nuevo pago.
    finanzas_compra: ingresos.sinCobro(),
    tipo_servicio: ['trabajo', 'lectura'].includes(b.tipo_servicio) ? b.tipo_servicio : tipoServicio(reg),
    producto: producto.slice(0, 200),
    precio_cop: precio,
    precio_usd: 0,
    precio_texto: '$' + precio.toLocaleString('es-CO') + ' COP',
    precio_original: '',
    descuento_pct: '',
    codigo_promo: '',
    metodo: reg.metodo || 'transferencia',
    cliente_id: reg.cliente_id || '',
    cliente_nombre: reg.cliente_nombre || '',
    contacto: reg.contacto || '',
    objetivo_nombre: (b.objetivo_nombre || '').toString().trim().slice(0, 200),
    objetivo_fecha_nac: '',
    objetivo_foto: '',
    comprobante: '',
    info_extra: (b.info_extra || '').toString().trim().slice(0, 2000),
    adelanto: false,
    estado: reg.estado || 'agendado',
    wompi_tx: '',
    // Servicio agregado manualmente por el admin: sin correo de pago automático.
    correo_enviado: true,
    pedido_ref: pedidoRef,
    pedido_total_cop: totalCobro,
    creado_en: new Date().toISOString(),
    pagado_en: reg.pagado_en || '',
  });
  await recalcularTotalPedido(pedidoRef);
  volverPanel(req, res);
});

/* ---------- Gestión de usuarios del panel (solo administrador) ---------- */
function errorUsuarios(req, res, mensaje, status = 400, campos) {
  if (req.accepts(['json', 'html']) === 'json') return res.status(status).json({ ok: false, error: mensaje, campos });
  return res.status(status).type('text').send(mensaje);
}

function usuariosGuardados(req, res, mensaje) {
  if (req.accepts(['json', 'html']) === 'json') return res.json({ ok: true, mensaje });
  return res.redirect('/admin?tab=usuarios&ok=' + encodeURIComponent(mensaje));
}

app.post('/admin/usuarios', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const b = req.body || {};
  const nombre = (b.nombre || '').toString().trim().slice(0, 120);
  const usuario = (b.usuario || '').toString().trim().toLowerCase();
  const password = (b.password || '').toString();
  const rol = b.rol || 'asistente';
  const email = notificaciones.normalizarCorreo(b.email);

  if (!/^[a-z0-9._-]{3,30}$/.test(usuario)) {
    return errorUsuarios(req, res, 'El usuario debe tener entre 3 y 30 caracteres: letras, números, punto, guion o guion bajo.');
  }
  if (password.length < 6) {
    return errorUsuarios(req, res, 'La contraseña debe tener al menos 6 caracteres.');
  }
  if (!notificaciones.rolValido(rol)) return errorUsuarios(req, res, 'Selecciona un rol válido.');
  if (email && !notificaciones.correoValido(email)) return errorUsuarios(req, res, 'Escribe un solo correo electrónico válido.', 400, { email: 'Correo no válido.' });
  if (await db.obtenerUsuarioAdmin(usuario)) {
    return errorUsuarios(req, res, 'Ya existe un usuario con ese nombre.');
  }
  const cred = hashearPassword(password);
  await db.crearUsuarioAdmin({
    id: 'usr-' + Date.now() + '-' + Math.floor(Math.random() * 9999),
    usuario: usuario,
    nombre: nombre || usuario,
    rol: rol,
    email: email,
    salt: cred.salt,
    hash: cred.hash,
    creado_en: new Date().toISOString(),
    ultimo_acceso: '',
  });
  return usuariosGuardados(req, res, 'Usuario creado');
});

app.post('/admin/usuarios/:id/correo', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const email = notificaciones.normalizarCorreo((req.body || {}).email);
  if (email && !notificaciones.correoValido(email)) return errorUsuarios(req, res, 'Escribe un solo correo electrónico válido.', 400, { email: 'Correo no válido.' });
  // Solo modifica el correo, nunca acepta rol, contraseña o permisos del formulario.
  const usuario = await db.actualizarUsuarioAdmin(req.params.id, { email });
  if (!usuario) return errorUsuarios(req, res, 'El usuario ya no existe.', 404);
  return usuariosGuardados(req, res, email ? 'Correo vinculado al usuario' : 'Correo desvinculado del usuario');
});

app.post('/admin/usuarios/eliminar/:id', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  // Un administrador no puede eliminar la propia cuenta con la que inició sesión.
  if (req.session.usuario_id && req.session.usuario_id === req.params.id) {
    return errorUsuarios(req, res, 'No puedes eliminar tu propia cuenta mientras la usas.');
  }
  await db.eliminarUsuarioAdmin(req.params.id);
  return usuariosGuardados(req, res, 'Usuario eliminado');
});

async function guardarDestinatario(req, res) {
  const b = req.body || {};
  const email = notificaciones.normalizarCorreo(b.email);
  if (!notificaciones.correoValido(email)) return errorUsuarios(req, res, 'Escribe un solo correo electrónico válido.', 400, { email: 'Correo no válido.' });
  if (!notificaciones.rolValido(b.rol)) return errorUsuarios(req, res, 'Selecciona un rol válido.', 400, { rol: 'Rol no válido.' });
  if (req.params.id && !await db.obtenerDestinatarioNotificaciones(req.params.id)) return errorUsuarios(req, res, 'El destinatario ya no existe.', 404);
  try {
    await db.guardarDestinatarioNotificaciones({
      id: req.params.id || 'dst-' + crypto.randomUUID(), email, rol: b.rol,
    });
  } catch (e) {
    if (e.code === '23505') return errorUsuarios(req, res, 'Este correo ya está en los destinatarios adicionales. Edita el existente.', 409, { email: 'Este correo ya existe.' });
    throw e;
  }
  return usuariosGuardados(req, res, 'Destinatario guardado');
}

app.post('/admin/notificaciones', mismoOrigen, requiereAdmin, soloAdmin, guardarDestinatario);
app.post('/admin/notificaciones/:id', mismoOrigen, requiereAdmin, soloAdmin, guardarDestinatario);
app.post('/admin/notificaciones/:id/eliminar', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  if (!await db.eliminarDestinatarioNotificaciones(req.params.id)) return errorUsuarios(req, res, 'El destinatario ya no existe.', 404);
  return usuariosGuardados(req, res, 'Destinatario eliminado');
});

/* ---------- Gestión del catálogo (solo administrador) ---------- */
function datosCatalogo(body, existente) {
  const b = body || {};
  const tipo = b.tipo;
  const nombre = String(b.nombre || '').trim().slice(0, 160);
  const descripcion = String(b.descripcion || '').trim().slice(0, 2500);
  const seccion = String(b.seccion || '').trim().slice(0, 100);
  const icono = String(b.icono || '').trim().slice(0, 12) || (tipo === 'hechizo' ? '✦' : '✩');
  const precioCop = Number(b.precio_cop);
  const precioUsd = Number(String(b.precio_usd || '0').replace(',', '.'));
  const orden = Number(b.orden);
  const campos = {};
  if (!['hechizo', 'lectura'].includes(tipo)) campos.tipo = 'Selecciona hechizo o lectura.';
  if (!nombre) campos.nombre = 'Escribe un nombre.';
  if (!descripcion) campos.descripcion = 'Escribe una descripción.';
  if (!seccion) campos.seccion = 'Selecciona o escribe una sección.';
  if (!Number.isSafeInteger(precioCop) || precioCop < 1000) campos.precio_cop = 'El precio COP debe ser un entero de al menos 1.000.';
  if (!Number.isFinite(precioUsd) || precioUsd < 0 || Math.abs(precioUsd * 100 - Math.round(precioUsd * 100)) > 0.00001) campos.precio_usd = 'Escribe un precio USD válido con máximo dos decimales.';
  if (!Number.isInteger(orden) || orden < 0 || orden > 9999) campos.orden = 'El orden debe ser un entero entre 0 y 9999.';
  if (Object.keys(campos).length) {
    return { error: Object.values(campos).join(' '), campos };
  }
  return {
    item: {
      tipo: tipo,
      nombre: nombre,
      descripcion: descripcion,
      seccion: seccion,
      icono: icono,
      precio_cop: precioCop,
      precio_usd: precioUsd,
      orden: orden,
      activo: existente ? existente.activo !== false : true,
      clave: existente && existente.clave ? existente.clave : claveCatalogo(nombre),
      actualizado_en: new Date().toISOString(),
    },
  };
}

function errorCatalogo(req, res, mensaje, status, campos) {
  if (req.accepts(['json', 'html']) === 'json') return res.status(status || 400).json({ ok: false, error: mensaje, campos });
  // Progressive fallback: render the submitted values, not a dead-end text page.
  return res.status(status || 400).send(templates.adminDashboard({
    rol: req.session.rol, tabActiva: 'catalogo', cargaPorPestana: true,
    catalogoError: mensaje, catalogoBorrador: req.body, catalogoEdicion: req.params.id || '',
  }));
}

function catalogoGuardado(req, res, mensaje) {
  if (req.accepts(['json', 'html']) === 'json') return res.json({ ok: true, mensaje });
  res.redirect('/admin?tab=catalogo&ok=' + encodeURIComponent(mensaje));
}

function actorCatalogo(req) {
  return { usuario: req.session.usuario, usuario_id: req.session.usuario_id, rol: req.session.rol };
}

function accesoPrecios(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!req.session?.admin) return res.status(401).json({ ok: false, error: 'Inicia sesión para administrar precios.' });
  if (req.session.rol !== 'admin') return res.status(403).json({ ok: false, error: 'Solo los administradores pueden modificar precios.' });
  next();
}

app.get('/admin/catalogo/precios', accesoPrecios, async function (req, res) {
  res.json({ ok: true, items: catalogoPrecios.listar(ORIGINALES_PRECIOS, await db.listarCatalogo()) });
});

app.post('/admin/catalogo/precios/preview', mismoOrigen, accesoPrecios, async function (req, res) {
  try {
    const items = catalogoPrecios.listar(ORIGINALES_PRECIOS, await db.listarCatalogo());
    const cambios = catalogoPrecios.planificar(items, req.body?.cambios);
    const usuario = req.session.usuario_id || req.session.usuario;
    const firma = confirmarPrecios.crear(cambios, usuario);
    res.json({ ok: true, ...firma, total: cambios.length, cambios: cambios.map(c => {
      const item = items.find(i => i.id === c.id);
      return { id: c.id, nombre: item.nombre, antes: { precio_cop: item.precio_cop, precio_usd: item.precio_usd },
        despues: { precio_cop: c.precio_cop, precio_usd: c.precio_usd } };
    }) });
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'No se pudo preparar la vista previa.' }); }
});

app.post('/admin/catalogo/precios/aplicar', mismoOrigen, accesoPrecios, async function (req, res) {
  try {
    const cambios = confirmarPrecios.validar(req.body?.token, req.session.usuario_id || req.session.usuario);
    const actualizados = await db.actualizarPreciosCatalogo(cambios, ORIGINALES_PRECIOS, actorCatalogo(req));
    indexCache = null;
    // Las compras resuelven el precio autorizado desde la base, no desde caché.
    await refrescarCatalogoValidado();
    res.json({ ok: true, actualizados });
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'No se pudieron actualizar los precios. Recarga para comprobar su estado.' }); }
});

app.post('/admin/catalogo', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const validado = datosCatalogo(req.body);
  if (validado.error) return errorCatalogo(req, res, validado.error, 400, validado.campos);
  const item = Object.assign(validado.item, {
    id: 'cat-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
    creado_en: new Date().toISOString(),
  });
  // Duplicate display names must not overwrite each other's promotion key.
  item.clave += '-' + item.id;
  await db.guardarCatalogoItem(item, actorCatalogo(req));
  await refrescarCatalogoValidado();
  indexCache = null;
  catalogoGuardado(req, res, 'Servicio creado correctamente');
});

app.post('/admin/catalogo/:id', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const existente = await db.obtenerCatalogoPorId(req.params.id);
  if (!existente) return errorCatalogo(req, res, 'Servicio no encontrado.', 404);
  if (existente.origen === 'original') return errorCatalogo(req, res, 'Usa el editor de precios para los servicios originales.', 400);
  const validado = datosCatalogo(req.body, existente);
  if (validado.error) return errorCatalogo(req, res, validado.error, 400, validado.campos);
  const actualizado = await db.actualizarCatalogoItem(req.params.id, validado.item, actorCatalogo(req));
  if (!actualizado) return errorCatalogo(req, res, 'Servicio no encontrado.', 404);
  await refrescarCatalogoValidado();
  indexCache = null;
  catalogoGuardado(req, res, 'Servicio actualizado');
});

app.post('/admin/catalogo/:id/estado', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const existente = await db.obtenerCatalogoPorId(req.params.id);
  if (!existente) return errorCatalogo(req, res, 'Servicio no encontrado.', 404);
  if (existente.origen === 'original') return errorCatalogo(req, res, 'No se puede ocultar el catálogo original desde esta acción.', 400);
  const actualizado = await db.actualizarCatalogoItem(req.params.id, {}, actorCatalogo(req), 'estado');
  if (!actualizado) return errorCatalogo(req, res, 'Servicio no encontrado.', 404);
  await refrescarCatalogoValidado();
  indexCache = null;
  catalogoGuardado(req, res, actualizado.activo ? 'Servicio publicado' : 'Servicio ocultado');
});

app.post('/admin/catalogo/:id/eliminar', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const existente = await db.obtenerCatalogoPorId(req.params.id);
  if (existente?.origen === 'original') return errorCatalogo(req, res, 'No se puede eliminar el catálogo original desde esta acción.', 400);
  const eliminado = await db.eliminarCatalogoItem(req.params.id, actorCatalogo(req));
  if (!eliminado) return errorCatalogo(req, res, 'Servicio no encontrado.', 404);
  await refrescarCatalogoValidado();
  indexCache = null;
  catalogoGuardado(req, res, 'Servicio eliminado');
});

/* ---------- Gestión de promociones (panel admin) ---------- */
function leerObjetivo(body) {
  // 'todos' o una lista de claves de hechizos.
  if ((body.objetivo_tipo || '') === 'especificos') {
    let claves = body.hechizos || [];
    if (!Array.isArray(claves)) claves = [claves];
    claves = claves.map(function (c) { return String(c).trim().toLowerCase(); })
      .filter(function (c) { return c && HECHIZOS.mapa[c]; });
    if (claves.length) return claves;
  }
  return 'todos';
}

app.post('/admin/promo', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const b = req.body || {};
  const pct = parseInt(b.porcentaje, 10);
  const desde = (b.desde || '').toString().trim();
  const hasta = (b.hasta || '').toString().trim();
  if (!pct || pct < 1 || pct > 100 || !desde || !hasta) {
    return res.status(400).send('Datos de la promoción incompletos.');
  }
  await db.crearPromo({
    id: 'promo-' + Date.now() + '-' + Math.floor(Math.random() * 9999),
    porcentaje: pct,
    desde: desde,
    hasta: hasta,
    objetivo: leerObjetivo(b),
    activa: true,
    creado_en: new Date().toISOString(),
  });
  res.redirect('/admin');
});

app.post('/admin/promo/eliminar/:id', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  await db.eliminarPromo(req.params.id);
  res.redirect('/admin');
});

// Solo el administrador puede generar/eliminar códigos promocionales.
app.post('/admin/codigo', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  const b = req.body || {};
  const codigo = (b.codigo || '').toString().trim();
  const pct = parseInt(b.porcentaje, 10);
  const desde = (b.desde || '').toString().trim();
  const hasta = (b.hasta || '').toString().trim();
  if (!codigo || !pct || pct < 1 || pct > 100 || !desde || !hasta) {
    return res.status(400).send('Datos del código incompletos.');
  }
  const limiteUsos = Math.max(0, parseInt(b.limite_usos, 10) || 0);
  await db.crearCodigo({
    id: 'cod-' + Date.now() + '-' + Math.floor(Math.random() * 9999),
    codigo: codigo,
    porcentaje: pct,
    desde: desde,
    hasta: hasta,
    objetivo: leerObjetivo(b),
    limite_usos: limiteUsos,
    activo: true,
    creado_en: new Date().toISOString(),
  });
  res.redirect('/admin');
});

app.post('/admin/codigo/eliminar/:id', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  await db.eliminarCodigo(req.params.id);
  res.redirect('/admin');
});

app.get('/admin/foto/:nombre', requiereAdmin, function (req, res) {
  const nombre = path.basename(req.params.nombre);
  const ruta = path.join(db.UPLOADS_DIR, nombre);
  if (!ruta.startsWith(db.UPLOADS_DIR) || !fs.existsSync(ruta)) {
    return res.status(404).send('No encontrada');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.sendFile(ruta);
});

/* ---------- Evidencia del trabajo ---------- */
// El administrador sube imágenes + notas de la evidencia y (si el cliente está
// registrado) se le envían por correo. Siempre queda un enlace público con token
// para poder compartirlo también por Telegram.
const subirEvidencia = cargaProtegida(upload.array('fotos', 10));
app.post('/admin/evidencia/:ref/no-recibida', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  res.set('Cache-Control', 'no-store');
  const { operacion, gestion, contacto_confirmado } = req.body || {};
  const uuid = valor => typeof valor === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(valor);
  if (!uuid(operacion) || !uuid(gestion) || contacto_confirmado !== 'si') {
    return res.status(400).send('Indica una operación y gestión válidas y confirma que el cliente informó que no recibió esta evidencia.');
  }
  try {
    const resultado = await db.registrarNoRecepcionEvidencia(req.params.ref, operacion, gestion, actorCatalogo(req));
    if (!resultado) return res.status(404).send('Operación de evidencia no encontrada.');
    return res.redirect(303, '/admin?tab=correos_evidencia&ok=' + encodeURIComponent(
      resultado.repetida ? 'Esta gestión ya estaba registrada; se conservó su cuenta y fecha originales.'
        : 'Gestión registrada: el cliente informó que no recibió la evidencia. Sigue pendiente de revisión. No se reenvió ningún correo ni foto.'));
  } catch (e) {
    console.error('[evidencia] No se pudo registrar la gestión:', e.message);
    return res.status(e.status || 500).send(e.status ? e.message : 'No se pudo guardar la gestión. Consulta la lista antes de volver a intentarlo.');
  }
});

app.post('/admin/evidencia/:ref/verificar-recepcion', mismoOrigen, requiereAdmin, soloAdmin, async function (req, res) {
  res.set('Cache-Control', 'no-store');
  const clave = req.body?.operacion;
  if (typeof clave !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clave) ||
      req.body?.recepcion_confirmada !== 'si') {
    return res.status(400).send('Indica una operación válida y confirma que verificaste la recepción con el cliente.');
  }
  try {
    const resultado = await db.verificarRecepcionEvidencia(req.params.ref, clave, actorCatalogo(req));
    if (!resultado) return res.status(404).send('Operación de evidencia no encontrada.');
    return res.redirect(303, '/admin?tab=correos_evidencia&ev_vista=verificadas&ok=' +
      encodeURIComponent(resultado.repetida ? 'La recepción ya estaba verificada; se conservó la confirmación original.' : 'Recepción verificada con el cliente. No se reenvió ningún correo ni foto.'));
  } catch (e) {
    console.error('[evidencia] No se pudo registrar la verificación:', e.message);
    return res.status(e.status || 500).send(e.status ? e.message : 'No se pudo guardar la verificación. Consulta la lista antes de volver a intentarlo.');
  }
});

app.post('/admin/evidencia/:ref', mismoOrigen, requiereAdmin, soloAdmin, function (req, res) {
  subirEvidencia(req, res, async function (err) {
    const archivos = req.files || [];
    function limpiarNuevas() {
      archivos.forEach(function (f) {
        try { fs.unlinkSync(path.join(db.UPLOADS_DIR, f.filename)); } catch (_) { /* Ya eliminado por multer. */ }
      });
    }
    if (err) {
      limpiarNuevas();
      console.error('[evidencia] Error al subir:', err.message);
      return res.status(400).json({ ok: false, error: 'No se pudo subir la evidencia: ' + err.message });
    }
    let guardadoIntentado = false;
    try {
      const ref = req.params.ref;
      const clave = req.body && req.body.operacion;
      if (typeof clave !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clave)) {
        limpiarNuevas();
        return res.status(400).json({ ok: false, error: 'Falta una clave de envío válida. Recarga el panel antes de enviar evidencia.' });
      }
      const nuevas = archivos.map(function (f) { return f.filename; });
      const notas = ((req.body && req.body.notas) || '').toString().trim().slice(0, 2000);
      // El nombre temporal cambia en un reintento; la huella usa el contenido.
      const hashes = await Promise.all(archivos.map(async function (f) {
        const hash = crypto.createHash('sha256');
        for await (const chunk of fs.createReadStream(path.join(db.UPLOADS_DIR, f.filename))) hash.update(chunk);
        return hash.digest('hex');
      }));
      const huella = crypto.createHash('sha256').update(JSON.stringify([notas, hashes])).digest('hex');
      guardadoIntentado = true;
      const resultado = await db.guardarEvidencia(ref, clave, huella, nuevas, notas);
      if (!resultado) {
        limpiarNuevas();
        return res.status(404).json({ ok: false, error: 'Trabajo no encontrado.' });
      }
      if (resultado.repetida) limpiarNuevas();
      else {
        let correo = 'no_confirmado';
        try {
          const to = await emailDelCliente(resultado.registro);
          if (to) {
            const envio = await mailer.enviarEvidenciaCliente(resultado.registro, to,
              nuevas.map(n => path.join(db.UPLOADS_DIR, n)), baseUrlDe(req));
            correo = envio && envio.enviado === false ? 'no_confirmado' : 'enviado';
          } else correo = 'sin_destinatario';
        } catch (e) {
          console.error('[mailer] Falló el envío de la evidencia:', e.message);
        }
        await db.finalizarCorreoEvidencia(ref, clave, correo);
        resultado.operacion.correo = correo;
      }
      const correo = resultado.operacion.correo;
      const mensaje = correo === 'enviado' ? 'Evidencia guardada y correo enviado.'
        : correo === 'sin_destinatario' ? 'Evidencia guardada. El cliente no tiene correo; comparte el enlace de evidencia.'
          : 'Evidencia guardada. El correo está en proceso o no se pudo confirmar. Reintentar esta operación no lo reenviará; verifica su recepción antes de iniciar un envío nuevo.';
      if (req.get('accept') === 'application/json') return res.json({
        ok: true, operacion: clave, repetida: resultado.repetida, correo, mensaje,
      });
      volverPanel(req, res);
    } catch (e) {
      // Tras un error de conexión el COMMIT puede haber ocurrido: no borrar
      // archivos que ya podrían pertenecer a la primera operación guardada.
      if (!guardadoIntentado || e.status === 409) limpiarNuevas();
      console.error('[evidencia]', e);
      res.status(e.status || 500).json({ ok: false, error: e.status ? e.message :
        'No se pudo confirmar el envío. Reintenta la misma operación, sin iniciar una nueva.' });
    }
  });
});

// Página pública de la evidencia (protegida por un token en la URL).
app.get('/evidencia/:ref/:token', async function (req, res) {
  const reg = await db.obtenerPorRef(req.params.ref);
  if (!reg || !reg.evidencia_token || reg.evidencia_token !== req.params.token) {
    return res.status(404).send('Evidencia no encontrada.');
  }
  res.send(templates.paginaEvidencia(reg, baseUrlDe(req)));
});

// Imagen de evidencia servida públicamente solo con el token correcto.
app.get('/evidencia-foto/:ref/:token/:nombre', async function (req, res) {
  const reg = await db.obtenerPorRef(req.params.ref);
  if (!reg || !reg.evidencia_token || reg.evidencia_token !== req.params.token) {
    return res.status(404).send('No encontrada');
  }
  const nombre = path.basename(req.params.nombre);
  if (!Array.isArray(reg.evidencia_fotos) || reg.evidencia_fotos.indexOf(nombre) === -1) {
    return res.status(404).send('No encontrada');
  }
  const ruta = path.join(db.UPLOADS_DIR, nombre);
  if (!ruta.startsWith(db.UPLOADS_DIR) || !fs.existsSync(ruta)) {
    return res.status(404).send('No encontrada');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.sendFile(ruta);
});

/* ---------- Salud del servicio (para CapRover / balanceador) ---------- */
// Comprueba que la conexión a PostgreSQL responde. Se usa en el health check
// del contenedor para las actualizaciones sin downtime (rolling update).
app.get('/healthz', async function (req, res) {
  try {
    await db.verificarConexion();
    res.status(200).json({ ok: true });
  } catch (e) {
    console.error('[healthz]', e.message);
    res.status(503).json({ ok: false });
  }
});

/* ---------- Sitio estático ---------- */
// En desarrollo se desactiva la caché para que los cambios en HTML/CSS/JS se vean
// de inmediato (en producción se conserva la caché normal por rendimiento).
if (process.env.NODE_ENV !== 'production') {
  app.use(function (req, res, next) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });
}
app.use('/assets', express.static(path.join(ROOT, 'assets'), {
  setHeaders: function (res, archivo) {
    if (archivo.endsWith('.js')) res.setHeader('Cache-Control', 'no-store');
  },
}));

/* ---------- SEO: URL base, index con canónica, robots.txt y sitemap.xml ---------- */
// La URL base se toma de PUBLIC_URL si está definida; si no, del host de la
// petición. Se usa para la etiqueta canónica, Open Graph y datos estructurados.
// Para evitar envenenamiento de cabeceras (Host / X-Forwarded-Proto) en las
// URLs canónicas y del sitemap, se valida el host y el protocolo; en
// producción lo recomendado es fijar PUBLIC_URL (p. ej. https://midominio.com).
function urlBase(req) {
  const fija = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (fija) return fija;
  let proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .split(',')[0].trim().toLowerCase();
  if (proto !== 'http' && proto !== 'https') proto = 'https';
  const host = String(req.get('host') || '').trim();
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i.test(host)) {
    return proto + '://localhost:' + (process.env.PORT || 5000);
  }
  return proto + '://' + host;
}

let indexCache = null;
function renderServicio(item) {
  const tipo = item.tipo;
  const cop = (parseInt(item.precio_cop, 10) || 0).toLocaleString('es-CO');
  const usd = Number(item.precio_usd) || 0;
  const usdTexto = usd > 0 ? ' (<u>' + templates.escaparHtml(formatUsd(usd)) + ' USD</u>)' : '';
  const claveAttr = tipo === 'hechizo'
    ? ' data-hechizo-clave="' + templates.escaparHtml(item.clave || claveCatalogo(item.nombre)) + '"' : '';
  return '<span class="p catalogo-servicio" data-catalogo-id="' + templates.escaparHtml(item.id) +
    '" data-catalogo-nombre="' + templates.escaparHtml(item.nombre) + '"' + claveAttr + '><strong>' +
    templates.escaparHtml(item.icono || (tipo === 'hechizo' ? '✦' : '✩')) + ' ' +
    templates.escaparHtml(item.nombre) + '</strong><br /><strong><em>$' + cop + usdTexto + '</em></strong><br />' +
    templates.escaparHtml(item.descripcion).replace(/\n/g, '<br />') + '</span>';
}

function renderCatalogoDinamico(items, tipo) {
  const lista = (items || []).filter(function (item) { return item.tipo === tipo; });
  if (!lista.length) return '';
  const grupos = Object.create(null);
  lista.forEach(function (item) {
    const seccion = String(item.seccion || (tipo === 'hechizo' ? 'Nuevos hechizos' : 'Nuevas lecturas')).trim();
    if (!grupos[seccion]) grupos[seccion] = [];
    grupos[seccion].push(item);
  });
  return Object.keys(grupos).map(function (seccion) {
    const spans = grupos[seccion].map(renderServicio).join('');
    return '<p class="text-component catalogo-dinamico-titulo"><strong><span style="color:#F0A3C3">｡ ˚ ︶︶ꔫ</span> ' +
      templates.escaparHtml(seccion) + ' <span style="color:#F0A3C3">ꔫ︶︶ ₊ ˚</span></strong></p>' +
      '<p class="text-component catalogo-dinamico-items">' + spans + '</p>';
  }).join('');
}

async function enviarIndex(req, res, status) {
  try {
    if (indexCache === null || process.env.NODE_ENV !== 'production') {
      indexCache = versionarScripts(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'), ROOT);
    }
    const catalogo = await db.listarCatalogoActivo();
    const integrado = catalogoUtil.integrar(indexCache, catalogo, renderServicio, renderCatalogoDinamico);
    const html = pausaAgendamiento.inyectarEnHtml(
      catalogoPrecios.aplicarHtml(integrado, ORIGINALES_PRECIOS, catalogo)
        .split('__BASE_URL__').join(urlBase(req))
    );
    res.set('Cache-Control', 'no-store');
    res.status(status || 200).type('html').send(html);
  } catch (e) {
    console.error('[catalogo publico]', e.message);
    res.status(503).type('html').send('<h1>Catálogo temporalmente no disponible</h1><p>Inténtalo de nuevo en unos momentos.</p>');
  }
}

app.get('/', async function (req, res) {
  await enviarIndex(req, res, 200);
});

app.get('/robots.txt', function (req, res) {
  res.type('text/plain').send(
    'User-agent: *\n' +
    'Allow: /\n' +
    'Disallow: /admin\n' +
    'Disallow: /api/\n' +
    '\n' +
    'Sitemap: ' + urlBase(req) + '/sitemap.xml\n'
  );
});

app.get('/sitemap.xml', function (req, res) {
  const base = urlBase(req);
  const hoy = new Date().toISOString().slice(0, 10);
  res.type('application/xml').send(
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    '  <url><loc>' + base + '/</loc><lastmod>' + hoy + '</lastmod><changefreq>weekly</changefreq><priority>1.0</priority></url>\n' +
    '</urlset>\n'
  );
});

app.use(function (req, res) {
  enviarIndex(req, res, 404);
});

/* ---------- Reconciliación de pagos Wompi "huérfanos" ---------- */
// Un pago puede quedar en pendiente_pago sin agendarse si el cliente cerró la
// pestaña antes de volver a /gracias o /pedido, o si el webhook de Wompi no
// llegó (caída de red, endpoint no configurado en el dashboard, etc.). Este
// job busca esos pendientes por REFERENCIA en la API de Wompi (sin depender de
// un id de transacción que nunca se guardó) y los agenda si ya fueron
// aprobados. Corre periódicamente y también justo antes de la limpieza por
// antigüedad, para no borrar jamás un pedido que en realidad sí fue pagado.
// Intenta agendar una referencia probando TODAS sus transacciones aprobadas (no
// solo la primera): si hubiera una aprobada anómala con monto distinto,
// confirmarPago* la rechaza por monto y se sigue con la siguiente aprobada
// válida, en vez de quedarse atascado en la primera. Devuelve true solo si el
// pago quedó recién agendado en esta pasada.
async function agendarDesdeTransacciones(referencia, txs, esPedido) {
  const aprobadas = txs.filter(function (t) { return t && t.status === 'APPROVED'; });
  for (const tx of aprobadas) {
    const r = esPedido
      ? await confirmarPagoPedido(referencia, tx.id)
      : await confirmarPagoRef(referencia, tx.id);
    if (r.yaAgendado) return false; // ya estaba agendado; nada nuevo que contar
    if (r.agendado) return true;    // recuperado en esta pasada
  }
  return false;
}

// Marca 'rechazado' un pendiente cuyo(s) intento(s) de pago terminaron en fallo
// definitivo. Solo lo hace si NINGÚN intento fue aprobado ni sigue pendiente:
// así no descarta un pago que aún podría completarse (PENDING) ni uno aprobado
// con monto anómalo (ese se deja para revisión manual). Reutiliza confirmarPago*,
// que reverifica la transacción contra Wompi antes de marcar nada.
async function marcarRechazadoDesdeTransacciones(referencia, txs, esPedido) {
  const estados = txs.map(function (t) { return t && t.status; });
  const hayAprobada = estados.indexOf('APPROVED') !== -1;
  const hayPendiente = estados.indexOf('PENDING') !== -1;
  const fallida = txs.find(function (t) {
    return t && ['DECLINED', 'ERROR', 'VOIDED'].indexOf(t.status) !== -1;
  });
  if (hayAprobada || hayPendiente || !fallida) return false;
  const r = esPedido
    ? await confirmarPagoPedido(referencia, fallida.id)
    : await confirmarPagoRef(referencia, fallida.id);
  return !!r.rechazado;
}

// Guarda la promesa de la pasada en curso (no un booleano): si otra tarea llama
// mientras se ejecuta, recibe la MISMA promesa y espera a que termine de verdad,
// para que la limpieza no borre antes de que la reconciliación complete.
let reconciliacionEnCurso = null;
function reconciliarPagosPendientes() {
  if (reconciliacionEnCurso) return reconciliacionEnCurso;
  reconciliacionEnCurso = ejecutarReconciliacion().finally(function () {
    reconciliacionEnCurso = null;
  });
  return reconciliacionEnCurso;
}

// Devuelve { agendados, rechazados, huboFallos }. huboFallos=true si alguna
// consulta a Wompi no se pudo resolver, hay discrepancias o hay pagos PENDING:
// en esos casos la limpieza NO debe borrar registros potencialmente pagados.
async function ejecutarReconciliacion() {
  const resultado = { agendados: 0, rechazados: 0, huboFallos: false };
  try {
    const pendientes = await db.listarPendientesPagoWompi();
    const pedidosVistos = {};
    for (const reg of pendientes) {
      const esPedido = !!reg.pedido_ref;
      const referencia = esPedido ? reg.pedido_ref : reg.ref;
      if (esPedido) {
        if (pedidosVistos[referencia]) continue;
        pedidosVistos[referencia] = true;
      }
      try {
        const txs = await buscarTransaccionesPorReferencia(referencia);
        if (txs === null) { resultado.huboFallos = true; continue; }
        const agendado = await agendarDesdeTransacciones(referencia, txs, esPedido);
        if (agendado) { resultado.agendados++; continue; }
        // No hubo pago aprobado: si el/los intento(s) terminaron en fallo
        // definitivo, se marca 'rechazado' para que no quede en "pendiente_pago".
        const rechazado = await marcarRechazadoDesdeTransacciones(referencia, txs, esPedido);
        if (rechazado) resultado.rechazados++;
        else if (txs.length) {
          // Una aprobación no confirmada (discrepancia) o un pago PENDING no
          // equivalen a ausencia de pago, ni siquiera después de 48 horas.
          resultado.huboFallos = true;
          wompi.registrar('reconciliacion_sin_resolver');
        }
      } catch (e) {
        resultado.huboFallos = true;
        wompi.registrar('reconciliacion_error', { motivo: e.codigo || 'error_interno' });
      }
    }
    if (resultado.agendados > 0) {
      console.log('[reconciliacion] ' + resultado.agendados + ' pago(s) recuperado(s) y agendado(s).');
    }
    if (resultado.rechazados > 0) {
      console.log('[reconciliacion] ' + resultado.rechazados + ' pago(s) fallido(s) marcado(s) como rechazado(s).');
    }
  } catch (e) {
    resultado.huboFallos = true;
    wompi.registrar('reconciliacion_error', { motivo: e.codigo || 'error_interno' });
  }
  wompi.registrar('reconciliacion_finalizada', resultado);
  return resultado;
}

/* ---------- Limpieza automática de agendamientos sin pago (>48h) ---------- */
async function limpiarPendientes() {
  // Independiente de Wompi: si pagos no responde, aún se pueden liberar cargas
  // sin referencia. Una falla SQL nunca se interpreta como cero referencias.
  try {
    const informe = await db.limpiarUploadsHuerfanos({ simular: false });
    console.log('[uploads] Limpieza:', JSON.stringify(informe));
  } catch (e) {
    console.error('[uploads] Limpieza omitida:', e.message);
  }
  try {
    // Reconcilia primero: nunca se debe borrar un pedido que Wompi ya aprobó.
    const rec = await reconciliarPagosPendientes();
    // Si no se pudo verificar todo contra Wompi, se aborta el borrado de este
    // ciclo (se reintenta en el siguiente): mejor conservar un pendiente de más
    // una hora que borrar un pago real durante una caída de la API de Wompi.
    if (rec && rec.huboFallos) {
      console.warn('[limpieza] Borrado omitido: no se pudo verificar todos los pagos en Wompi; se reintentará en el próximo ciclo.');
      return;
    }
    const n = await db.eliminarPendientesAntiguos(48);
    if (n > 0) console.log('[limpieza] ' + n + ' agendamiento(s) sin pago eliminados (>48h).');
  } catch (e) {
    console.error('[limpieza]', e.message);
  }
}

/* ---------- Vencimientos de entrega y seguimientos posteriores ---------- */
const procesarSeguimientos = crearProcesadorSeguimientos({ db, mailer });

// Referencias que se limpian durante el apagado ordenado (graceful shutdown).
let servidor = null;
let intervaloLimpieza = null;
let intervaloSeguimientos = null;
let intervaloReconciliacion = null;
let apagando = false;
// Promesas de las tareas en segundo plano en curso; el apagado las espera para
// no cortar una escritura a PostgreSQL a mitad de camino.
let tareaLimpieza = Promise.resolve();
let tareaSeguimientos = Promise.resolve();
let tareaReconciliacion = Promise.resolve();
const colaAvisos = crearColaAvisos(db, mailer);

function lanzarLimpieza() {
  tareaLimpieza = limpiarPendientes().catch(function (e) { console.error('[limpieza]', e.message); });
  return tareaLimpieza;
}
function lanzarSeguimientos() {
  tareaSeguimientos = procesarSeguimientos().catch(function (e) { console.error('[seguimiento]', e.message); });
  return tareaSeguimientos;
}
function lanzarReconciliacion() {
  tareaReconciliacion = reconciliarPagosPendientes().catch(function (e) { console.error('[reconciliacion]', e.message); });
  return tareaReconciliacion;
}

async function iniciar() {
  const preview = process.env.FRESA_PREVIEW === '1' && process.env.NODE_ENV !== 'production';
  // 1) Prepara el esquema en PostgreSQL y migra los datos del JSON solo si las
  //    tablas están vacías (idempotente: no duplica ni sobrescribe nada).
  // El preview puede compartir la base de CapRover: no migrar ni ejecutar
  // limpieza, conciliación o notificaciones automáticas desde desarrollo.
  if (!preview) await db.init();
  await refrescarCatalogoValidado();

  // 2) Levanta el servidor HTTP.
  servidor = app.listen(PORT, '0.0.0.0', function () {
    console.log('Fresatanika escuchando en el puerto ' + PORT);
    console.log('Datos en: ' + db.DATA_DIR);
    wompi.registrar('configuracion', wompi.configuracion());
    if (preview) {
      console.log('[preview] Sin migraciones ni tareas automáticas; los cambios manuales siguen usando la base configurada.');
      return;
    }
    if (!process.env.SMTP_PASS) console.warn('Aviso: SMTP_PASS no está configurado; las notificaciones por correo están desactivadas.');
    colaAvisos.iniciar();
    lanzarLimpieza();
    intervaloLimpieza = setInterval(lanzarLimpieza, 60 * 60 * 1000);
    lanzarSeguimientos();
    intervaloSeguimientos = setInterval(lanzarSeguimientos, 6 * 60 * 60 * 1000);
    // Reconciliación de pagos Wompi cada 15 minutos: agenda cualquier pago
    // aprobado que se haya quedado sin confirmar por el regreso web o el
    // webhook, mucho antes de que la limpieza de 48h pudiera borrarlo.
    lanzarReconciliacion();
    intervaloReconciliacion = setInterval(lanzarReconciliacion, 15 * 60 * 1000);
  });
}

// Apagado ordenado: deja de aceptar conexiones nuevas, termina las tareas
// programadas y cierra el pool de PostgreSQL. Permite actualizaciones sin
// downtime (rolling update) con varias instancias detrás del balanceador.
async function apagar(senal) {
  if (apagando) return;
  apagando = true;
  console.log('[apagado] Señal ' + senal + ' recibida; cerrando ordenadamente...');
  if (intervaloLimpieza) clearInterval(intervaloLimpieza);
  if (intervaloSeguimientos) clearInterval(intervaloSeguimientos);
  if (intervaloReconciliacion) clearInterval(intervaloReconciliacion);
  const cierreAvisos = colaAvisos.detener();

  const cerrarHttp = new Promise(function (resolve) {
    if (!servidor) return resolve();
    servidor.close(function () { resolve(); });
  });
  // Si algo se queda colgado, se fuerza la salida a los 10 s.
  const limite = setTimeout(function () {
    console.error('[apagado] Tiempo de espera agotado; salida forzada.');
    process.exit(1);
  }, 10000);
  limite.unref();

  try {
    await cerrarHttp;
    // Espera a que terminen las tareas en segundo plano ya en curso antes de
    // cerrar el pool, para no cortar una escritura a mitad.
    await Promise.allSettled([tareaLimpieza, tareaSeguimientos, tareaReconciliacion, cierreAvisos]);
    await db.cerrar();
    console.log('[apagado] Cierre completo.');
    clearTimeout(limite);
    process.exit(0);
  } catch (e) {
    console.error('[apagado]', e.message);
    process.exit(1);
  }
}

// Solo arranca el servidor HTTP cuando este archivo se ejecuta directamente
// (node server.js). Si se importa desde otro proceso (p. ej. el script de
// conciliación scripts/conciliar-pendientes.js), NO levanta el servidor ni las
// tareas programadas: solo expone las funciones reutilizables.
if (require.main === module) {
  process.on('SIGTERM', function () { apagar('SIGTERM'); });
  process.on('SIGINT', function () { apagar('SIGINT'); });

  iniciar().catch(function (e) {
    console.error('[inicio] No se pudo arrancar el servidor:', e);
    process.exit(1);
  });
}

module.exports = {
  app,
  reconciliarPagosPendientes,
  confirmarPagoRef,
  confirmarPagoPedido,
  limpiarPendientes,
};
