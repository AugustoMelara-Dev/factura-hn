/**
 * Correlativos bajo concurrencia y reinicios, en SQLite (varias conexiones al mismo archivo) y en Postgres (varios
 * pools, un tenant por caso). Cada caso genera autorizaciones con rangos (a veces con huecos, a veces vencidas), un
 * reloj y varias cajas por punto de emisión que emiten a la vez con `Promise.all`; a mitad del caso se cierran todas
 * las conexiones y se vuelve a abrir el almacén sobre la misma base, con el reloj adelantado, y se emite otra vez.
 *
 * Se comprueba, por serie y por fase, contra un modelo independiente del código:
 * - se emiten exactamente los primeros N números disponibles (los de las autorizaciones vigentes ese día, mayores que
 *   el último consumido), N = min(intentos, disponibles): sin huecos ni duplicados;
 * - los demás intentos fallan con RANGO_AGOTADO, AUTORIZACION_VENCIDA o SIN_AUTORIZACION (nunca otro error, ni de la
 *   base);
 * - cada documento está dentro del rango de su CAI y su fecha de emisión no pasa de la fecha límite;
 * - lo guardado es exactamente lo devuelto (nada de transacciones revertidas), con un DOCUMENTO_EMITIDO por documento.
 *
 * Sin FHN_PG_URL solo corre SQLite.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emitir, ErrorValidacion, eventosAuditoria, fechaHonduras, registrarAutorizacion, type AlmacenFiscal, type DocumentoFiscal } from 'factura-hn';
import { AlmacenSQLite } from '../../../sqlite/src';
import { corridas, fc, TIEMPO } from '../../../core/test/propiedades/config';
import { caiFicticio, EMISOR } from '../../../core/test/propiedades/secuencias';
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
const ROL = 'fhn_props';
const DIA = 86_400_000;
const PUNTOS = ['001', '002'];

const carpeta = mkdtempSync(join(tmpdir(), 'fhn-correlativos-'));
/** Dos juegos de pools: al reiniciar, el almacén se vuelve a abrir sobre otras conexiones. */
const pools: pg.Pool[][] = [];
beforeAll(async () => {
  if (!URL_PG) return;
  for (let j = 0; j < 2; j++) pools.push(Array.from({ length: 4 }, () => new pg.Pool({ connectionString: URL_PG, max: 1 })));
  await new AlmacenPostgres(pools[0]![0]!).migrar({ rls: { rol: ROL } });
});
afterAll(async () => {
  await Promise.all(pools.flat().map((p) => p.end()));
  rmSync(carpeta, { recursive: true, force: true });
});

interface Caso {
  inicio: number;
  /** Autorizaciones por punto: rangos disjuntos en orden, con huecos, y fecha límite en días desde el inicio. */
  autorizaciones: Array<{ punto: number; inicio: number; tamano: number; limite: number }>;
  /** Fase 1 y fase 2 (tras reiniciar): emisiones de cada caja (caja = punto y cantidad). */
  fases: Array<Array<{ punto: number; emisiones: number }>>;
  /** Días que avanza el reloj al reiniciar. */
  avance: number;
}

const caso: fc.Arbitrary<Caso> = fc.record({
  inicio: fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2030, 11, 31) }),
  autorizaciones: fc.array(
    fc.record({ punto: fc.integer({ min: 0, max: 1 }), inicio: fc.integer({ min: 0, max: 3 }), tamano: fc.integer({ min: 1, max: 5 }), limite: fc.integer({ min: -1, max: 6 }) }),
    { minLength: 1, maxLength: 4 },
  ),
  fases: fc.array(fc.array(fc.record({ punto: fc.integer({ min: 0, max: 1 }), emisiones: fc.integer({ min: 1, max: 3 }) }), { minLength: 2, maxLength: 4 }), { minLength: 2, maxLength: 2 }),
  avance: fc.integer({ min: 0, max: 5 }),
});

/** Una base abierta: un almacén por caja, cada uno con su conexión. */
interface Base {
  cajas(n: number): AlmacenFiscal[];
  reabrir(): Promise<void>;
  cerrar(): void;
}

let archivos = 0;
function baseSQLite(): Base {
  const ruta = join(carpeta, `c${++archivos}.db`);
  let abiertas: InstanceType<typeof DatabaseSync>[] = [];
  const cerrar = () => {
    for (const db of abiertas) if (db.isOpen) db.close();
    abiertas = [];
  };
  return {
    cajas: (n) =>
      Array.from({ length: n }, () => {
        const db = new DatabaseSync(ruta);
        // WAL con synchronous = NORMAL: el COMMIT no espera al fsync (con FULL, cada caso tarda diez veces más en
        // Windows). No cambia los bloqueos ni la visibilidad entre conexiones, que es lo que se prueba; una caída del
        // sistema operativo (lo único que el fsync cubre) no se simula aquí.
        db.exec('PRAGMA synchronous = NORMAL');
        abiertas.push(db);
        return new AlmacenSQLite(db);
      }),
    async reabrir() {
      cerrar();
    },
    cerrar() {
      cerrar();
      for (const s of ['', '-wal', '-shm']) rmSync(ruta + s, { force: true });
    },
  };
}

function basePostgres(): Base {
  const tenant = `props-${randomUUID()}`;
  let juego = 0;
  return {
    cajas: (n) => Array.from({ length: n }, (_, i) => new AlmacenPostgres(pools[juego]![i % pools[juego]!.length]!, { tenant, rol: ROL })),
    async reabrir() {
      juego = 1 - juego;
    },
    cerrar: () => undefined,
  };
}

