/**
 * Equivalencia de los almacenes: la misma secuencia de comandos (registrar autorizaciones; emitir facturas y notas,
 * con los caminos de error; anular; consultar; listar; ver la bitácora), con el mismo reloj, da resultados idénticos
 * byte a byte en memoria, SQLite (node:sqlite) y Postgres: documentos devueltos, errores (códigos, mensajes y
 * avisos), listados, eventos y estado final de cada tenant. Cada secuencia usa dos tenants; las notas pueden apuntar a
 * un documento del otro tenant. Además, sobre cada almacén se comprueban los invariantes de
 * `verificarInvariantes` (correlativos, rango y fecha límite, saldo de notas, anulados, letras y totales).
 *
 * Postgres corre con RLS (`migrar({ rls })` y un rol sin BYPASSRLS), un tenant nuevo por secuencia, y el comando
 * `reiniciar` cambia a otro pool (otras conexiones). SQLite corre en memoria (`:memory:`), así que ahí `reiniciar` no
 * hace nada; los reinicios sobre un archivo están en correlativos.prop.test.ts. Sin FHN_PG_URL se comparan solo
 * memoria y SQLite.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AlmacenFiscalMemoria, type AlmacenFiscal } from 'factura-hn';
import { AlmacenSQLite } from '../../../sqlite/src';
import { corridas, fc, TIEMPO } from '../../../core/test/propiedades/config';
import { ejecutar, secuencias, verificarInvariantes, type Ejecucion, type Mundo, type Secuencia } from '../../../core/test/propiedades/secuencias';
import { AlmacenPostgres } from '../../src';

// node:sqlite existe desde Node 22; en Node 20 (el piso de `engines`) estas propiedades no corren.
const nodeSqlite = (() => {
  try {
    return createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  } catch {
    return null;
  }
})();
const DatabaseSync = nodeSqlite?.DatabaseSync as typeof import('node:sqlite').DatabaseSync;
const URL_PG = process.env.FHN_PG_URL;
if (!URL_PG) console.warn('[@factura-hn/postgres] FHN_PG_URL no está definido: la equivalencia compara solo memoria y SQLite.');
const ROL = 'fhn_props';

const pools: pg.Pool[] = [];
beforeAll(async () => {
  if (!URL_PG) return;
  pools.push(new pg.Pool({ connectionString: URL_PG, max: 4 }), new pg.Pool({ connectionString: URL_PG, max: 4 }));
  await new AlmacenPostgres(pools[0]!).migrar({ rls: { rol: ROL } });
});
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
});

const memoria = (): Mundo & { cerrar(): void } => {
  const a = [new AlmacenFiscalMemoria(), new AlmacenFiscalMemoria()];
  return { almacen: (t) => a[t]!, cerrar: () => undefined };
};

// SQLite en memoria: abrir y sincronizar un archivo por secuencia cuesta más de un segundo en Windows. Los reinicios
// sobre el mismo archivo los prueba correlativos.prop.test.ts.
const sqlite = (): Mundo & { cerrar(): void } => {
  const dbs = [new DatabaseSync(':memory:'), new DatabaseSync(':memory:')];
  const a = dbs.map((db) => new AlmacenSQLite(db));
  return { almacen: (t) => a[t]!, cerrar: () => dbs.forEach((db) => db.close()) };
};

const postgres = (): Mundo & { cerrar(): void } => {
  const tenants = [`props-${randomUUID()}`, `props-${randomUUID()}`];
  let pool = 0;
  const crear = () => tenants.map((tenant) => new AlmacenPostgres(pools[pool]!, { tenant, rol: ROL }));
  let a: AlmacenFiscal[] = crear();
  return {
    almacen: (t) => a[t]!,
    async reiniciar() {
      pool = 1 - pool;
      a = crear();
    },
    cerrar: () => undefined,
  };
};

/** Primera diferencia entre dos ejecuciones, o null. */
function diferencia(nombre: string, base: Ejecucion, otra: Ejecucion): string | null {
  for (let i = 0; i < base.bitacora.length; i++) {
    if (base.bitacora[i] !== otra.bitacora[i]) {
      return `${nombre}, paso ${i} ${JSON.stringify(base.pasos[i]!.comando)}:\n  memoria: ${base.bitacora[i]}\n  ${nombre}: ${otra.bitacora[i]}`;
    }
  }
  for (const t of [0, 1]) {
    if (base.final[t] !== otra.final[t]) return `${nombre}, estado final del tenant ${t}:\n  memoria: ${base.final[t]}\n  ${nombre}: ${otra.final[t]}`;
  }
  return null;
}

/** Ejecuta la secuencia en cada mundo, compara con el primero (memoria) y verifica los invariantes en todos. */
async function comparar(s: Secuencia, mundos: ReadonlyArray<readonly [string, Mundo & { cerrar(): void }]>): Promise<void> {
  try {
    const ejecuciones: Ejecucion[] = [];
    for (const [, m] of mundos) ejecuciones.push(await ejecutar(s, m));
    for (let i = 1; i < mundos.length; i++) {
      const d = diferencia(mundos[i]![0], ejecuciones[0]!, ejecuciones[i]!);
      expect(d, d ?? '').toBeNull();
    }
    for (const e of ejecuciones) verificarInvariantes(e);
  } finally {
    for (const [, m] of mundos) m.cerrar();
  }
}

describe.skipIf(!nodeSqlite)('almacenes equivalentes: memoria ≡ SQLite ≡ Postgres', () => {
  it('memoria ≡ SQLite: la misma secuencia da los mismos resultados, byte a byte, y cumple los invariantes', async () => {
    await fc.assert(
      fc.asyncProperty(secuencias({ reinicios: true }), (s) => comparar(s, [['memoria', memoria()], ['SQLite', sqlite()]])),
    );
  }, TIEMPO * 2);

  // Cara: una secuencia hace unas 150 consultas a Postgres. Para 100 000 casos se corre en varias semillas (ver
  // verificacion/propiedades/README.md).
  it.skipIf(!URL_PG)('memoria ≡ SQLite ≡ Postgres (RLS, dos tenants por secuencia, reinicio con otro pool)', async () => {
    await fc.assert(
      fc.asyncProperty(secuencias({ reinicios: true, max: 10 }), (s) => comparar(s, [['memoria', memoria()], ['SQLite', sqlite()], ['Postgres', postgres()]])),
      { numRuns: corridas(0.1) },
    );
  }, TIEMPO * 100);
});
