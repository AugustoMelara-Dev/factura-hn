/**
 * Defectos corregidos en 39072d8 (calidad medida).
 *
 * - B104: con la base reiniciándose, caída o sin conexiones libres, la API respondía 500 `ERROR_INTERNO` en vez de
 *   503 con `Retry-After`.
 * - B105: los avisos acumulados de un negocio salían de a 20 por pasada (cada 5 s).
 * - B106: un cuerpo sin `Content-Type: application/json` daba una respuesta en texto plano, fuera del contrato.
 * - B108: la especificación no declaraba lo que la API enviaba: `Idempotency-Replayed`, los tipos de archivo de la
 *   exportación y `FacturaHN-Modo` en los 429.
 */
import fc from 'fast-check';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { crearApp } from '../../src/app';
import { CofreSecretos, despacharWebhooks } from '../../src/webhooks';
import * as ayuda from '../ayuda';
import { cerrarPool, poolPrueba, ROL, tenantListo, URL_PG, venta } from '../ayuda';
import { puertoLibre } from './apoyo-api';

/** Estas pruebas no miden el limitador: sin él, una corrida rápida no termina en 429. */
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };

afterAll(cerrarPool);

const cofre = (ayuda as { cofrePrueba?: CofreSecretos }).cofrePrueba ?? new CofreSecretos(null);

/** Un pool cuyas conexiones fallan como una base no disponible, con el código dado. */
class PoolCaido extends pg.Pool {
  constructor(private readonly codigo: string) {
    super({ max: 4 });
  }
  private error() {
    const mensajes: Record<string, string> = {
      '57P01': 'terminating connection due to administrator command',
      '57P03': 'the database system is starting up',
      '53300': 'sorry, too many clients already',
      '08006': 'Connection terminated unexpectedly',
    };
    return Object.assign(new Error(mensajes[this.codigo] ?? `connect ${this.codigo} 127.0.0.1:1`), { code: this.codigo });
  }
  override connect(): never {
    return Promise.reject(this.error()) as never;
  }
  override query(): never {
    return Promise.reject(this.error()) as never;
  }
}

type Spec = { paths: Record<string, Record<string, { responses: Record<string, { headers?: Record<string, unknown>; content?: Record<string, unknown> }> }>> };

describe('39072d8: sin base', () => {
  it('B104: con la base no disponible, cada operación responde 503 con Retry-After, nunca 500', async () => {
    const puertoCerrado = await puertoLibre();
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('ECONNREFUSED', '57P01', '57P03', '53300', '08006'),
        fc.constantFrom(
          ['GET', '/salud'],
          ['GET', '/v1/autorizaciones'],
          ['GET', '/v1/emisores'],
          ['POST', '/v1/documentos'],
        ),
        async (codigo, [metodo, ruta]) => {
          const pool = codigo === 'ECONNREFUSED'
            ? new pg.Pool({ connectionString: `postgres://postgres@127.0.0.1:${puertoCerrado}/nada`, max: 4 })
            : new PoolCaido(codigo);
          pool.on('error', () => undefined);
          try {
            const app = crearApp({ pool, modo: 'local', rol: ROL, registrar: () => undefined });
            const llave = `fhn_${'a1b2c3d4e5f6'}_${'A'.repeat(43)}`;
            const r = await app.request(ruta!, {
              method: metodo,
              headers: { authorization: `Bearer ${llave}`, ...(metodo === 'POST' ? { 'content-type': 'application/json', 'idempotency-key': randomUUID() } : {}) },
              body: metodo === 'POST' ? JSON.stringify(venta()) : undefined,
            });
            const caso = `${metodo} ${ruta} con ${codigo}`;
            expect(r.status, caso).toBe(503);
            expect(Number(r.headers.get('retry-after')), caso).toBeGreaterThan(0);
          } finally {
            await pool.end().catch(() => undefined);
          }
        },
      ),
      { seed: 104_0001, numRuns: 25 },
    );
  }, 300_000);
});

