/**
 * Defectos corregidos en a13ad11.
 *
 * - B189: los reintentos simultáneos con la misma clave de idempotencia solo se comprobaban antes de la
 *   transacción: con el rango casi agotado, los perdedores fallaban en vez de recibir el documento ganador.
 * - B195: una escritura de un entorno demo admitida mientras la purga lo borraba no revalidaba su vigencia y dejaba
 *   filas huérfanas.
 * - B197: el cupo global de altas demo por minuto se comprobaba antes de la transacción y se gastaba después: altas
 *   simultáneas lo superaban.
 * - B192: llaves, webhooks y autorizaciones se listaban sin paginar, con `hayMas: false` fijo.
 * - B203: al arrancar en modo demo se migraba con el dueño antes de revisar si la base tenía datos reales.
 * - B204: la última parte de un reporte salía antes de confirmar la auditoría: el cliente recibía el archivo
 *   completo aunque la bitácora fallara.
 * - B205: una cancelación del lector sin escritura en curso no se detectaba y el reporte se auditaba como completo.
 * - B206: reenviar una entrega PENDIENTE que el despacho tenía arrendada adelantaba `proximo` (y no soltaba el
 *   arriendo al reprogramar una entrega vencida), lo que abría la puerta a un doble envío.
 */
import { TABLAS_FISCALES } from '@factura-hn/postgres';
import fc from 'fast-check';
import { autorizacionDemo } from 'factura-hn/demo';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { crearApp } from '../../src/app';
import { configDemo, leerConfigDemo } from '../../src/demo';
import { TAMANO_PARTE, transmitir } from '../../src/reportes';
import { migrarApi, TABLAS_API_FORZADAS, TABLAS_API_SIN_FORZAR } from '../../src/esquema';
import { crearTenant } from '../../src/operador';
import { arrancar } from '../../src/servidor';
import { CofreSecretos, despacharWebhooks } from '../../src/webhooks';
import * as ayuda from '../ayuda';
import { cerrarPool, crearCaja, nombreTenant, poolPrueba, ROL, tenantListo, URL_PG, venta } from '../ayuda';
import { baseTemporal, puertoLibre } from './apoyo-api';

// Los entornos demo que crea este archivo cuentan para el cupo global de los archivos que corren después (comparten
// la base): al terminar se borran los que no estaban al empezar.
let entornosPrevios: string[] = [];
beforeAll(async () => {
  if (URL_PG) entornosPrevios = (await (await poolPrueba()).query<{ tenant: string }>('SELECT tenant FROM api_demo_entornos')).rows.map((r) => r.tenant);
});
afterAll(async () => {
  if (URL_PG) await (await poolPrueba()).query('DELETE FROM api_demo_entornos WHERE NOT (tenant = ANY($1))', [entornosPrevios]);
  await cerrarPool();
});

const cofre = (ayuda as { cofrePrueba?: CofreSecretos }).cofrePrueba ?? new CofreSecretos(null);
const SIN_LIMITE = { limiteSolicitudes: { porSegundo: 1000, rafaga: 1000 } };
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Lee todo el cuerpo en segundo plano; `recibidos()` dice cuántos bytes llegaron hasta ahora. */
function lector(cuerpo: ReadableStream<Uint8Array>) {
  const r = cuerpo.getReader();
  let n = 0;
  const fin = (async () => {
    try {
      for (;;) {
        const { done, value } = await r.read();
        if (done) return 'completo' as const;
        n += value.length;
      }
    } catch {
      return 'cortado' as const;
    }
  })();
  return { recibidos: () => n, fin, cancelar: () => r.cancel() };
}

