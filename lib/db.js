'use strict';

// Capa de datos respaldada por PostgreSQL.
//
// Para garantizar CERO pérdida de datos en la migración desde los archivos JSON,
// cada registro se guarda tal cual en una columna `data` de tipo JSONB (el objeto
// completo, sin desglosar campo por campo). Así los objetos devueltos son
// idénticos a los que producía la versión basada en archivos. Las consultas y los
// ordenamientos se hacen con expresiones sobre el JSONB (data->>'campo').
//
// Los archivos JSON se conservan como respaldo: la migración es idempotente y solo
// importa una tabla si está vacía (para no resucitar registros borrados a mano).

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { randomUUID, createHash } = require('node:crypto');
const { GRACIA_MS, revisarDirectorio } = require('./limpieza-uploads');
const historialCatalogo = require('./catalogo-historial');
const historialAdelanto = require('./adelanto-historial');
const { SQL_RESUMEN } = require('./ingresos');
const { CLAVE_CLIENTE_SQL } = require('./agenda-clientes');
const { SQL_TIPO, tipoPanel } = require('./tipo-servicio');
const { opcionesAgenda, ADELANTO_PRIORITARIO_SQL, ADELANTO_FILTRO_SQL, SERVICIO_ENTREGABLE_SQL } = require('./agenda-panel');
const { esAdelantoIndependiente, sqlAdelantoIndependiente } = require('./adelanto-independiente');
const { validarVinculo, errorVinculo, CAMPOS_VINCULO_SQL } = require('./adelantos');

const DATA_DIR = (function resolverDirectorioDatos() {
  const configurado = process.env.DATA_DIR;
  if (!configurado) return path.join(__dirname, '..', 'data');
  try {
    // CapRover monta normalmente /data como volumen persistente. En Replit,
    // ese punto de montaje puede no existir; no debemos hacer que el servidor
    // deje de arrancar solo por conservar el mismo secret entre entornos.
    fs.mkdirSync(configurado, { recursive: true });
    return configurado;
  } catch (e) {
    if (configurado === '/data' && (e.code === 'ENOENT' || e.code === 'EACCES')) {
      console.warn('[db] DATA_DIR=/data no está disponible; usando data/ local para este entorno.');
      return path.join(__dirname, '..', 'data');
    }
    throw e;
  }
})();
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
// Archivos JSON heredados (se conservan como respaldo y origen de la migración).
const DB_FILE = path.join(DATA_DIR, 'agendamientos.json');
const PROMOS_FILE = path.join(DATA_DIR, 'promociones.json');
const CLIENTES_FILE = path.join(DATA_DIR, 'clientes.json');
const USUARIOS_FILE = path.join(DATA_DIR, 'usuarios_admin.json');

function asegurarDirectorios() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

/* ---------- Pool de conexiones ---------- */
// Se prioriza POSTGRES_URL (p. ej. la cadena de Neon), y si no existe se usa la
// DATABASE_URL gestionada por Replit. Así puedes apuntar a un Postgres externo
// sin tocar la variable reservada de la plataforma.
const connectionString = process.env.POSTGRES_URL || process.env.DATABASE_URL || '';
// SSL: se activa si la cadena lo pide (sslmode=require) o vía PGSSL=true. Los
// certificados de proveedores gestionados suelen ser autofirmados en la cadena.
const usarSSL = /sslmode=require/i.test(connectionString) ||
  String(process.env.PGSSL || '').toLowerCase() === 'true';

