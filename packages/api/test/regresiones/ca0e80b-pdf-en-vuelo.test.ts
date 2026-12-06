/**
 * Defecto corregido en ca0e80b (caché y cupo del renderizado de PDF; la API lo usa desde a13ad11).
 *
 * - B170: el mismo PDF pedido N veces se renderizaba N veces. Ahora las solicitudes simultáneas del mismo documento
 *   comparten un renderizado en vuelo y las siguientes salen de una caché acotada.
 *
 * El renderizador real se reemplaza por uno que cuenta sus llamadas (con `vi.mock` del paquete de PDF), así que la
 * prueba no depende de cómo cada versión de la API inyecta el renderizador.
 */
import fc from 'fast-check';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { cerrarPool, tenantListo, URL_PG, venta } from '../ayuda';

const renders = vi.hoisted(() => ({ n: 0 }));
vi.mock('@factura-hn/pdf', async (original) => {
  const real = await original<Record<string, unknown>>();
  return {
    ...real,
    renderizarPDF: async () => {
      renders.n++;
      await new Promise((r) => setTimeout(r, 30));
      return new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    },
  };
});

afterAll(cerrarPool);

describe.skipIf(!URL_PG)('ca0e80b', () => {
  it('B170: N solicitudes del mismo PDF (simultáneas y repetidas) hacen un solo renderizado por documento y formato', async () => {
    const { admin } = await tenantListo({ limiteSolicitudes: { porSegundo: 1000, rafaga: 1000 } });
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 8 }), fc.integer({ min: 0, max: 3 }), fc.constantFrom('carta', 'ticket'), async (simultaneas, repetidas, formato) => {
        const r = await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() });
        expect(r.status).toBe(201);
        const numero = ((await r.json()) as { documento: { numero: string } }).documento.numero;
        const antes = renders.n;
        const ruta = `/v1/documentos/${numero}.pdf?formato=${formato}`;
        const rs = await Promise.all(Array.from({ length: simultaneas }, () => admin('GET', ruta)));
        for (let i = 0; i < repetidas; i++) rs.push(await admin('GET', ruta));
        for (const x of rs) {
          expect(x.status).toBe(200);
          await x.arrayBuffer();
        }
        expect(renders.n - antes, `${simultaneas} simultáneas y ${repetidas} repetidas de ${numero} (${formato})`).toBe(1);
      }),
      { seed: 170_0001, numRuns: 10 },
    );
  }, 180_000);
});
