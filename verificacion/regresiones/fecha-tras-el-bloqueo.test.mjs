// Contraejemplo: C1
// Corregido en: 05f17f2 fix(core): no confirmar un documento después de la fecha límite si la emisión esperó a otra caja
//
// Regresión del contraejemplo C1 de TLC (verificacion/tla/Correlativos.tla, invariante ConfirmadoDentroDelLimite;
// hoy lo reproducen los mutantes Correlativos_mut_reloj_antes_del_bloqueo y Correlativos_mut_sin_revision_final),
// con el código real. Estas pruebas deben PASAR: si fallan, el comportamiento corregido volvió atrás.
//
// Antes de la corrección, emitirConOriginal (packages/core/src/emision.ts) leía el reloj antes de abrir la
// transacción y de esperar el bloqueo de la serie: si la espera cruzaba la medianoche del último día de vigencia, el
// documento se confirmaba ya vencida la autorización, con la fecha de emisión del día anterior. Ahora el reloj se lee
// con la serie bloqueada y se vuelve a leer justo antes de confirmar: si la autorización venció, la transacción se
// revierte con AUTORIZACION_VENCIDA y el número no se consume.
//
// Uso: pnpm --filter factura-hn build && node --test verificacion/regresiones/*.test.mjs
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const core = await import(pathToFileURL(join(import.meta.dirname, '..', '..', 'packages', 'core', 'dist', 'index.js')).href);
const { AlmacenFiscalMemoria, emitir, registrarAutorizacion, eventosAuditoria, fechaHonduras } = core;

const LIMITE = '2026-11-18';
const AUT = {
  cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', prueba: true, tipoDocumento: '01', establecimiento: '000', puntoEmision: '001',
  rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: LIMITE,
};
const ENTRADA = {
  emisor: {
    rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
    direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
    correo: 'ventas@ejemplo.example',
  },
  lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10' }],
};
const PRIMERO = '000-001-01-00000001';

/**
 * Una caja empieza a emitir en `inicio` mientras otra transacción tiene la serie bloqueada. La otra transacción la
 * suelta en `soltarEn`; alEmitir (lo que corre después del bloqueo) hace avanzar el reloj hasta `alEmitirHasta`.
 * Devuelve el documento y el día (Honduras) en que se confirmó, o el error.
 */
async function escenario({ inicio, soltarEn, alEmitirHasta }) {
  const almacen = new AlmacenFiscalMemoria();
  await registrarAutorizacion(almacen, AUT);
  let ahora = new Date(inicio);
  const reloj = () => new Date(ahora);

  // Otra transacción tiene la serie (en Postgres: el FOR UPDATE de otra caja; aquí, la cola del almacén en memoria).
  let soltar;
  const ocupada = almacen.transaccion(async (tx) => {
    await tx.bloquearSerie('000-001-01');
    await new Promise((r) => (soltar = r));
  });
  await new Promise((r) => setImmediate(r));

  const emision = emitir(ENTRADA, {
    almacen, establecimiento: '000', puntoEmision: '001', opciones: { reloj },
    alEmitir: async () => {
      if (alEmitirHasta) ahora = new Date(alEmitirHasta);
    },
  }).then((doc) => ({ doc, confirmado: fechaHonduras(reloj()) }), (error) => ({ error }));
  await new Promise((r) => setImmediate(r));

  ahora = new Date(soltarEn);
  soltar();
  await ocupada;
  return { almacen, ...(await emision) };
}

/** La propiedad: o se rechaza con AUTORIZACION_VENCIDA sin consumir el número, o se confirma a más tardar el día límite. */
async function comprobar(nombre, r) {
  if (r.error) {
    const codigos = r.error.errores?.map((p) => p.codigo);
    assert.deepEqual(codigos, ['AUTORIZACION_VENCIDA'], `${nombre}: error inesperado ${r.error.message}`);
    const guardado = await r.almacen.transaccion((tx) => tx.buscarDocumento(PRIMERO));
    assert.equal(guardado, null, `${nombre}: el número ${PRIMERO} se consumió aunque la emisión se revirtió`);
    assert.equal((await eventosAuditoria(r.almacen, { tipo: 'DOCUMENTO_EMITIDO' })).length, 0, `${nombre}: quedó un evento de emisión`);
    console.log(`${nombre}: rechazada con AUTORIZACION_VENCIDA; el número ${PRIMERO} no se consumió.`);
    return 'rechazada';
  }
  console.log(`${nombre}: documento ${r.doc.numero}, fechaEmision ${r.doc.fechaEmision}, confirmado el ${r.confirmado}; fecha límite ${LIMITE}.`);
  assert.ok(r.doc.fechaEmision <= LIMITE, `${nombre}: fechaEmision ${r.doc.fechaEmision} posterior a ${LIMITE}`);
  assert.ok(r.confirmado <= LIMITE, `${nombre}: confirmado el ${r.confirmado}, después de la fecha límite ${LIMITE}`);
  return 'confirmada';
}

test('C1: la espera del bloqueo de la serie cruza la medianoche del día límite', async () => {
  // La entrada exacta del contraejemplo: empieza a las 23:59:59 del 18 (Honduras, UTC−6) y la serie se suelta a las
  // 00:00:02 del 19. Antes de la corrección se confirmaba el 19 con fechaEmision 2026-11-18.
  const r = await escenario({ inicio: '2026-11-19T05:59:59Z', soltarEn: '2026-11-19T06:00:02Z' });
  await comprobar('C1 (espera del bloqueo)', r);
});

test('C1: lo que corre después del bloqueo (alEmitir) cruza la medianoche del día límite', async () => {
  // La serie se suelta a las 23:59:59 (la fecha que se toma con el bloqueo es el 18); alEmitir espera hasta las
  // 00:00:02 del 19. Sin la segunda lectura del reloj antes de confirmar, se confirmaría el 19.
  const r = await escenario({ inicio: '2026-11-19T05:59:58Z', soltarEn: '2026-11-19T05:59:59Z', alEmitirHasta: '2026-11-19T06:00:02Z' });
  await comprobar('C1 (espera de alEmitir)', r);
});

test('C1: sin cruzar la medianoche, el documento se emite el día límite', async () => {
  const r = await escenario({ inicio: '2026-11-19T05:59:50Z', soltarEn: '2026-11-19T05:59:55Z', alEmitirHasta: '2026-11-19T05:59:58Z' });
  assert.equal(await comprobar('C1 (sin cruzar la medianoche)', r), 'confirmada');
});