async function probar(c: Caso, base: Base): Promise<void> {
  let ahora = c.inicio;
  const reloj = () => new Date(ahora);
  const hoyInicio = fechaHonduras(new Date(c.inicio));
  const enDias = (d: number) => new Date(Date.parse(`${hoyInicio}T00:00:00Z`) + d * DIA).toISOString().slice(0, 10);
  // Rangos disjuntos por punto, en orden, con huecos de `inicio` números entre uno y otro.
  const siguiente = [1, 1];
  const auts = c.autorizaciones.map((a, i) => {
    const desde = siguiente[a.punto]! + a.inicio;
    siguiente[a.punto] = desde + a.tamano;
    return { punto: a.punto, cai: caiFicticio(i, '01'), desde, hasta: desde + a.tamano - 1, limite: enDias(a.limite) };
  });
  try {
    const [registro] = base.cajas(1);
    for (const a of auts) {
      await registrarAutorizacion(registro!, {
        cai: a.cai, tipoDocumento: '01', establecimiento: '000', puntoEmision: PUNTOS[a.punto]!, rangoInicial: a.desde, rangoFinal: a.hasta, fechaLimiteEmision: a.limite, prueba: true,
      }, { reloj });
    }
    const ultimo = [0, 0];
    const todos: DocumentoFiscal[] = [];
    for (const [f, fase] of c.fases.entries()) {
      if (f > 0) {
        await base.reabrir();
        ahora += c.avance * DIA;
      }
      const hoy = fechaHonduras(reloj());
      const almacenes = base.cajas(fase.length);
      const resultados = await Promise.all(
        fase.map(async (caja, i) => {
          const r: Array<DocumentoFiscal | string> = [];
          for (let k = 0; k < caja.emisiones; k++) {
            try {
              r.push(await emitir({ emisor: EMISOR, lineas: [{ descripcion: 'x', cantidad: '1', precioUnitario: '1.00' }] }, {
                almacen: almacenes[i]!, establecimiento: '000', puntoEmision: PUNTOS[caja.punto]!, opciones: { reloj },
              }));
            } catch (e) {
              r.push(e instanceof ErrorValidacion ? e.errores.map((p) => p.codigo).join(',') : `${(e as Error).name}: ${(e as Error).message}`);
            }
          }
          return { punto: caja.punto, r };
        }),
      );
      for (const p of [0, 1]) {
        const intentos = resultados.filter((x) => x.punto === p).flatMap((x) => x.r);
        const docs = intentos.filter((x): x is DocumentoFiscal => typeof x !== 'string');
        const errores = intentos.filter((x): x is string => typeof x === 'string');
        // Modelo: los números de autorizaciones vigentes hoy, mayores que el último consumido, en orden.
        const disponibles = auts
          .filter((a) => a.punto === p && a.limite >= hoy)
          .flatMap((a) => Array.from({ length: a.hasta - a.desde + 1 }, (_, j) => a.desde + j))
          .filter((n) => n > ultimo[p]!);
        const n = Math.min(intentos.length, disponibles.length);
        const contexto = `fase ${f}, punto ${PUNTOS[p]}, hoy ${hoy}, autorizaciones ${JSON.stringify(auts)}, último ${ultimo[p]}`;
        expect(docs.map((d) => d.correlativo).sort((a, b) => a - b), contexto).toEqual(disponibles.slice(0, n));
        for (const e of errores) expect(['RANGO_AGOTADO', 'AUTORIZACION_VENCIDA', 'SIN_AUTORIZACION'], `${contexto}: ${e}`).toContain(e);
        for (const d of docs) {
          const a = auts.find((x) => x.punto === p && d.correlativo >= x.desde && d.correlativo <= x.hasta)!;
          expect(d.cai, contexto).toBe(a.cai);
          expect(d.fechaEmision <= a.limite && d.fechaEmision === hoy && d.fechaLimiteEmision === a.limite, contexto).toBe(true);
          expect(d.numero).toBe(`000-${PUNTOS[p]}-01-${String(d.correlativo).padStart(8, '0')}`);
        }
        if (n) ultimo[p] = disponibles[n - 1]!;
        todos.push(...docs);
      }
    }
    // Lo guardado es exactamente lo devuelto, con un evento por documento.
    const [lectura] = base.cajas(1);
    const guardados = await lectura!.transaccion((tx) => tx.documentos());
    expect(guardados.map((d) => JSON.stringify(d))).toEqual(todos.sort((a, b) => (a.numero < b.numero ? -1 : 1)).map((d) => JSON.stringify(d)));
    const eventos = await eventosAuditoria(lectura!, { tipo: 'DOCUMENTO_EMITIDO' });
    expect(eventos.map((e) => e.numero).sort()).toEqual(todos.map((d) => d.numero).sort());
  } finally {
    base.cerrar();
  }
}

describe.skipIf(!nodeSqlite)('correlativos: concurrencia y reinicios', () => {
  it('SQLite: varias conexiones al mismo archivo, cierre y reapertura', async () => {
    await fc.assert(fc.asyncProperty(caso, (c) => probar(c, baseSQLite())));
  }, TIEMPO * 20);

  it.skipIf(!URL_PG)('Postgres: varios pools sobre un tenant, otras conexiones tras reiniciar', async () => {
    await fc.assert(fc.asyncProperty(caso, (c) => probar(c, basePostgres())), { numRuns: corridas(0.25) });
  }, TIEMPO * 20);
});
