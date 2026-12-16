'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { parseHTML } = require('linkedom');
const pausa = require('../lib/pausa-agendamiento');

test('Ventana de pausa de agendamientos cubre exactamente del 20 de diciembre al 5 de enero', () => {
  assert.equal(pausa.estado('2026-12-19').activa, false);
  assert.equal(pausa.estado('2026-12-20').activa, true);
  assert.equal(pausa.estado('2026-12-25').activa, true);
  assert.equal(pausa.estado('2026-12-31').activa, true);
  assert.equal(pausa.estado('2027-01-01').activa, true);
  assert.equal(pausa.estado('2027-01-05').activa, true);
  assert.equal(pausa.estado('2027-01-06').activa, false);
});

let fixture, server, url;
before(async () => {
  Object.assign(process.env, {
    ADMIN_PASSWORD: 'isolated-admin-test',
    ASSISTANT_PASSWORD: 'isolated-assistant-test',
    SESSION_SECRET: 'isolated-session-test-not-a-live-secret',
    NODE_ENV: 'test',
  });
  fixture = require('./helpers/admin-fixture.cjs');
  server = fixture.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  url = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  pausa.fijarFechaPrueba(null);
  if (!server) return;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

test('Del 20 de diciembre al 5 de enero muestra el aviso en el catálogo y bloquea nuevos agendamientos', async () => {
  try {
    pausa.fijarFechaPrueba('2026-12-19');
    const antesHtml = await (await fetch(url + '/')).text();
    assert.ok(!antesHtml.includes('id="fs-pausa-banner"'), 'Antes del 20 no muestra el aviso');
    assert.ok(!antesHtml.includes('data-agendamiento-pausado="1"'));
    const cfgAntes = await (await fetch(url + '/api/config')).json();
    assert.equal(cfgAntes.pausaAgendamiento.activa, false);

    for (const fecha of ['2026-12-20', '2027-01-05']) {
      pausa.fijarFechaPrueba(fecha);
      const html = await (await fetch(url + '/')).text();
      const doc = parseHTML(html).document;
      const banner = doc.querySelector('#fs-pausa-banner');
      assert.ok(banner, 'Muestra el banner en ' + fecha);
      assert.ok(banner.textContent.includes('20 de diciembre al 5 de enero'));
      assert.equal(doc.body.getAttribute('data-agendamiento-pausado'), '1');

      const cfg = await (await fetch(url + '/api/config')).json();
      assert.equal(cfg.pausaAgendamiento.activa, true);
      assert.equal(cfg.pausaAgendamiento.mensaje, pausa.MENSAJE_PAUSA);

      const cot = await fetch(url + '/api/cotizacion', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: url },
        body: JSON.stringify({ items: [] }),
      });
      assert.equal(cot.status, 503);
      const cotJson = await cot.json();
      assert.equal(cotJson.pausa, true);
      assert.equal(cotJson.error, pausa.MENSAJE_PAUSA);

      const booking = await fetch(url + '/api/booking', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: url },
        body: JSON.stringify({ cliente_nombre: 'Prueba' }),
      });
      assert.equal(booking.status, 503);
      const bookingJson = await booking.json();
      assert.equal(bookingJson.pausa, true);
      assert.equal(bookingJson.error, pausa.MENSAJE_PAUSA);

      const checkout = await fetch(url + '/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: url },
        body: JSON.stringify({ cliente_nombre: 'Prueba', items: '[]' }),
      });
      assert.equal(checkout.status, 503);
      const checkoutJson = await checkout.json();
      assert.equal(checkoutJson.pausa, true);
      assert.equal(checkoutJson.error, pausa.MENSAJE_PAUSA);
    }

    pausa.fijarFechaPrueba('2027-01-06');
    const despuesHtml = await (await fetch(url + '/')).text();
    assert.ok(!despuesHtml.includes('id="fs-pausa-banner"'), 'El 6 de enero vuelve a operar normalmente');
    const cfgDespues = await (await fetch(url + '/api/config')).json();
    assert.equal(cfgDespues.pausaAgendamiento.activa, false);
  } finally {
    pausa.fijarFechaPrueba(null);
  }
});
