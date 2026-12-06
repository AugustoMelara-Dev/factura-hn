/**
 * Defectos corregidos en 74a8eea (los primeros 5 minutos).
 *
 * - B78: cada intento con un prefijo inventado consultaba Postgres y nunca llegaba a 429: no había límite por
 *   dirección ni cola acotada. Una ráfaga de llaves falsas desde una dirección ocupaba la base sin freno.
 * - B89: los 400 de forma salían con los mensajes de Zod en inglés y sin `error.campo`.
 * - B90: con la base en un esquema anterior al del código, la API arrancaba y cada llave no validada daba 500.
 */
import fc from 'fast-check';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { arrancar } from '../../src/servidor';
import { cerrarPool, tenantListo, URL_PG, venta } from '../ayuda';
import { baseTemporal, puertoLibre } from './apoyo-api';

afterAll(cerrarPool);

const llaveFalsa = () => `fhn_${randomBytes(6).toString('hex')}_${randomBytes(32).toString('base64url')}`;
const CLAVE = Buffer.alloc(32, 9).toString('base64');

/**
 * Una ruta del cuerpo de emisión y un valor de tipo equivocado (o `undefined`: el campo falta). `establecimiento` y
 * `puntoEmision` son opcionales (una llave de caja trae los suyos), así que solo se prueban con tipos equivocados.
 */
const CORRUPCIONES: { ruta: string[]; valores: unknown[] }[] = [
  { ruta: ['documento'], valores: [undefined, 'texto', 7, []] },
  { ruta: ['establecimiento'], valores: [0, true, {}] },
  { ruta: ['puntoEmision'], valores: [1, null, []] },
  { ruta: ['documento', 'lineas'], valores: [undefined, 'una', 3, {}] },
  { ruta: ['documento', 'lineas', '0', 'descripcion'], valores: [undefined, 5, [], {}] },
  { ruta: ['documento', 'lineas', '0', 'cantidad'], valores: [undefined, {}, [], true] },
];

function corromper(cuerpo: Record<string, unknown>, ruta: string[], valor: unknown): Record<string, unknown> {
  const copia = structuredClone(cuerpo);
  let nodo = copia as Record<string, unknown>;
  for (const k of ruta.slice(0, -1)) nodo = nodo[k] as Record<string, unknown>;
  const ultima = ruta.at(-1)!;
  if (valor === undefined) delete nodo[ultima];
  else nodo[ultima] = valor;
  return copia;
}

describe.skipIf(!URL_PG)('74a8eea', () => {
  it('B78: una ráfaga de llaves con prefijos inventados desde una dirección termina en 429 y nunca en 500', async () => {
    const { app } = await tenantListo();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 60, max: 120 }), fc.integer({ min: 1, max: 250 }), async (n, octeto) => {
        const ip = `203.0.113.${octeto}`;
        const rs = await Promise.all(
          Array.from({ length: n }, () =>
            app.request('/v1/autorizaciones', { headers: { authorization: `Bearer ${llaveFalsa()}` } }, { incoming: { socket: { remoteAddress: ip } } }),
          ),
        );
        const estados = rs.map((r) => r.status);
        expect(estados.filter((e) => e !== 401 && e !== 429), `${n} intentos desde ${ip}`).toEqual([]);
        expect(estados.filter((e) => e === 429).length, `${n} intentos desde ${ip}: ninguno frenado`).toBeGreaterThan(0);
      }),
      { seed: 78_0001, numRuns: 5 },
    );
  }, 300_000);

  it('B89: un cuerpo con la forma equivocada da 400 en español, con el campo en error.campo', async () => {
    const { admin } = await tenantListo();
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...CORRUPCIONES).chain((c) => fc.record({ ruta: fc.constant(c.ruta), valor: fc.constantFrom(...c.valores) })),
        async ({ ruta, valor }) => {
          // B78 (arriba) agota las fichas de la dirección; un 429 no es lo que se prueba: se espera y se repite.
          let r = await admin('POST', '/v1/documentos', corromper(venta(), ruta, valor), { 'idempotency-key': randomUUID() });
          for (let intento = 0; r.status === 429 && intento < 10; intento++) {
            await r.body?.cancel();
            await new Promise((listo) => setTimeout(listo, 1000 * Number(r.headers.get('retry-after') ?? 1)));
            r = await admin('POST', '/v1/documentos', corromper(venta(), ruta, valor), { 'idempotency-key': randomUUID() });
          }
          const cuerpo = (await r.json()) as { error: { codigo: string; mensaje: string; campo?: unknown } };
          const caso = `${ruta.join('.')} = ${JSON.stringify(valor)}`;
          expect(r.status, caso).toBe(400);
          expect(cuerpo.error.mensaje, caso).not.toMatch(/\b(expected|received|invalid input|required|undefined)\b/i);
          expect(typeof cuerpo.error.campo, caso).toBe('string');
          expect(String(cuerpo.error.campo).split(/[.[]/)[0], caso).toBe(ruta[0]);
        },
      ),
      { seed: 89_0001, numRuns: 40 },
    );
  }, 300_000);

  it('B90: con las funciones de la API ausentes en la base (esquema anterior), el servidor no arranca o nunca responde 500', async () => {
    const base = await baseTemporal();
    const env = async () => ({
      DATABASE_URL: base.url, FHN_MODO: 'alojado', FHN_CLAVE_CIFRADO: CLAVE, PUERTO: String(await puertoLibre()), FHN_HOST: '127.0.0.1',
    });
    await (await arrancar(await env())).cerrar();
    const pool = new pg.Pool({ connectionString: base.url, max: 2 });
    try {
      // La base queda como la de una versión anterior: la migración está registrada, pero faltan sus funciones.
      const funciones = (await pool.query<{ f: string }>("SELECT oid::regprocedure::text AS f FROM pg_proc WHERE proname LIKE 'fhn\\_api\\_%'")).rows.map((r) => r.f);
      expect(funciones.length).toBeGreaterThan(0);
      for (const f of funciones) await pool.query(`DROP FUNCTION IF EXISTS ${f} CASCADE`);
      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 1, max: 6 }), async (intentos) => {
          const e = await env();
          const s = await arrancar(e).catch((err: Error) => err);
          if (s instanceof Error) {
            expect(s.message).toMatch(/migr/i);
            return;
          }
          try {
            for (let i = 0; i < intentos; i++) {
              const r = await fetch(`http://127.0.0.1:${e.PUERTO}/v1/autorizaciones`, { headers: { authorization: `Bearer ${llaveFalsa()}` } });
              expect(r.status, 'llave no validada contra una base sin migrar').not.toBe(500);
            }
          } finally {
            await s.cerrar();
          }
        }),
        { seed: 90_0001, numRuns: 3 },
      );
    } finally {
      await pool.end();
      await base.borrar();
    }
  }, 300_000);
});
