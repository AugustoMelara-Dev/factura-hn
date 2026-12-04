/**
 * Regresión de c2525b2 (Postgres):
 * - B62: mientras una conexión estaba prestada a una transacción, `pg-pool` no escuchaba su evento `error`. Si el
 *   servidor la cortaba en ese momento, el `error` sin manejador tumbaba el proceso.
 *
 * Requiere FHN_PG_URL; el archivo usa su propio esquema.
 */
import fc from 'fast-check';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AlmacenPostgres } from '../../src';

const URL_PG = process.env.FHN_PG_URL;
const ESQUEMA = 'reg_c2525b2';
const SEMILLA = 25262;
type ConSQL = { consulta(texto: string, parametros?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> };

describe.skipIf(!URL_PG)('c2525b2: conexión cortada mientras está prestada', () => {
  let pool: pg.Pool;
  let vigia: pg.Client;
  const sinManejar: unknown[] = [];
  const registrar = (e: unknown) => sinManejar.push(e);

  beforeAll(async () => {
    vigia = new pg.Client({ connectionString: URL_PG });
    await vigia.connect();
    await vigia.query(`DROP SCHEMA IF EXISTS ${ESQUEMA} CASCADE`);
    await vigia.query(`CREATE SCHEMA ${ESQUEMA}`);
    pool = new pg.Pool({ connectionString: URL_PG, max: 3, options: `-c search_path=${ESQUEMA}` });
    // Los errores de las conexiones libres sí los maneja el pool; este manejador solo evita ruido del propio pool.
    pool.on('error', () => undefined);
    await new AlmacenPostgres(pool).migrar();
    process.on('uncaughtException', registrar);
  });
  afterAll(async () => {
    process.off('uncaughtException', registrar);
    await pool?.end();
    await vigia?.end();
  });

  it('B62: cortar la conexión de una transacción en curso no deja errores sin manejar y el almacén sigue sirviendo', async () => {
    const almacen = new AlmacenPostgres(pool);
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 50, max: 300 }), fc.boolean(), async (espera, consultaDespues) => {
        const antes = sinManejar.length;
        const intento = almacen.transaccion(async (tx) => {
          const r = await (tx as unknown as ConSQL).consulta('SELECT pg_backend_pid() AS pid');
          await vigia.query('SELECT pg_terminate_backend($1)', [r.rows[0]!.pid]);
          // La conexión queda prestada y quieta mientras el servidor la corta.
          await new Promise((res) => setTimeout(res, espera));
          if (consultaDespues) await (tx as unknown as ConSQL).consulta('SELECT 1');
          return 'listo';
        });
        await intento.catch(() => undefined);
        expect(sinManejar.slice(antes).map(String), `espera ${espera} ms`).toEqual([]);
        // La conexión cortada no vuelve al pool: la siguiente transacción funciona.
        const uno = await almacen.transaccion(async (tx) => (await (tx as unknown as ConSQL).consulta('SELECT 1 AS uno')).rows[0]!.uno);
        expect(uno).toBe(1);
      }),
      { seed: SEMILLA, numRuns: 6 },
    );
  }, 60_000);
});
