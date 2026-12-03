// Contraejemplo de TLC (verificacion/tla/Correlativos.tla, invariante ConfirmadoDentroDelLimite) reproducido con el
// código real. Esta prueba FALLA mientras el comportamiento exista: afirma la propiedad deseada.
//
// emitirConOriginal (packages/core/src/emision.ts) lee el reloj y calcula `hoy` ANTES de abrir la transacción y de
// esperar el bloqueo de la serie. Si la espera cruza la medianoche del último día de vigencia de la autorización,
// el documento se confirma ya vencida la autorización, con la fecha de emisión (y el instante de la bitácora) del
// día anterior. Una emisión que empieza un instante después, en cambio, se rechaza con AUTORIZACION_VENCIDA.
//
// Uso: pnpm --filter factura-hn build && node --test verificacion/contraejemplos/
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const core = await import(pathToFileURL(join(import.meta.dirname, '..', '..', 'packages', 'core', 'dist', 'index.js')).href);
const { AlmacenFiscalMemoria, emitir, registrarAutorizacion, eventosAuditoria, fechaHonduras } = core;

const AUT = {
  cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', prueba: true, tipoDocumento: '01', establecimiento: '000', puntoEmision: '001',
  rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: '2026-11-18',
};
const ENTRADA = {
  emisor: {
    rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
    direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
    correo: 'ventas@ejemplo.example',
  },
  lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10' }],
};

test('ningún documento se confirma después de la fecha límite de su autorización (Art. 62)', async () => {
  const almacen = new AlmacenFiscalMemoria();
  await registrarAutorizacion(almacen, AUT);
  // Reloj compartido: 23:59:59 del 18 de noviembre en Honduras (UTC−6).
  let ahora = new Date('2026-11-19T05:59:59Z');
  const reloj = () => new Date(ahora);

  // Otra transacción tiene la serie (en Postgres: el FOR UPDATE de otra caja; aquí, la cola del almacén en memoria).
  let soltar;
  const ocupada = almacen.transaccion(async (tx) => {
    await tx.bloquearSerie('000-001-01');
    await new Promise((r) => (soltar = r));
  });
  await new Promise((r) => setImmediate(r));

  // La caja empieza a emitir a las 23:59:59: toma la fecha y espera el bloqueo.
  const emision = emitir(ENTRADA, { almacen, establecimiento: '000', puntoEmision: '001', opciones: { reloj } });
  await new Promise((r) => setImmediate(r));

  // Pasa la medianoche mientras espera; la otra transacción termina a las 00:00:02 del 19.
  ahora = new Date('2026-11-19T06:00:02Z');
  soltar();
  await ocupada;
  const doc = await emision;
  const confirmadoEl = fechaHonduras(reloj());

  // Una emisión que empieza ahora (00:00:02) ya no puede emitir: la autorización venció.
  await assert.rejects(
    emitir(ENTRADA, { almacen, establecimiento: '000', puntoEmision: '001', opciones: { reloj } }),
    (e) => e.errores?.some((p) => p.codigo === 'AUTORIZACION_VENCIDA'),
  );

  const evento = (await eventosAuditoria(almacen, { tipo: 'DOCUMENTO_EMITIDO' }))[0];
  console.log(
    `Documento ${doc.numero}: fechaEmision ${doc.fechaEmision}, instante en la bitácora ${evento.instante}, ` +
      `confirmado el ${confirmadoEl}; fecha límite de la autorización ${AUT.fechaLimiteEmision}.`,
  );
  assert.ok(
    confirmadoEl <= AUT.fechaLimiteEmision,
    `El documento ${doc.numero} se confirmó el ${confirmadoEl}, después de la fecha límite ${AUT.fechaLimiteEmision}, ` +
      `con fechaEmision ${doc.fechaEmision}.`,
  );
});
