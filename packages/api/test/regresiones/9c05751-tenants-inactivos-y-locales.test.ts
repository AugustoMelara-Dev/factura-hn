/**
 * Regresiones de 9c05751: los avisos de un tenant inactivo se despachaban, y en modo local la API atendía llaves de
 * tenants creados después del arranque y `tenant crear` funcionaba.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import fc from 'fast-check';
import pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ejecutarConsola } from '../../src/consola';
import { crearLlaveOperador, crearTenant } from '../../src/operador';
import { arrancar } from '../../src/servidor';
import { CofreSecretos, despacharWebhooks } from '../../src/webhooks';
import { cerrarPool, cliente, poolPrueba, ROL, tenantListo, URL_PG, venta } from '../ayuda';

afterAll(cerrarPool);
const LARGO = 600_000;
const COFRE = new CofreSecretos(Buffer.alloc(32, 9).toString('base64'));
beforeEach(() => {
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

async function administrar(url: string, sql: string) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

describe.skipIf(!URL_PG)('9c05751: tenants inactivos y modo local', () => {
  it('B125: los avisos pendientes de un tenant desactivado no se despachan; los de uno activo, sí', async () => {
    const pool = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 3 }), async (desactivar) => {
        const urls: string[] = [];
        const nombres: string[] = [];
        for (const apagar of desactivar) {
          const { admin, tenant } = await tenantListo({ cofre: COFRE });
          const url = `http://127.0.0.1:9/b125-${tenant}`;
          expect((await admin('POST', '/v1/webhooks', { url, eventos: ['documento.emitido'] })).status).toBe(201);
          expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
          if (apagar) {
            const c = await pool.connect();
            try {
              await c.query('BEGIN');
              await c.query("SELECT set_config('factura_hn.tenant', $1, true)", [tenant]);
              await c.query('UPDATE api_tenants SET activo = false WHERE tenant = $1', [tenant]);
              await c.query('COMMIT');
            } finally {
              c.release();
            }
          }
          urls.push(url);
          nombres.push(tenant);
        }
        const llamadas = new Map<string, number>();
        const fetchFalso = (async (url: string) => {
          llamadas.set(url, (llamadas.get(url) ?? 0) + 1);
          return new Response(null, { status: 200 });
        }) as unknown as typeof fetch;
        await despacharWebhooks({ pool, rol: ROL, cofre: COFRE, permitirRedInterna: true, fetch: fetchFalso, soloTenants: nombres } as Parameters<typeof despacharWebhooks>[0]);
        urls.forEach((url, i) => expect(llamadas.get(url) ?? 0, url).toBe(desactivar[i] ? 0 : 1));
      }),
      { seed: 125, numRuns: 6 },
    );
  }, LARGO);

  it('B126: en modo local la llave de un tenant creado con la API en marcha no entra, y «tenant crear» se niega', async () => {
    const nombre = `fhn_reg_9c05751_${randomBytes(5).toString('hex')}`;
    await administrar(URL_PG!, `CREATE DATABASE ${nombre}`);
    const u = new URL(URL_PG!);
    u.pathname = `/${nombre}`;
    const url = u.toString();
    const s = await arrancar({ DATABASE_URL: url, FHN_MODO: 'local', FHN_ROL: ROL, PUERTO: '0', FHN_HOST: '127.0.0.1' });
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    try {
      const local = await crearLlaveOperador(pool, { tenant: 'local', rol: 'admin', nombre: 'Administración' });
      await fc.assert(
        fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9-]{2,20}$/), fc.constantFrom(undefined, 'local'), async (n, modo) => {
          const tenant = `negocio-${n}-${randomBytes(2).toString('hex')}`;
          // Creado por fuera de la consola, con la API ya en marcha: su llave no entra.
          const { llaveAdmin } = await crearTenant(pool, { tenant, nombre: tenant });
          const r = await cliente(s.app, llaveAdmin)('GET', '/v1/sesion');
          expect(r.status).toBe(403);
          expect((await cliente(s.app, local)('GET', '/v1/sesion')).status).toBe(200);
          // La consola no crea tenants en modo local (ni sin FHN_MODO).
          const otro = `${tenant}-consola`;
          const codigo = await ejecutarConsola(['tenant', 'crear', otro], {
            env: { DATABASE_URL: url, FHN_ROL: ROL, ...(modo ? { FHN_MODO: modo } : {}) },
            salida: { log: () => undefined, error: () => undefined },
          }).catch(() => 1);
          expect(codigo).not.toBe(0);
          const c = await pool.connect();
          try {
            await c.query('BEGIN');
            await c.query("SELECT set_config('factura_hn.tenant', $1, true)", [otro]);
            expect((await c.query('SELECT 1 FROM api_tenants WHERE tenant = $1', [otro])).rowCount).toBe(0);
            await c.query('ROLLBACK');
          } finally {
            c.release();
          }
        }),
        { seed: 126, numRuns: 10 },
      );
    } finally {
      await pool.end();
      await s.cerrar();
      await administrar(URL_PG!, `DROP DATABASE IF EXISTS ${nombre} WITH (FORCE)`);
    }
  }, LARGO);
});