const pool = new Pool({
  connectionString: connectionString || undefined,
  ssl: usarSSL ? { rejectUnauthorized: false } : undefined,
  max: parseInt(process.env.PG_POOL_MAX || '10', 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

// Pool separado: una subida lenta no debe ocupar las conexiones necesarias
// para guardar esa misma solicitud. El lock transaccional no caduca por tiempo:
// protege también subidas largas y se libera si el proceso desaparece.
const poolCargas = new Pool({
  connectionString: connectionString || undefined,
  ssl: usarSSL ? { rejectUnauthorized: false } : undefined,
  max: 4,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
});
poolCargas.on('error', () => console.error('[uploads] Se perdió una conexión de protección.'));
const CARGAS_LOCK_KEY = 427100123;

async function protegerCarga() {
  const client = await poolCargas.connect();
  let perdida = false;
  const fallo = () => { perdida = true; };
  client.on('error', fallo);
  try {
    // Compatible con proveedores que agrupan conexiones por transacción.
    await client.query('BEGIN');
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '0'");
    await client.query('SELECT pg_advisory_xact_lock_shared($1)', [CARGAS_LOCK_KEY]);
  } catch (e) {
    client.removeListener('error', fallo);
    client.release(true);
    throw e;
  }
  return {
    comprobar() {
      if (perdida) throw new Error('Se perdió la protección de la carga; reintenta la solicitud.');
    },
    async liberar() {
      try {
        if (!perdida) await client.query('ROLLBACK');
      } catch (_) { perdida = true; }
      finally {
        client.removeListener('error', fallo);
        client.release(perdida);
      }
    },
  };
}

async function limpiarUploadsHuerfanos({ simular = true, graciaMs = GRACIA_MS, ahora = Date.now() } = {}) {
  if (!Number.isFinite(graciaMs) || graciaMs < GRACIA_MS || !Number.isFinite(ahora)) {
    throw new Error('La limpieza requiere al menos 24 horas de gracia y una fecha válida.');
  }
  const client = await pool.connect();
  let conexionPerdida = false;
  const fallo = () => { conexionPerdida = true; };
  client.on('error', fallo);
  try {
    await client.query('BEGIN');
    const lock = await client.query('SELECT pg_try_advisory_xact_lock($1) AS adquirido', [CARGAS_LOCK_KEY]);
    if (!lock.rows[0].adquirido) {
      await client.query('ROLLBACK');
      return { omitida: 'subidas_o_limpieza_activas', simular };
    }
    // Esperar escrituras/COMMIT en vuelo (también de instancias antiguas) y
    // mantener estables las referencias hasta terminar de revisar los archivos.
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query('LOCK TABLE agendamientos, evidencia_operaciones IN SHARE MODE');
    const r = await client.query(`SELECT data->>'objetivo_foto' AS objetivo_foto,
      data->>'comprobante' AS comprobante, data->'evidencia_fotos' AS evidencia_fotos
      FROM agendamientos`);
    const operaciones = await client.query('SELECT fotos FROM evidencia_operaciones');
    const referencias = new Set();
    for (const { objetivo_foto, comprobante, evidencia_fotos } of r.rows) {
      if (objetivo_foto) referencias.add(objetivo_foto);
      if (comprobante) referencias.add(comprobante);
      if (Array.isArray(evidencia_fotos)) evidencia_fotos.forEach(n => referencias.add(n));
    }
    for (const op of operaciones.rows) {
      if (Array.isArray(op.fotos)) op.fotos.forEach(n => referencias.add(n));
    }
    const informe = await revisarDirectorio({
      directorio: UPLOADS_DIR, referencias, simular, graciaMs, ahora,
      async verificarProteccion() {
        if (conexionPerdida) throw new Error('Se perdió la protección SQL de la limpieza.');
        await client.query('SELECT 1');
      },
    });
    await client.query('COMMIT');
    return { ...informe, simular };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* Conservar el error original. */ }
    throw e;
  } finally {
    client.removeListener('error', fallo);
    client.release(conexionPerdida);
  }
}

// Diagnóstico de arranque: registra a QUÉ host se va a conectar (sin usuario ni
// contraseña) y de qué variable salió la cadena. Ayuda a detectar despliegues
// mal configurados (p. ej. host 'postgresql' interno de CapRover en vez de Neon).
(function registrarDestino() {
  const fuente = process.env.POSTGRES_URL
    ? 'POSTGRES_URL'
    : (process.env.DATABASE_URL ? 'DATABASE_URL' : (process.env.PGHOST ? 'PGHOST' : '(ninguna)'));
  let host = '(desconocido)';
  if (connectionString) {
    try { host = new URL(connectionString).hostname || host; } catch (_) { /* cadena no-URL */ }
  } else if (process.env.PGHOST) {
    host = process.env.PGHOST;
  }
  console.log('[db] Conectando a Postgres host=%s (fuente=%s, ssl=%s)', host, fuente, usarSSL);
})();

// Un error del pool no debe tumbar el proceso; se registra y se sigue.
pool.on('error', function (err) {
  console.error('[db] Error inesperado en el pool de PostgreSQL:', err.message);
});

async function q(texto, params) {
  return pool.query(texto, params);
}

// Serializa a JSON para pasarlo como parámetro jsonb sin ambigüedades.
function j(obj) {
  return JSON.stringify(obj || {});
}

/* ---------- Creación del esquema ---------- */
// Clave arbitraria (constante) para el lock de asesoría que serializa la
// creación del esquema entre instancias que arrancan a la vez.
const ESQUEMA_LOCK_KEY = 427100119;

async function crearEsquema() {
  // `CREATE TABLE IF NOT EXISTS` NO es seguro ante creadores concurrentes: dos
  // instancias que arrancan a la vez (despliegue rolling) pueden chocar en la
  // secuencia interna de un BIGSERIAL y fallar con "duplicate key ... pg_class".
  // Por eso toda la creación va dentro de UNA transacción protegida por un lock
  // de asesoría a nivel de transacción: la primera instancia crea el esquema y
  // las demás esperan y luego encuentran todo ya creado (IF NOT EXISTS salta).
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [ESQUEMA_LOCK_KEY]);

    await client.query(`CREATE TABLE IF NOT EXISTS agendamientos (
      ref  TEXT PRIMARY KEY,
      seq  BIGSERIAL,
      data JSONB NOT NULL
    )`);
    await client.query(`CREATE INDEX IF NOT EXISTS agendamientos_pedido_idx ON agendamientos ((data->>'pedido_ref'))`);
    await client.query(`CREATE INDEX IF NOT EXISTS agendamientos_creado_idx ON agendamientos ((data->>'creado_en'))`);
    await client.query(`CREATE INDEX IF NOT EXISTS agendamientos_codigo_idx ON agendamientos ((lower(data->>'codigo_promo')))`);
    await client.query(`CREATE TABLE IF NOT EXISTS agenda_vistas (
      id UUID PRIMARY KEY,
      propietario TEXT NOT NULL,
      filtros TEXT NOT NULL,
      compradores JSONB NOT NULL,
      trabajos INTEGER NOT NULL,
      vence_en TIMESTAMPTZ NOT NULL DEFAULT now() + interval '30 minutes'
    )`);
    await client.query(`CREATE INDEX IF NOT EXISTS agenda_vistas_vencimiento_idx ON agenda_vistas (vence_en)`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS agendamientos_adelanto_servicio_idx
      ON agendamientos ((data->>'adelanto_servicio_ref'))
      WHERE data->>'adelanto_servicio_ref' IS NOT NULL`);
    await client.query(`CREATE TABLE IF NOT EXISTS avisos_realizado (
      ref TEXT PRIMARY KEY REFERENCES agendamientos(ref) ON DELETE CASCADE,
      estado TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente','enviado','cancelado')),
      intentos INTEGER NOT NULL DEFAULT 0,
      proximo_intento TIMESTAMPTZ NOT NULL DEFAULT now(),
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      enviado_en TIMESTAMPTZ,
      ultimo_error TEXT
    )`);
    await client.query(`CREATE INDEX IF NOT EXISTS avisos_realizado_pendientes_idx
      ON avisos_realizado (proximo_intento) WHERE estado = 'pendiente'`);
    await client.query(`CREATE TABLE IF NOT EXISTS evidencia_operaciones (
      ref TEXT NOT NULL REFERENCES agendamientos(ref) ON DELETE CASCADE,
      clave UUID NOT NULL,
      huella TEXT NOT NULL,
      fotos JSONB NOT NULL,
      correo TEXT NOT NULL DEFAULT 'en_proceso',
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (ref, clave)
    )`);
    // NULL conserva los registros históricos como pendientes, sin inventar
    // verificaciones ni modificar el resultado original de SMTP.
    await client.query(`ALTER TABLE evidencia_operaciones
      ADD COLUMN IF NOT EXISTS recepcion_verificada_en TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS recepcion_verificada_por JSONB`);
    await client.query(`CREATE TABLE IF NOT EXISTS evidencia_gestiones_negativas (
      ref TEXT NOT NULL,
      clave UUID NOT NULL,
      gestion UUID NOT NULL,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      cuenta JSONB NOT NULL,
      PRIMARY KEY (ref, clave, gestion),
      FOREIGN KEY (ref, clave) REFERENCES evidencia_operaciones(ref, clave) ON DELETE CASCADE
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS promos (
      id   TEXT PRIMARY KEY,
      seq  BIGSERIAL,
      data JSONB NOT NULL
    )`);
    await client.query(`CREATE TABLE IF NOT EXISTS codigos (
      id   TEXT PRIMARY KEY,
      seq  BIGSERIAL,
      data JSONB NOT NULL
    )`);
    await client.query(`CREATE TABLE IF NOT EXISTS clientes (
      id    TEXT PRIMARY KEY,
      email TEXT UNIQUE,
      data  JSONB NOT NULL
    )`);
    await client.query(`CREATE TABLE IF NOT EXISTS usuarios_admin (
      id      TEXT PRIMARY KEY,
      usuario TEXT UNIQUE,
      data    JSONB NOT NULL
    )`);
    await client.query(`CREATE TABLE IF NOT EXISTS destinatarios_notificaciones (
      id    TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      data  JSONB NOT NULL
    )`);
    await client.query(`CREATE TABLE IF NOT EXISTS accesos (
      seq  BIGSERIAL PRIMARY KEY,
      data JSONB NOT NULL
    )`);
    await client.query(`CREATE TABLE IF NOT EXISTS catalogo (
      id   TEXT PRIMARY KEY,
      seq  BIGSERIAL,
      data JSONB NOT NULL
    )`);
    await client.query(`CREATE INDEX IF NOT EXISTS catalogo_tipo_orden_idx
      ON catalogo ((data->>'tipo'), ((data->>'orden')::integer), seq)`);
    // Sin FK al catálogo: la auditoría debe sobrevivir a su eliminación.
    await client.query(`CREATE TABLE IF NOT EXISTS catalogo_historial (
      seq BIGSERIAL PRIMARY KEY,
      data JSONB NOT NULL
    )`);
    await client.query(`CREATE INDEX IF NOT EXISTS catalogo_historial_fecha_idx
      ON catalogo_historial ((data->>'fecha') DESC, seq DESC)`);
    // Índice único por id del evento: hace idempotente la importación de accesos
    // (evita duplicar filas al reejecutar la migración forzada).
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS accesos_id_idx ON accesos ((data->>'id'))`);

    // Tabla de metadatos: marca qué tablas ya completaron su migración desde JSON.
    // Permite reanudar una migración interrumpida sin resucitar datos borrados.
    await client.query(`CREATE TABLE IF NOT EXISTS meta (
      clave TEXT PRIMARY KEY,
      valor TEXT NOT NULL
    )`);

    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

// Marcadores de migración: una tabla se importa mientras no esté marcada como
// completada. Así, si una primera migración se corta a la mitad, al reiniciar se
// vuelve a intentar (con ON CONFLICT DO NOTHING, sin duplicar); y una vez
// completada nunca se reimporta, de modo que borrar un registro no lo resucita.
async function migracionHecha(clave) {
  const r = await q('SELECT 1 FROM meta WHERE clave = $1', ['migracion_' + clave]);
  return r.rowCount > 0;
}
async function marcarMigracion(clave) {
  await q(
    "INSERT INTO meta (clave, valor) VALUES ($1, 'done') ON CONFLICT (clave) DO NOTHING",
    ['migracion_' + clave]
  );
}

/* ---------- Migración idempotente desde JSON ---------- */
function leerJSON(archivo, porDefecto) {
  try {
    return JSON.parse(fs.readFileSync(archivo, 'utf8'));
  } catch (e) {
    return porDefecto;
  }
}

// Lectura ESTRICTA para la migración. Distingue tres casos, en vez de tragarse
// cualquier error como el JSON lenient de arriba:
//   - el archivo no existe        -> { existe:false, datos:porDefecto }  (instalación nueva legítima)
//   - el archivo existe y parsea  -> { existe:true,  datos:... }
//   - el archivo existe pero está ilegible/corrupto -> LANZA excepción
// Así una migración con un volumen sin montar o un JSON corrupto FALLA en vez de
// marcar la tabla como migrada con cero registros (pérdida de datos silenciosa).
function leerJSONMigracion(archivo, porDefecto) {
  if (!fs.existsSync(archivo)) return { existe: false, datos: porDefecto };
  let texto;
  try {
    texto = fs.readFileSync(archivo, 'utf8');
  } catch (e) {
    throw new Error('No se pudo leer el archivo de origen ' + archivo + ': ' + e.message);
  }
  try {
    return { existe: true, datos: JSON.parse(texto) };
  } catch (e) {
    throw new Error('El archivo de origen ' + archivo + ' está corrupto (JSON inválido); se aborta la migración para no perder datos: ' + e.message);
  }
}

async function contar(tabla) {
  const r = await q('SELECT count(*)::int AS n FROM ' + tabla);
  return r.rows[0].n;
}

// Importa los datos de los archivos JSON de forma idempotente.
//
// - soloSiVacio=true (arranque normal): importa una tabla solo si aún no está
//   marcada como migrada. Todas las inserciones usan ON CONFLICT DO NOTHING, así
//   que una migración interrumpida se reanuda sin duplicar; y una vez marcada,
//   nunca se reimporta (borrar un registro no lo resucita).
// - soloSiVacio=false (script manual): fuerza el reintento en todas las tablas.
//   Sigue siendo idempotente gracias a ON CONFLICT DO NOTHING.
async function migrarDesdeJSON(opciones) {
  const soloSiVacio = !opciones || opciones.soloSiVacio !== false;
  const resumen = {};
  // Devuelve true si toca importar esta tabla ahora.
  async function toca(clave) {
    if (!soloSiVacio) return true;
    return !(await migracionHecha(clave));
  }

  // Lectura ESTRICTA y PEREZOSA de los archivos de origen: cada archivo se lee
  // (y valida) una sola vez, y SOLO cuando alguna de las tablas que alimenta
  // necesita migrarse. Así, en estado ya migrado, un JSON de respaldo corrupto
  // NO tumba el arranque; solo se valida lo que de verdad se va a importar.
  const cacheFuente = {};
  function fuente(archivo, porDefecto) {
    if (!(archivo in cacheFuente)) cacheFuente[archivo] = leerJSONMigracion(archivo, porDefecto);
    return cacheFuente[archivo];
  }
  // Marca la tabla como migrada SOLO si su archivo de origen existía. Si el
  // archivo falta (p. ej. volumen sin montar), no se marca y se reintentará en
  // el próximo arranque, para que un montaje tardío no deje datos sin migrar.
  async function finalizar(clave, existe) {
    if (existe) await marcarMigracion(clave);
  }

  // Agendamientos
  if (await toca('agendamientos')) {
    const f = fuente(DB_FILE, { agendamientos: [] });
    const lista = Array.isArray(f.datos.agendamientos) ? f.datos.agendamientos : [];
    let n = 0;
    for (const reg of lista) {
      if (!reg || !reg.ref) continue;
      const r = await q(
        'INSERT INTO agendamientos (ref, data) VALUES ($1, $2::jsonb) ON CONFLICT (ref) DO NOTHING',
        [reg.ref, j(reg)]
      );
      n += r.rowCount;
    }
    await finalizar('agendamientos', f.existe);
    resumen.agendamientos = n;
  }

  // Promos y códigos
  if (await toca('promos')) {
    const f = fuente(PROMOS_FILE, { promos: [], codigos: [] });
    const lista = Array.isArray(f.datos.promos) ? f.datos.promos : [];
    let n = 0;
    for (const p of lista) {
      if (!p || !p.id) continue;
      const r = await q('INSERT INTO promos (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING', [p.id, j(p)]);
      n += r.rowCount;
    }
    await finalizar('promos', f.existe);
    resumen.promos = n;
  }
  if (await toca('codigos')) {
    const f = fuente(PROMOS_FILE, { promos: [], codigos: [] });
    const lista = Array.isArray(f.datos.codigos) ? f.datos.codigos : [];
    let n = 0;
    for (const c of lista) {
      if (!c || !c.id) continue;
      const r = await q('INSERT INTO codigos (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING', [c.id, j(c)]);
      n += r.rowCount;
    }
    await finalizar('codigos', f.existe);
    resumen.codigos = n;
  }

  // Clientes
  if (await toca('clientes')) {
    const f = fuente(CLIENTES_FILE, { clientes: [] });
    const lista = Array.isArray(f.datos.clientes) ? f.datos.clientes : [];
    let n = 0;
    for (const c of lista) {
      if (!c || !c.id) continue;
      const r = await q(
        'INSERT INTO clientes (id, email, data) VALUES ($1, $2, $3::jsonb) ON CONFLICT (id) DO NOTHING',
        [c.id, normalizarEmail(c.email), j(c)]
      );
      n += r.rowCount;
    }
    await finalizar('clientes', f.existe);
    resumen.clientes = n;
  }

  // Usuarios del panel
  if (await toca('usuarios_admin')) {
    const f = fuente(USUARIOS_FILE, { usuarios: [], accesos: [] });
    const lista = Array.isArray(f.datos.usuarios) ? f.datos.usuarios : [];
    let n = 0;
    for (const u of lista) {
      if (!u || !u.id) continue;
      const r = await q(
        'INSERT INTO usuarios_admin (id, usuario, data) VALUES ($1, $2, $3::jsonb) ON CONFLICT (id) DO NOTHING',
        [u.id, normalizarUsuario(u.usuario), j(u)]
      );
      n += r.rowCount;
    }
    await finalizar('usuarios_admin', f.existe);
    resumen.usuarios = n;
  }
  // Accesos: en el JSON el más reciente va primero; se insertan en orden inverso
  // para que el `seq` mayor corresponda al acceso más reciente. El ON CONFLICT
  // sobre el id del evento evita duplicar filas al reejecutar la migración.
  if (await toca('accesos')) {
    const f = fuente(USUARIOS_FILE, { usuarios: [], accesos: [] });
    const original = Array.isArray(f.datos.accesos) ? f.datos.accesos : [];
    // Se recorre de atrás hacia adelante (el más antiguo primero) conservando el
    // índice original, que sirve para sintetizar un id estable a los eventos
    // antiguos que no lo tengan, sin perder ninguna fila ni duplicar al reejecutar.
    let n = 0;
    for (let i = original.length - 1; i >= 0; i--) {
      const a = original[i];
      if (!a) continue;
      const evento = a.id ? a : Object.assign({}, a, { id: 'legacy-' + i });
      const r = await q(
        "INSERT INTO accesos (data) VALUES ($1::jsonb) ON CONFLICT ((data->>'id')) DO NOTHING",
        [j(evento)]
      );
      n += r.rowCount;
    }
    await finalizar('accesos', f.existe);
    resumen.accesos = n;
  }

  return resumen;
}

// Verifica que TODOS los registros presentes en los archivos JSON estén también
// en PostgreSQL. Para cada entidad cuenta los registros válidos de origen (los
// que la migración importaría) y las filas en destino. Como el destino puede
// crecer con tráfico en vivo, la garantía de "sin pérdida" es destino >= origen;
// solo falla (ok=false) si el destino tiene MENOS filas que el origen.
async function verificarMigracion(tablas) {
  const ag = leerJSON(DB_FILE, { agendamientos: [] });
  const promoData = leerJSON(PROMOS_FILE, { promos: [], codigos: [] });
  const cl = leerJSON(CLIENTES_FILE, { clientes: [] });
  const usu = leerJSON(USUARIOS_FILE, { usuarios: [], accesos: [] });

  function validos(lista, tieneClave) {
    if (!Array.isArray(lista)) return 0;
    return lista.filter(tieneClave).length;
  }

  const fuentes = {
    agendamientos: validos(ag.agendamientos, function (x) { return x && x.ref; }),
    promos: validos(promoData.promos, function (x) { return x && x.id; }),
    codigos: validos(promoData.codigos, function (x) { return x && x.id; }),
    clientes: validos(cl.clientes, function (x) { return x && x.id; }),
    usuarios_admin: validos(usu.usuarios, function (x) { return x && x.id; }),
    // Todos los accesos no nulos se preservan (se les sintetiza un id si falta).
    accesos: validos(usu.accesos, function (x) { return !!x; }),
  };

  // Si se pasa una lista de tablas, se verifican solo esas; si no, todas.
  const claves = (Array.isArray(tablas) && tablas.length)
    ? Object.keys(fuentes).filter(function (t) { return tablas.indexOf(t) >= 0; })
    : Object.keys(fuentes);

  const detalle = {};
  let ok = true;
  for (const tabla of claves) {
    const origen = fuentes[tabla];
    const destino = await contar(tabla);
    const tablaOk = destino >= origen;
    if (!tablaOk) ok = false;
    detalle[tabla] = { origen: origen, destino: destino, ok: tablaOk };
  }
  return { ok: ok, detalle: detalle };
}

let inicializado = false;
async function init() {
  if (inicializado) return;
  asegurarDirectorios();
  await crearEsquema();
  // Migración automática durante el despliegue: al arrancar el contenedor se
  // importan (una sola vez, marcador en `meta`) las tablas aún no migradas. No
  // hace falta ejecutar ningún script manual.
  const resumen = await migrarDesdeJSON({ soloSiVacio: true });

  // Nombres de tabla correspondientes a las claves del resumen.
  const mapaTablas = {
    agendamientos: 'agendamientos',
    promos: 'promos',
    codigos: 'codigos',
    clientes: 'clientes',
    usuarios: 'usuarios_admin',
    accesos: 'accesos',
  };
  const tablasMigradas = Object.keys(resumen)
    .map(function (k) { return mapaTablas[k]; })
    .filter(Boolean);

  const importados = Object.keys(resumen).filter(function (k) { return resumen[k] > 0; });
  if (importados.length) {
    console.log('[db] Migración desde JSON:', JSON.stringify(resumen));
  }

  // Verifica la integridad SOLO de las tablas recién migradas en este arranque.
  // No se verifican tablas ya migradas en despliegues anteriores, porque un
  // borrado legítimo en producción (el JSON de respaldo conserva el original)
  // haría destino < origen y bloquearía futuros despliegues por una falsa alarma.
  if (tablasMigradas.length) {
    const verificacion = await verificarMigracion(tablasMigradas);
    for (const tabla of Object.keys(verificacion.detalle)) {
      const d = verificacion.detalle[tabla];
      console.log('[db] Verificación migración ' + tabla + ': origen=' + d.origen + ' destino=' + d.destino + (d.ok ? ' OK' : ' FALLA'));
    }
    if (!verificacion.ok) {
      // Aborta el arranque: la instancia nueva no llegará a "healthy" y el
      // rolling update no retirará la anterior, evitando servir con datos perdidos.
      throw new Error('Migración incompleta durante el despliegue: alguna tabla quedó con menos registros que el JSON de origen.');
    }
  }

  inicializado = true;
}

async function verificarConexion() {
  await q('SELECT 1');
  return true;
}

async function cerrar() {
  await poolCargas.end();
  await pool.end();
}

/* ---------- Agendamientos ---------- */
async function crearAgendamiento(registro) {
  const r = await q(
    'INSERT INTO agendamientos (ref, data) VALUES ($1, $2::jsonb) ON CONFLICT (ref) DO UPDATE SET data = EXCLUDED.data RETURNING data',
    [registro.ref, j(registro)]
  );
  return r.rows[0].data;
}

async function obtenerPorRef(ref) {
  const r = await q('SELECT data FROM agendamientos WHERE ref = $1', [ref]);
  return r.rows[0] ? r.rows[0].data : null;
}

async function actualizarPorRef(ref, cambios) {
  const r = await q(
    'UPDATE agendamientos SET data = data || $2::jsonb WHERE ref = $1 RETURNING data',
    [ref, j(cambios)]
  );
  return r.rows[0] ? r.rows[0].data : null;
}

async function obtenerVinculoAdelanto(ref) {
  const r = await obtenerPorRef(ref);
  return r?.adelanto_servicio_ref || '';
}

async function candidatosAdelanto(ref) {
  // Sin límite por página ni por tipo: una cuenta puede tener otros pedidos y
  // lecturas fuera de la página donde aparece el adelanto independiente.
  const r = await q(`SELECT s.data FROM agendamientos s, agendamientos origen
    WHERE origen.ref = $1 AND s.ref <> origen.ref
      AND ${sqlAdelantoIndependiente('origen.data')} AND origen.data->>'estado' = 'agendado'
      AND origen.data->>'eliminado_en' IS NULL AND coalesce(origen.data->>'trabajo_hecho','false') != 'true'
      AND coalesce('cliente:' || nullif(btrim(s.data->>'cliente_id'),''),
        'pedido:' || nullif(btrim(s.data->>'pedido_ref'),''), 'servicio:' || s.ref)
        = coalesce('cliente:' || nullif(btrim(origen.data->>'cliente_id'),''),
        'pedido:' || nullif(btrim(origen.data->>'pedido_ref'),''), 'servicio:' || origen.ref)
      AND s.data->>'estado' = 'agendado' AND s.data->>'eliminado_en' IS NULL
      AND coalesce(s.data->>'trabajo_hecho','false') != 'true'
      AND coalesce(s.data->>'adelanto','') != 'incluido' AND NOT ${sqlAdelantoIndependiente('s.data')}
      AND NOT EXISTS (SELECT 1 FROM agendamientos v WHERE v.data->>'adelanto_servicio_ref' = s.ref AND v.ref <> $1)
    ORDER BY s.seq DESC`, [ref]);
  return r.rows.map(x => x.data);
}

async function vincularAdelanto(ref, servicioRef, anterior, actor) {
  historialAdelanto.validarActor(actor);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // La previsualización no ejecuta migraciones sobre la base compartida.
    // Este lock también garantiza unicidad antes de que exista el índice del
    // siguiente arranque normal. Serializa solo vinculaciones y borrados finales.
    await client.query('SELECT pg_advisory_xact_lock($1)', [427100120]);
    const r = await client.query('SELECT ref, data FROM agendamientos WHERE ref = ANY($1::text[]) ORDER BY ref FOR UPDATE',
      [[ref, servicioRef, anterior].filter(Boolean)]);
    const origen = r.rows.find(x => x.ref === ref)?.data;
    if (!origen) throw errorVinculo('Adelanto no encontrado.', 404);
    if ((origen.adelanto_servicio_ref || '') !== anterior) {
      throw errorVinculo('La vinculación cambió en otra sesión. Recarga antes de guardar.', 409);
    }
    if (!esAdelantoIndependiente(origen)) throw errorVinculo('Este registro no es un adelanto independiente.');
    if (servicioRef === anterior) {
      await client.query('COMMIT');
      return;
    }
    if (servicioRef) {
      validarVinculo(origen, r.rows.find(x => x.ref === servicioRef)?.data);
      const ocupado = await client.query(`SELECT ref FROM agendamientos
        WHERE data->>'adelanto_servicio_ref' = $1 AND ref <> $2`, [servicioRef, ref]);
      if (ocupado.rowCount) throw errorVinculo('Ese servicio ya tiene otro adelanto vinculado. Recarga antes de elegir.', 409);
    }
    // También se puede liberar una vinculación cuyo pago se anuló o se entregó.
    const evento = historialAdelanto.evento(
      historialAdelanto.servicio(anterior, r.rows.find(x => x.ref === anterior)?.data),
      historialAdelanto.servicio(servicioRef, r.rows.find(x => x.ref === servicioRef)?.data),
      actor
    );
    // El historial pertenece al adelanto y se confirma junto con su asociación.
    // No necesita migrar históricos ni inventar quién hizo cambios anteriores.
    await client.query(`UPDATE agendamientos SET data = data || $2::jsonb ||
      jsonb_build_object('adelanto_historial',
        coalesce(data->'adelanto_historial', '[]'::jsonb) || $3::jsonb) WHERE ref = $1`,
      [ref, j({ adelanto_servicio_ref: servicioRef || null }), JSON.stringify([evento])]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') throw errorVinculo('Ese servicio ya tiene otro adelanto vinculado. Recarga antes de elegir.', 409);
    throw e;
  } finally { client.release(); }
}

// Una sola transición gana, incluso si webhook, retorno y conciliador corren
// simultáneamente en distintas instancias. Un rechazo tardío no revierte un pago.
async function actualizarEstadoWompi(referencia, cambios, esPedido) {
  if (!['agendado', 'rechazado'].includes(cambios.estado)) throw new Error('Estado Wompi inválido');
  const filtro = esPedido ? "data->>'pedido_ref' = $1" : 'ref = $1';
  const r = await q(
    'UPDATE agendamientos SET data = data || $2::jsonb WHERE ' + filtro +
    " AND data->>'metodo' = 'wompi' AND data->>'estado' IN ('pendiente_pago','rechazado')" +
    " AND data->>'estado' <> $3 RETURNING data",
    [referencia, j(cambios), cambios.estado]
  );
  return r.rows.map(x => x.data);
}

// La entrega y su outbox se confirman juntas: nunca queda un trabajo marcado
// sin su aviso pendiente aunque el proceso muera antes de responder al HTTP.
async function marcarTrabajoRealizado(ref) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(`UPDATE agendamientos SET data = data ||
      CASE WHEN data->>'trabajo_hecho' = 'true' THEN '{}'::jsonb
      ELSE jsonb_build_object('trabajo_hecho', true, 'trabajo_hecho_en', clock_timestamp()) END
      WHERE ref = $1 AND data->>'estado' = 'agendado' AND data->>'eliminado_en' IS NULL
        AND ${SERVICIO_ENTREGABLE_SQL}
      RETURNING data`, [ref]);
    const reg = r.rows[0]?.data;
    if (reg && reg.cliente_id && !reg.cliente_aviso_realizado && !reg.aviso_realizado_enviado) {
      // No tocar una fila existente: el consumidor puede tenerla bloqueada
      // mientras espera SMTP. Evita que el HTTP espere ese envío.
      await client.query(`INSERT INTO avisos_realizado (ref)
        SELECT $1 WHERE NOT EXISTS (SELECT 1 FROM avisos_realizado WHERE ref = $1)
        ON CONFLICT (ref) DO NOTHING`, [ref]);
    }
    await client.query('COMMIT');
    return reg || null;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
}

// Mantener el bloqueo hasta la confirmación SMTP impide que otra instancia
// reclame el mismo aviso, sin depender de relojes, leases o timers en memoria.
// Al morir la conexión PostgreSQL revierte y libera el trabajo automáticamente.
async function procesarSiguienteAvisoRealizado(enviar) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(`SELECT ref, intentos FROM avisos_realizado
      WHERE estado = 'pendiente' AND proximo_intento <= now()
      ORDER BY proximo_intento, ref FOR UPDATE SKIP LOCKED LIMIT 1`);
    const aviso = r.rows[0];
    if (!aviso) { await client.query('COMMIT'); return false; }
    const registro = await client.query('SELECT data FROM agendamientos WHERE ref = $1', [aviso.ref]);
    const reg = registro.rows[0]?.data;
    if (!reg || reg.eliminado_en || reg.cliente_aviso_realizado || reg.aviso_realizado_enviado || !reg.cliente_id) {
      await client.query("UPDATE avisos_realizado SET estado = 'cancelado' WHERE ref = $1", [aviso.ref]);
    } else if (!reg.trabajo_hecho || reg.estado !== 'agendado') {
      await client.query("UPDATE avisos_realizado SET proximo_intento = now() + interval '1 minute' WHERE ref = $1", [aviso.ref]);
    } else {
      const cliente = await client.query('SELECT data FROM clientes WHERE id = $1', [reg.cliente_id]);
      const to = cliente.rows[0]?.data.email;
      let resultado, fallo;
      // Solo capturar fallos SMTP aquí. Si falla la confirmación SQL después
      // del envío, revertir toda la transacción y dejar el aviso recuperable.
      try {
        if (!to) throw new Error('sin_correo');
        resultado = await enviar(reg, to, '<realizado.' + Buffer.from(aviso.ref).toString('hex') + '@fresatanika>');
        if (!resultado?.enviado) throw new Error(resultado?.motivo || 'envio_no_confirmado');
      } catch (e) { fallo = e; }
      if (fallo) {
        const segundos = Math.min(6 * 60 * 60, 30 * 2 ** Math.min(aviso.intentos, 10));
        await client.query(`UPDATE avisos_realizado SET intentos = intentos + 1,
          proximo_intento = now() + $2 * interval '1 second', ultimo_error = $3 WHERE ref = $1`,
        [aviso.ref, segundos, String(fallo.code || fallo.message || 'error_smtp').slice(0, 300)]);
        console.warn('[avisos] Envío no confirmado; reintento programado.');
      } else {
        await client.query(`UPDATE agendamientos SET data = data ||
          jsonb_build_object('cliente_aviso_realizado', clock_timestamp()) WHERE ref = $1`, [aviso.ref]);
        await client.query(`UPDATE avisos_realizado SET estado = 'enviado', enviado_en = now(),
          intentos = intentos + 1, ultimo_error = NULL WHERE ref = $1`, [aviso.ref]);
      }
    }
    await client.query('COMMIT');
    return true;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
}

// La reserva y los adjuntos se confirman juntos. No mantener una transacción
// abierta durante SMTP ni reutilizar los locks de confirmación de pagos.
async function guardarEvidencia(ref, clave, huella, nuevas, notas) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock_shared($1)', [CARGAS_LOCK_KEY]);
    const reserva = await client.query(`INSERT INTO evidencia_operaciones (ref, clave, huella, fotos)
      SELECT ref, $2::uuid, $3, $4::jsonb FROM agendamientos WHERE ref = $1
      ON CONFLICT (ref, clave) DO NOTHING RETURNING *`, [ref, clave, huella, j(nuevas)]);
    if (!reserva.rows.length) {
      const previa = await client.query('SELECT * FROM evidencia_operaciones WHERE ref = $1 AND clave = $2::uuid', [ref, clave]);
      const op = previa.rows[0];
      if (op && op.huella !== huella) {
        throw Object.assign(new Error('Esta operación ya se usó con otro contenido. Reintenta el envío original.'), { status: 409 });
      }
      await client.query('COMMIT');
      return op ? { repetida: true, operacion: op } : null;
    }
    const r = await client.query(`UPDATE agendamientos SET data = data || jsonb_build_object(
      'evidencia_fotos', (CASE WHEN jsonb_typeof(data->'evidencia_fotos') = 'array'
        THEN data->'evidencia_fotos' ELSE '[]'::jsonb END) || $2::jsonb,
      'evidencia_notas', $3::text, 'evidencia_en', $4::text,
      'evidencia_token', coalesce(nullif(data->>'evidencia_token',''), $5::text))
      WHERE ref = $1 RETURNING data`,
    [ref, j(nuevas), notas, new Date().toISOString(), randomUUID().replace(/-/g, '')]);
    await client.query('COMMIT');
    return { repetida: false, operacion: reserva.rows[0], registro: r.rows[0].data };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* El COMMIT pudo haberse confirmado. */ }
    throw e;
  } finally { client.release(); }
}