describe.skipIf(!URL_PG)('39072d8', () => {
  it('B105: una sola pasada del despacho vacía todos los avisos acumulados de un negocio, no solo un lote de 20', async () => {
    const pool = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 21, max: 70 }), async (acumulados) => {
        const { admin, tenant } = await tenantListo();
        expect((await admin('POST', '/v1/webhooks', { url: `http://127.0.0.1:9/hook-${tenant}`, eventos: ['documento.emitido'] })).status).toBe(201);
        // Las entregas se clonan desde la primera: emitir 70 documentos sería lento y no cambia lo que se prueba.
        expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
        await pool.query(
          `INSERT INTO api_entregas (tenant, webhook_id, evento, clave, cuerpo)
           SELECT tenant, webhook_id, evento, clave || '-' || g, cuerpo FROM api_entregas, generate_series(2, $2) g WHERE tenant = $1`,
          [tenant, acumulados],
        );
        await despacharWebhooks({
          pool, rol: ROL, cofre, permitirRedInterna: true, soloTenants: [tenant],
          fetch: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
        });
        const quedan = (await pool.query("SELECT count(*)::int AS n FROM api_entregas WHERE tenant = $1 AND estado = 'PENDIENTE'", [tenant])).rows[0].n;
        expect(quedan, `${acumulados} acumulados`).toBe(0);
      }),
      { seed: 105_0001, numRuns: 5 },
    );
  }, 300_000);

  it('B106: un cuerpo sin Content-Type JSON da 415 con la forma de error JSON', async () => {
    const { app, llaveAdmin } = await tenantListo(SIN_LIMITES);
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('/v1/emisores', '/v1/documentos', '/v1/llaves', '/v1/webhooks', '/v1/autorizaciones'),
        fc.constantFrom('text/plain', 'application/x-www-form-urlencoded', 'text/html', 'application/xml', 'multipart/form-data; boundary=x'),
        fc.constantFrom('{}', '{"nombre":"x"}', 'a=b', '<x/>'),
        async (ruta, tipo, cuerpo) => {
          const r = await app.request(ruta, {
            method: 'POST',
            headers: { authorization: `Bearer ${llaveAdmin}`, 'content-type': tipo, 'idempotency-key': randomUUID() },
            body: cuerpo,
          });
          const caso = `${ruta} con ${tipo}`;
          expect(r.status, caso).toBe(415);
          expect(r.headers.get('content-type') ?? '', caso).toMatch(/^application\/json/);
          expect(typeof ((await r.json()) as { error?: { codigo?: unknown } }).error?.codigo, caso).toBe('string');
        },
      ),
      { seed: 106_0001, numRuns: 30 },
    );
  }, 300_000);

  it('B108: los estados, tipos de contenido y cabeceras propias que la API envía están declarados en su especificación', async () => {
    const { app, admin } = await tenantListo({}, { limiteMensual: 2 });
    const spec = (await (await app.request('/openapi.json')).json()) as Spec;
    const clave = randomUUID();
    const r0 = await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': clave });
    expect(r0.status).toBe(201);
    const fecha = ((await r0.json()) as { documento: { fechaEmision: string } }).documento.fechaEmision;
    const solicitudes: Record<string, () => Promise<Response>> = {
      'repetir la emisión': () => admin('POST', '/v1/documentos', venta(), { 'idempotency-key': clave }),
      'exportar jsonl': () => admin('GET', `/v1/exportacion?desde=${fecha}&hasta=${fecha}&formato=jsonl`),
      'exportar csv': () => admin('GET', `/v1/exportacion?desde=${fecha}&hasta=${fecha}&formato=csv`),
      'exportar txt': () => admin('GET', `/v1/exportacion?desde=${fecha}&hasta=${fecha}&formato=txt`),
      'pasar el límite mensual': async () => {
        await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() });
        return admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() });
      },
    };
    const operacion: Record<string, [string, string]> = {
      'repetir la emisión': ['/v1/documentos', 'post'],
      'exportar jsonl': ['/v1/exportacion', 'get'],
      'exportar csv': ['/v1/exportacion', 'get'],
      'exportar txt': ['/v1/exportacion', 'get'],
      'pasar el límite mensual': ['/v1/documentos', 'post'],
    };
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...Object.keys(solicitudes)), async (nombre) => {
        const r = await solicitudes[nombre]!();
        await r.arrayBuffer();
        const [ruta, metodo] = operacion[nombre]!;
        const declarada = spec.paths[ruta]?.[metodo]?.responses[String(r.status)];
        expect(declarada, `${nombre}: estado ${r.status}`).toBeDefined();
        const tipo = (r.headers.get('content-type') ?? '').split(';')[0]!.trim();
        expect(Object.keys(declarada!.content ?? {}), `${nombre}: tipo ${tipo}`).toContain(tipo);
        const cabeceras = new Set(Object.keys(declarada!.headers ?? {}).map((h) => h.toLowerCase()));
        for (const h of ['idempotency-replayed', 'facturahn-modo']) {
          if (r.headers.has(h)) expect([...cabeceras], `${nombre}: cabecera ${h}`).toContain(h);
        }
      }),
      { seed: 108_0001, numRuns: 25 },
    );
  }, 300_000);
});
