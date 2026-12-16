(function () {
  // Sin llave de respaldo: la llave pública llega SOLO desde /api/config.
  var WOMPI_PUBLIC_KEY = '';
  var PAUSA_AGENDAMIENTO = {
    activa: Boolean(document.body && document.body.hasAttribute('data-agendamiento-pausado')),
    mensaje: 'Del 20 de diciembre al 5 de enero no estaremos agendando servicios. Retomamos los agendamientos a partir del 6 de enero.'
  };

  function cargarConfig() {
    return fetch('/api/config', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (cfg) {
        if (cfg && cfg.wompiPublicKey) WOMPI_PUBLIC_KEY = String(cfg.wompiPublicKey);
        if (cfg && cfg.pausaAgendamiento) {
          PAUSA_AGENDAMIENTO = {
            activa: Boolean(cfg.pausaAgendamiento.activa),
            mensaje: String(cfg.pausaAgendamiento.mensaje || PAUSA_AGENDAMIENTO.mensaje)
          };
        }
      })
      .catch(function () {});
  }
  var CONFIG_LISTA = cargarConfig();

  function mostrarAvisoPausa() {
    var existente = document.getElementById('fs-pausa-modal-bg');
    if (existente) existente.remove();
    var fondo = document.createElement('div');
    fondo.id = 'fs-pausa-modal-bg';
    fondo.className = 'fs-pausa-modal-bg';
    fondo.setAttribute('role', 'dialog');
    fondo.setAttribute('aria-modal', 'true');
    fondo.setAttribute('aria-label', 'Agendamientos pausados');
    var caja = document.createElement('div');
    caja.className = 'fs-pausa-modal';
    var h3 = document.createElement('h3');
    h3.textContent = '✦ Agenda pausada temporalmente ✦';
    var p = document.createElement('p');
    p.textContent = PAUSA_AGENDAMIENTO.mensaje;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Entendido';
    function cerrar() { fondo.remove(); }
    btn.addEventListener('click', cerrar);
    fondo.addEventListener('click', function (ev) { if (ev.target === fondo) cerrar(); });
    caja.appendChild(h3);
    caja.appendChild(p);
    caja.appendChild(btn);
    fondo.appendChild(caja);
    document.body.appendChild(fondo);
    btn.focus();
  }

  function llavePublica() {
    return CONFIG_LISTA.then(function () {
      if (WOMPI_PUBLIC_KEY) return WOMPI_PUBLIC_KEY;
      CONFIG_LISTA = cargarConfig();
      return CONFIG_LISTA;
    }).then(function () {
      if (!WOMPI_PUBLIC_KEY) {
        throw new Error('El pago con Wompi no está disponible ahora mismo (falta la configuración pública). Prueba por transferencia o escríbenos.');
      }
      return WOMPI_PUBLIC_KEY;
    });
  }

  var ACLARACIONES_RESUMEN = [
    'Al pagar por Wompi, el total <strong>incluye la comisión</strong> de la pasarela de pago.',
    'El trabajo se agenda únicamente cuando el pago esté <strong>totalmente cancelado</strong>.',
    '<strong>No se realizan reembolsos</strong> después de haber realizado el pago.',
    'Si deseas el hechizo con urgencia (mismo día o en los tres días siguientes), se aplica el recargo indicado en el resumen del pedido.',
    'Al realizar el pago, envía el comprobante junto con tus datos (nombre completo y fecha de nacimiento) por TikTok o Telegram.',
    'Si el servicio incluye a otra persona, también debes enviar sus datos o signo zodiacal.',
    'Lunes a viernes: 1:40 p.m. a 9:30 p.m. (hora Colombia). Sábados: 11:30 a.m. a 5:30 p.m.',
    'Al pagar se asume que leíste <strong>TODAS</strong> las aclaraciones y las aceptas.'
  ];

  var REGEX_COP = /\$\s*([0-9]{1,3}(?:\.[0-9]{3})+)/;
  var REGEX_USD = /([0-9]+(?:[.,][0-9]+)?)\s*usd/i;

  var METODOS_PAGO = [
    { nombre: 'BBVA México', detalle: '4152314395088746 · Naomi Carrillo' },
    { nombre: 'Nequi', detalle: '3104462860 (Sa* Izq**)' },
    { nombre: 'Mercado Pago', detalle: 'opacelia (Celeste Villalba)' },
    { nombre: 'Yape', detalle: '964 806 000 (Andrea)' },
    { nombre: 'Banco Popular RD', detalle: 'Ahorros: 844480111 · Cédula: 40215343837' },
    { nombre: 'También', detalle: 'Western Union y Remitly' }
  ];

  var URL_ASTROPAY = 'https://onetouch.astropay.com/payment?external_reference_id=D90q4hqQNtroahncdgks9jBSIKMwxV89';

  // Adelanto (urgencia): mismo valor que la "urgencia" del catálogo. Debe
  // coincidir con ADELANTO_COP/ADELANTO_USD en server.js.
  var ADELANTO_COP = 28000;
  var ADELANTO_USD = '10';
  var ADELANTO_TEXTO = '$28.000 COP · 10 USD';

  function extraerPrecioCOP(texto) {
    var match = texto.match(REGEX_COP);
    if (match) {
      var val = parseInt(match[1].replace(/\./g, ''), 10);
      if (val > 999) return val;
    }
    return null;
  }

  function extraerPrecioUSD(texto) {
    var match = texto.match(REGEX_USD);
    if (match) return match[1].replace(',', '.');
    return null;
  }

  function extraerNombreProducto(texto, ficha) {
    if (ficha && ficha.getAttribute && ficha.getAttribute('data-catalogo-nombre')) {
      return ficha.getAttribute('data-catalogo-nombre').trim();
    }
    var titulo = ficha && ficha.querySelector ? ficha.querySelector('strong') : null;
    var linea = titulo ? (titulo.textContent || '').trim() : texto.split('\n')[0].trim();
    linea = linea.replace(/[ෆ⟡⊹˚꒦ᶻ𝗓𐰁ೀ𖥔ꗯಎ☼𝜗᭪𐙚✩✦ᵎ]/g, '').trim();
    linea = linea.replace(/^\s*/, '').trim();
    if (linea.length > 60) linea = linea.substring(0, 57) + '…';
    return linea;
  }

  // Nombre corto y legible para un extra de la sección de aclaraciones (que son
  // frases, no fichas de producto). Reconoce los extras conocidos y, si no,
  // recorta la frase antes del precio.
  function limpiarNombreExtra(texto) {
    var t = (texto || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    var low = t.toLowerCase();
    if (low.indexOf('urgencia') !== -1) return 'Adelanto (urgencia)';
    if (low.indexOf('velación') !== -1 || low.indexOf('velacion') !== -1) return 'Velación nocturna';
    if (low.indexOf('ocultamiento') !== -1) return 'Ocultamiento';
    if (low.indexOf('velita') !== -1) return 'Velita de ansiedad';
    t = t.replace(/^[^0-9A-Za-zÁÉÍÓÚáéíóúÑñ]+/, '');
    t = t.replace(/^si deseas (una |un )?/i, '').replace(/^si hacés /i, '');
    t = t.split(/[,(]|\$/)[0].trim();
    if (t.length > 60) t = t.substring(0, 57) + '…';
    return t ? t.charAt(0).toUpperCase() + t.slice(1) : 'Extra';
  }

  // Promociones por fecha activas (mapa clave -> porcentaje). Se llena al iniciar.
  var PROMOS_FECHA = {};
  var ICONOS_HECHIZO = /[ෆ⟡⊹˚꒦ᶻ𝗓𐰁ೀ𖥔ꗯಎ☼𝜗᭪𐙚✩ᵎ]/g;

  // Deriva la clave estable de un hechizo (debe coincidir con el servidor).
  function claveHechizo(strongEl) {
    if (!strongEl) return '';
    var ficha = strongEl.closest && strongEl.closest('.p[data-hechizo-clave]');
    if (ficha && ficha.getAttribute('data-hechizo-clave')) {
      return ficha.getAttribute('data-hechizo-clave').trim().toLowerCase();
    }
    var t = (strongEl.textContent || '')
      .replace(/\u00a0/g, ' ')
      .replace(ICONOS_HECHIZO, '')
      .replace(/\s+/g, ' ')
      .trim();
    return t.toLowerCase();
  }

  function aplicarDescuentoCliente(base, pct) {
    var p = Math.max(0, Math.min(100, Number(pct) || 0));
    return Math.round(base * (1 - p / 100));
  }

  function crearModal() {
    var estilos = document.createElement('style');
    estilos.textContent = [
      '#wompi-overlay{display:none;position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.88);backdrop-filter:blur(5px);-webkit-backdrop-filter:blur(5px);align-items:center;justify-content:center;padding:16px;}',
      '#wompi-overlay.activo{display:flex;}',
      '#wompi-modal{background:#100109;background-image:linear-gradient(360deg, rgba(0,0,0,0.72) 0%, rgba(125,55,84,0.10) 100%);border:solid 1px #C2A7B7;box-shadow:0 0 0 4px rgba(125,55,84,0.15), 0 20px 60px rgba(0,0,0,0.7);max-width:420px;width:100%;max-height:90vh;overflow-y:auto;padding:26px 24px;font-family:"Poppins",sans-serif;color:#fff;position:relative;font-size:16px;}',
      '#wompi-modal .wm-deco{text-align:center;color:#7D3754;font-size:11px;letter-spacing:0.1em;margin-bottom:6px;}',
      '#wompi-modal h3{text-align:center;color:#F0A3C3;font-size:17px;font-weight:900;margin-bottom:14px;letter-spacing:0.03em;text-transform:uppercase;}',
      '#wompi-modal h3 span{color:#9C4C6D;}',
      '#wompi-modal .wm-producto{text-align:center;font-size:14px;font-weight:700;color:#fff;margin-bottom:3px;line-height:1.35;}',
      '#wompi-modal .wm-precio{text-align:center;font-size:19px;font-weight:900;font-style:italic;color:#F0A3C3;margin-bottom:16px;}',
      '#wompi-modal .wm-precio-tachado{color:#b58ca1;text-decoration:line-through;font-weight:600;font-size:14px;margin-right:6px;}',
      '#wompi-modal .wm-precio-off{display:inline-block;background:#7D3754;color:#fff;font-size:11px;font-weight:800;font-style:normal;padding:2px 8px;border-radius:20px;margin-left:6px;vertical-align:middle;}',
      '#wompi-modal .wm-promo{background:rgba(125,55,84,0.10);border:1px solid rgba(194,167,183,0.25);border-radius:8px;padding:12px 14px;margin-bottom:14px;}',
      '#wompi-modal .wm-promo .wm-label{margin-bottom:0;}',
      '#wompi-modal .wm-codigo-btn{padding:0 16px;background:#7D3754;color:#fff;border:1px solid #C2A7B7;border-radius:7px;font-family:"Poppins",sans-serif;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;}',
      '#wompi-modal .wm-codigo-btn:hover{background:#9C4C6D;}',
      '#wompi-modal .wm-codigo-msg{font-size:11px;margin-top:8px;line-height:1.4;min-height:0;}',
      '#wompi-modal .wm-codigo-msg.ok{color:#9be0b4;}',
      '#wompi-modal .wm-codigo-msg.err{color:#f3b6cd;}',
      '.wm-promo-badge{display:inline-block;margin-left:0.4rem;padding:0.12rem 0.5rem;font-family:"Poppins",sans-serif;font-size:0.42rem;font-weight:800;letter-spacing:0.04em;color:#fff;background:#7D3754;border-radius:2rem;vertical-align:middle;}',
      '#wompi-modal .wm-divider{border:none;border-top:1px solid rgba(194,167,183,0.35);margin:14px 0;}',
      '#wompi-modal .wm-form-titulo{text-align:center;font-size:12px;font-weight:700;color:#F0A3C3;letter-spacing:0.04em;margin-bottom:12px;}',
      '#wompi-modal .wm-form-titulo span{color:#9C4C6D;}',
      '#wompi-modal .wm-label{display:block;font-size:11.5px;color:#e0c0cf;margin-bottom:12px;font-weight:500;}',
      '#wompi-modal .wm-label .wm-req{color:#F0A3C3;}',
      '#wompi-modal .wm-input{display:block;width:100%;margin-top:5px;padding:10px 12px;border-radius:7px;border:1px solid rgba(194,167,183,0.4);background:rgba(0,0,0,0.35);color:#fff;font-family:"Poppins",sans-serif;font-size:13px;}',
      '#wompi-modal .wm-input:focus{outline:none;border-color:#F0A3C3;}',
      '#wompi-modal .wm-textarea{resize:vertical;min-height:60px;}',
      '#wompi-modal .wm-file{padding:8px 10px;font-size:12px;color:#d6b9c8;}',
      '#wompi-modal .wm-file::file-selector-button{background:#7D3754;color:#fff;border:1px solid #C2A7B7;border-radius:20px;padding:5px 12px;font-size:11px;cursor:pointer;margin-right:10px;font-family:"Poppins",sans-serif;}',
      '#wompi-modal .wm-fieldset{background:rgba(125,55,84,0.10);border:1px solid rgba(194,167,183,0.25);border-radius:8px;padding:14px 14px 4px;margin-bottom:14px;}',
      '#wompi-modal .wm-fieldset-tit{font-size:12px;font-weight:700;color:#F0A3C3;margin-bottom:4px;}',
      '#wompi-modal .wm-fieldset-sub{font-size:10.5px;color:#b58ca1;line-height:1.45;margin-bottom:12px;}',
      '#wompi-modal .wm-aclaraciones-titulo{text-align:center;font-size:12px;font-weight:700;color:#F0A3C3;letter-spacing:0.04em;margin-bottom:10px;}',
      '#wompi-modal .wm-aclaraciones-titulo span{color:#9C4C6D;}',
      '#wompi-modal .wm-aclaraciones-lista{background:rgba(125,55,84,0.10);border:1px solid rgba(194,167,183,0.25);border-radius:6px;padding:14px 16px;margin-bottom:14px;max-height:140px;overflow-y:auto;}',
      '#wompi-modal .wm-aclaraciones-lista li{font-size:12px;color:#d6b9c8;line-height:1.55;margin-bottom:8px;padding-left:18px;position:relative;}',
      '#wompi-modal .wm-aclaraciones-lista li:last-child{margin-bottom:0;}',
      '#wompi-modal .wm-aclaraciones-lista li::before{content:"ꪮꫀ.";position:absolute;left:0;color:#9C4C6D;font-size:10px;}',
      '#wompi-modal .wm-aclaraciones-lista li strong{color:#F0A3C3;}',
      '#wompi-modal .wm-aclaraciones-link{display:block;font-size:12px;color:#F0A3C3;text-decoration:underline;margin-bottom:16px;text-align:center;}',
      '#wompi-modal .wm-check-wrap{display:flex;align-items:flex-start;gap:10px;margin-bottom:14px;cursor:pointer;background:rgba(125,55,84,0.08);border:1px solid rgba(194,167,183,0.25);border-radius:6px;padding:12px 13px;}',
      '#wompi-modal .wm-check-wrap input[type=checkbox]{width:18px;height:18px;min-width:18px;accent-color:#7D3754;margin-top:2px;cursor:pointer;}',
      '#wompi-modal .wm-check-wrap label{font-size:12px;color:#e0c0cf;line-height:1.45;cursor:pointer;}',
      '#wompi-modal .wm-check-wrap label strong{color:#F0A3C3;}',
      '#wompi-modal .wm-error{display:none;background:rgba(229,123,160,0.14);border:1px solid rgba(229,123,160,0.4);color:#f3b6cd;font-size:11.5px;padding:9px 11px;border-radius:6px;margin-bottom:14px;text-align:center;}',
      '#wompi-modal .wm-error.activo{display:block;}',
      '#wompi-modal .wm-btn-pagar{display:block;width:100%;padding:13px;background-color:#7D3754;background-image:linear-gradient(360deg, rgba(0,0,0,0.72) 0%, rgba(125,55,84,0.012) 100%);color:#fff;font-family:"Poppins",sans-serif;font-size:14px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;border:solid 1px #C2A7B7;border-radius:48px;cursor:pointer;transition:transform 0.125s ease,opacity 0.2s;text-align:center;text-decoration:none;}',
      '#wompi-modal .wm-btn-pagar:hover:not(:disabled){transform:translateY(-1px);}',
      '#wompi-modal .wm-btn-pagar:disabled{opacity:0.35;cursor:not-allowed;border-color:rgba(194,167,183,0.4);}',
      '#wompi-modal .wm-btn-cerrar{position:absolute;top:12px;right:14px;background:none;border:none;color:#9C4C6D;font-size:22px;cursor:pointer;line-height:1;transition:color 0.15s;}',
      '#wompi-modal .wm-btn-cerrar:hover{color:#F0A3C3;}',
      '#wompi-modal .wm-nota{font-size:10px;color:#9c7788;text-align:center;margin-top:11px;}',
      '.wm-pay-btn{display:inline-block;margin-top:0.5rem;padding:0.22rem 0.7rem;font-family:"Poppins",sans-serif;font-size:0.48rem;font-weight:700;letter-spacing:0.07em;text-transform:uppercase;color:#fff;background-color:#7D3754;background-image:linear-gradient(360deg, rgba(0,0,0,0.72) 0%, rgba(125,55,84,0.012) 100%);border:solid 1px #C2A7B7;border-radius:3rem;cursor:pointer;transition:transform 0.125s ease;vertical-align:middle;}',
      '.wm-pay-btn:hover{transform:translateY(-1px);}',
      '.wm-pay-btn.transfer{background-color:#4c2740;margin-left:0.3rem;}',
      '.wm-pay-btn.carrito{background-color:#2f1a28;margin-left:0.3rem;}',
      '#wompi-modal .wm-metodos{background:rgba(125,55,84,0.12);border:1px solid rgba(194,167,183,0.3);border-radius:8px;padding:12px 14px;margin-bottom:14px;}',
      '#wompi-modal .wm-metodos-tit{font-size:12px;font-weight:700;color:#F0A3C3;margin-bottom:8px;}',
      '#wompi-modal .wm-metodo{font-size:11.5px;color:#e0c0cf;line-height:1.45;padding:6px 0;border-top:1px solid rgba(194,167,183,0.15);}',
      '#wompi-modal .wm-metodo:first-of-type{border-top:none;}',
      '#wompi-modal .wm-metodo b{color:#fff;}',
      '#wompi-modal .wm-transfer-only{display:none;}',
      '#wompi-modal.modo-transfer .wm-transfer-only{display:block;}',
      '#wompi-modal.modo-transfer .wm-wompi-only{display:none;}',
      '#wompi-modal.moneda-usd .wm-metodos{display:none;}',
      '#wompi-modal .wm-usd-note{display:none;margin:6px 0 2px;font-size:12px;color:#f0d9e4;}',
      '#wompi-modal.moneda-usd .wm-usd-note{display:block;}',
      '#wompi-modal .wm-pagos{display:flex;flex-direction:column;gap:8px;margin-bottom:14px;}',
      '#wompi-modal .wm-pago-btn{display:block;width:100%;padding:11px;background:rgba(125,55,84,0.28);color:#fff;font-family:"Poppins",sans-serif;font-size:12.5px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;border:1px solid #C2A7B7;border-radius:48px;text-align:center;text-decoration:none;transition:transform 0.125s ease,background 0.2s;}',
      '#wompi-modal .wm-pago-btn:hover{transform:translateY(-1px);background:rgba(125,55,84,0.5);}',
      '#wompi-modal .wm-pago-cap{font-size:11px;color:#e0c0cf;text-align:center;margin-top:-2px;line-height:1.4;}',
      '#wompi-modal .wm-pago-cap b{color:#fff;}',
      '#wompi-modal .wm-moneda{display:flex;align-items:center;flex-wrap:wrap;gap:10px;justify-content:center;margin:10px 0 4px;font-size:12.5px;color:#f0d9e4;}',
      '#wompi-modal .wm-moneda-lbl{font-weight:700;}',
      '#wompi-modal .wm-moneda-opt{display:inline-flex;align-items:center;gap:5px;cursor:pointer;}',
      '#wompi-modal .wm-total{text-align:center;font-family:"Poppins",sans-serif;font-size:14px;font-weight:700;color:#fff;margin:2px 0 6px;min-height:18px;}',
      '#wompi-modal .wm-total small{display:block;font-weight:400;font-size:11px;color:#e0c0cf;margin-top:2px;}',
      '.p{position:relative;}'
    ].join('');
    document.head.appendChild(estilos);

    var overlay = document.createElement('div');
    overlay.id = 'wompi-overlay';

    var modal = document.createElement('div');
    modal.id = 'wompi-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');

    var listItems = ACLARACIONES_RESUMEN.map(function (t) {
      return '<li>' + t + '</li>';
    }).join('');

    var metodosItems = METODOS_PAGO.map(function (m) {
      return '<div class="wm-metodo"><b>' + m.nombre + ':</b> ' + m.detalle + '</div>';
    }).join('');

    modal.innerHTML = [
      '<button class="wm-btn-cerrar" id="wm-cerrar" aria-label="Cerrar">✕</button>',
      '<div class="wm-deco">꣑୧・┈</div>',
      '<h3><span>♡</span> Confirmar pago <span>♡</span></h3>',
      '<div class="wm-producto" id="wm-nombre-producto"></div>',
      '<div class="wm-precio" id="wm-precio-producto"></div>',
      '<div id="wm-cotizacion" class="fd-cot" aria-live="polite" style="display:none"></div>',
      '<div class="wm-promo" id="wm-promo" style="display:none">',
      '  <label class="wm-label">¿Tienes un código promocional?',
      '    <span style="display:flex;gap:8px;margin-top:6px;">',
      '      <input type="text" class="wm-input" id="wm-codigo" placeholder="Escribe tu código" style="margin-top:0;" autocomplete="off">',
      '      <button type="button" class="wm-codigo-btn" id="wm-codigo-btn">Aplicar</button>',
      '    </span>',
      '  </label>',
      '  <div class="wm-codigo-msg" id="wm-codigo-msg"></div>',
      '</div>',
      '<hr class="wm-divider">',
      '<div class="wm-form-titulo"><span>｡ ˚ ︶︶ꔫ</span> Tus datos <span>ꔫ︶︶ ₊ ˚</span></div>',
      '<label class="wm-label">Tu nombre y apellido <span class="wm-req">*</span>',
      '  <input type="text" class="wm-input" id="wm-cliente" placeholder="Escribe tu nombre y apellido" autocomplete="name">',
      '</label>',
      '<div class="wm-label wm-extra-only" id="wm-adelanto-trabajos-wrap" style="display:none">¿A cuál(es) hechizo(s) se aplica este extra? <span class="wm-req">*</span> <span style="color:#b58ca1;font-weight:400;">(máximo 3)</span>',
      '  <input type="text" class="wm-input" id="wm-extra-h1" placeholder="Hechizo 1" autocomplete="off">',
      '  <input type="text" class="wm-input" id="wm-extra-h2" placeholder="Hechizo 2 (opcional)" autocomplete="off">',
      '  <input type="text" class="wm-input" id="wm-extra-h3" placeholder="Hechizo 3 (opcional)" autocomplete="off">',
      '</div>',
      '<label class="wm-label wm-normal-only">Usuario de Telegram o red social para entregarte la evidencia <span class="wm-req">*</span>',
      '  <input type="text" class="wm-input" id="wm-contacto" placeholder="Ej: @tu_usuario de Telegram" autocomplete="off">',
      '</label>',
      '<div class="wm-fieldset wm-normal-only">',
      '  <div class="wm-fieldset-tit">Datos de la persona a trabajar</div>',
      '  <div class="wm-fieldset-sub">Pueden ser tuyos o de otra persona. Si no tienes los datos, sube una foto de la persona.</div>',
      '  <label class="wm-label">Nombre y apellidos',
      '    <input type="text" class="wm-input" id="wm-obj-nombre" placeholder="Nombre y apellidos">',
      '  </label>',
      '  <label class="wm-label">Fecha de nacimiento',
      '    <input type="date" class="wm-input" id="wm-obj-fecha">',
      '  </label>',
      '  <label class="wm-label">O una foto de la persona',
      '    <input type="file" class="wm-input wm-file" id="wm-obj-foto" accept="image/*">',
      '  </label>',
      '</div>',
      '<label class="wm-label wm-normal-only">Otra información que desees proporcionar',
      '  <textarea class="wm-input wm-textarea" id="wm-info" placeholder="Escribe aquí cualquier detalle adicional..."></textarea>',
      '</label>',
      '<div class="wm-adelanto-add wm-normal-only" id="wm-adelanto-add" style="display:none">',
      '  <label class="wm-check-wrap">',
      '    <input type="checkbox" id="wm-adelanto-check">',
      '    <span>⚡ <strong>Añadir adelanto (urgencia)</strong>: entrega en un máximo de 3 días. El recargo se incluye en el resumen al seleccionarlo.</span>',
      '  </label>',
      '</div>',
      '<div class="wm-transfer-only">',
      '  <hr class="wm-divider">',
      '  <div class="wm-metodos">',
      '    <div class="wm-metodos-tit">Transfiere el total en la divisa indicada arriba usando un método que acepte esa moneda:</div>',
      '    ' + metodosItems,
      '  </div>',
      '  <p class="wm-pago-cap">Antes de confirmar en AstroPay, revisa la moneda, el importe y las comisiones aplicables.</p>',
      '  <div class="wm-pagos">',
      '    <a class="wm-pago-btn" href="' + URL_ASTROPAY + '" target="_blank" rel="noopener">Pagar por AstroPay ↗</a>',
      '  </div>',
      '  <label class="wm-label">Sube el comprobante de tu pago <span class="wm-req">*</span>',
      '    <input type="file" class="wm-input wm-file" id="wm-comprobante" accept="image/*">',
      '  </label>',
      '</div>',
      '<hr class="wm-divider">',
      '<div class="wm-aclaraciones-titulo"><span>｡ ˚ ︶︶ꔫ</span> Aclaraciones <span>ꔫ︶︶ ₊ ˚</span></div>',
      '<ul class="wm-aclaraciones-lista">' + listItems + '</ul>',
      '<a class="wm-aclaraciones-link" href="#aclaraciones" id="wm-link-aclaraciones">→ Leer todas las aclaraciones completas</a>',
      '<label class="wm-check-wrap">',
      '  <input type="checkbox" id="wm-acepto">',
      '  <span>He leído <strong>todas las aclaraciones</strong> y las acepto. Entiendo que <strong>no hay reembolsos</strong> una vez realizado el pago. El total del resumen incluye la comisión aplicable.</span>',
      '</label>',
      '<div class="wm-error" id="wm-error"></div>',
      '<button class="wm-btn-pagar" id="wm-btn-pagar" disabled>Pagar con Wompi ↗</button>',
      '<p class="wm-nota wm-wompi-only">Serás redirigido/a al checkout seguro de Wompi. Tu trabajo se agenda automáticamente cuando el pago sea aprobado.</p>',
      '<p class="wm-nota wm-transfer-only">Después de enviar tu comprobante, verificaremos tu pago manualmente. Te avisaremos por tu contacto cuando quede confirmado.</p>'
    ].join('');

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    var estado = {
      precioCOP: 0, precioUSD: '', nombre: '', precioTexto: '', modo: 'wompi',
      esHechizo: false, clave: '', base: 0, pctFecha: 0, pctCodigo: 0, codigo: '',
      adelanto: '', incluyeAdelanto: false, esExtra: false, catalogoId: '', abierto: false
    };
    var enviando = false;
    var D = window.FresaDivisas || null;

    var checkbox = document.getElementById('wm-acepto');
    var btnPagar = document.getElementById('wm-btn-pagar');
    var errorBox = document.getElementById('wm-error');
    var inpCliente = document.getElementById('wm-cliente');
    var inpContacto = document.getElementById('wm-contacto');
    var inpObjNombre = document.getElementById('wm-obj-nombre');
    var inpObjFecha = document.getElementById('wm-obj-fecha');
    var inpObjFoto = document.getElementById('wm-obj-foto');
    var inpComprobante = document.getElementById('wm-comprobante');
    var inpInfo = document.getElementById('wm-info');
    var precioEl = document.getElementById('wm-precio-producto');
    var promoWrap = document.getElementById('wm-promo');
    var inpCodigo = document.getElementById('wm-codigo');
    var btnCodigo = document.getElementById('wm-codigo-btn');
    var codigoMsg = document.getElementById('wm-codigo-msg');
    var adelantoAddWrap = document.getElementById('wm-adelanto-add');
    var adelantoCheck = document.getElementById('wm-adelanto-check');
    var adelantoTrabajosWrap = document.getElementById('wm-adelanto-trabajos-wrap');
    var inpExtraH1 = document.getElementById('wm-extra-h1');
    var inpExtraH2 = document.getElementById('wm-extra-h2');
    var inpExtraH3 = document.getElementById('wm-extra-h3');
    function hechizosExtra() {
      return [inpExtraH1.value.trim(), inpExtraH2.value.trim(), inpExtraH3.value.trim()].filter(Boolean);
    }
    var normalOnlyEls = Array.prototype.slice.call(modal.querySelectorAll('.wm-normal-only'));
    var cotEl = document.getElementById('wm-cotizacion');

    // Cotización autoritativa del servidor: sin ella no se puede pagar.
    var cot = D ? D.cotizador(function (s) {
      D.pintarCotizacion(cotEl, s, {
        reintentar: function () { pedirCotizacion(false); },
        confirmar: function () { cot.confirmarRevision(); limpiarError(); }
      });
      actualizarBoton();
    }) : null;
    if (!D) {
      cotEl.style.display = '';
      cotEl.innerHTML = '<div class="fd-cot-err" role="alert">No pudimos cargar el cotizador. Recarga la página para continuar.</div>';
    }

    function esManual() {
      return estado.modo === 'transferencia';
    }
    function aplicarModoPago() {
      modal.classList.toggle('modo-transfer', esManual());
      actualizarBoton();
    }

    // Una compra individual: un solo item con el estado original del servicio.
    function payloadCotizacion() {
      var soloAdelanto = estado.adelanto === 'solo';
      return {
        items: [{
          catalogo_id: estado.catalogoId || '',
          nombre: soloAdelanto ? 'Adelanto (urgencia)' : estado.nombre,
          precio_cop: soloAdelanto ? ADELANTO_COP : estado.precioCOP,
          precio_usd: soloAdelanto ? ADELANTO_USD : (estado.precioUSD || ''),
          es_adelanto: soloAdelanto,
          incluye_adelanto: !soloAdelanto && !estado.esExtra && !!estado.incluyeAdelanto
        }],
        metodo: esManual() ? 'transferencia' : 'wompi',
        codigo: estado.esHechizo ? (estado.codigo || '') : '',
        divisa: D ? D.preferida() : 'COP'
      };
    }

    function pedirCotizacion(revisar) {
      if (!cot) return;
      cot.pedir(payloadCotizacion(), { revisar: !!revisar });
    }

    // COP original o tarifa USD convertida, según la divisa elegida.
    function pintarPrecioBase() {
      var usd = estado.adelanto === 'solo' ? ADELANTO_USD : estado.precioUSD;
      var cop = estado.adelanto === 'solo' ? ADELANTO_COP : estado.precioCOP;
      var txt = D ? D.precio(cop, usd) : '';
      precioEl.textContent = txt || estado.precioTexto;
      precioEl.title = txt || estado.precioTexto;
    }

    function actualizarPrecio() {
      pintarPrecioBase();
      pedirCotizacion(false);
    }

    window.addEventListener('fresa:divisa', function () {
      if (estado.abierto && !enviando) actualizarPrecio();
    });

    function mostrarMsgCodigo(texto, tipo) {
      codigoMsg.textContent = texto;
      codigoMsg.className = 'wm-codigo-msg' + (tipo ? ' ' + tipo : '');
    }

    btnCodigo.addEventListener('click', function () {
      var code = inpCodigo.value.trim();
      if (!estado.esHechizo || !estado.clave) return;
      if (!code) { mostrarMsgCodigo('Escribe un código.', 'err'); return; }
      btnCodigo.disabled = true;
      var txt = btnCodigo.textContent;
      btnCodigo.textContent = '...';
      fetch('/api/codigo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hechizo_clave: estado.clave, codigo: code }),
      })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (!res.ok || !res.d || !res.d.ok) {
            estado.pctCodigo = 0;
            estado.codigo = '';
            mostrarMsgCodigo((res.d && res.d.error) || 'El código no es válido para este hechizo.', 'err');
          } else {
            estado.pctCodigo = Number(res.d.porcentaje) || 0;
            estado.codigo = code;
            if (estado.pctCodigo <= (estado.pctFecha || 0)) {
              mostrarMsgCodigo('Código aplicado. Ya tienes un descuento mayor o igual por promoción vigente.', 'ok');
            } else {
              mostrarMsgCodigo('✓ Código aplicado: -' + estado.pctCodigo + '%.', 'ok');
            }
          }
          actualizarPrecio();
        })
        .catch(function () {
          mostrarMsgCodigo('No se pudo validar el código. Intenta de nuevo.', 'err');
        })
        .then(function () {
          btnCodigo.disabled = false;
          btnCodigo.textContent = txt;
        });
    });

    function textoBoton() {
      if (cot) {
        var s = cot.estado();
        if (s.fase === 'cargando' || s.fase === 'expirada' || s.fase === 'vacia') return 'Calculando total…';
        if (s.fase === 'error') return 'Total no disponible';
        if (s.revisar) return 'Revisa el total actualizado';
        if (s.fase === 'lista' && s.datos) {
          var t = D.fmt(s.datos.total_divisa, s.datos.divisa);
          return esManual() ? 'Enviar comprobante · ' + t : 'Continuar con Wompi ↗';
        }
      }
      return esManual() ? 'Enviar comprobante ↗' : 'Pagar con Wompi ↗';
    }

    function mostrarError(msg) {
      errorBox.textContent = msg;
      errorBox.classList.add('activo');
    }
    function limpiarError() {
      errorBox.textContent = '';
      errorBox.classList.remove('activo');
    }

    function datosCompletos() {
      var cliente = inpCliente.value.trim();
      var comprobanteOk = !esManual() || (inpComprobante.files && inpComprobante.files.length);
      if (!checkbox.checked || !cliente || !comprobanteOk) return false;
      if (estado.esExtra) {
        return hechizosExtra().length > 0;
      }
      var contacto = inpContacto.value.trim();
      var tienePersona = inpObjNombre.value.trim() || inpObjFecha.value || (inpObjFoto.files && inpObjFoto.files.length);
      return !!(contacto && tienePersona);
    }

    function actualizarBoton() {
      if (enviando) return;
      var listo = !!(cot && cot.listo());
      btnPagar.disabled = !listo || !datosCompletos();
      btnPagar.textContent = textoBoton();
    }

    checkbox.addEventListener('change', function () { limpiarError(); actualizarBoton(); });
    [inpCliente, inpContacto, inpObjNombre, inpObjFecha, inpObjFoto, inpComprobante, inpInfo, inpExtraH1, inpExtraH2, inpExtraH3].forEach(function (el) {
      el.addEventListener('input', function () { limpiarError(); actualizarBoton(); });
      el.addEventListener('change', function () { limpiarError(); actualizarBoton(); });
    });

    adelantoCheck.addEventListener('change', function () {
      estado.incluyeAdelanto = adelantoCheck.checked;
      actualizarPrecio();
    });

    document.getElementById('wm-cerrar').addEventListener('click', cerrarModal);
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) cerrarModal();
    });

    btnPagar.addEventListener('click', function () {
      if (btnPagar.disabled || enviando) return;
      if (!cot || !cot.listo()) { mostrarError('Espera a que se confirme el total antes de pagar.'); return; }
      if (!cot.vigente()) {
        mostrarError('La cotización venció. Actualizamos el precio: revísalo antes de continuar.');
        cot.expirar();
        return;
      }
      var cotizacion = cot.estado().datos;
      var cliente = inpCliente.value.trim();
      if (!cliente) { mostrarError('Escribe tu nombre y apellido.'); return; }

      var esExtra = estado.esExtra;
      var contacto = '';
      var foto = null;
      var hechizos = [];
      if (esExtra) {
        hechizos = hechizosExtra();
        if (!hechizos.length) {
          mostrarError('Escribe a cuál(es) hechizo(s) se aplica este extra.');
          return;
        }
      } else {
        contacto = inpContacto.value.trim();
        if (!contacto) { mostrarError('Escribe tu usuario de Telegram o red social para entregarte la evidencia.'); return; }
        foto = inpObjFoto.files && inpObjFoto.files[0];
        if (!inpObjNombre.value.trim() && !inpObjFecha.value && !foto) {
          mostrarError('Proporciona los datos de la persona o sube una foto.');
          return;
        }
      }
      var esManualPago = esManual();
      var comprobante = inpComprobante.files && inpComprobante.files[0];
      if (esManualPago && !comprobante) {
        mostrarError('Sube el comprobante de tu pago.');
        return;
      }
      limpiarError();
      enviando = true;
      btnPagar.disabled = true;
      btnPagar.textContent = 'Procesando...';

      var fd = new FormData();
      fd.append('cliente_nombre', cliente);
      fd.append('metodo', esManualPago ? 'transferencia' : 'wompi');
      fd.append('moneda', 'cop');
      fd.append('cotizacion', cotizacion.token);
      if (esExtra) {
        fd.append('tipo', 'extra');
        fd.append('info_extra', hechizos.join(' · '));
        if (estado.adelanto === 'solo') {
          fd.append('adelanto', 'solo');
          fd.append('producto', 'Adelanto (urgencia)');
          fd.append('precio_cop', String(ADELANTO_COP));
          fd.append('precio_texto', ADELANTO_TEXTO);
          fd.append('precio_usd', ADELANTO_USD);
        } else {
          fd.append('producto', estado.nombre);
          fd.append('precio_cop', String(estado.precioCOP));
          fd.append('precio_texto', estado.precioTexto);
          fd.append('precio_usd', estado.precioUSD || '');
        }
      } else {
        fd.append('contacto', contacto);
        fd.append('objetivo_nombre', inpObjNombre.value.trim());
        fd.append('objetivo_fecha_nac', inpObjFecha.value);
        fd.append('info_extra', inpInfo.value.trim());
        fd.append('producto', estado.nombre);
        if (estado.catalogoId) fd.append('catalogo_id', estado.catalogoId);
        fd.append('precio_cop', String(estado.precioCOP));
        fd.append('precio_texto', estado.precioTexto);
        fd.append('precio_usd', estado.precioUSD || '');
        if (estado.esHechizo && estado.clave) {
          fd.append('es_hechizo', '1');
          fd.append('hechizo_clave', estado.clave);
          if (estado.codigo) fd.append('codigo', estado.codigo);
        }
        if (estado.incluyeAdelanto) fd.append('incluye_adelanto', '1');
        if (foto) fd.append('objetivo_foto', foto);
      }
      if (comprobante) fd.append('comprobante', comprobante);

      var preparar = esManualPago ? Promise.resolve('') : llavePublica();
      preparar
        .then(function () {
          return fetch('/api/booking', { method: 'POST', body: fd, credentials: 'same-origin' });
        })
        .then(function (resp) {
          return resp.json().catch(function () { return null; }).then(function (data) {
            return { ok: resp.ok, status: resp.status, data: data };
          });
        })
        .then(function (res) {
          if (!res.ok || !res.data || !res.data.ok) {
            var err = new Error((res.data && res.data.error) || 'No se pudo registrar.');
            err.status = res.status;
            throw err;
          }
          var destino = window.location.origin + '/gracias/' + encodeURIComponent(res.data.ref);
          if (esManualPago) {
            window.location.href = destino;
            return;
          }
          // Solo el importe confirmado por el servidor, y debe ser el cotizado.
          var cobro = parseInt(res.data.total_cop != null ? res.data.total_cop : res.data.precio_cop, 10);
          if (!(cobro > 0)) throw new Error('El servidor no confirmó el importe a cobrar. No abrimos el pago.');
          if (cobro !== Number(cotizacion.total_cop)) {
            var e2 = new Error('El importe cambió respecto a tu cotización. Revisa el nuevo total antes de pagar.');
            e2.status = 409;
            throw e2;
          }
          var url = 'https://checkout.wompi.co/p/'
            + '?public-key=' + encodeURIComponent(WOMPI_PUBLIC_KEY)
            + '&currency=COP'
            + '&amount-in-cents=' + (cobro * 100)
            + '&reference=' + encodeURIComponent(res.data.ref)
            + '&redirect-url=' + encodeURIComponent(destino);
          if (res.data.signature) {
            url += '&signature:integrity=' + encodeURIComponent(res.data.signature);
          }
          window.location.href = url;
        })
        .catch(function (e) {
          enviando = false;
          mostrarError(e.message || 'No se pudo procesar. Intenta de nuevo.');
          if (e.status === 409 || (e.status === 400 && /cotiz/i.test(e.message || ''))) pedirCotizacion(true);
          else actualizarBoton();
        });
    });

    document.getElementById('wm-link-aclaraciones').addEventListener('click', function () {
      cerrarModal();
    });

    function cerrarModal() {
      overlay.classList.remove('activo');
      estado.abierto = false;
      enviando = false;
      if (cot) cot.reiniciar();
      checkbox.checked = false;
      btnPagar.disabled = true;
      limpiarError();
    }

    return function abrirModal(nombre, precioCOP, precioTexto, precioUSD, modo, hechizoInfo, esExtra, esAdelanto, catalogoId) {
      if (PAUSA_AGENDAMIENTO.activa) {
        mostrarAvisoPausa();
        return;
      }
      var extra = !!esExtra;
      estado.esExtra = extra;
      estado.catalogoId = catalogoId || '';
      estado.adelanto = esAdelanto ? 'solo' : '';
      estado.incluyeAdelanto = false;
      estado.precioCOP = precioCOP;
      estado.precioUSD = precioUSD || '';
      estado.nombre = nombre;
      estado.precioTexto = precioTexto;
      estado.modo = modo === 'transferencia' ? 'transferencia' : 'wompi';
      estado.esHechizo = !extra && !!(hechizoInfo && hechizoInfo.clave);
      estado.clave = estado.esHechizo ? hechizoInfo.clave : '';
      estado.base = precioCOP;
      estado.pctFecha = estado.esHechizo ? (Number(hechizoInfo.pctFecha) || 0) : 0;
      estado.pctCodigo = 0;
      estado.codigo = '';
      document.getElementById('wm-nombre-producto').textContent = nombre;
      normalOnlyEls.forEach(function (el) { el.style.display = extra ? 'none' : ''; });
      adelantoTrabajosWrap.style.display = extra ? 'block' : 'none';
      adelantoAddWrap.style.display = (!extra && estado.esHechizo) ? 'block' : 'none';
      promoWrap.style.display = estado.esHechizo ? 'block' : 'none';
      adelantoCheck.checked = false;
      inpExtraH1.value = '';
      inpExtraH2.value = '';
      inpExtraH3.value = '';
      inpCodigo.value = '';
      mostrarMsgCodigo('', '');
      estado.abierto = true;
      enviando = false;
      if (cot) cot.reiniciar();
      aplicarModoPago();
      actualizarPrecio();
      checkbox.checked = false;
      inpCliente.value = '';
      inpObjNombre.value = '';
      inpObjFecha.value = '';
      inpObjFoto.value = '';
      inpComprobante.value = '';
      inpInfo.value = '';
      limpiarError();
      actualizarBoton();
      overlay.classList.add('activo');
    };
  }

  function agregarBotones(abrirModal) {
    var spans = document.querySelectorAll('.p');
    spans.forEach(function (span) {
      var texto = span.textContent || '';
      var precioCOP = extraerPrecioCOP(texto);
      if (!precioCOP) return;

      // Los extras (sección #aclaraciones-section) son complementos de los
      // hechizos: abren un formulario corto (nombre + hechizos, máximo 3).
      var enAclaraciones = !!(span.closest && span.closest('#aclaraciones-section'));

      var nombre = enAclaraciones ? limpiarNombreExtra(texto) : extraerNombreProducto(texto, span);
      if (!nombre) return;

      var precioMatch = texto.match(REGEX_COP);
      var precioUSD = extraerPrecioUSD(texto);
      var precioTexto = precioMatch ? '$' + precioMatch[1] + ' COP' : '$' + precioCOP + ' COP';
      if (precioUSD) precioTexto += ' · ' + precioUSD + ' USD';

      // Los descuentos aplican SOLO a los hechizos (sección #hechizos-section).
      var enHechizos = !!(span.closest && span.closest('#hechizos-section'));
      var clave = enHechizos ? claveHechizo(span.querySelector('strong')) : '';
      var catalogoId = span.getAttribute('data-catalogo-id') || '';
      var pctFecha = (clave && PROMOS_FECHA[clave]) ? Number(PROMOS_FECHA[clave]) : 0;
      var hechizoInfo = clave ? { clave: clave, pctFecha: pctFecha } : null;

      if (clave && pctFecha > 0) {
        var fin = aplicarDescuentoCliente(precioCOP, pctFecha);
        var badge = document.createElement('span');
        badge.className = 'wm-promo-badge';
        badge.textContent = '−' + pctFecha + '% → $' + fin.toLocaleString('es-CO') + ' COP';
        span.appendChild(badge);
      }

      var btn = document.createElement('button');
      btn.className = 'wm-pay-btn';
      btn.textContent = 'PAGAR ↗';
      btn.setAttribute('aria-label', 'Pagar ' + nombre);
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        abrirModal(nombre, precioCOP, precioTexto, precioUSD, 'wompi', hechizoInfo, enAclaraciones, false, catalogoId);
      });
      span.appendChild(btn);

      var btnT = document.createElement('button');
      btnT.className = 'wm-pay-btn transfer';
      btnT.textContent = 'TRANSFERENCIA ↗';
      btnT.setAttribute('aria-label', 'Pagar por transferencia ' + nombre);
      btnT.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        abrirModal(nombre, precioCOP, precioTexto, precioUSD, 'transferencia', hechizoInfo, enAclaraciones, false, catalogoId);
      });
      span.appendChild(btnT);

      // Botón para añadir el servicio al carrito (compra combinada). Reutiliza
      // los datos ya extraídos del catálogo; el servidor revalida los precios.
      var btnC = document.createElement('button');
      btnC.className = 'wm-pay-btn carrito';
      btnC.textContent = '＋ Carrito';
      btnC.setAttribute('aria-label', 'Agregar al carrito ' + nombre);
      btnC.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (!window.FresaCart) return;
        window.FresaCart.add({
          catalogo_id: catalogoId,
          nombre: nombre,
          precio_cop: precioCOP,
          precio_usd: precioUSD || '',
          precio_texto: precioTexto,
          es_hechizo: !!clave,
          hechizo_clave: clave || '',
          es_extra: enAclaraciones,
          es_adelanto: false,
        }, btnC);
      });
      span.appendChild(btnC);
    });
  }

  function wireBotonesAdelanto(abrirModal) {
    var bw = document.getElementById('wm-adelanto-wompi');
    if (bw) bw.addEventListener('click', function (e) {
      e.preventDefault();
      abrirModal('Adelanto (urgencia)', ADELANTO_COP, ADELANTO_TEXTO, ADELANTO_USD, 'wompi', null, true, true);
    });
    var bt = document.getElementById('wm-adelanto-transfer');
    if (bt) bt.addEventListener('click', function (e) {
      e.preventDefault();
      abrirModal('Adelanto (urgencia)', ADELANTO_COP, ADELANTO_TEXTO, ADELANTO_USD, 'transferencia', null, true, true);
    });
  }

  function init() {
    var abrirModal = crearModal();
    wireBotonesAdelanto(abrirModal);
    // Carga las promociones por fecha activas antes de dibujar botones/precios.
    try {
      fetch('/api/promociones')
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          if (data && data.descuentos) PROMOS_FECHA = data.descuentos;
        })
        .catch(function () {})
        .then(function () { agregarBotones(abrirModal); });
    } catch (e) {
      agregarBotones(abrirModal);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