describe('a13ad11: transmisión de reportes', () => {
  it('B204: el cliente no recibe el reporte completo antes de que termine la auditoría', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        fc.constantFrom(0, 1, 777),
        fc.integer({ min: 1, max: 8 }),
        async (partes, sobra, trozos) => {
          const total = partes * TAMANO_PARTE + sobra;
          const texto = 'x'.repeat(total);
          let leido: { recibidos: () => number } | undefined;
          let recibidosAlAuditar = -1;
          let completoAlAuditar: boolean | undefined;
          const { cuerpo } = await transmitir<undefined, string>({
            ejecutar: (fn) => fn(undefined),
            preparar: async () => 'reporte',
            producir: async (_tx, _p, escribir) => {
              const paso = Math.ceil(total / trozos);
              for (let i = 0; i < total; i += paso) if (!(await escribir(texto.slice(i, i + paso)))) return;
            },
            alTerminar: async (_p, completo) => {
              completoAlAuditar = completo;
              // Se le da tiempo al lector para leer todo lo que ya salió.
              await espera(100);
              recibidosAlAuditar = leido?.recibidos() ?? -1;
            },
            liberar: () => undefined,
            registrar: () => undefined,
          });
          const l = lector(cuerpo);
          leido = l;
          expect(await l.fin).toBe('completo');
          expect(l.recibidos()).toBe(total);
          expect(completoAlAuditar).toBe(true);
          expect(recibidosAlAuditar, `${total} bytes en ${trozos} escrituras`).toBeLessThan(total);
        },
      ),
      { seed: 204_0001, numRuns: 20 },
    );
  }, 300_000);

  it('B205: si el lector cancela entre escrituras, la auditoría recibe completo = false', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 1000 }), { minLength: 1, maxLength: 5 }),
        fc.array(fc.integer({ min: 1, max: 1000 }), { maxLength: 5 }),
        async (antes, despues) => {
          let cancelar!: () => Promise<void>;
          let seguir!: () => void;
          const puedeSeguir = new Promise<void>((r) => (seguir = r));
          let completoAlAuditar: boolean | undefined;
          let auditado!: () => void;
          const fueAuditado = new Promise<void>((r) => (auditado = r));
          const { cuerpo } = await transmitir<undefined, string>({
            ejecutar: (fn) => fn(undefined),
            preparar: async () => 'reporte',
            producir: async (_tx, _p, escribir) => {
              for (const n of antes) if (!(await escribir('a'.repeat(n)))) return;
              await puedeSeguir;
              for (const n of despues) if (!(await escribir('b'.repeat(n)))) return;
            },
            alTerminar: async (_p, completo) => {
              completoAlAuditar = completo;
              auditado();
            },
            liberar: () => undefined,
            registrar: () => undefined,
          });
          const l = lector(cuerpo);
          cancelar = l.cancelar;
          // Ninguna escritura está en curso (todo cabe en una parte): el lector cancela y la producción sigue.
          await cancelar();
          await espera(20);
          seguir();
          await fueAuditado;
          expect(completoAlAuditar, `${antes.length} escrituras antes y ${despues.length} después de cancelar`).toBe(false);
        },
      ),
      { seed: 205_0001, numRuns: 20 },
    );
  }, 300_000);
});

