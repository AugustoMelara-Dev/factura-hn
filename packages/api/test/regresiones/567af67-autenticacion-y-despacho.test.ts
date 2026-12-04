/**
 * Defectos corregidos en 567af67 (revisión de seguridad de la Fase 2).
 *
 * - B16: el esquema `Bearer` de la cabecera Authorization distinguía mayúsculas: `bearer <llave>` daba 401.
 * - B18: el despacho de webhooks hacía el HTTP dentro de la transacción que tenía la entrega bloqueada
 *   (`FOR UPDATE`) y atendía a los tenants uno tras otro: un receptor lento retenía candados y conexiones y
 *   retrasaba a todos los demás tenants.
 */
import fc from 'fast-check';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { CofreSecretos, despacharWebhooks } from '../../src/webhooks';
import * as ayuda from '../ayuda';
import { cerrarPool, poolPrueba, ROL, tenantListo, URL_PG, venta } from '../ayuda';

afterAll(cerrarPool);

/** El cofre con el que la ayuda de pruebas guarda los secretos (sin cifrar en las versiones que no lo tienen). */
const cofre = (ayuda as { cofrePrueba?: CofreSecretos }).cofrePrueba ?? new CofreSecretos(null);

describe.skipIf(!URL_PG)('567af67', () => {
  it('B16: el esquema Bearer se acepta con cualquier combinación de mayúsculas y espacios', async () => {
    const { app, llaveAdmin } = await tenantListo({ limiteSolicitudes: { porSegundo: 1000, rafaga: 1000 } });
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
        fc.integer({ min: 1, max: 3 }),
        async (mayusculas, espacios) => {
          const esquema = [...'bearer'].map((l, i) => (mayusculas[i] ? l.toUpperCase() : l)).join('');
          const r = await app.request('/v1/autorizaciones', { headers: { authorization: `${esquema}${' '.repeat(espacios)}${llaveAdmin}` } });
          expect(r.status, `${esquema} con ${espacios} espacio(s)`).toBe(200);
        },
      ),
      { seed: 16_0001, numRuns: 40 },
    );
  }, 180_000);

  it('B18: el HTTP de una entrega corre sin candados sobre ella y los tenants se atienden en paralelo', async () => {
    const pool = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), fc.integer({ min: 1, max: 3 }), async (nTenants, nDocs) => {
        const destinos = new Map<string, string>();
        for (let i = 0; i < nTenants; i++) {
          const { admin, tenant } = await tenantListo();
          const alta = await admin('POST', '/v1/webhooks', { url: `http://127.0.0.1:9/hook-${tenant}`, eventos: ['documento.emitido'] });
          expect(alta.status).toBe(201);
          for (let d = 0; d < nDocs; d++) {
            const r = await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() });
            expect(r.status).toBe(201);
          }
          destinos.set(`http://127.0.0.1:9/hook-${tenant}`, tenant);
        }
        const enVuelo = new Map<string, number>();
        let maxTenantsEnVuelo = 0;
        const bloqueadasDuranteHttp: string[] = [];
        // Barrera: cada envío espera (hasta 1 s) a que todos los tenants tengan un envío en curso.
        let liberar!: () => void;
        const todos = new Promise<void>((r) => (liberar = r));
        let cadena: Promise<void> = Promise.resolve();
        const fetchFalso = (async (url: string) => {
          const tenant = destinos.get(url);
          if (!tenant) return new Response(null, { status: 200 });
          // ¿Está la entrega bloqueada mientras corre su HTTP? Las revisiones van de una en una para que no
          // choquen entre sí.
          const revision = cadena.then(async () => {
            try {
              await pool.query('SELECT id FROM api_entregas WHERE tenant = $1 FOR UPDATE NOWAIT', [tenant]);
            } catch (e) {
              bloqueadasDuranteHttp.push(`${tenant}: ${(e as Error).message}`);
            }
          });
          cadena = revision;
          await revision;
          enVuelo.set(tenant, (enVuelo.get(tenant) ?? 0) + 1);
          const activos = [...enVuelo.values()].filter((n) => n > 0).length;
          maxTenantsEnVuelo = Math.max(maxTenantsEnVuelo, activos);
          if (activos === nTenants) liberar();
          await Promise.race([todos, new Promise((r) => setTimeout(r, 1000))]);
          enVuelo.set(tenant, enVuelo.get(tenant)! - 1);
          return new Response(null, { status: 200 });
        }) as unknown as typeof fetch;
        await despacharWebhooks({
          pool, rol: ROL, cofre, permitirRedInterna: true, fetch: fetchFalso, soloTenants: [...destinos.values()],
        });
        expect(bloqueadasDuranteHttp).toEqual([]);
        expect(maxTenantsEnVuelo).toBe(nTenants);
        const pendientes = await pool.query("SELECT count(*)::int AS n FROM api_entregas WHERE tenant = ANY($1) AND estado <> 'ENTREGADA'", [[...destinos.values()]]);
        expect(pendientes.rows[0].n).toBe(0);
      }),
      { seed: 18_0001, numRuns: 4 },
    );
  }, 300_000);
});