async function finalizarCorreoEvidencia(ref, clave, estado) {
  if (!['enviado', 'sin_destinatario', 'no_confirmado'].includes(estado)) throw new Error('Estado de correo inválido');
  await q('UPDATE evidencia_operaciones SET correo = $3 WHERE ref = $1 AND clave = $2::uuid', [ref, clave, estado]);
}

// Gestiones separadas, sin tocar la evidencia, la confirmación positiva ni SMTP.
// Una clave por formulario evita duplicar la gestión al repetir el mismo POST.
async function registrarNoRecepcionEvidencia(ref, clave, gestion, actor) {
  if (actor?.rol !== 'admin' || !actor.usuario) {
    throw Object.assign(new Error('Solo el administrador puede registrar esta gestión.'), { status: 403 });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serializa con la confirmación positiva y con otras gestiones de la operación.
    const op = await client.query('SELECT * FROM evidencia_operaciones WHERE ref=$1 AND clave=$2::uuid FOR UPDATE', [ref, clave]);
    if (!op.rows[0]) { await client.query('COMMIT'); return null; }
    const previa = await client.query(`SELECT * FROM evidencia_gestiones_negativas
      WHERE ref=$1 AND clave=$2::uuid AND gestion=$3::uuid`, [ref, clave, gestion]);
    if (previa.rows[0]) {
      await client.query('COMMIT');
      return { gestion: previa.rows[0], repetida: true };
    }
    if (op.rows[0].recepcion_verificada_en || !['en_proceso', 'no_confirmado'].includes(op.rows[0].correo)) {
      throw Object.assign(new Error('Esta operación no tiene un correo pendiente de revisión.'), { status: 409 });
    }
    const r = await client.query(`INSERT INTO evidencia_gestiones_negativas (ref, clave, gestion, cuenta)
      VALUES ($1, $2::uuid, $3::uuid, $4::jsonb) RETURNING *`,
    [ref, clave, gestion, j({ usuario: actor.usuario, usuario_id: actor.usuario_id || null, rol: 'admin' })]);
    await client.query('COMMIT');
    return { gestion: r.rows[0], repetida: false };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* Conservar error original. */ }
    throw e;
  } finally { client.release(); }
}

