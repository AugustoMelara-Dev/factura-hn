/**
 * Defectos corregidos en cc2bbd0 (API para integradores).
 *
 * - B96: un cuerpo que no es JSON devolvía 400 en texto plano, fuera del esquema de error del OpenAPI.
 * - B97: todas las rutas compartían las mismas respuestas de error: los GET declaraban 422 y faltaban 413 y 500.
 * - B98: los reintentos de un webhook solo cubrían unas 14,5 h: un receptor caído un fin de semana perdía avisos.
 */
import fc from 'fast-check';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { crearApp } from '../../src/app';
import { CofreSecretos, despacharWebhooks } from '../../src/webhooks';
import * as ayuda from '../ayuda';
import { cerrarPool, poolPrueba, ROL, tenantListo, URL_PG, venta } from '../ayuda';

/** Estas pruebas no miden el limitador: sin él, una corrida rápida no termina en 429. */
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };

afterAll(cerrarPool);

const cofre = (ayuda as { cofrePrueba?: CofreSecretos }).cofrePrueba ?? new CofreSecretos(null);
const HORA = 3_600_000;
const METODOS = ['get', 'put', 'post', 'delete', 'patch'] as const;
type Operacion = { ruta: string; metodo: (typeof METODOS)[number]; respuestas: string[]; conLlave: boolean };

/** Las operaciones del OpenAPI que sirve la app (no hace falta base). */
async function operaciones(): Promise<Operacion[]> {
  const app = crearApp({ pool: {} as pg.Pool, modo: 'alojado', cofre: new CofreSecretos(Buffer.alloc(32, 9).toString('base64')) });
  const doc = (await (await app.request('/openapi.json')).json()) as {
    paths: Record<string, Partial<Record<string, { responses: Record<string, unknown>; security?: unknown[] }>>>;
  };
  return Object.entries(doc.paths).flatMap(([ruta, item]) =>
    METODOS.flatMap((metodo) => {
      const op = item[metodo];
      return op ? [{ ruta, metodo, respuestas: Object.keys(op.responses), conLlave: (op.security ?? []).length > 0 }] : [];
    }),
  );
}

/** Texto que `JSON.parse` rechaza. */
const noJson = fc.string({ minLength: 1, maxLength: 40 }).filter((s) => {
  try {
    JSON.parse(s);
    return false;
  } catch {
    return true;
  }
});

describe('cc2bbd0: contrato sin base', () => {
  it('B97: ningún GET declara 422 (salvo los reportes con tope), toda operación de /v1 declara 429 y 500 (y 401 si pide llave), y la que no es GET, 413', async () => {
    const ops = await operaciones();
    expect(ops.length).toBeGreaterThan(10);
    await fc.assert(
      fc.asyncProperty(fc.nat(), async (i) => {
        const op = ops[i % ops.length]!;
        const nombre = `${op.metodo.toUpperCase()} ${op.ruta}`;
        if (op.metodo === 'get' && !/\/(libro-ventas|exportacion)$/.test(op.ruta)) expect(op.respuestas, nombre).not.toContain('422');
        if (op.ruta.startsWith('/v1/')) {
          // 401 solo aplica a las operaciones que piden llave (p. ej. el alta pública de un entorno demo no la pide).
          for (const e of op.conLlave ? ['401', '429', '500'] : ['429', '500']) expect(op.respuestas, nombre).toContain(e);
          if (op.metodo !== 'get') expect(op.respuestas, nombre).toContain('413');
        }
      }),
      { seed: 97_0001, numRuns: 200 },
    );
  });
});

describe.skipIf(!URL_PG)('cc2bbd0', () => {
  it('B96: un cuerpo que no es JSON da 400 con la forma de error JSON en cualquier operación que recibe JSON', async () => {
    const { app, llaveAdmin } = await tenantListo(SIN_LIMITES);
    const rutas = ['/v1/documentos', '/v1/llaves', '/v1/webhooks', '/v1/autorizaciones'];
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...rutas), noJson, async (ruta, texto) => {
        const real = await app.request(ruta, {
          method: 'POST',
          headers: { authorization: `Bearer ${llaveAdmin}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
          body: texto,
        });
        const caso = `${ruta} con ${JSON.stringify(texto)}`;
        expect(real.status, caso).toBe(400);
        expect(real.headers.get('content-type') ?? '', caso).toMatch(/^application\/json/);
        const cuerpo = (await real.json()) as { error?: { codigo?: unknown; mensaje?: unknown } };
        expect(typeof cuerpo.error?.codigo, caso).toBe('string');
        expect(typeof cuerpo.error?.mensaje, caso).toBe('string');
      }),
      { seed: 96_0001, numRuns: 40 },
    );
  }, 300_000);

  it('B98: un receptor caído entre 15 y 56 horas (un fin de semana) recibe el aviso cuando vuelve', async () => {
    const pool = await poolPrueba();
    const destino = `http://127.0.0.1:9/hook-${randomUUID()}`;
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 15, max: 56 }), async (horasCaido) => {
        const { admin, tenant } = await tenantListo();
        expect((await admin('POST', '/v1/webhooks', { url: destino, eventos: ['documento.emitido'] })).status).toBe(201);
        expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
        const inicio = Date.now();
        let reloj = inicio;
        const fetchFalso = (async (url: string) =>
          new Response(null, { status: url === destino && reloj - inicio < horasCaido * HORA ? 503 : 200 })) as unknown as typeof fetch;
        let estado = 'PENDIENTE';
        for (let pasada = 0; pasada < 60 && estado === 'PENDIENTE'; pasada++) {
          await despacharWebhooks({ pool, rol: ROL, cofre, permitirRedInterna: true, fetch: fetchFalso, ahora: () => new Date(reloj), soloTenants: [tenant] });
          const f = (await pool.query<{ estado: string; proximo: Date }>('SELECT estado, proximo FROM api_entregas WHERE tenant = $1', [tenant])).rows[0]!;
          estado = f.estado;
          reloj = f.proximo.getTime();
          await pool.query("UPDATE api_entregas SET proximo = now() - interval '1 second' WHERE tenant = $1", [tenant]);
        }
        expect(estado, `receptor caído ${horasCaido} h`).toBe('ENTREGADA');
      }),
      { seed: 98_0001, numRuns: 5 },
    );
  }, 600_000);
});

