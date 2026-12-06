/**
 * Regresión de ca0e80b: el PDF se renderizaba en el hilo principal sin cupo de concurrencia. Ahora a lo sumo dos a
 * la vez por proceso; el resto recibe 503 `PDF_SATURADO` con Retry-After.
 *
 * La prueba va por la app (`GET /v1/documentos/{numero}.pdf`); el render se reemplaza con `renderPDF` (solo pruebas)
 * para retenerlo hasta que todas las solicitudes llegaron, así la concurrencia es determinista.
 */
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { crearApp } from '../../src/app';
import { cerrarPool, cliente, ROL, tenantListo, URL_PG, venta } from '../ayuda';

afterAll(cerrarPool);
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };

describe.skipIf(!URL_PG)('ca0e80b: PDF con cupo de concurrencia', () => {
  it('B169: con N PDFs distintos pedidos a la vez, a lo sumo 2 se renderizan y los demás reciben 503 PDF_SATURADO', async () => {
    const t = await tenantListo(SIN_LIMITES);
    const numeros: string[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await t.admin('POST', '/v1/documentos', venta(`${i + 1}.00`), { 'idempotency-key': randomUUID() });
      expect(r.status).toBe(201);
      numeros.push(((await r.json()) as { documento: { numero: string } }).documento.numero);
    }
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 3, max: 8 }), fc.constantFrom('carta', 'ticket'), async (n, formato) => {
        let llegadas = 0;
        let terminadas = 0;
        let abrir!: () => void;
        const abierta = new Promise<void>((r) => (abrir = r));
        const revisar = () => {
          if (llegadas + terminadas >= n) abrir();
        };
        setTimeout(abrir, 10_000).unref();
        const app = crearApp({
          pool: t.pool, modo: 'local', rol: ROL, registrar: () => undefined, ...SIN_LIMITES,
          renderPDF: async () => {
            llegadas++;
            revisar();
            await abierta;
            return new Uint8Array([0x25, 0x50, 0x44, 0x46]);
          },
        } as Parameters<typeof crearApp>[0]);
        const admin = cliente(app, t.llaveAdmin);
        expect((await admin('GET', '/v1/sesion')).status).toBe(200);
        const respuestas = await Promise.all(numeros.slice(0, n).map((numero) =>
          admin('GET', `/v1/documentos/${numero}.pdf?formato=${formato}`).then(async (r) => {
            terminadas++;
            revisar();
            return { estado: r.status, reintentar: r.headers.get('retry-after'), cuerpo: await r.arrayBuffer() };
          })));
        const saturadas = respuestas.filter((r) => r.estado === 503);
        expect(respuestas.filter((r) => r.estado === 200)).toHaveLength(2);
        expect(saturadas).toHaveLength(n - 2);
        for (const s of saturadas) {
          expect(s.reintentar).toBe('1');
          expect(JSON.parse(Buffer.from(s.cuerpo).toString('utf8')).error.codigo).toBe('PDF_SATURADO');
        }
      }),
      { seed: 169, numRuns: 10 },
    );
  }, 600_000);
});