async function verificarRecepcionEvidencia(ref, clave, actor) {
  if (actor?.rol !== 'admin' || !actor.usuario) {
    throw Object.assign(new Error('Solo el administrador puede verificar la recepción.'), { status: 403 });
  }
  // Primera confirmación inmutable. La condición se reevalúa bajo el lock de
  // PostgreSQL: doble clic, replay o administradores simultáneos no la pisan.
  const r = await q(`UPDATE evidencia_operaciones
    SET recepcion_verificada_en = clock_timestamp(), recepcion_verificada_por = $3::jsonb
    WHERE ref = $1 AND clave = $2::uuid
      AND correo IN ('en_proceso', 'no_confirmado') AND recepcion_verificada_en IS NULL
    RETURNING *`, [ref, clave, j({
    usuario: actor.usuario, usuario_id: actor.usuario_id || null, rol: 'admin',
  })]);
  if (r.rows[0]) return { operacion: r.rows[0], repetida: false };
  const previa = await q('SELECT * FROM evidencia_operaciones WHERE ref = $1 AND clave = $2::uuid', [ref, clave]);
  if (!previa.rows[0]) return null;
  if (previa.rows[0].recepcion_verificada_en) return { operacion: previa.rows[0], repetida: true };
  throw Object.assign(new Error('Esta operación no tiene un correo pendiente de revisión.'), { status: 409 });
}

