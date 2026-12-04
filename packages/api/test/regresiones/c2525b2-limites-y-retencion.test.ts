/**
 * Defectos corregidos en c2525b2 (seguridad, reportes acotados y API con rol propio).
 *
 * - B61: los reportes de período no tenían tope de documentos ni cupos de reportes simultáneos por tenant: un
 *   período enorme o muchos reportes a la vez podían agotar el pool.
 * - B63: el pool se creaba sin `connectionTimeoutMillis`: con el pool agotado, una solicitud esperaba para siempre.
 * - B65: con un dueño de las tablas que no es superusuario (un Postgres administrado), ninguna llave autenticaba (401).
 * - B66: `api_idempotencia` y `api_entregas` crecían sin retención.
 * - B70: sin límite de webhooks activos por tenant: cada emisión encolaba una entrega por webhook, sin tope.
 * - B71: un resultado HTTP tardío (con el arrendamiento ya vencido) devolvía a PENDIENTE una entrega que otra pasada
 *   ya había entregado, o pisaba una que otra pasada había reclamado de nuevo.
 */
import fc from 'fast-check';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { crearApp } from '../../src/app';
import { migrarApi } from '../../src/esquema';
import { crearTenant } from '../../src/operador';
import { crearPool } from '../../src/pool';
import { arrancar } from '../../src/servidor';
import { CofreSecretos, despacharWebhooks } from '../../src/webhooks';
import * as ayuda from '../ayuda';
import { caiAleatorio, cerrarPool, cliente, crearCaja, EMISOR, poolPrueba, ROL, tenantListo, URL_PG, venta } from '../ayuda';
import { baseTemporal, fechaDentroDe, puertoLibre } from './apoyo-api';

afterAll(cerrarPool);
afterEach(() => {
  vi.useRealTimers();
});

const cofre = (ayuda as { cofrePrueba?: CofreSecretos }).cofrePrueba ?? new CofreSecretos(null);
const CLAVE = Buffer.alloc(32, 9).toString('base64');
const hex = () => randomBytes(4).toString('hex');

/** Prepara un tenant (emisor y autorización de facturas) sobre una app ya armada. */
async function prepararTenant(pool: pg.Pool, app: ReturnType<typeof crearApp>) {
  const tenant = `t-${hex()}`;
  const { llaveAdmin } = await crearTenant(pool, { tenant, nombre: tenant, limiteMensual: null });
  const admin = cliente(app, llaveAdmin);
  const r = await admin('POST', '/v1/emisores', EMISOR);
  expect(r.status, await r.clone().text()).toBe(201);
  const a = await admin('POST', '/v1/autorizaciones', {
    cai: caiAleatorio(), tipoDocumento: '01', establecimiento: '000', puntoEmision: '001', rangoInicial: 1, rangoFinal: 1000,
    fechaLimiteEmision: fechaDentroDe(300),
  });
  expect(a.status, await a.clone().text()).toBe(201);
  return { tenant, admin, llaveAdmin };
}

