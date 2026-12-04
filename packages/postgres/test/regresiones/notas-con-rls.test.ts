/**
 * Con RLS, buscar las notas de un documento (al anular y al revisar el saldo de una nota de crédito) usa un índice.
 *
 * Antes, el filtro era `datos->'referencia'->>'numero' = $n`, con un índice sobre esa expresión. Con RLS, PostgreSQL
 * no usa en un índice una condición con funciones que no son «leakproof» (los operadores de JSON no lo son), así que
 * la consulta recorría todo el tenant y leía el JSON de cada documento: con 11 000 documentos tardaba 133 ms y crecía
 * con cada uno. Los superusuarios no pasan por RLS, por eso la consulta se veía bien fuera de la aplicación.
 *
 * La prueba captura la consulta que manda el almacén y pide su plan con el rol de la aplicación y el tenant puesto
 * (`enable_seqscan = off`, para que el tamaño de la tabla no decida): el número del documento tiene que ser una
 * condición de entrada a un índice. Si solo entra por el tenant o la fecha, recorre todo lo del tenant.
 */
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AlmacenPostgres, type ClientePostgres, type PoolPostgres } from '../../src';

const URL_PG = process.env.FHN_PG_URL;
const ROL = 'fhn_app';

interface Nodo {
  'Index Cond'?: string;
  Plans?: Nodo[];
}
/** Condiciones con que el plan entra a un índice. */
const condicionesDeIndice = (n: Nodo): string[] => [...(n['Index Cond'] ? [n['Index Cond']] : []), ...(n.Plans ?? []).flatMap(condicionesDeIndice)];

describe.skipIf(!URL_PG)('notas de un documento con RLS', () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_PG, max: 3 });
    await new AlmacenPostgres(pool).migrar({ rls: { rol: ROL } });
  });
  afterAll(async () => {
    await pool.end();
  });

  it('B245: la búsqueda por referencia usa un índice con el rol de la aplicación, sin recorrer el tenant', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 99_999_999 }),
        fc.constantFrom('01', '04', '05', '06', '07'),
        fc.option(fc.date({ min: new Date('2020-01-01'), max: new Date('2030-12-31'), noInvalidDate: true }), { nil: undefined }),
        async (correlativo, tipo, desde) => {
          const tenant = `notas-${randomUUID()}`;
          const enviadas: Array<{ texto: string; parametros: unknown[] }> = [];
          const espia: PoolPostgres = {
            connect: async () => {
              const c = await pool.connect();
              const cliente: ClientePostgres = {
                query: (texto: string, parametros?: unknown[]) => {
                  enviadas.push({ texto, parametros: parametros ?? [] });
                  return c.query(texto, parametros) as never;
                },
                release: (d?: boolean | Error) => c.release(d),
              };
              return cliente;
            },
          };
          const referencia = `000-001-${tipo}-${String(correlativo).padStart(8, '0')}`;
          const almacen = new AlmacenPostgres(espia, { tenant, rol: ROL });
          await almacen.transaccion((tx) => tx.documentos({ referencia, ...(desde ? { desde: desde.toISOString().slice(0, 10) } : {}) }));
          const consulta = enviadas.find((e) => /FROM fhn_documentos/.test(e.texto) && e.parametros.includes(referencia));
          expect(consulta, 'el almacén no mandó la consulta de notas').toBeDefined();

          const c = await pool.connect();
          try {
            await c.query('BEGIN');
            await c.query(`SET LOCAL ROLE ${ROL}`);
            await c.query("SELECT set_config('factura_hn.tenant', $1, true)", [tenant]);
            await c.query('SET LOCAL enable_seqscan = off');
            const plan = await c.query<{ 'QUERY PLAN': Array<{ Plan: Nodo }> }>(`EXPLAIN (FORMAT JSON) ${consulta!.texto}`, consulta!.parametros);
            const raiz = plan.rows[0]!['QUERY PLAN'][0]!.Plan;
            expect(condicionesDeIndice(raiz).some((c) => c.includes('referencia')), JSON.stringify(raiz)).toBe(true);
          } finally {
            await c.query('ROLLBACK');
            c.release();
          }
        },
      ),
      { seed: 245, numRuns: 25 },
    );
  }, 120_000);
});
