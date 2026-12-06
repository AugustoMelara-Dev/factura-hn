/**
 * Defectos corregidos en fddc472 (permisos, cuotas y operación por empresa).
 *
 * - B177: los cupos de entornos demo solo contaban las altas con `creado <= p_creado`: una solicitud con el reloj
 *   atrasado no veía las altas recientes y superaba los cupos por origen y global.
 * - B179: crear el tenant local era comprobar y luego insertar (sin `ON CONFLICT`): dos arranques a la vez chocaban.
 * - B180: con `FHN_MODO=demo`, `migrar` migraba una base de negocio antes de revisar si tenía datos reales.
 * - B181: la revisión de datos reales suponía el esquema actual y fallaba con una base vacía o solo con el esquema
 *   fiscal.
 * - B184: los webhooks desactivados y sus entregas nunca se borraban, y los tenants sin llaves ni idempotencia no se
 *   recorrían (su secreto anterior vencido no se limpiaba).
 */
import fc from 'fast-check';
import { AlmacenPostgres } from '@factura-hn/postgres';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { ejecutarConsola } from '../../src/consola';
import { mantenimientoApi, migrarApi } from '../../src/esquema';
import { crearTenant, datosRealesEnBase, iniciarLocal } from '../../src/operador';
import { cerrarPool, nombreTenant, poolPrueba, ROL, tenantListo, URL_PG } from '../ayuda';
import { baseTemporal } from './apoyo-api';

afterAll(cerrarPool);

const HORA = 3_600_000;
/** El id de un webhook recién creado (`{ webhook: { id } }`, o `{ id }` en versiones anteriores). */
const idDe = (cuerpo: unknown): string => {
  const c = cuerpo as { id?: string; webhook?: { id: string } };
  return c.webhook?.id ?? c.id!;
};

/** Una base nueva con su pool; se borra al terminar `fn`. */
async function conBase<T>(fn: (pool: pg.Pool, url: string) => Promise<T>): Promise<T> {
  const base = await baseTemporal();
  const pool = new pg.Pool({ connectionString: base.url, max: 10 });
  try {
    return await fn(pool, base.url);
  } finally {
    await pool.end();
    await base.borrar();
  }
}