describe.skipIf(!URL_PG)('c2525b2', () => {
  it('B61: un período con más documentos que el tope da 422 y los reportes simultáneos de un tenant tienen cupo', async () => {
    // Tope de documentos por reporte.
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 0, max: 5 }), async (tope, docs) => {
        const { admin } = await tenantListo({ maxDocumentosReporte: tope });
        let fecha = fechaDentroDe(0);
        for (let i = 0; i < docs; i++) {
          const r = await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() });
          expect(r.status).toBe(201);
          fecha = ((await r.json()) as { documento: { fechaEmision: string } }).documento.fechaEmision;
        }
        const r = await admin('GET', `/v1/libro-ventas?desde=${fecha}&hasta=${fecha}`);
        const cuerpo = (await r.json()) as { error?: { codigo: string } };
        if (docs > tope) expect([r.status, cuerpo.error?.codigo], `${docs} documentos, tope ${tope}`).toEqual([422, 'PERIODO_DEMASIADO_GRANDE']);
        else expect(r.status, `${docs} documentos, tope ${tope}`).toBe(200);
      }),
      { seed: 61_0001, numRuns: 12 },
    );
    // Cupo de reportes en curso por tenant: cada llave pide uno y no lee la respuesta mientras llegan los demás.
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 3 }), async (cupo, extra) => {
        const { admin, app, llaveAdmin } = await tenantListo({ reportesSimultaneos: cupo, reportesPorLlave: 10 });
        const r0 = await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() });
        const fecha = ((await r0.json()) as { documento: { fechaEmision: string } }).documento.fechaEmision;
        const llaves = [llaveAdmin];
        while (llaves.length < cupo + extra) llaves.push(await crearCaja(admin, null, 'admin'));
        const rs = await Promise.all(llaves.map((l) => cliente(app, l)('GET', `/v1/libro-ventas?desde=${fecha}&hasta=${fecha}&formato=csv`)));
        const estados = rs.map((r) => r.status).sort();
        for (const r of rs) await r.body?.cancel().catch(() => undefined);
        expect(estados, `cupo ${cupo}, ${cupo + extra} reportes a la vez`).toEqual([...Array(cupo).fill(200), ...Array(extra).fill(429)]);
      }),
      { seed: 61_0002, numRuns: 6 },
    );
  }, 300_000);

  it('B63: con el pool agotado, una consulta en espera falla con un plazo en vez de esperar para siempre', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 4 }), async (max, enEspera) => {
        const pool = crearPool(URL_PG!, max, () => undefined);
        const tomados = await Promise.all(Array.from({ length: max }, () => pool.connect()));
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const resultados = Array.from({ length: enEspera }, () =>
            pool.query('SELECT 1').then(() => 'respondió', () => 'falló con plazo'),
          );
          // Una hora de reloj simulado con todas las conexiones tomadas.
          await vi.advanceTimersByTimeAsync(3_600_000);
          const pendiente = Symbol('pendiente');
          const estados = await Promise.all(resultados.map((p) => Promise.race([p, Promise.resolve(pendiente)])));
          expect(estados.map((e) => (e === pendiente ? 'sigue esperando' : e)), `pool de ${max}`).toEqual(Array(enEspera).fill('falló con plazo'));
        } finally {
          vi.useRealTimers();
          for (const c of tomados) c.release();
          await pool.end();
        }
      }),
      { seed: 63_0001, numRuns: 8 },
    );
  }, 300_000);

  it('B65: con un dueño de las tablas sin superusuario, cada llave válida autentica y una falsa no', async () => {
    const admin = await poolPrueba();
    const dueno = `fhn_dueno_${hex()}`;
    const rolApp = `fhn_app_${hex()}`;
    const nombreBase = `fhn_rt_${hex()}`;
    await admin.query(`CREATE ROLE ${dueno} LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`CREATE DATABASE ${nombreBase} OWNER ${dueno}`);
    const u = new URL(URL_PG!);
    u.pathname = `/${nombreBase}`;
    u.username = dueno;
    const pool = new pg.Pool({ connectionString: u.toString(), max: 6 });
    try {
      await migrarApi(pool, rolApp);
      const app = crearApp({ pool, modo: 'alojado', rol: rolApp, cofre: new CofreSecretos(CLAVE), registrar: () => undefined });
      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.constantFrom('/v1/autorizaciones', '/v1/emisores', '/v1/webhooks'), async (n, ruta) => {
          for (let i = 0; i < n; i++) {
            const tenant = `t-${hex()}`;
            const { llaveAdmin } = await crearTenant(pool, { tenant, nombre: tenant, limiteMensual: null });
            expect((await cliente(app, llaveAdmin)('GET', ruta)).status, `llave válida en ${ruta}`).toBe(200);
            const falsa = `${llaveAdmin.slice(0, -6)}AAAAAA`;
            expect((await cliente(app, falsa)('GET', ruta)).status).toBe(401);
          }
        }),
        { seed: 65_0001, numRuns: 5 },
      );
    } finally {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${nombreBase} WITH (FORCE)`);
      await admin.query(`DROP ROLE IF EXISTS ${rolApp}`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${dueno}`).catch(() => undefined);
    }
  }, 300_000);

  it('B66: al arrancar, las entregas terminadas y las respuestas idempotentes de más de 30 días se depuran; lo reciente y lo pendiente se queda', async () => {
    const base = await baseTemporal();
    const env = async () => ({
      DATABASE_URL: base.url, FHN_MODO: 'alojado', FHN_CLAVE_CIFRADO: CLAVE, PUERTO: String(await puertoLibre()), FHN_HOST: '127.0.0.1',
    });
    await (await arrancar(await env())).cerrar();
    const pool = new pg.Pool({ connectionString: base.url, max: 4 });
    try {
      const app = crearApp({ pool, modo: 'local', rol: ROL, cofre: new CofreSecretos(CLAVE), registrar: () => undefined });
      const arbEntrega = fc.record({
        estado: fc.constantFrom('ENTREGADA', 'FALLIDA', 'PENDIENTE'),
        dias: fc.oneof(fc.integer({ min: 0, max: 25 }), fc.integer({ min: 35, max: 400 })),
        diasClave: fc.oneof(fc.integer({ min: 0, max: 25 }), fc.integer({ min: 35, max: 400 })),
      });
      await fc.assert(
        fc.asyncProperty(fc.array(arbEntrega, { minLength: 1, maxLength: 5 }), async (casos) => {
          const { tenant, admin } = await prepararTenant(pool, app);
          expect((await admin('POST', '/v1/webhooks', { url: `http://127.0.0.1:9/hook-${tenant}`, eventos: ['documento.emitido'] })).status).toBe(201);
          const claves: string[] = [];
          for (const _ of casos) {
            const clave = randomUUID();
            expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': clave })).status).toBe(201);
            claves.push(clave);
          }
          const ids = (await pool.query<{ id: string }>('SELECT id FROM api_entregas WHERE tenant = $1 ORDER BY id', [tenant])).rows.map((f) => f.id);
          expect(ids).toHaveLength(casos.length);
          for (const [i, c] of casos.entries()) {
            await pool.query(
              `UPDATE api_entregas SET estado = $2, creada = now() - make_interval(days => $3), proximo = now() + interval '1 day' WHERE id = $1`,
              [ids[i], c.estado, c.dias],
            );
            await pool.query('UPDATE api_idempotencia SET creada = now() - make_interval(days => $3) WHERE tenant = $1 AND clave = $2', [tenant, claves[i], c.diasClave]);
          }
          await (await arrancar(await env())).cerrar();
          const quedan = new Set((await pool.query<{ id: string }>('SELECT id FROM api_entregas WHERE tenant = $1', [tenant])).rows.map((f) => String(f.id)));
          const respuestas = new Map(
            (await pool.query<{ clave: string; respuesta: Record<string, unknown> }>('SELECT clave, respuesta FROM api_idempotencia WHERE tenant = $1', [tenant])).rows.map((f) => [f.clave, f.respuesta]),
          );
          for (const [i, c] of casos.entries()) {
            const vieja = c.dias >= 35 && c.estado !== 'PENDIENTE';
            expect(quedan.has(String(ids[i])), `entrega ${c.estado} de hace ${c.dias} días`).toBe(!vieja);
            expect('documento' in (respuestas.get(claves[i]!) ?? {}), `clave de hace ${c.diasClave} días`).toBe(c.diasClave < 35);
          }
        }),
        { seed: 66_0001, numRuns: 4 },
      );
    } finally {
      await pool.end();
      await base.borrar();
    }
  }, 600_000);

  it('B70: con altas simultáneas, un tenant no pasa de 20 webhooks activos ni una emisión encola más de 20 entregas', async () => {
    const pool = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 21, max: 30 }), async (altas) => {
        const { admin, tenant } = await tenantListo();
        const rs = await Promise.all(
          Array.from({ length: altas }, (_, i) => admin('POST', '/v1/webhooks', { url: `http://127.0.0.1:9/hook-${tenant}-${i}`, eventos: ['documento.emitido'] })),
        );
        const estados = rs.map((r) => r.status);
        expect(estados.filter((e) => e === 201), `${altas} altas simultáneas`).toHaveLength(20);
        expect(estados.filter((e) => e !== 201).every((e) => e === 409)).toBe(true);
        expect((await pool.query('SELECT count(*)::int AS n FROM api_webhooks WHERE tenant = $1 AND activo', [tenant])).rows[0].n).toBe(20);
        expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
        expect((await pool.query('SELECT count(*)::int AS n FROM api_entregas WHERE tenant = $1', [tenant])).rows[0].n).toBeLessThanOrEqual(20);
      }),
      { seed: 70_0001, numRuns: 5 },
    );
  }, 300_000);

  it('B71: el resultado tardío de una pasada cuyo arrendamiento venció no pisa lo que hizo otra pasada', async () => {
    const pool = await poolPrueba();
    // El arrendamiento vive en `arrendada_hasta` (versiones nuevas) o en `proximo` (anteriores): se vence el que haya.
    const conArriendo = (await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'api_entregas' AND column_name = 'arrendada_hasta'")).rowCount! > 0;
    const vencerArriendo = (tenant: string) =>
      pool.query(`UPDATE api_entregas SET ${conArriendo ? 'arrendada_hasta' : 'proximo'} = now() - interval '1 second' WHERE tenant = $1`, [tenant]);
    const estado = async (tenant: string) =>
      (await pool.query<{ estado: string; intentos: number }>('SELECT estado, intentos FROM api_entregas WHERE tenant = $1', [tenant])).rows;
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('entregada', 'reclamada'),
        fc.constantFrom(200, 500, 503),
        fc.constantFrom(200, 500),
        async (otra, codigoTardio, codigoOtra) => {
          const { admin, tenant } = await tenantListo();
          const destino = `http://127.0.0.1:9/hook-${tenant}`;
          expect((await admin('POST', '/v1/webhooks', { url: destino, eventos: ['documento.emitido'] })).status).toBe(201);
          expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
          const correr = (f: (url: string) => Promise<Response>) =>
            despacharWebhooks({ pool, rol: ROL, cofre, permitirRedInterna: true, soloTenants: [tenant], fetch: f as unknown as typeof fetch });
          let segunda: Promise<number> | undefined;
          let soltarSegunda!: () => void;
          const segundaPuedeTerminar = new Promise<void>((r) => (soltarSegunda = r));
          await correr(async (url) => {
            if (url !== destino) return new Response(null, { status: 200 });
            // Mientras este envío tarda, el arrendamiento vence y otra pasada reclama la entrega.
            await vencerArriendo(tenant);
            let recibida!: () => void;
            const otraEnvia = new Promise<void>((r) => (recibida = r));
            segunda = correr(async (u) => {
              if (u !== destino) return new Response(null, { status: 200 });
              recibida();
              if (otra === 'reclamada') await segundaPuedeTerminar;
              return new Response(null, { status: codigoOtra });
            });
            await otraEnvia;
            if (otra === 'entregada') await segunda;
            return new Response(null, { status: codigoTardio });
          });
          // El resultado tardío se descarta: la fila es la que dejó (o dejará) la otra pasada.
          if (otra === 'reclamada') {
            expect(await estado(tenant), `tardío ${codigoTardio} con la otra pasada en curso`).toEqual([{ estado: 'PENDIENTE', intentos: 0 }]);
            soltarSegunda();
            await segunda;
          }
          expect(await estado(tenant), `otra pasada ${otra} (${codigoOtra}), tardío ${codigoTardio}`).toEqual([
            { estado: codigoOtra === 200 ? 'ENTREGADA' : 'PENDIENTE', intentos: 1 },
          ]);
        },
      ),
      { seed: 71_0001, numRuns: 12 },
    );
  }, 300_000);
});
