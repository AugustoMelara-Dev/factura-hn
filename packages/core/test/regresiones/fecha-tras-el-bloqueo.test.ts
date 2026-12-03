/**
 * Ningún documento se confirma después de la fecha límite de su autorización (Art. 62), aunque la emisión espere a
 * otra caja (bloqueo de la serie) o a otra transacción después del bloqueo (alEmitir, libro contable) y esa espera
 * cruce la medianoche del último día.
 *
 * Antes, `emitir` leía el reloj antes de abrir la transacción: una caja que empezaba a las 23:59:59 del último día y
 * esperaba el bloqueo confirmaba el documento ya vencida la autorización, con la fecha del día anterior. Lo encontró
 * el modelo TLA+ de correlativos (verificacion/tla/Correlativos.tla); ese comportamiento sigue en el modelo como
 * la variante Correlativos_mut_reloj_antes_del_bloqueo.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AlmacenFiscalMemoria, emitir, fechaHonduras, registrarAutorizacion } from '../../src';

const LIMITE = '2026-11-18';
const MEDIANOCHE = Date.parse('2026-11-19T06:00:00Z'); // 00:00 del 19 en Honduras (UTC−6)
const AUT = {
  cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', prueba: true, tipoDocumento: '01' as const, establecimiento: '000', puntoEmision: '001',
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
const SEMILLA = 20261203;

describe('emisión que espera cerca de la fecha límite', () => {
  it('se rechaza con AUTORIZACION_VENCIDA sin consumir el número, o se confirma a más tardar el día límite', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: -120, max: 30 }), // inicio, en segundos respecto de la medianoche del día límite
        fc.integer({ min: 0, max: 120 }), // cuánto tiene otra caja la serie bloqueada
        fc.integer({ min: 0, max: 120 }), // cuánto espera alEmitir a otra transacción (p. ej. el uso del mes)
        async (inicio, esperaBloqueo, esperaAlEmitir) => {
          const almacen = new AlmacenFiscalMemoria();
          await registrarAutorizacion(almacen, AUT);
          let t = MEDIANOCHE + inicio * 1000;
          const reloj = () => new Date(t);

          let soltar!: () => void;
          const ocupada = almacen.transaccion(async (tx) => {
            await tx.bloquearSerie('000-001-01');
            await new Promise<void>((r) => (soltar = r));
          });
          await new Promise((r) => setImmediate(r));
          const emision = emitir(ENTRADA, {
            almacen, establecimiento: '000', puntoEmision: '001', opciones: { reloj },
            alEmitir: async () => {
              t += esperaAlEmitir * 1000;
            },
          }).then((doc) => ({ doc, confirmado: fechaHonduras(reloj()) }), (e: unknown) => ({ e }));
          await new Promise((r) => setImmediate(r));
          t += esperaBloqueo * 1000;
          soltar();
          await ocupada;
          const r = await emision;

          if ('e' in r) {
            const codigos = (r.e as { errores?: Array<{ codigo: string }> }).errores?.map((p) => p.codigo);
            expect(codigos).toEqual(['AUTORIZACION_VENCIDA']);
            const guardado = await almacen.transaccion((tx) => tx.buscarDocumento('000-001-01-00000001'));
            expect(guardado).toBeNull();
          } else {
            expect(r.doc.fechaEmision <= LIMITE, `fechaEmision ${r.doc.fechaEmision}`).toBe(true);
            expect(r.confirmado <= LIMITE, `confirmado el ${r.confirmado} (fechaEmision ${r.doc.fechaEmision})`).toBe(true);
          }
        },
      ),
      { seed: SEMILLA, numRuns: 300 },
    );
  });
});