async function listarCorreosEvidenciaPendientes(pagina = 1, vista = 'pendientes', filtros = {}) {
  pagina = Number(pagina);
  pagina = Number.isSafeInteger(pagina) && pagina > 0 ? Math.min(pagina, 1000000) : 1;
  vista = vista === 'verificadas' ? 'verificadas' : 'pendientes';
  const texto = valor => typeof valor === 'string' ? valor.trim().slice(0, 200) : '';
  const fecha = valor => {
    if (valor === undefined || valor === '') return '';
    if (typeof valor !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(valor) ||
        valor < '0001-01-01' || !Number.isFinite(Date.parse(valor + 'T00:00:00Z')) ||
        new Date(valor + 'T00:00:00Z').toISOString().slice(0, 10) !== valor) {
      throw Object.assign(new Error('Indica fechas válidas con formato AAAA-MM-DD.'), { status: 400 });
    }
    return valor;
  };
  const aplicados = vista === 'verificadas' ? {
    ref: texto(filtros.ref), desde: fecha(filtros.desde), hasta: fecha(filtros.hasta),
    cuenta: texto(filtros.cuenta),
  } : {};
  if (aplicados.desde && aplicados.hasta && aplicados.desde > aplicados.hasta) {
    throw Object.assign(new Error('La fecha desde no puede ser posterior a la fecha hasta.'), { status: 400 });
  }
  const condiciones = [vista === 'verificadas' ? 'recepcion_verificada_en IS NOT NULL'
    : "correo IN ('en_proceso', 'no_confirmado') AND recepcion_verificada_en IS NULL"];
  const valores = [];
  const parametro = valor => { valores.push(valor); return '$' + valores.length; };
  // strpos busca texto literal: %, _ y comillas no se interpretan como patrones.
  if (aplicados.ref) condiciones.push(`strpos(lower(ref), lower(${parametro(aplicados.ref)})) > 0`);
  if (aplicados.desde) condiciones.push(`recepcion_verificada_en >= (${parametro(aplicados.desde)}::date::timestamp AT TIME ZONE 'America/Bogota')`);
  if (aplicados.hasta) condiciones.push(`recepcion_verificada_en < ((${parametro(aplicados.hasta)}::date + 1)::timestamp AT TIME ZONE 'America/Bogota')`);
  if (aplicados.cuenta) {
    const cuenta = parametro(aplicados.cuenta);
    condiciones.push(`(strpos(lower(coalesce(recepcion_verificada_por->>'usuario', '')), lower(${cuenta})) > 0
      OR strpos(lower(coalesce(recepcion_verificada_por->>'usuario_id', '')), lower(${cuenta})) > 0)`);
  }
  const limite = 25;
  // Consulta de solo lectura: nunca recuperar ni reintentar SMTP desde esta lista.
  const r = await q(`SELECT ref, clave, creado_en, correo,
      recepcion_verificada_en, recepcion_verificada_por,
      coalesce((SELECT jsonb_agg(jsonb_build_object('gestion', g.gestion,
        'creado_en', g.creado_en, 'cuenta', g.cuenta) ORDER BY g.creado_en DESC, g.gestion)
        FROM evidencia_gestiones_negativas g WHERE g.ref=o.ref AND g.clave=o.clave), '[]'::jsonb) AS gestiones_negativas
      FROM evidencia_operaciones o
    WHERE ${condiciones.join(' AND ')}
    ORDER BY ${vista === 'verificadas' ? 'recepcion_verificada_en' : 'creado_en'} DESC, ref, clave
    LIMIT ${parametro(limite + 1)} OFFSET ${parametro((pagina - 1) * limite)}`, valores);
  return { operaciones: r.rows.slice(0, limite), pagina, vista, filtros: aplicados, hayMas: r.rows.length > limite };
}

async function listarAgendamientos() {
  const r = await q(
    "SELECT data FROM agendamientos " +
    "WHERE data->>'eliminado_en' IS NULL AND (data->>'trabajo_hecho' IS NULL OR data->>'trabajo_hecho' != 'true') " +
    "ORDER BY CASE data->>'estado' WHEN 'agendado' THEN 0 WHEN 'pendiente_verificacion' THEN 1 WHEN 'pendiente_pago' THEN 2 ELSE 3 END, " +
    "CASE WHEN data->>'estado' = 'agendado' THEN coalesce(nullif(data->>'pagado_en',''), data->>'creado_en') END ASC NULLS LAST, " +
    "seq DESC"
  );
  return r.rows.map(function (x) { return x.data; });
}

const SQL_TIPO_ALIAS_A = SQL_TIPO.replace(/agendamientos\./g, 'a.');

async function listarServiciosEntrega() {
  const r = await q(`SELECT btrim(data->>'producto') AS nombre, count(*)::int AS cantidad
    FROM agendamientos a
    WHERE data->>'eliminado_en' IS NULL
      AND coalesce(data->>'trabajo_hecho','false') != 'true'
      AND data->>'estado' = 'agendado'
      AND (${SQL_TIPO_ALIAS_A}) = 'trabajo'
      AND ${SERVICIO_ENTREGABLE_SQL}
      AND nullif(btrim(data->>'producto'), '') IS NOT NULL
    GROUP BY btrim(data->>'producto')
    ORDER BY lower(btrim(data->>'producto')), btrim(data->>'producto')`);
  return r.rows;
}

async function listarTrabajosEntrega(servicio) {
  const nombre = typeof servicio === 'string' ? servicio.trim() : '';
  if (!nombre || nombre.length > 200) {
    throw Object.assign(new Error('Selecciona un servicio válido.'), { status: 400 });
  }
  const r = await q(`WITH vinculados AS (
      SELECT a.ref, a.seq, a.data || ${CAMPOS_VINCULO_SQL} ||
        jsonb_build_object('tipo_servicio', (${SQL_TIPO_ALIAS_A})) AS data
      FROM agendamientos a
      WHERE data->>'eliminado_en' IS NULL
        AND coalesce(data->>'trabajo_hecho','false') != 'true'
        AND data->>'estado' = 'agendado'
        AND (${SQL_TIPO_ALIAS_A}) = 'trabajo'
        AND ${SERVICIO_ENTREGABLE_SQL}
        AND btrim(data->>'producto') = $1
    )
    SELECT data
    FROM vinculados
    ORDER BY CASE WHEN ${ADELANTO_PRIORITARIO_SQL} THEN 0 ELSE 1 END,
      coalesce(nullif(data->>'pagado_en',''), data->>'creado_en') ASC NULLS LAST,
      seq DESC`, [nombre]);
  return r.rows.map(row => row.data);
}

// Incluye entregados para los seguimientos posteriores; el listado visible de
// agenda, en cambio, solo contiene pendientes de entrega.
async function listarParaSeguimientos() {
  const r = await q(`SELECT a.data || ${CAMPOS_VINCULO_SQL} AS data
    FROM agendamientos a WHERE a.data->>'eliminado_en' IS NULL
      AND a.data->>'estado' = 'agendado' ORDER BY a.seq`);
  return r.rows.map(x => x.data);
}

async function obtenerParaSeguimiento(ref) {
  const r = await q(`SELECT a.data || ${CAMPOS_VINCULO_SQL} AS data
    FROM agendamientos a WHERE a.ref = $1`, [ref]);
  return r.rows[0]?.data || null;
}

