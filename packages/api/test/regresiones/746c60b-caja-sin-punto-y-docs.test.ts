/**
 * Regresiones de 746c60b (auditoría de seguridad): llaves de caja sin punto de emisión y la página /docs.
 */
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { generarLlave } from '../../src/llaves';
import { crearLlaveOperador } from '../../src/operador';
import { cerrarPool, cliente, tenantListo, URL_PG, venta } from '../ayuda';

afterAll(cerrarPool);
const LARGO = 600_000;
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };

/** Inserta una llave de caja como lo haría una instalación vieja o un INSERT a mano; si la base lo impide, null. */
async function insertarCaja(pool: pg.Pool, tenant: string, establecimiento: string | null, puntoEmision: string | null, apagarDisparador: boolean) {
  const { llave, prefijo, hash } = generarLlave('produccion');
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const disparador = (await c.query("SELECT 1 FROM pg_trigger WHERE tgname = 'fhn_api_llaves_caja_con_punto'")).rowCount;
    if (apagarDisparador && disparador) await c.query('ALTER TABLE api_llaves DISABLE TRIGGER fhn_api_llaves_caja_con_punto');
    await c.query(
      "INSERT INTO api_llaves (prefijo, tenant, hash, rol, nombre, establecimiento, punto_emision) VALUES ($1, $2, $3, 'caja', 'vieja', $4, $5)",
      [prefijo, tenant, hash, establecimiento, puntoEmision],
    );
    if (apagarDisparador && disparador) await c.query('ALTER TABLE api_llaves ENABLE TRIGGER fhn_api_llaves_caja_con_punto');
    await c.query('COMMIT');
    return llave;
  } catch {
    await c.query('ROLLBACK');
    return null;
  } finally {
    c.release();
  }
}

describe.skipIf(!URL_PG)('746c60b: llaves de caja y /docs', () => {
  it('B57: ni la consola ni la base crean una caja sin punto completo, y una vieja sin punto no emite en el que pida', async () => {
    const t = await tenantListo(SIN_LIMITES, { cajas: ['001', '002'] });
    const incompleta = fc.constantFrom<[string | null, string | null]>([null, null], ['000', null], [null, '001']);
    await fc.assert(
      fc.asyncProperty(incompleta, fc.constantFrom('001', '002'), async ([est, pto], pedido) => {
        const consola = await crearLlaveOperador(t.pool, {
          tenant: t.tenant, rol: 'caja', nombre: 'caja suelta', ...(est ? { establecimiento: est } : {}), ...(pto ? { puntoEmision: pto } : {}),
        }).then(() => 'creada', () => 'rechazada');
        expect(consola).toBe('rechazada');
        expect(await insertarCaja(t.pool, t.tenant, est, pto, false)).toBeNull();
        // Una fila anterior a la regla: emite solo si la API falla cerrado.
        const vieja = await insertarCaja(t.pool, t.tenant, est, pto, true);
        expect(vieja).not.toBeNull();
        const r = await cliente(t.app, vieja)('POST', '/v1/documentos', venta('10.00', { puntoEmision: pedido }), { 'idempotency-key': randomUUID() });
        expect(r.status).toBe(403);
        expect(((await r.json()) as { error: { codigo: string } }).error.codigo).toBe('CAJA_SIN_PUNTO');
      }),
      { seed: 57, numRuns: 12 },
    );
  }, LARGO);

  it('B59: /docs fija la versión de Swagger UI con SRI, la CSP solo permite eso y la página no se puede enmarcar', async () => {
    // Ejemplo: la página es una sola; se varía solo la forma de pedirla (con o sin llave, consulta, Accept).
    const { app, llaveAdmin } = await tenantListo(SIN_LIMITES);
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.constantFrom('', '?x=1', '?url=https://evil.ejemplo.example/openapi.json'), fc.constantFrom('text/html', '*/*'), async (conLlave, consulta, accept) => {
        const r = await app.request(`/docs${consulta}`, { headers: { accept, ...(conLlave ? { authorization: `Bearer ${llaveAdmin}` } : {}) } });
        expect(r.status).toBe(200);
        const html = await r.text();
        const csp = r.headers.get('content-security-policy') ?? '';
        expect(csp).toContain("frame-ancestors 'none'");
        expect(csp).toMatch(/default-src 'none'/);
        expect(r.headers.get('x-frame-options')).toBe('DENY');
        const recursos = [...html.matchAll(/<(?:script|link)\b[^>]*(?:src|href)="(https?:[^"]+)"[^>]*>/g)];
        expect(recursos.length).toBeGreaterThan(0);
        for (const [etiqueta, url] of recursos) {
          expect(etiqueta).toMatch(/integrity="sha(256|384|512)-/);
          expect(url).toMatch(/@\d+\.\d+\.\d+\//); // versión exacta, nunca «la última»
        }
      }),
      { seed: 59, numRuns: 12 },
    );
  }, LARGO);
});