describe.skipIf(!URL_PG)('a13ad11', () => {
  it('B189: reintentos simultáneos con la misma clave y el rango casi agotado devuelven todos el mismo documento', async () => {
    const pool = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 2 }), fc.integer({ min: 2, max: 6 }), async (rangoFinal, simultaneos) => {
        const { admin, tenant } = await tenantListo(SIN_LIMITE, { rangoFinal });
        // Lo que sobra del rango se gasta antes, salvo el último número.
        for (let i = 1; i < rangoFinal; i++) expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
        const clave = randomUUID();
        const rs = await Promise.all(Array.from({ length: simultaneos }, () => admin('POST', '/v1/documentos', venta(), { 'idempotency-key': clave })));
        const cuerpos = await Promise.all(rs.map(async (r) => ({ estado: r.status, cuerpo: (await r.json()) as { documento?: { numero: string } } })));
        const caso = `${simultaneos} reintentos con rango final ${rangoFinal}`;
        expect(cuerpos.filter((c) => c.estado < 200 || c.estado > 299).map((c) => [c.estado, JSON.stringify(c.cuerpo).slice(0, 120)]), caso).toEqual([]);
        expect(new Set(cuerpos.map((c) => c.cuerpo.documento?.numero)).size, caso).toBe(1);
        expect((await pool.query('SELECT count(*)::int AS n FROM fhn_documentos WHERE tenant = $1', [tenant])).rows[0].n, caso).toBe(rangoFinal);
      }),
      { seed: 189_0001, numRuns: 8 },
    );
  }, 300_000);

  it('B192: llaves, webhooks y autorizaciones se paginan con limite y cursor, sin repetir ni perder elementos', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('llaves', 'webhooks', 'autorizaciones'),
        fc.integer({ min: 2, max: 6 }),
        fc.integer({ min: 1, max: 3 }),
        async (lista, elementos, limite) => {
          const cajas = Array.from({ length: lista === 'autorizaciones' ? Math.ceil(elementos / 2) : 1 }, (_, i) => String(i + 1).padStart(3, '0'));
          const { admin, tenant } = await tenantListo(SIN_LIMITE, { cajas });
          if (lista === 'llaves') for (let i = 1; i < elementos; i++) await crearCaja(admin, null, 'admin');
          if (lista === 'webhooks') {
            for (let i = 0; i < elementos; i++) {
              expect((await admin('POST', '/v1/webhooks', { url: `http://127.0.0.1:9/hook-${tenant}-${i}`, eventos: ['documento.emitido'] })).status).toBe(201);
            }
          }
          const total = lista === 'autorizaciones' ? cajas.length * 2 : elementos;
          const vistos: string[] = [];
          let cursor: string | null = null;
          for (let pagina = 0; pagina < 50; pagina++) {
            const r = await admin('GET', `/v1/${lista}?limite=${limite}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
            expect(r.status, `${lista} con limite ${limite}`).toBe(200);
            const b = (await r.json()) as Record<string, unknown> & { hayMas: boolean; siguiente: string | null };
            const items = b[lista] as { id?: string; cai?: string }[];
            expect(items.length, `${lista}: página ${pagina} con limite ${limite}`).toBeLessThanOrEqual(limite);
            vistos.push(...items.map((x) => x.id ?? x.cai!));
            if (!b.hayMas) break;
            cursor = b.siguiente;
          }
          expect(vistos.length, `${lista}: ${total} elementos de a ${limite}`).toBe(total);
          expect(new Set(vistos).size).toBe(total);
        },
      ),
      { seed: 192_0001, numRuns: 10 },
    );
  }, 300_000);

  it('B195: una escritura admitida mientras la purga borra el entorno demo se rechaza y no deja filas huérfanas', async () => {
    const pool = await poolPrueba();
    // Un reloj anterior a todo: la API ve el entorno vigente y la purga (con el reloj de la base) lo ve vencido.
    const reloj = new Date('1050-03-01T15:00:00Z');
    const app = crearApp({
      pool, rol: ROL, modo: 'demo', reloj: () => reloj, registrar: () => undefined,
      demo: configDemo({ maxEntornos: 100_000, entornosPorIp: 100 }),
      cofre: new CofreSecretos(Buffer.alloc(32, 13).toString('base64')),
    });
    const tablas = [...TABLAS_FISCALES, ...TABLAS_API_FORZADAS, ...TABLAS_API_SIN_FORZAR, 'api_tenants_indice'];
    await fc.assert(
      fc.asyncProperty(fc.constantFrom('autorizacion', 'documento'), fc.integer({ min: 50, max: 400 }), fc.integer({ min: 1, max: 250 }), async (escritura, esperaMs, octeto) => {
        const alta = await app.request('/v1/demo/entornos', { method: 'POST' }, { incoming: { socket: { remoteAddress: `198.51.100.${octeto}` } } });
        expect(alta.status).toBe(201);
        const { llave, entorno } = (await alta.json()) as { llave: string; entorno: { id: string; expira: string } };
        const headers = { authorization: `Bearer ${llave}`, 'content-type': 'application/json' };
        // El último uso ya marcado: la autenticación no intenta actualizar la llave que la purga tiene bloqueada.
        expect((await app.request('/v1/autorizaciones', { headers })).status).toBe(200);
        const purga = await pool.connect();
        let respuesta: Promise<Response> | undefined;
        try {
          await purga.query('BEGIN');
          await purga.query("SELECT set_config('role', $1, true), set_config('factura_hn.tenant', $2, true)", [ROL, entorno.id]);
          expect((await purga.query<{ n: number }>('SELECT fhn_api_purgar_demo($1, 100) AS n', [entorno.expira])).rows[0]!.n).toBeGreaterThan(0);
          respuesta = Promise.resolve(escritura === 'autorizacion'
            ? app.request('/v1/autorizaciones', { method: 'POST', headers, body: JSON.stringify(autorizacionDemo({ hoy: reloj, puntoEmision: '002', renovacion: true })) })
            : app.request('/v1/documentos', { method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() }, body: JSON.stringify(venta()) }));
          await espera(esperaMs);
          await purga.query('COMMIT');
          const r = await respuesta;
          const caso = `${escritura} con la purga confirmada a los ${esperaMs} ms`;
          expect(r.status, `${caso}: ${(await r.clone().text()).slice(0, 200)}`).toBe(401);
          await purga.query('BEGIN');
          await purga.query("SELECT set_config('factura_hn.tenant', $1, true)", [entorno.id]);
          const { rows } = await purga.query<{ tabla: string; filas: number }>(
            tablas.map((t) => `SELECT '${t}' AS tabla, count(*)::int AS filas FROM ${t} WHERE tenant = $1`).join(' UNION ALL '),
            [entorno.id],
          );
          await purga.query('ROLLBACK');
          expect(rows.filter((f) => f.filas !== 0), caso).toEqual([]);
        } finally {
          await purga.query('ROLLBACK').catch(() => undefined);
          purga.release();
          await respuesta?.catch(() => undefined);
        }
      }),
      { seed: 195_0001, numRuns: 8 },
    );
  }, 300_000);

  it('B197: altas demo simultáneas desde direcciones distintas no superan el cupo global por minuto', async () => {
    const pool = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 4 }), async (cupo, sobran) => {
        const demo = leerConfigDemo({
          FHN_DEMO_SECRETO: 'd'.repeat(40), FHN_DEMO_CREACIONES_POR_MINUTO: String(cupo), FHN_DEMO_ENTORNOS_POR_IP: '100', FHN_DEMO_MAX_ENTORNOS: '100000',
        });
        const app = crearApp({ pool, modo: 'demo', rol: ROL, cofre: new CofreSecretos(Buffer.alloc(32, 7).toString('base64')), demo, registrar: () => undefined });
        const rs = await Promise.all(
          Array.from({ length: cupo + sobran }, (_, i) =>
            app.request('/v1/demo/entornos', { method: 'POST' }, { incoming: { socket: { remoteAddress: `198.51.100.${i + 1}` } } }),
          ),
        );
        const estados = rs.map((r) => r.status).sort();
        const caso = `cupo ${cupo} por minuto, ${cupo + sobran} altas simultáneas`;
        expect(estados.filter((e) => e === 201).length, `${caso}: ${estados.join(',')}`).toBe(cupo);
        expect(estados.filter((e) => e !== 201).every((e) => e === 429), `${caso}: ${estados.join(',')}`).toBe(true);
      }),
      { seed: 197_0001, numRuns: 6 },
    );
  }, 300_000);

  it('B206: reenviar una entrega arrendada no cambia su fila; reenviarla con el arriendo vencido la suelta y el resultado tardío no la pisa', async () => {
    const pool = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('vigente', 'vencido'),
        fc.integer({ min: 1, max: 3600 }),
        fc.integer({ min: 1, max: 3 }),
        fc.constantFrom(200, 500),
        async (arriendo, atrasoSegundos, reenvios, codigoTardio) => {
          const { admin, tenant } = await tenantListo(SIN_LIMITE);
          const destino = `http://127.0.0.1:9/hook-${tenant}`;
          const alta = await admin('POST', '/v1/webhooks', { url: destino, eventos: ['documento.emitido'] });
          expect(alta.status).toBe(201);
          const id = ((await alta.json()) as { webhook: { id: string } }).webhook.id;
          const prueba = await admin('POST', `/v1/webhooks/${id}/probar`);
          expect(prueba.status).toBe(202);
          const entrega = ((await prueba.json()) as { entrega: { id: string } }).entrega.id;
          await pool.query('UPDATE api_entregas SET proximo = now() - make_interval(secs => $2) WHERE entrega = $1', [entrega, atrasoSegundos]);
          const fila = async () => (await pool.query(
            `SELECT estado, intentos, proximo::text, arrendada_hasta::text, proximo <= now() AS programada FROM api_entregas WHERE entrega = $1`,
            [entrega],
          )).rows[0];
          const reenviar = async () => {
            for (let i = 0; i < reenvios; i++) {
              expect((await admin('POST', `/v1/webhooks/${id}/entregas/${entrega}/reenviar`)).status).toBe(202);
            }
          };
          let durante: unknown;
          let reclamada: unknown;
          await despacharWebhooks({
            pool, rol: ROL, cofre, permitirRedInterna: true, soloTenants: [tenant],
            fetch: (async (url: string) => {
              if (url !== destino) return new Response(null, { status: 200 });
              if (arriendo === 'vigente') {
                reclamada = await fila();
                await reenviar();
                durante = await fila();
              } else {
                await pool.query(
                  "UPDATE api_entregas SET arrendada_hasta = now() - interval '1 second', proximo = now() + interval '1 hour' WHERE entrega = $1",
                  [entrega],
                );
                await reenviar();
              }
              return new Response(null, { status: codigoTardio });
            }) as unknown as typeof fetch,
          });
          const caso = `arriendo ${arriendo}, ${reenvios} reenvío(s), resultado tardío ${codigoTardio}`;
          if (arriendo === 'vigente') expect(durante, caso).toEqual(reclamada);
          else expect(await fila(), caso).toMatchObject({ estado: 'PENDIENTE', intentos: 0, arrendada_hasta: null, programada: true });
        },
      ),
      { seed: 206_0001, numRuns: 10 },
    );
  }, 300_000);

  it('B203: arrancar en modo demo sobre una base con datos reales se niega sin migrar nada', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom('produccion', 'prueba'), async (modo) => {
        const base = await baseTemporal();
        const pool = new pg.Pool({ connectionString: base.url, max: 4 });
        try {
          await migrarApi(pool, ROL);
          await crearTenant(pool, { tenant: nombreTenant('negocio'), nombre: 'Negocio de ejemplo', modo });
          // Una migración pendiente: si el arranque migra antes de revisar, la vuelve a registrar.
          expect((await pool.query("DELETE FROM fhn_migraciones WHERE clave LIKE 'api-%'")).rowCount).toBeGreaterThan(0);
          const claves = async () => (await pool.query<{ clave: string }>('SELECT clave FROM fhn_migraciones ORDER BY clave')).rows.map((f) => f.clave);
          const antes = await claves();
          const s = await arrancar({
            DATABASE_URL: base.url, FHN_MODO: 'demo', FHN_ROL: ROL, FHN_HOST: '127.0.0.1', PUERTO: String(await puertoLibre()),
            FHN_CLAVE_CIFRADO: Buffer.alloc(32, 7).toString('base64'), FHN_PROXIES_DE_CONFIANZA: '0', FHN_DEMO_SECRETO: 'd'.repeat(40),
          }).catch((e: Error) => e);
          if (!(s instanceof Error)) await s.cerrar();
          expect(s, `tenant de ${modo}`).toBeInstanceOf(Error);
          expect(await claves(), `tenant de ${modo}: ${(s as Error).message}`).toEqual(antes);
        } finally {
          await pool.end();
          await base.borrar();
        }
      }),
      { seed: 203_0001, numRuns: 3 },
    );
  }, 300_000);
});
