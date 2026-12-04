/**
 * Regresión de 3625e3d: una llave de caja emitía notas de crédito que superaban su original o que apuntaban a un
 * número que no está en el sistema (original externo), y así reducía el débito fiscal del tenant.
 */
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { cerrarPool, cliente, crearCaja, tenantListo, URL_PG, venta } from '../ayuda';

afterAll(cerrarPool);
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- cuerpos JSON de la API sin tipar en la prueba
const json = async (r: Response) => (await r.json()) as any;
const CLIENTE = { nombre: 'Cliente de Prueba', rtn: '99990000000002' };

describe.skipIf(!URL_PG)('3625e3d: notas de crédito con llave de caja', () => {
  it('B45: una caja nunca emite una NC que supera su original o cuyo original no existe en el sistema', async () => {
    const { app, admin } = await tenantListo(SIN_LIMITES);
    const caja = cliente(app, await crearCaja(admin, '001'));
    const emitir = (c: typeof admin, cuerpo: unknown) => c('POST', '/v1/documentos', cuerpo, { 'idempotency-key': randomUUID() });
    const original = (await json(await emitir(admin, venta('100.00', {
      documento: { cliente: CLIENTE, lineas: [{ descripcion: 'Martillo', cantidad: 1, precioUnitario: '100.00' }] },
    })))).documento;
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          // Supera el original: más unidades o un precio mayor que lo facturado.
          fc.record({ caso: fc.constant('supera' as const), cantidad: fc.integer({ min: 2, max: 50 }), precio: fc.constant('100.00') }),
          fc.record({ caso: fc.constant('supera' as const), cantidad: fc.constant(1), precio: fc.integer({ min: 10_001, max: 1_000_000 }).map((c) => (c / 100).toFixed(2)) }),
          // Original externo: un número que no está en el sistema.
          fc.record({ caso: fc.constant('externo' as const), cantidad: fc.constant(1), precio: fc.constant('1.00'), correlativo: fc.integer({ min: 1000, max: 99_999_999 }) }),
        ),
        async (n) => {
          const numero = n.caso === 'externo' ? `000-001-01-${String(n.correlativo).padStart(8, '0')}` : original.numero;
          const r = await emitir(caja, venta(n.precio, {
            documento: {
              tipoDocumento: '06', motivo: 'Devolución', cliente: CLIENTE,
              referencia: { cai: original.cai, numero, fecha: original.fechaEmision },
              lineas: [{ descripcion: 'Martillo', cantidad: n.cantidad, precioUnitario: n.precio }],
            },
          }));
          expect(r.status).not.toBe(201);
          expect([403, 422]).toContain(r.status);
        },
      ),
      { seed: 45, numRuns: 40 },
    );
    // Ninguna de las rechazadas tomó número: la primera NC válida de la caja es la 1 de su serie.
    const valida = await emitir(caja, venta('10.00', {
      documento: {
        tipoDocumento: '06', motivo: 'Devolución', cliente: CLIENTE,
        referencia: { cai: original.cai, numero: original.numero, fecha: original.fechaEmision },
        lineas: [{ descripcion: 'Martillo', cantidad: 1, precioUnitario: '10.00' }],
      },
    }));
    expect(valida.status).toBe(201);
    expect((await json(valida)).documento.numero).toBe('000-001-06-00000001');
  }, 600_000);
});