describe.skipIf(!URL_PG)('fddc472', () => {
  it('B177: una solicitud de entorno demo con el reloj atrasado también respeta los cupos por origen y global', async () => {
    const pool = await poolPrueba();
    const pedir = async (creado: Date, origen: string, maxPorOrigen: number, maxActivos: number): Promise<string> => {
      const tenant = nombreTenant('demo');
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query("SELECT set_config('factura_hn.tenant', $1, true)", [tenant]);
        const r = await c.query<{ estado: string }>(
          'SELECT estado FROM fhn_api_crear_entorno_demo($1, $2, $3, $4, $5, $6, $7, $8)',
          [tenant, 'Entorno de prueba', creado, new Date(creado.getTime() + HORA), origen, maxPorOrigen, maxActivos, 50],
        );
        await c.query('COMMIT');
        return r.rows[0]!.estado;
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      } finally {
        c.release();
      }
    };
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('por_origen', 'global'),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 12 * 3600 }),
        async (cupo, altas, atrasoSegundos) => {
          const t = new Date();
          const antes = new Date(t.getTime() - atrasoSegundos * 1000);
          const caso = `cupo ${cupo}, ${altas} altas, reloj atrasado ${atrasoSegundos} s`;
          if (cupo === 'por_origen') {
            const origen = randomBytes(16).toString('hex');
            for (let i = 0; i < altas; i++) expect(await pedir(t, origen, altas, 1_000_000), caso).toBe('ok');
            expect(await pedir(antes, origen, altas, 1_000_000), caso).toBe('por_origen');
          } else {
            const vigentes = (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM api_demo_entornos WHERE expira > $1', [antes])).rows[0]!.n;
            const maximo = vigentes + altas;
            for (let i = 0; i < altas; i++) expect(await pedir(t, randomBytes(16).toString('hex'), 1_000, maximo), caso).toBe('ok');
            expect(await pedir(antes, randomBytes(16).toString('hex'), 1_000, maximo), caso).toBe('global');
          }
        },
      ),
      { seed: 177_0001, numRuns: 10 },
    );
  }, 300_000);

  it('B179: varios arranques locales a la vez crean un solo tenant local y ninguno falla', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 6 }), async (simultaneos) =>
        conBase(async (pool) => {
          await migrarApi(pool, ROL);
          const r = await Promise.allSettled(Array.from({ length: simultaneos }, () => iniciarLocal(pool, { rol: ROL })));
          const fallas = r.flatMap((x) => (x.status === 'rejected' ? [String((x.reason as Error).message)] : []));
          expect(fallas, `${simultaneos} arranques simultáneos`).toEqual([]);
          expect((await pool.query("SELECT count(*)::int AS n FROM api_tenants WHERE tenant = 'local'")).rows[0].n).toBe(1);
        }),
      ),
      { seed: 179_0001, numRuns: 4 },
    );
  }, 300_000);

  it('B180: con FHN_MODO=demo, migrar una base con datos reales se niega sin migrar nada', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom('produccion', 'prueba'), fc.integer({ min: 1, max: 3 }), async (modo, tenants) =>
        conBase(async (pool, url) => {
          await migrarApi(pool, ROL);
          for (let i = 0; i < tenants; i++) await crearTenant(pool, { tenant: nombreTenant('negocio'), nombre: 'Negocio de ejemplo', modo });
          // La base queda con una migración pendiente: si `migrar` migra antes de revisar, la vuelve a registrar.
          expect((await pool.query("DELETE FROM fhn_migraciones WHERE clave LIKE 'api-%'")).rowCount).toBeGreaterThan(0);
          const claves = async () => (await pool.query<{ clave: string }>('SELECT clave FROM fhn_migraciones ORDER BY clave')).rows.map((f) => f.clave);
          const antes = await claves();
          const errores: string[] = [];
          const codigo = await ejecutarConsola(['migrar'], {
            env: { DATABASE_URL: url, FHN_MODO: 'demo', FHN_ROL: ROL, FHN_CLAVE_CIFRADO: Buffer.alloc(32, 5).toString('base64') },
            salida: { log: () => undefined, error: (t: string) => errores.push(t) },
          });
          const caso = `${tenants} tenant(s) de ${modo}`;
          expect(codigo, caso).not.toBe(0);
          expect(await claves(), `${caso}: ${errores.join(' ')}`).toEqual(antes);
        }),
      ),
      { seed: 180_0001, numRuns: 3 },
    );
  }, 300_000);

  it('B181: la revisión de datos reales de una base vacía o solo con el esquema fiscal no falla y no encuentra nada', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom('vacía', 'fiscal', 'fiscal y API'), async (esquema) =>
        conBase(async (pool) => {
          if (esquema !== 'vacía') await new AlmacenPostgres(pool).migrar({ rls: { rol: ROL } });
          if (esquema === 'fiscal y API') await migrarApi(pool, ROL);
          await expect(datosRealesEnBase(pool), `base ${esquema}`).resolves.toEqual([]);
        }),
      ),
      { seed: 181_0001, numRuns: 4 },
    );
  }, 300_000);

  it('B184: el mantenimiento borra los webhooks desactivados hace más que la retención, con sus entregas, y limpia secretos vencidos de tenants sin llaves', async () => {
    const pool = await poolPrueba();
    const conDesactivado = (await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'api_webhooks' AND column_name = 'desactivado'")).rowCount! > 0;
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 7, max: 60 }),
        fc.integer({ min: 1, max: 200 }),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 1, max: 1000 }),
        async (dias, diasDeMas, entregas, minutosVencido) => {
          const { admin, tenant } = await tenantListo();
          const alta = await admin('POST', '/v1/webhooks', { url: `http://127.0.0.1:9/hook-${tenant}`, eventos: ['documento.emitido'] });
          expect(alta.status).toBe(201);
          const id = idDe(await alta.json());
          for (let i = 0; i < entregas; i++) expect((await admin('POST', `/v1/webhooks/${id}/probar`)).status).toBe(202);
          await pool.query('UPDATE api_webhooks SET activo = false WHERE id = $1', [id]);
          if (conDesactivado) {
            await pool.query(`UPDATE api_webhooks SET desactivado = now() - make_interval(days => $2) WHERE id = $1`, [id, dias + diasDeMas]);
          }
          // Otro tenant, sin llaves ni idempotencia, con la gracia de una rotación ya vencida.
          const otro = await tenantListo();
          const altaOtro = await otro.admin('POST', '/v1/webhooks', { url: `http://127.0.0.1:9/hook-${otro.tenant}`, eventos: ['documento.emitido'] });
          expect(altaOtro.status).toBe(201);
          const idOtro = idDe(await altaOtro.json());
          await pool.query(
            "UPDATE api_webhooks SET secreto_anterior = secreto, anterior_hasta = now() - make_interval(mins => $2) WHERE id = $1",
            [idOtro, minutosVencido],
          );
          await pool.query('DELETE FROM api_llaves WHERE tenant = $1', [otro.tenant]);
          await pool.query('DELETE FROM api_idempotencia WHERE tenant = $1', [otro.tenant]);

          await mantenimientoApi(pool, ROL, dias);

          const caso = `retención ${dias} d, desactivado hace ${dias + diasDeMas} d, ${entregas} entrega(s)`;
          expect((await pool.query('SELECT count(*)::int AS n FROM api_webhooks WHERE id = $1', [id])).rows[0].n, caso).toBe(0);
          expect((await pool.query('SELECT count(*)::int AS n FROM api_entregas WHERE webhook_id = $1', [id])).rows[0].n, caso).toBe(0);
          expect(
            (await pool.query('SELECT secreto_anterior IS NULL AS limpio FROM api_webhooks WHERE id = $1', [idOtro])).rows,
            `gracia vencida hace ${minutosVencido} min en un tenant sin llaves`,
          ).toEqual([{ limpio: true }]);
        },
      ),
      { seed: 184_0001, numRuns: 6 },
    );
  }, 300_000);
});