// Congelar solo identidad y orden: pagos, entregas y servicios siguen vigentes.
// Cada vista pertenece a una sesión y a los mismos criterios de búsqueda.
async function listarAgendaPanel(opciones) {
  const filtros = opcionesAgenda(opciones);
  const solicitada = typeof opciones?.vista === 'string' ? opciones.vista : '';
  const vista = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(solicitada) ? solicitada : null;
  // La sesión nunca se guarda ni se expone en los enlaces de navegación.
  const propietario = createHash('sha256').update(String(opciones?.sesion || '')).digest('hex');
  const alcance = JSON.stringify([filtros.buscar, filtros.estado, filtros.tipo, 'estados-entregables-v3', filtros.adelanto]);
  // El contrato ahora filtra filas por estado. Una vista anterior debe reiniciar
  // con aviso, no reutilizar compradores y totales calculados con otras reglas.
  const comprobar = opciones?.comprobar === true;
  if (!comprobar) await q('DELETE FROM agenda_vistas WHERE vence_en <= now()');
  const r = await q(
    `WITH existente AS MATERIALIZED (
       SELECT * FROM agenda_vistas
       WHERE id = $6::uuid AND propietario = $7 AND vence_en > now()
         AND (filtros = $8 OR filtros::jsonb->'criterios' = $8::jsonb)
     ), vinculados AS (
       SELECT a.ref, a.seq, a.data || ${CAMPOS_VINCULO_SQL} AS data FROM agendamientos a
     ), activos AS MATERIALIZED (
       SELECT ref, data || jsonb_build_object('tipo_servicio', ${SQL_TIPO}) AS data, ${CLAVE_CLIENTE_SQL} AS comprador,
         (${ADELANTO_PRIORITARIO_SQL}) AS urgente,
         row_number() OVER (ORDER BY
           CASE WHEN ${ADELANTO_PRIORITARIO_SQL} THEN 0 ELSE 1 END,
           CASE data->>'estado' WHEN 'agendado' THEN 0 WHEN 'pendiente_verificacion' THEN 1 ELSE 2 END,
           CASE WHEN data->>'estado' = 'agendado' THEN coalesce(nullif(data->>'pagado_en',''),data->>'creado_en') END ASC NULLS LAST,
           seq DESC) AS prioridad
       FROM vinculados agendamientos
       WHERE data->>'eliminado_en' IS NULL
         AND (coalesce(data->>'trabajo_hecho','false') != 'true' OR NOT ${SERVICIO_ENTREGABLE_SQL})
         AND ($5 = 'todos' OR (${SQL_TIPO}) = $5)
         AND ($2 = 'todos' OR data->>'estado' = $2)
         AND ($12 = 'todos' OR (${ADELANTO_FILTRO_SQL}))
     ), grupos AS (
       SELECT a.comprador, min(a.prioridad) AS prioridad, count(*)::int AS trabajos
       FROM activos a LEFT JOIN clientes c ON c.id = btrim(a.data->>'cliente_id')
       GROUP BY a.comprador
       HAVING ($1 = '' OR bool_or(strpos(lower(concat_ws(' ', a.data->>'ref',
           a.data->>'pedido_ref', a.data->>'cliente_nombre', a.data->>'contacto',
           a.data->>'producto', a.data->>'objetivo_nombre', c.data->>'email')), lower($1)) > 0)
           OR (lower(btrim($1)) IN ('adelanto', 'adelantos', 'urgencia', 'urgente')
             AND bool_or(a.data->>'adelanto' = 'incluido' OR ${sqlAdelantoIndependiente('a.data')} OR a.data->>'adelanto_vinculado_activo' = 'true')))
     ), revision_actual AS (
       SELECT md5(coalesce(string_agg(jsonb_build_array(a.ref, a.comprador, a.urgente,
         a.data->>'estado', a.data->>'adelanto',
         coalesce(nullif(a.data->>'pagado_en',''), a.data->>'creado_en'))::text,
         ',' ORDER BY a.ref), '')) AS revision
       FROM activos a JOIN grupos g ON g.comprador = a.comprador
     ), nueva AS (
       INSERT INTO agenda_vistas (id, propietario, filtros, compradores, trabajos)
       SELECT $9::uuid, $7,
         jsonb_build_object('criterios', $8::jsonb, 'revision', (SELECT revision FROM revision_actual))::text,
         coalesce(jsonb_agg(comprador ORDER BY prioridad), '[]'::jsonb),
         coalesce(sum(trabajos),0)::int FROM grupos
       HAVING NOT $11::boolean AND NOT EXISTS (SELECT 1 FROM existente)
       RETURNING *
     ), vista AS (
       SELECT *, false AS reiniciada FROM existente
       UNION ALL SELECT *, $10::boolean AS reiniciada FROM nueva
     ), totales AS (
       SELECT id AS vista, reiniciada, compradores, trabajos,
         (filtros::jsonb->>'revision') IS DISTINCT FROM (SELECT revision FROM revision_actual) AS cambios,
         jsonb_array_length(compradores) AS personas,
         greatest(1, ceil(jsonb_array_length(compradores)::numeric / $3::int)::int) AS paginas FROM vista
     ), pagina AS (
       SELECT *, CASE WHEN reiniciada THEN 1 ELSE least($4::int, paginas) END AS actual FROM totales
     ), seleccion AS (
       SELECT comprador, posicion AS prioridad
       FROM pagina, jsonb_array_elements_text(compradores) WITH ORDINALITY AS c(comprador, posicion)
       WHERE posicion > (actual - 1) * $3::int AND posicion <= actual * $3::int
     )
     SELECT pagina.vista, pagina.reiniciada, pagina.cambios, pagina.actual, pagina.paginas,
       pagina.personas, pagina.trabajos, coalesce((
       SELECT jsonb_agg(a.data || jsonb_build_object('cliente_email', coalesce(c.data->>'email',''))
         ORDER BY s.prioridad, a.prioridad)
       FROM seleccion s JOIN activos a ON a.comprador = s.comprador AND NOT $11::boolean
       LEFT JOIN clientes c ON c.id = btrim(a.data->>'cliente_id')
     ), '[]'::jsonb) AS registros FROM pagina`,
    [filtros.buscar, filtros.estado, filtros.tamano, filtros.pagina, filtros.tipo,
      vista, propietario, alcance, randomUUID(), !!solicitada, comprobar, filtros.adelanto]
  );
  const resultado = r.rows[0];
  if (comprobar) return { cambios: resultado ? resultado.cambios : true, caducada: !resultado };
  return {
    registros: resultado.registros,
    ...filtros, pagina: resultado.actual, paginas: resultado.paginas,
    personas: resultado.personas, trabajos: resultado.trabajos,
    vista: resultado.vista, reiniciada: resultado.reiniciada,
    cambios: resultado.cambios,
  };
}

async function resumenPanel(tipo = 'todos') {
  const r = await q(`SELECT
    count(*) FILTER (WHERE data->>'eliminado_en' IS NULL AND (coalesce(data->>'trabajo_hecho','false') != 'true' OR NOT ${SERVICIO_ENTREGABLE_SQL}))::int AS total,
    count(*) FILTER (WHERE data->>'eliminado_en' IS NULL AND coalesce(data->>'trabajo_hecho','false') != 'true' AND data->>'estado' = 'agendado' AND ${SERVICIO_ENTREGABLE_SQL})::int AS agendados,
    count(DISTINCT (${CLAVE_CLIENTE_SQL})) FILTER (WHERE data->>'eliminado_en' IS NULL AND coalesce(data->>'trabajo_hecho','false') != 'true' AND data->>'estado' = 'agendado' AND ${SERVICIO_ENTREGABLE_SQL})::int AS personas_agendadas,
    count(*) FILTER (WHERE data->>'eliminado_en' IS NULL AND (coalesce(data->>'trabajo_hecho','false') != 'true' OR NOT ${SERVICIO_ENTREGABLE_SQL}) AND data->>'estado' = 'pendiente_verificacion')::int AS verificar,
    count(*) FILTER (WHERE data->>'eliminado_en' IS NULL AND data->>'trabajo_hecho' = 'true' AND ${SERVICIO_ENTREGABLE_SQL})::int AS realizados,
    ${SQL_RESUMEN},
    (SELECT count(*)::int FROM catalogo) AS catalogo
    FROM agendamientos WHERE $1 = 'todos' OR (${SQL_TIPO}) = $1`, [tipoPanel(tipo)]);
  return r.rows[0];
}

async function listarCodigosConUsos() {
  const [codigos, usos] = await Promise.all([
    listarCodigos(),
    q("SELECT lower(trim(data->>'codigo_promo')) AS codigo, count(*)::int AS usos FROM agendamientos WHERE coalesce(data->>'estado','') <> 'rechazado' GROUP BY lower(trim(data->>'codigo_promo'))"),
  ]);
  const mapa = new Map(usos.rows.map(x => [x.codigo, x.usos]));
  return codigos.map(c => Object.assign({}, c, { usos: mapa.get(String(c.codigo || '').trim().toLowerCase()) || 0 }));
}

async function obtenerPorPedido(pedidoRef) {
  if (!pedidoRef) return [];
  const r = await q("SELECT data FROM agendamientos WHERE data->>'pedido_ref' = $1 ORDER BY seq ASC", [pedidoRef]);
  return r.rows.map(function (x) { return x.data; });
}

// Todos los agendamientos de un cliente registrado, del más reciente al más
// antiguo. Alimenta la sección "Mis consultas" de la cuenta.
async function listarPorCliente(clienteId) {
  if (!clienteId) return [];
  const r = await q(
    "SELECT data FROM agendamientos WHERE data->>'cliente_id' = $1 ORDER BY seq DESC",
    [clienteId]
  );
  return r.rows.map(function (x) { return x.data; });
}

async function actualizarPorPedido(pedidoRef, cambios) {
  const r = await q(
    "UPDATE agendamientos SET data = data || $2::jsonb WHERE data->>'pedido_ref' = $1 RETURNING data",
    [pedidoRef, j(cambios)]
  );
  return r.rows.map(function (x) { return x.data; });
}

function eliminarFoto(nombre) {
  if (!nombre) return;
  try { fs.unlinkSync(path.join(UPLOADS_DIR, nombre)); } catch (e) { /* noop */ }
}

function eliminarAdjuntos(registro) {
  if (!registro) return;
  eliminarFoto(registro.objetivo_foto);
  eliminarFoto(registro.comprobante);
  if (Array.isArray(registro.evidencia_fotos)) {
    registro.evidencia_fotos.forEach(function (n) { eliminarFoto(n); });
  }
}

async function eliminarPorRef(ref) {
  const r = await q('SELECT data FROM agendamientos WHERE ref = $1', [ref]);
  if (!r.rows[0]) return false;
  // Borrado lógico: marcar como eliminado en lugar de borrar físicamente
  await q(
    'UPDATE agendamientos SET data = data || $2::jsonb WHERE ref = $1',
    [ref, j({ eliminado_en: new Date().toISOString() })]
  );
  return true;
}

