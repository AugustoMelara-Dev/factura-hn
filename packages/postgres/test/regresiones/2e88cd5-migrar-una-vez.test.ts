/**
 * Regresión de 2e88cd5 (Postgres):
 * - B10: `migrar()` reaplicaba todo el DDL en cada arranque. El DDL (DROP/CREATE TRIGGER) pide candados exclusivos
 *   sobre las tablas fiscales, así que el arranque de una réplica quedaba esperando (o en deadlock) detrás de las
 *   emisiones en curso de las demás.
 *
 * Requiere FHN_PG_URL; cada archivo usa su propio esquema para no chocar con otras pruebas.
 */
import fc from 'fast-check';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AlmacenPostgres } from '../../src';

const URL_PG = process.env.FHN_PG_URL;
const ESQUEMA = 'reg_2e88cd5';
const SEMILLA = 28853;
const ESPERA_MAXIMA_MS = 2000;

describe.skipIf(!URL_PG)('2e88cd5: migrar una vez por versión', () => {
  const pools: pg.Pool[] = [];
  const nuevoPool = () => {
    const p = new pg.Pool({ connectionString: URL_PG, max: 4, options: `-c search_path=${ESQUEMA}` });
    pools.push(p);
    return p;
  };

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: URL_PG });
    await c.connect();
    await c.query(`DROP SCHEMA IF EXISTS ${ESQUEMA} CASCADE`);
    await c.query(`CREATE SCHEMA ${ESQUEMA}`);
    await c.end();
    await new AlmacenPostgres(nuevoPool()).migrar();
  });
  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
  });

  it('B10: con el esquema ya migrado, el arranque de otras réplicas termina aunque haya emisiones en curso', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('fhn_series', 'fhn_documentos', 'fhn_autorizaciones', 'fhn_eventos'),
        fc.integer({ min: 1, max: 3 }),
        async (tabla, replicas) => {
          // Una emisión en curso de otra réplica: su transacción tiene ROW EXCLUSIVE sobre la tabla (INSERT/UPDATE).
          const emision = new pg.Client({ connectionString: URL_PG, options: `-c search_path=${ESQUEMA}` });
          await emision.connect();
          try {
            await emision.query('BEGIN');
            await emision.query(`LOCK TABLE ${tabla} IN ROW EXCLUSIVE MODE`);
            const arranques = Array.from({ length: replicas }, () => new AlmacenPostgres(nuevoPool()).migrar());
            const resultado = await Promise.race([
              Promise.all(arranques).then(() => 'terminó' as const),
              new Promise<'esperando'>((r) => setTimeout(() => r('esperando'), ESPERA_MAXIMA_MS)),
            ]);
            await emision.query('ROLLBACK');
            await Promise.allSettled(arranques);
            expect(resultado, `${replicas} réplica(s) con ${tabla} en uso`).toBe('terminó');
          } finally {
            await emision.end();
          }
        },
      ),
      { seed: SEMILLA, numRuns: 8 },
    );
  }, 60_000);
});
