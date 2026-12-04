/**
 * Regresión de cc2bbd0: `GET /v1/libro-ventas` con una llave de caja devolvía el libro de todo el tenant.
 */
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { cerrarPool, cliente, crearCaja, tenantListo, URL_PG } from '../ayuda';

afterAll(cerrarPool);
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };
const PUNTOS = ['001', '002', '003'];
const NUMERO = /\d{3}-\d{3}-\d{2}-\d{8}/g;

describe.skipIf(!URL_PG)('cc2bbd0: libro de ventas por caja', () => {
  it('B94: el libro de una caja trae solo los documentos de su punto (y nada de otra empresa)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ empresa: fc.integer({ min: 0, max: 1 }), punto: fc.integer({ min: 0, max: 2 }), centavos: fc.integer({ min: 100, max: 99_999 }) }), { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 0, max: 1 }),
        fc.integer({ min: 0, max: 2 }),
        fc.constantFrom('json', 'csv'),
        async (ventas, quien, punto, formato) => {
          const empresas = [await tenantListo(SIN_LIMITES, { cajas: PUNTOS }), await tenantListo(SIN_LIMITES, { cajas: PUNTOS })];
          const emitidos: Array<{ empresa: number; numero: string }> = [];
          let fecha = '';
          for (const v of ventas) {
            const r = await empresas[v.empresa]!.admin('POST', '/v1/documentos', {
              establecimiento: '000', puntoEmision: PUNTOS[v.punto],
              documento: { lineas: [{ descripcion: 'Martillo', cantidad: 1, precioUnitario: (v.centavos / 100).toFixed(2) }] },
            }, { 'idempotency-key': randomUUID() });
            expect(r.status).toBe(201);
            const doc = ((await r.json()) as { documento: { numero: string; fechaEmision: string } }).documento;
            emitidos.push({ empresa: v.empresa, numero: doc.numero });
            fecha = doc.fechaEmision;
          }
          const e = empresas[quien]!;
          const caja = cliente(e.app, await crearCaja(e.admin, PUNTOS[punto]!));
          const r = await caja('GET', `/v1/libro-ventas?desde=${fecha}&hasta=${fecha}${formato === 'csv' ? '&formato=csv' : ''}`);
          expect(r.status).toBe(200);
          const vistos = [...(await r.text()).matchAll(NUMERO)].map((m) => m[0]);
          const propios = emitidos.filter((d) => d.empresa === quien && d.numero.startsWith(`000-${PUNTOS[punto]}-`)).map((d) => d.numero);
          // Cada número del libro es de su punto; y están todos los de su punto.
          for (const n of vistos) expect(n.startsWith(`000-${PUNTOS[punto]}-`), n).toBe(true);
          expect([...new Set(vistos)].sort()).toEqual([...new Set(propios)].sort());
        },
      ),
      { seed: 94, numRuns: 8 },
    );
  }, 600_000);
});