async function eliminarDefinitivamentePorRef(ref) {
  const client = await pool.connect();
  let registro;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [427100120]);
    const r = await client.query('DELETE FROM agendamientos WHERE ref = $1 RETURNING data', [ref]);
    registro = r.rows[0]?.data;
    await client.query(`UPDATE agendamientos SET data = data - 'adelanto_servicio_ref'
      WHERE data->>'adelanto_servicio_ref' = $1`, [ref]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
  if (registro) eliminarAdjuntos(registro);
  return !!registro;
}

async function restaurarPorRef(ref) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Mismo orden que el consumidor: primero aviso, después agendamiento.
    // Si está cancelando por eliminación, esperar su COMMIT antes de restaurar
    // evita que una cancelación tardía deje perdido el aviso recuperado.
    const aviso = await client.query('SELECT estado, enviado_en FROM avisos_realizado WHERE ref = $1 FOR UPDATE', [ref]);
    const r = await client.query(
      'UPDATE agendamientos SET data = data || $2::jsonb WHERE ref = $1 RETURNING data',
      [ref, j({ eliminado_en: null })]
    );
    const reg = r.rows[0]?.data;
    if (aviso.rows[0]?.estado === 'cancelado' && !aviso.rows[0].enviado_en &&
        reg?.trabajo_hecho === true && reg.estado === 'agendado' && !esAdelantoIndependiente(reg) &&
        reg.cliente_id && !reg.cliente_aviso_realizado && !reg.aviso_realizado_enviado) {
      const cliente = await client.query('SELECT data FROM clientes WHERE id = $1', [reg.cliente_id]);
      const to = cliente.rows[0]?.data.email;
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(to || '').trim())) {
        // No reiniciar intentos ni su historial; tampoco alterar pendientes
        // existentes (incluido su backoff) ni crear avisos para entregas antiguas.
        await client.query(`UPDATE avisos_realizado SET estado = 'pendiente',
          proximo_intento = now() WHERE ref = $1`, [ref]);
      }
    }
    await client.query('COMMIT');
    return reg || null;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
}

async function listarEliminados(tipo = 'todos') {
  const r = await q(`SELECT data FROM agendamientos WHERE data->>'eliminado_en' IS NOT NULL
    AND ($1 = 'todos' OR (${SQL_TIPO}) = $1) ORDER BY data->>'eliminado_en' DESC`, [tipoPanel(tipo)]);
  return r.rows.map(function (x) { return x.data; });
}

async function listarRealizados(tipo = 'todos') {
  const r = await q(`SELECT data FROM agendamientos WHERE data->>'trabajo_hecho' = 'true' AND data->>'eliminado_en' IS NULL
    AND ${SERVICIO_ENTREGABLE_SQL}
    AND ($1 = 'todos' OR (${SQL_TIPO}) = $1) ORDER BY data->>'trabajo_hecho_en' DESC NULLS LAST`, [tipoPanel(tipo)]);
  return r.rows.map(function (x) { return x.data; });
}

async function eliminarPendientesAntiguos(horas) {
  const limiteIso = new Date(Date.now() - horas * 60 * 60 * 1000).toISOString();
  const r = await q(
    "SELECT ref, data FROM agendamientos WHERE data->>'estado' = 'pendiente_pago' AND coalesce(data->>'creado_en', '') <> '' AND data->>'creado_en' < $1",
    [limiteIso]
  );
  if (!r.rows.length) return 0;
  for (const row of r.rows) eliminarAdjuntos(row.data);
  await q('DELETE FROM agendamientos WHERE ref = ANY($1)', [r.rows.map(function (x) { return x.ref; })]);
  return r.rows.length;
}

// Pagos con Wompi que quedaron en "pendiente_pago" (el cliente pagó pero nunca
// volvió a la página de gracias y/o el webhook no llegó). Se usan para
// reconciliar contra la API de Wompi por REFERENCIA (sin necesitar el id de
// transacción) antes de agendar o de borrar por antigüedad, para no perder
// pagos ya realizados.
async function listarPendientesPagoWompi() {
  const r = await q(
    "SELECT ref, data FROM agendamientos WHERE data->>'estado' = 'pendiente_pago' AND data->>'metodo' = 'wompi'"
  );
  return r.rows.map(function (x) { return x.data; });
}

/* ---------- Promociones (promos por fecha y códigos) ---------- */
async function listarPromos() {
  const r = await q('SELECT data FROM promos ORDER BY seq ASC');
  return r.rows.map(function (x) { return x.data; });
}

async function crearPromo(promo) {
  const r = await q(
    'INSERT INTO promos (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data RETURNING data',
    [promo.id, j(promo)]
  );
  return r.rows[0].data;
}

async function eliminarPromo(id) {
  const r = await q('DELETE FROM promos WHERE id = $1', [id]);
  return r.rowCount > 0;
}

async function listarCodigos() {
  const r = await q('SELECT data FROM codigos ORDER BY seq ASC');
  return r.rows.map(function (x) { return x.data; });
}

async function crearCodigo(codigo) {
  const r = await q(
    'INSERT INTO codigos (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data RETURNING data',
    [codigo.id, j(codigo)]
  );
  return r.rows[0].data;
}

async function eliminarCodigo(id) {
  const r = await q('DELETE FROM codigos WHERE id = $1', [id]);
  return r.rowCount > 0;
}

// Cuenta cuántas veces se ha usado un código promocional (agendamientos que lo
// llevan aplicado y que no fueron rechazados; así los cupos se liberan solos).
async function contarUsosCodigo(codigoStr) {
  const cod = String(codigoStr || '').trim().toLowerCase();
  if (!cod) return 0;
  const r = await q(
    "SELECT count(*)::int AS n FROM agendamientos WHERE lower(trim(data->>'codigo_promo')) = $1 AND coalesce(data->>'estado', '') <> 'rechazado'",
    [cod]
  );
  return r.rows[0].n;
}

/* ---------- Cuentas de cliente (correo + contraseña) ---------- */
function normalizarEmail(email) {
  return String(email || '').trim().toLowerCase();
}

async function obtenerClientePorEmail(email) {
  const e = normalizarEmail(email);
  if (!e) return null;
  const r = await q('SELECT data FROM clientes WHERE email = $1', [e]);
  return r.rows[0] ? r.rows[0].data : null;
}

async function obtenerClientePorId(id) {
  if (!id) return null;
  const r = await q('SELECT data FROM clientes WHERE id = $1', [id]);
  return r.rows[0] ? r.rows[0].data : null;
}

async function crearCliente(cliente) {
  const r = await q(
    'INSERT INTO clientes (id, email, data) VALUES ($1, $2, $3::jsonb) ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, data = EXCLUDED.data RETURNING data',
    [cliente.id, normalizarEmail(cliente.email), j(cliente)]
  );
  return r.rows[0].data;
}

async function actualizarClientePorId(id, cambios) {
  const r = await q(
    "UPDATE clientes SET data = data || $2::jsonb, email = coalesce(lower(($2::jsonb)->>'email'), email) WHERE id = $1 RETURNING data",
    [id, j(cambios)]
  );
  return r.rows[0] ? r.rows[0].data : null;
}

async function guardarCarritoCliente(id, carrito) {
  return actualizarClientePorId(id, { carrito: Array.isArray(carrito) ? carrito : [] });
}

/* ---------- Usuarios del panel + auditoría de accesos ---------- */
function normalizarUsuario(usuario) {
  return String(usuario || '').trim().toLowerCase();
}

async function listarUsuariosAdmin() {
  const r = await q("SELECT data FROM usuarios_admin ORDER BY data->>'usuario' ASC");
  return r.rows.map(function (x) { return x.data; });
}

async function obtenerUsuarioAdmin(usuario) {
  const u = normalizarUsuario(usuario);
  if (!u) return null;
  const r = await q('SELECT data FROM usuarios_admin WHERE usuario = $1', [u]);
  return r.rows[0] ? r.rows[0].data : null;
}

async function obtenerUsuarioAdminPorId(id) {
  if (!id) return null;
  const r = await q('SELECT data FROM usuarios_admin WHERE id = $1', [id]);
  return r.rows[0] ? r.rows[0].data : null;
}

async function crearUsuarioAdmin(usuario) {
  const r = await q(
    'INSERT INTO usuarios_admin (id, usuario, data) VALUES ($1, $2, $3::jsonb) ON CONFLICT (id) DO UPDATE SET usuario = EXCLUDED.usuario, data = EXCLUDED.data RETURNING data',
    [usuario.id, normalizarUsuario(usuario.usuario), j(usuario)]
  );
  return r.rows[0].data;
}

async function actualizarUsuarioAdmin(id, cambios) {
  const r = await q(
    'UPDATE usuarios_admin SET data = data || $2::jsonb WHERE id = $1 RETURNING data',
    [id, j(cambios)]
  );
  return r.rows[0] ? r.rows[0].data : null;
}

async function eliminarUsuarioAdmin(id) {
  const r = await q('DELETE FROM usuarios_admin WHERE id = $1', [id]);
  return r.rowCount > 0;
}

async function listarDestinatariosNotificaciones() {
  const r = await q('SELECT data FROM destinatarios_notificaciones ORDER BY email');
  return r.rows.map(x => x.data);
}

async function obtenerDestinatarioNotificaciones(id) {
  const r = await q('SELECT data FROM destinatarios_notificaciones WHERE id = $1', [id]);
  return r.rows[0] ? r.rows[0].data : null;
}

async function guardarDestinatarioNotificaciones(destinatario) {
  const r = await q(
    `INSERT INTO destinatarios_notificaciones (id, email, data) VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, data = EXCLUDED.data RETURNING data`,
    [destinatario.id, normalizarEmail(destinatario.email), j(destinatario)]
  );
  return r.rows[0].data;
}

async function eliminarDestinatarioNotificaciones(id) {
  const r = await q('DELETE FROM destinatarios_notificaciones WHERE id = $1', [id]);
  return r.rowCount > 0;
}

// Guarda un evento de acceso y conserva como máximo los últimos 500.
async function registrarAcceso(evento) {
  await q(
    "INSERT INTO accesos (data) VALUES ($1::jsonb) ON CONFLICT ((data->>'id')) DO NOTHING",
    [j(evento)]
  );
  await q('DELETE FROM accesos WHERE seq NOT IN (SELECT seq FROM accesos ORDER BY seq DESC LIMIT 500)');
  return evento;
}

