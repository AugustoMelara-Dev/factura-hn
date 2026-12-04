/**
 * Defecto corregido en 17f941b.
 *
 * - B40: el servidor creaba su `pg.Pool` sin manejador del evento `error`. Cuando Postgres se reinicia o cierra
 *   una conexión inactiva, el pool emite `error`; sin manejador, Node lo convierte en excepción no capturada y el
 *   proceso de la API termina.
 *
 * Se arranca el servidor de verdad (`arrancar`) sobre una base propia y se cierran desde Postgres las conexiones
 * inactivas de su pool (`pg_terminate_backend`), en varias rondas generadas. Para no tumbar el proceso de pruebas,
 * un `error` emitido sin manejador se anota en vez de lanzarse: la propiedad exige que no haya ninguno y que el
 * servidor siga respondiendo.
 */
import fc from 'fast-check';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrancar } from '../../src/servidor';
import { baseTemporal, puertoLibre } from './apoyo-api';

const URL_PG = process.env.FHN_PG_URL;
type Emisor = { emit: (evento: string | symbol, ...args: unknown[]) => boolean; listenerCount: (evento: string) => number };
const proto = pg.Pool.prototype as unknown as Emisor;
const emitOriginal = proto.emit;
const sinManejador: string[] = [];

describe.skipIf(!URL_PG)('17f941b', () => {
  let base: Awaited<ReturnType<typeof baseTemporal>>;
  let servidor: { cerrar: () => Promise<void> };
  let puerto: number;
  beforeAll(async () => {
    proto.emit = function (this: Emisor, evento, ...args) {
      if (evento === 'error' && this.listenerCount('error') === 0) {
        sinManejador.push((args[0] as Error | undefined)?.message ?? String(args[0]));
        return false;
      }
      return emitOriginal.call(this, evento, ...args);
    };
    base = await baseTemporal();
    puerto = await puertoLibre();
    servidor = await arrancar({ DATABASE_URL: base.url, FHN_MODO: 'local', PUERTO: String(puerto), FHN_HOST: '127.0.0.1' });
  }, 300_000);
  afterAll(async () => {
    await servidor?.cerrar().catch(() => undefined);
    await base?.borrar();
    proto.emit = emitOriginal;
  });

  it('B40: cerrar desde Postgres las conexiones inactivas del pool no deja un error sin manejar y la API sigue respondiendo', async () => {
    const admin = new pg.Client({ connectionString: URL_PG });
    await admin.connect();
    const nombreBase = new URL(base.url).pathname.slice(1);
    try {
      await fc.assert(
        fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 3 }), async (rondas) => {
          for (const simultaneas of rondas) {
            // Deja `simultaneas` conexiones inactivas en el pool del servidor.
            const rs = await Promise.all(Array.from({ length: simultaneas }, () => fetch(`http://127.0.0.1:${puerto}/salud`)));
            expect(rs.map((r) => r.status)).toEqual(rs.map(() => 200));
            await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [nombreBase]);
            await new Promise((r) => setTimeout(r, 300));
            expect(sinManejador, 'error del pool sin manejador: el proceso habría terminado').toEqual([]);
          }
          const r = await fetch(`http://127.0.0.1:${puerto}/salud`);
          expect(r.status).toBe(200);
        }),
        { seed: 40_0001, numRuns: 6 },
      );
    } finally {
      await admin.end();
    }
  }, 180_000);
});