async function listarAccesos(limite) {
  if (limite) {
    const r = await q('SELECT data FROM accesos ORDER BY seq DESC LIMIT $1', [limite]);
    return r.rows.map(function (x) { return x.data; });
  }
  const r = await q('SELECT data FROM accesos ORDER BY seq DESC');
  return r.rows.map(function (x) { return x.data; });
}

/* ---------- Catálogo administrable ---------- */
async function listarCatalogo() {
  const r = await q(
    "SELECT data FROM catalogo ORDER BY CASE data->>'tipo' WHEN 'hechizo' THEN 0 ELSE 1 END, " +
    "coalesce((data->>'orden')::integer, 9999), seq ASC"
  );
  return r.rows.map(function (x) { return x.data; });
}

async function actualizarPreciosCatalogo(cambios, originales, actor) {
  const precios = require('./catalogo-precios');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pendientes = [];
    // Orden estable y bloqueo también para originales aún sin fila persistida.
    for (const cambio of [...cambios].sort((a, b) => a.id.localeCompare(b.id))) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['precio-catalogo:' + cambio.id]);
      const r = await client.query('SELECT data FROM catalogo WHERE id = $1 FOR UPDATE', [cambio.id]);
      const guardado = r.rows[0]?.data;
      const base = originales.get(cambio.id);
      const actual = guardado || base;
      if (!actual || !['hechizo', 'lectura'].includes(actual.tipo)) {
        throw Object.assign(new Error('Un servicio ya no existe. Recarga la lista.'), { status: 409 });
      }
      precios.validarCambio(precios.publico(actual), cambio);
      pendientes.push({ cambio, guardado, actual });
    }
    for (const { cambio, guardado, actual } of pendientes) {
      const { html, revision, ...datos } = actual;
      const nuevo = { ...datos, precio_cop: cambio.precio_cop, precio_usd: cambio.precio_usd,
        actualizado_en: new Date().toISOString() };
      if (guardado) await client.query('UPDATE catalogo SET data = $2::jsonb WHERE id = $1', [cambio.id, j(nuevo)]);
      else await client.query('INSERT INTO catalogo (id, data) VALUES ($1, $2::jsonb)', [cambio.id, j(nuevo)]);
      await client.query('INSERT INTO catalogo_historial (data) VALUES ($1::jsonb)',
        [j(historialCatalogo.evento('edicion', actual, nuevo, actor))]);
    }
    await client.query('COMMIT');
    return pendientes.length;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
}

async function listarCatalogoActivo() {
  const r = await q(
    "SELECT data FROM catalogo WHERE coalesce(data->>'activo','true') = 'true' " +
    "ORDER BY CASE data->>'tipo' WHEN 'hechizo' THEN 0 ELSE 1 END, " +
    "coalesce((data->>'orden')::integer, 9999), seq ASC"
  );
  return r.rows.map(function (x) { return x.data; });
}

async function obtenerCatalogoPorId(id) {
  const r = await q('SELECT data FROM catalogo WHERE id = $1', [id]);
  return r.rows[0] ? r.rows[0].data : null;
}

async function mutarCatalogo(id, cambios, actor, operacion) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let anterior = null, nuevo = null, accion = operacion;
    if (operacion === 'creacion') {
      const r = await client.query('INSERT INTO catalogo (id, data) VALUES ($1, $2::jsonb) RETURNING data', [id, j(cambios)]);
      nuevo = r.rows[0].data;
    } else {
      const r = await client.query('SELECT data FROM catalogo WHERE id = $1 FOR UPDATE', [id]);
      anterior = r.rows[0] ? r.rows[0].data : null;
      if (!anterior) { await client.query('ROLLBACK'); return null; }
      if (operacion === 'eliminacion') {
        await client.query('DELETE FROM catalogo WHERE id = $1', [id]);
      } else {
        if (operacion === 'estado') {
          cambios = { activo: anterior.activo === false, actualizado_en: new Date().toISOString() };
          accion = cambios.activo ? 'activacion' : 'desactivacion';
        } else {
          // Una edición de precio/nombre no puede revertir un estado concurrente.
          cambios = { ...cambios };
          delete cambios.activo;
        }
        const actualizado = await client.query('UPDATE catalogo SET data = data || $2::jsonb WHERE id = $1 RETURNING data', [id, j(cambios)]);
        nuevo = actualizado.rows[0].data;
      }
    }
    const evento = historialCatalogo.evento(accion, anterior, nuevo, actor);
    await client.query('INSERT INTO catalogo_historial (data) VALUES ($1::jsonb)', [j(evento)]);
    await client.query('COMMIT');
    return nuevo || anterior;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function guardarCatalogoItem(item, actor) {
  return mutarCatalogo(item.id, item, actor, 'creacion');
}

async function actualizarCatalogoItem(id, cambios, actor, operacion) {
  return mutarCatalogo(id, cambios, actor, operacion === 'estado' ? 'estado' : 'edicion');
}

async function eliminarCatalogoItem(id, actor) {
  return mutarCatalogo(id, null, actor, 'eliminacion');
}

async function listarHistorialCatalogo(query) {
  const f = historialCatalogo.filtros(query);
  const params = [];
  const condiciones = [];
  function condicion(sql, valor) {
    params.push(valor);
    condiciones.push(sql.replace('?', '$' + params.length));
  }
  if (f.buscar) condicion(`strpos(lower(concat_ws(' ', data->>'catalogo_id', data->>'usuario',
    data->>'usuario_id', data->'anterior'->>'nombre', data->'nuevo'->>'nombre')), lower(?)) > 0`, f.buscar);
  if (f.accion) condicion("data->>'accion' = ?", f.accion);
  if (f.desde) condicion("data->>'fecha' >= ?", f.desde + 'T00:00:00.000Z');
  // Fechas UTC y límite superior inclusivo hasta el último milisegundo.
  if (f.hasta) condicion("data->>'fecha' <= ?", f.hasta + 'T23:59:59.999Z');
  const where = condiciones.length ? ' WHERE ' + condiciones.join(' AND ') : '';
  const limite = 30;
  params.push(limite + 1, (f.pagina - 1) * limite);
  const r = await q('SELECT data FROM catalogo_historial' + where +
    " ORDER BY data->>'fecha' DESC, seq DESC LIMIT $" + (params.length - 1) + ' OFFSET $' + params.length, params);
  return { filtros: f, eventos: r.rows.slice(0, limite).map(x => x.data), hayMas: r.rows.length > limite };
}

asegurarDirectorios();

module.exports = {
  DATA_DIR: DATA_DIR,
  DB_FILE: DB_FILE,
  UPLOADS_DIR: UPLOADS_DIR,
  pool: pool,
  init: init,
  migrarDesdeJSON: migrarDesdeJSON,
  verificarMigracion: verificarMigracion,
  verificarConexion: verificarConexion,
  cerrar: cerrar,
  crearAgendamiento: crearAgendamiento,
  obtenerPorRef: obtenerPorRef,
  actualizarPorRef: actualizarPorRef,
  guardarEvidencia,
  protegerCarga,
  limpiarUploadsHuerfanos,
  finalizarCorreoEvidencia,
  verificarRecepcionEvidencia,
  registrarNoRecepcionEvidencia,
  listarCorreosEvidenciaPendientes,
  obtenerVinculoAdelanto,
  candidatosAdelanto,
  vincularAdelanto,
  actualizarEstadoWompi,
  marcarTrabajoRealizado,
  procesarSiguienteAvisoRealizado,
  obtenerPorPedido: obtenerPorPedido,
  listarPorCliente: listarPorCliente,
  actualizarPorPedido: actualizarPorPedido,
  listarAgendamientos: listarAgendamientos,
  listarServiciosEntrega: listarServiciosEntrega,
  listarTrabajosEntrega: listarTrabajosEntrega,
  listarParaSeguimientos,
  obtenerParaSeguimiento,
  eliminarPorRef: eliminarPorRef,
  eliminarDefinitivamentePorRef: eliminarDefinitivamentePorRef,
  restaurarPorRef: restaurarPorRef,
  listarEliminados: listarEliminados,
  listarRealizados: listarRealizados,
  eliminarPendientesAntiguos: eliminarPendientesAntiguos,
  listarPendientesPagoWompi: listarPendientesPagoWompi,
  listarPromos: listarPromos,
  crearPromo: crearPromo,
  eliminarPromo: eliminarPromo,
  listarCodigos: listarCodigos,
  crearCodigo: crearCodigo,
  eliminarCodigo: eliminarCodigo,
  contarUsosCodigo: contarUsosCodigo,
  normalizarEmail: normalizarEmail,
  obtenerClientePorEmail: obtenerClientePorEmail,
  obtenerClientePorId: obtenerClientePorId,
  crearCliente: crearCliente,
  actualizarClientePorId: actualizarClientePorId,
  guardarCarritoCliente: guardarCarritoCliente,
  normalizarUsuario: normalizarUsuario,
  listarUsuariosAdmin: listarUsuariosAdmin,
  obtenerUsuarioAdmin: obtenerUsuarioAdmin,
  obtenerUsuarioAdminPorId: obtenerUsuarioAdminPorId,
  crearUsuarioAdmin: crearUsuarioAdmin,
  actualizarUsuarioAdmin: actualizarUsuarioAdmin,
  eliminarUsuarioAdmin: eliminarUsuarioAdmin,
  listarDestinatariosNotificaciones,
  obtenerDestinatarioNotificaciones,
  guardarDestinatarioNotificaciones,
  eliminarDestinatarioNotificaciones,
  registrarAcceso: registrarAcceso,
  listarAccesos: listarAccesos,
  listarCatalogo: listarCatalogo,
  actualizarPreciosCatalogo,
  listarAgendaPanel: listarAgendaPanel,
  resumenPanel: resumenPanel,
  listarCodigosConUsos: listarCodigosConUsos,
  listarCatalogoActivo: listarCatalogoActivo,
  obtenerCatalogoPorId: obtenerCatalogoPorId,
  guardarCatalogoItem: guardarCatalogoItem,
  actualizarCatalogoItem: actualizarCatalogoItem,
  eliminarCatalogoItem: eliminarCatalogoItem,
  listarHistorialCatalogo: listarHistorialCatalogo,
};
