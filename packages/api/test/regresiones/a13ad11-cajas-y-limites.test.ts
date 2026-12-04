/**
 * Regresiones de a13ad11 (límites y controles por caja en las rutas). Cada `it` es un defecto que existía en el
 * commit anterior (fddc472) y que la corrección cerró. Las propiedades recorren pares de tenants, de llaves (admin,
 * caja de cada punto, caja sin punto, conector MCP) y de rutas, y exigen que ninguna lectura ni escritura cruce de
 * empresa ni de punto de emisión.
 *
 * Solo usa lo que ya existía en fddc472: `crearApp`, `crearTenant`, `ipDeSolicitud`, `CofreSecretos` y las ayudas de
 * `../ayuda` (tenantListo, cliente, crearCaja, venta), así la falla en el padre es el defecto y no un import.
 */
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { crearApp } from '../../src/app';
import { configDemo } from '../../src/demo';
import { ErrorApi, ipDeSolicitud } from '../../src/errores';
import { generarLlave, leerLlave, llaveDeTokenMcp } from '../../src/llaves';
import { crearTenant } from '../../src/operador';
import { CofreSecretos } from '../../src/webhooks';
import { cerrarPool, cliente, crearCaja, fechaEn, nombreTenant, poolPrueba, ROL, tenantListo, URL_PG } from '../ayuda';

const conBase = describe.skipIf(!URL_PG);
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- cuerpos JSON de la API sin tipar en la prueba
const json = async (r: Response) => (await r.json()) as any;
const COFRE = new CofreSecretos(Buffer.alloc(32, 9).toString('base64'));
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };
const PERIODO = `desde=${fechaEn(-2)}&hasta=${fechaEn(1)}`;
const PUNTOS = ['001', '002', '003'] as const;
/** Las corridas tocan la base muchas veces: el tope de vitest por prueba no alcanza en una máquina compartida. */
const LARGO = 600_000;
const CLIENTE_RTN = { nombre: 'Cliente de Prueba', rtn: '99990000000002' };
const emitir = (c: ReturnType<typeof cliente>, cuerpo: unknown, clave: string = randomUUID()) =>
  c('POST', '/v1/documentos', cuerpo, { 'idempotency-key': clave });

type App = ReturnType<typeof crearApp>;
interface Doc { numero: string; cai: string; fechaEmision: string }
interface Empresa {
  tenant: string;
  llaveAdmin: string;
  cajas: string[]; // una por punto de PUNTOS
  docs: Doc[]; // uno por punto de PUNTOS
  cais: string[]; // CAI de factura (01) de cada punto
  todosLosCai: Set<string>;
  sinPunto: string[]; // llaves de caja viejas sin punto completo
}
let pool: pg.Pool;
let app: App;
const empresas: Empresa[] = [];

/** Una llave de caja anterior al disparador v4 (sin punto completo): se inserta con el disparador apagado. */
async function cajaVieja(tenant: string, establecimiento: string | null, puntoEmision: string | null): Promise<string> {
  const { llave, prefijo, hash } = generarLlave('produccion');
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('ALTER TABLE api_llaves DISABLE TRIGGER fhn_api_llaves_caja_con_punto');
    await c.query(
      "INSERT INTO api_llaves (prefijo, tenant, hash, rol, nombre, establecimiento, punto_emision) VALUES ($1, $2, $3, 'caja', 'vieja', $4, $5)",
      [prefijo, tenant, hash, establecimiento, puntoEmision],
    );
    await c.query('ALTER TABLE api_llaves ENABLE TRIGGER fhn_api_llaves_caja_con_punto');
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
  return llave;
}

conBase('a13ad11: controles por caja, límites por tenant y cabeceras', () => {
  beforeAll(async () => {
    pool = await poolPrueba();
    app = crearApp({ pool, modo: 'local', rol: ROL, registrar: () => undefined, ...SIN_LIMITES });
    for (let i = 0; i < 2; i++) {
      const t = await tenantListo({}, { cajas: [...PUNTOS] });
      const admin = cliente(app, t.llaveAdmin);
      const docs: Doc[] = [];
      for (const p of PUNTOS) {
        const r = await emitir(admin, {
          establecimiento: '000', puntoEmision: p,
          documento: { cliente: CLIENTE_RTN, lineas: [{ descripcion: `Artículo ${t.tenant}`, cantidad: 1, precioUnitario: '1000.00' }] },
        });
        if (r.status !== 201) throw new Error(`emisión: ${r.status} ${await r.text()}`);
        docs.push((await json(r)).documento);
      }
      const cajas: string[] = [];
      for (const p of PUNTOS) cajas.push(await crearCaja(admin, p));
      const auts = (await json(await admin('GET', '/v1/autorizaciones?limite=100'))).autorizaciones as Array<{ cai: string; tipoDocumento: string; puntoEmision: string }>;
      const cais = PUNTOS.map((p) => auts.find((a) => a.tipoDocumento === '01' && a.puntoEmision === p)!.cai);
      const sinPunto = [await cajaVieja(t.tenant, null, null), await cajaVieja(t.tenant, '000', null), await cajaVieja(t.tenant, null, '001')];
      empresas.push({ tenant: t.tenant, llaveAdmin: t.llaveAdmin, cajas, docs, cais, todosLosCai: new Set(auts.map((a) => a.cai)), sinPunto });
    }
  }, LARGO);

  const quien = fc.record({ t: fc.integer({ min: 0, max: 1 }), rol: fc.constantFrom('admin' as const, 'caja' as const), p: fc.integer({ min: 0, max: 2 }) });
  const objetivo = fc.record({ t: fc.integer({ min: 0, max: 1 }), p: fc.integer({ min: 0, max: 2 }) });
  const ruta = fc.constantFrom('documento', 'lista', 'estado', 'autorizaciones');

  it('B185: una llave solo lee documentos y autorizaciones de su tenant y, si es de caja, de su punto', async () => {
    await fc.assert(
      fc.asyncProperty(quien, objetivo, ruta, async (q, o, r) => {
        const e = empresas[q.t]!;
        const destino = empresas[o.t]!;
        const llave = q.rol === 'admin' ? e.llaveAdmin : e.cajas[q.p]!;
        const c = cliente(app, llave);
        const prefijoPropio = `000-${PUNTOS[q.p]}-`;
        const permitido = q.t === o.t && (q.rol === 'admin' || q.p === o.p);
        if (r === 'documento') {
          const res = await c('GET', `/v1/documentos/${destino.docs[o.p]!.numero}`);
          if (permitido) expect(res.status).toBe(200);
          if (res.status === 200) {
            const cuerpo = await json(res);
            const doc = cuerpo.documento ?? cuerpo;
            // Con el mismo número, otro tenant solo puede ver su propio documento, nunca el ajeno.
            expect(JSON.stringify(doc)).toContain(`Artículo ${e.tenant}`);
            if (q.rol === 'caja') expect(doc.numero.startsWith(prefijoPropio)).toBe(true);
          } else expect([403, 404]).toContain(res.status);
        } else if (r === 'lista') {
          const res = await c('GET', `/v1/documentos?${PERIODO}&limite=100`);
          expect(res.status).toBe(200);
          const docs = (await json(res)).documentos as Array<{ numero: string }>;
          for (const d of docs) {
            expect(JSON.stringify(d)).toContain(`Artículo ${e.tenant}`);
            if (q.rol === 'caja') expect(d.numero.startsWith(prefijoPropio)).toBe(true);
          }
        } else if (r === 'estado') {
          const res = await c('GET', `/v1/autorizaciones/${destino.cais[o.p]}/estado`);
          if (permitido) expect(res.status).toBe(200);
          else expect([403, 404]).toContain(res.status);
        } else {
          const res = await c('GET', '/v1/autorizaciones?limite=100');
          expect(res.status).toBe(200);
          const auts = (await json(res)).autorizaciones as Array<{ cai: string; puntoEmision: string }>;
          for (const a of auts) {
            expect(e.todosLosCai.has(a.cai)).toBe(true);
            if (q.rol === 'caja') expect(a.puntoEmision).toBe(PUNTOS[q.p]);
          }
        }
      }),
      { seed: 185, numRuns: 120 },
    );
  }, LARGO);

  it('B186: una llave de caja sin punto completo no lee nada (falla cerrado)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 1 }), fc.integer({ min: 0, max: 2 }), objetivo, ruta, async (t, variante, o, r) => {
        const e = empresas[t]!;
        const c = cliente(app, e.sinPunto[variante]!);
        const destino = empresas[o.t]!;
        const res = r === 'documento'
          ? await c('GET', `/v1/documentos/${destino.docs[o.p]!.numero}`)
          : r === 'lista'
            ? await c('GET', `/v1/documentos?${PERIODO}`)
            : r === 'estado'
              ? await c('GET', `/v1/autorizaciones/${destino.cais[o.p]}/estado`)
              : await c('GET', '/v1/autorizaciones');
        expect(res.status).toBe(403);
        expect((await json(res)).error.codigo).toBe('CAJA_SIN_PUNTO');
      }),
      { seed: 186, numRuns: 40 },
    );
  }, LARGO);

  it('B187: una caja no emite NC sobre un documento de otro punto, y el rechazo no consume número', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 1 }),
        fc.integer({ min: 0, max: 2 }),
        fc.integer({ min: 1, max: 2 }),
        fc.integer({ min: 1, max: 99 }),
        async (t, p, salto, centavos) => {
          const e = empresas[t]!;
          const otro = (p + salto) % 3;
          const original = e.docs[otro]!;
          const caja = cliente(app, e.cajas[p]!);
          const r = await emitir(caja, {
            establecimiento: '000', puntoEmision: PUNTOS[p],
            documento: {
              tipoDocumento: '06', motivo: 'Devolución', cliente: CLIENTE_RTN,
              referencia: { cai: original.cai, numero: original.numero, fecha: original.fechaEmision },
              lineas: [{ descripcion: 'Devolución', cantidad: 1, precioUnitario: `0.${String(centavos).padStart(2, '0')}` }],
            },
          });
          expect(r.status).toBe(403);
          expect((await json(r)).error.codigo).toBe('CAJA_REFERENCIA_OTRO_PUNTO');
        },
      ),
      { seed: 187, numRuns: 20 },
    );
    // Ninguna nota quedó en la base: los rechazos no consumieron correlativo.
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM fhn_documentos WHERE tenant = ANY($1) AND identificador LIKE '%-06'", [empresas.map((e) => e.tenant)]);
    expect(rows[0].n).toBe(0);
  }, LARGO);

  it('B188: dos cajas con la misma Idempotency-Key reciben cada una su propio documento', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 1 }),
        fc.integer({ min: 0, max: 2 }),
        fc.integer({ min: 1, max: 2 }),
        fc.uuid(),
        async (t, p, salto, uuid) => {
          const e = empresas[t]!;
          const q = (p + salto) % 3;
          const clave = `${uuid}-${randomUUID()}`; // única por corrida: la base sobrevive entre ejecuciones
          const pedido = (punto: number) => ({
            establecimiento: '000', puntoEmision: PUNTOS[punto],
            documento: { lineas: [{ descripcion: `Artículo ${e.tenant}`, cantidad: 1, precioUnitario: '5.00' }] },
          });
          const a = await emitir(cliente(app, e.cajas[p]!), pedido(p), clave);
          const b = await emitir(cliente(app, e.cajas[q]!), pedido(q), clave);
          expect(a.status).toBe(201);
          expect(b.status).toBe(201);
          expect(b.headers.get('idempotency-replayed')).toBeNull();
          expect((await json(a)).documento.numero.startsWith(`000-${PUNTOS[p]}-01-`)).toBe(true);
          expect((await json(b)).documento.numero.startsWith(`000-${PUNTOS[q]}-01-`)).toBe(true);
        },
      ),
      { seed: 188, numRuns: 10 },
    );
  }, LARGO);

  it('B190: la cubeta del tenant suma todas sus llaves; crear llaves no multiplica el límite', async () => {
    const e = empresas[0]!;
    const llaves = [e.llaveAdmin, ...e.cajas];
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 4 }), async (k, rafaga, porLlave) => {
        const a = crearApp({
          pool, modo: 'local', rol: ROL, registrar: () => undefined,
          limiteSolicitudes: { porSegundo: 1000, rafaga: 1000 },
          limiteTenantSolicitudes: { porSegundo: 0.001, rafaga },
        });
        const estados: number[] = [];
        for (let i = 0; i < porLlave; i++) {
          for (const llave of llaves.slice(0, k)) estados.push((await cliente(a, llave)('GET', '/v1/sesion')).status);
        }
        const aceptadas = estados.filter((s) => s === 200).length;
        expect(aceptadas).toBe(Math.min(rafaga, k * porLlave));
        expect(estados.filter((s) => s === 429).length).toBe(estados.length - aceptadas);
      }),
      { seed: 190, numRuns: 25 },
    );
  }, LARGO);

  it('B191: tope de llaves activas y de webhooks totales (activos o no) por tenant', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 0, max: 6 }), fc.integer({ min: 1, max: 3 }), fc.integer({ min: 0, max: 5 }), async (maxLlaves, altas, maxWebhooks, ganchos) => {
        const tenant = nombreTenant('r191');
        const { llaveAdmin } = await crearTenant(pool, { tenant, nombre: tenant, limiteMensual: null });
        const a = crearApp({ pool, modo: 'local', rol: ROL, registrar: () => undefined, ...SIN_LIMITES, maxLlavesActivas: maxLlaves, maxWebhooksTotales: maxWebhooks });
        const admin = cliente(a, llaveAdmin);
        let creadas = 0;
        for (let i = 0; i < altas; i++) {
          const r = await admin('POST', '/v1/llaves', { nombre: `llave ${i}`, rol: 'admin' });
          if (r.status === 201) creadas++;
          else {
            expect(r.status).toBe(409);
            expect((await json(r)).error.codigo).toBe('LIMITE_LLAVES');
          }
        }
        expect(creadas).toBe(Math.min(altas, maxLlaves - 1)); // la admin inicial ya cuenta
        let registrados = 0;
        for (let i = 0; i < ganchos; i++) {
          const r = await admin('POST', '/v1/webhooks', { url: `http://127.0.0.1:9/r191-${i}`, eventos: ['documento.emitido'] });
          if (r.status !== 201) {
            expect(r.status).toBe(409);
            continue;
          }
          registrados++;
          // Desactivado no deja de contar: los inactivos no se acumulan sin tope.
          expect((await admin('DELETE', `/v1/webhooks/${(await json(r)).webhook.id}`)).status).toBe(200);
        }
        expect(registrados).toBe(Math.min(ganchos, maxWebhooks));
      }),
      { seed: 191, numRuns: 12 },
    );
  }, LARGO);

  it('B193: la lista de documentos tiene cupo de concurrencia por llave (2) y por tenant (4)', async () => {
    const e = empresas[1]!;
    let compuerta: { llegadas: number; terminadas: number; n: number; abrir: () => void; abierta: Promise<void> } | null = null;
    const nueva = (n: number) => {
      let abrir!: () => void;
      const abierta = new Promise<void>((r) => (abrir = r));
      const g = { llegadas: 0, terminadas: 0, n, abrir, abierta };
      setTimeout(abrir, 5000).unref();
      return g;
    };
    const revisar = () => {
      if (compuerta && compuerta.llegadas + compuerta.terminadas >= compuerta.n) compuerta.abrir();
    };
    const LISTA = /FROM fhn_documentos WHERE tenant = \$1 AND fecha_emision >= \$2/;
    const envolver = (cl: pg.PoolClient) => new Proxy(cl, {
      get(t, k) {
        if (k === 'query') {
          return async (...a: unknown[]) => {
            const sql = typeof a[0] === 'string' ? a[0] : ((a[0] as { text?: string } | undefined)?.text ?? '');
            if (compuerta && LISTA.test(sql)) {
              const g = compuerta;
              g.llegadas++;
              revisar();
              await g.abierta;
            }
            return (t.query as (...x: unknown[]) => unknown).apply(t, a);
          };
        }
        const v = Reflect.get(t, k, t) as unknown;
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    const poolLento = new Proxy(pool, {
      get(t, k) {
        if (k === 'connect') return async () => envolver(await t.connect());
        const v = Reflect.get(t, k, t) as unknown;
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    const a = crearApp({ pool: poolLento, modo: 'local', rol: ROL, registrar: () => undefined, ...SIN_LIMITES });
    const llaves = [e.llaveAdmin, ...e.cajas];
    for (const l of llaves) expect((await cliente(a, l)('GET', '/v1/sesion')).status).toBe(200);
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 3, max: 9 }), async (k, n) => {
        const g = nueva(n);
        compuerta = g;
        const estados = await Promise.all(Array.from({ length: n }, (_, i) =>
          cliente(a, llaves[i % k]!)('GET', `/v1/documentos?${PERIODO}`).then((r) => {
            if (compuerta === g) {
              g.terminadas++;
              revisar();
            }
            return r.status;
          })));
        compuerta = null;
        const enCurso = g.llegadas;
        expect(enCurso).toBeLessThanOrEqual(Math.min(2 * k, 4));
        expect(estados.filter((s) => s === 200).length).toBe(enCurso);
        expect(estados.filter((s) => s === 429).length).toBe(n - enCurso);
      }),
      { seed: 193, numRuns: 15 },
    );
  }, LARGO);

  // --- Modo demo -------------------------------------------------------------------------------------------
  const appDemo = (reloj: { t: number }, documentos = 50) =>
    crearApp({
      pool, modo: 'demo', rol: ROL, cofre: COFRE, registrar: () => undefined, reloj: () => new Date(reloj.t),
      ...SIN_LIMITES,
      demo: configDemo({
        maxEntornos: 100_000, entornosPorIp: 100_000, creacionesPorMinuto: 100_000, documentos,
        solicitudesPorMinuto: 10_000, solicitudesPorEntorno: 1_000_000, solicitudesPorMinutoGlobal: 1_000_000,
        urlMcp: 'https://mcp.ejemplo.example/mcp', urlApi: 'https://api.ejemplo.example',
      }),
    });
  const crearEntorno = async (a: App, ip: string) => {
    const r = await cliente(a, null, { ip })('POST', '/v1/demo/entornos');
    if (r.status !== 201) throw new Error(`entorno demo: ${r.status} ${await r.text()}`);
    const e = await json(r);
    return { llave: e.llave as string, mcp: llaveDeTokenMcp(new URL(e.mcp.url).pathname.split('/').pop()!)! };
  };
  const ventaDemo = (i: number) => ({
    establecimiento: '000', puntoEmision: '001',
    documento: { tipoDocumento: '01', lineas: [{ descripcion: `Venta ficticia ${i}`, cantidad: 1, precioUnitario: '57.50' }] },
  });

  it('B194: la cuota de documentos de un entorno demo no se reinicia al cambiar de mes', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2300, max: 2900 }),
        fc.integer({ min: 0, max: 11 }),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 10 }),
        async (anio, mes, cuota, horasAntes) => {
          // Medianoche del día 1 del mes siguiente en Honduras (UTC−6), menos unas horas: el entorno (24 h) cruza el mes.
          const corte = Date.UTC(anio, mes + 1, 1, 6);
          const reloj = { t: corte - horasAntes * 3_600_000 };
          const a = appDemo(reloj, cuota);
          const { llave } = await crearEntorno(a, `198.51.100.${1 + (anio % 250)}`);
          for (let i = 0; i < cuota; i++) expect((await emitir(cliente(a, llave), ventaDemo(i))).status).toBe(201);
          reloj.t = corte + 3_600_000;
          const otra = await emitir(cliente(a, llave), ventaDemo(cuota));
          expect(otra.status).toBe(429);
          expect((await json(otra)).error.codigo).toBe('DEMO_LIMITE_DOCUMENTOS');
        },
      ),
      { seed: 194, numRuns: 6 },
    );
  }, LARGO);

  it('B196: la llave del conector MCP de la demo no administra llaves, webhooks ni la bitácora', async () => {
    const reloj = { t: Date.UTC(2950, 5, 10, 15) };
    const a = appDemo(reloj);
    // Cada entorno se usa desde la dirección que lo creó, como el visitante y su conector.
    const ips = ['198.51.100.201', '198.51.100.202'];
    const entornos = [await crearEntorno(a, ips[0]!), await crearEntorno(a, ips[1]!)];
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 1 }),
        fc.constantFrom('listar-llaves', 'revocar-visitante', 'revocar-propia', 'bitacora', 'bitacora-api', 'webhooks'),
        async (i, op) => {
          const { llave, mcp } = entornos[i]!;
          const conector = cliente(a, mcp, { ip: ips[i]! });
          const r = op === 'listar-llaves' ? await conector('GET', '/v1/llaves')
            : op === 'revocar-visitante' ? await conector('DELETE', `/v1/llaves/${leerLlave(llave)!.prefijo}`)
              : op === 'revocar-propia' ? await conector('DELETE', `/v1/llaves/${leerLlave(mcp)!.prefijo}`)
                : op === 'bitacora' ? await conector('GET', '/v1/bitacora')
                  : op === 'bitacora-api' ? await conector('GET', '/v1/bitacora?origen=api')
                    : await conector('GET', '/v1/webhooks');
          expect(r.status).toBe(403);
          // El visitante y el conector siguen funcionando.
          expect((await cliente(a, llave, { ip: ips[i]! })('GET', '/v1/sesion')).status).toBe(200);
          expect((await conector('GET', '/v1/sesion')).status).toBe(200);
        },
      ),
      { seed: 196, numRuns: 30 },
    );
  }, LARGO);

  it('B199: un 401 o 413 posterior a la autenticación no publica el modo del tenant ni la cuota de la llave', async () => {
    // Un manejador al final de la cadena que termina en 401/413 (como un entorno que vence entre la admisión y la
    // escritura): todo lo que la cadena agrega después de autenticar debe retirarse de esa respuesta.
    // La ruta de prueba no está en openapi.json: esta app no pasa por el validador del contrato (setup-contrato.ts).
    const real = await vi.importActual<typeof import('../../src/app')>('../../src/app');
    const a = real.crearApp({ pool, modo: 'local', rol: ROL, registrar: () => undefined, ...SIN_LIMITES });
    a.all('/v1/regresion-b199/:estado/:forma', (c) => {
      const estado = Number(c.req.param('estado')) as 200 | 401 | 413;
      if (c.req.param('forma') === 'lanza' && estado !== 200) throw new ErrorApi(estado, estado === 401 ? 'ENTORNO_VENCIDO' : 'CUERPO_DEMASIADO_GRANDE', 'Prueba.');
      return c.json({ ok: estado === 200 }, estado);
    });
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 1 }),
        fc.integer({ min: -1, max: 2 }),
        fc.constantFrom(401, 413, 200),
        fc.constantFrom('lanza', 'responde'),
        fc.constantFrom('GET', 'POST', 'DELETE'),
        async (t, p, estado, forma, metodo) => {
          const e = empresas[t]!;
          const r = await cliente(a, p < 0 ? e.llaveAdmin : e.cajas[p]!)(metodo, `/v1/regresion-b199/${estado}/${forma}`, metodo === 'POST' ? {} : undefined);
          expect(r.status).toBe(estado);
          if (estado === 200) expect(r.headers.get('facturahn-modo')).toBe('produccion');
          else {
            expect(r.headers.get('facturahn-modo')).toBeNull();
            expect(r.headers.get('ratelimit')).toBeNull();
            expect(r.headers.get('ratelimit-policy')).toBeNull();
          }
        },
      ),
      { seed: 199, numRuns: 60 },
    );
  }, LARGO);

  it('B200: toda respuesta lleva X-Frame-Options DENY y el HTML del documento, frame-ancestors none', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 1 }),
        fc.integer({ min: 0, max: 2 }),
        fc.constantFrom('/salud', '/openapi.json', '/v1/sesion', '/v1/no-existe', '/no-existe', 'html', 'txt', 'json', '/v1/documentos/000-999-01-00000001.html'),
        fc.boolean(),
        async (t, p, ruta, conLlave) => {
          const e = empresas[t]!;
          const numero = e.docs[p]!.numero;
          const camino = ruta === 'html' ? `/v1/documentos/${numero}.html` : ruta === 'txt' ? `/v1/documentos/${numero}.txt` : ruta === 'json' ? `/v1/documentos/${numero}` : ruta;
          const r = await cliente(app, conLlave ? e.llaveAdmin : null)('GET', camino);
          expect(r.headers.get('x-frame-options')).toBe('DENY');
          if (ruta === 'html' && conLlave) {
            expect(r.status).toBe(200);
            expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
          }
        },
      ),
      { seed: 200, numRuns: 60 },
    );
  }, LARGO);

  it('B201: el cursor de la bitácora no es la secuencia global ni sirve en otra empresa', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 1 }), fc.integer({ min: 0, max: 1 }), fc.constantFrom('api', 'fiscal'), fc.integer({ min: 1, max: 3 }), async (dueno, usuario, origen, limite) => {
        const pagina = await json(await cliente(app, empresas[dueno]!.llaveAdmin)('GET', `/v1/bitacora?origen=${origen}&limite=${limite}`));
        expect(pagina.hayMas).toBe(true);
        const cursor = pagina.siguiente as string;
        // El cursor no revela un contador numérico compartido por toda la instalación.
        expect(Buffer.from(cursor, 'base64url').toString('utf8')).not.toMatch(/^"?\d+"?$/);
        if (origen === 'api') for (const ev of pagina.eventos) expect(String(ev.id)).not.toMatch(/^\d+$/);
        const r = await cliente(app, empresas[usuario]!.llaveAdmin)('GET', `/v1/bitacora?origen=${origen}&cursor=${cursor}`);
        expect(r.status).toBe(dueno === usuario ? 200 : 400);
      }),
      { seed: 201, numRuns: 30 },
    );
  }, LARGO);

  it('B202: fuera del modo local la API no arranca sin cofre cifrante (secretos de webhook en claro)', () => {
    fc.assert(
      fc.property(fc.constantFrom('alojado' as const, 'demo' as const), fc.constantFrom('ninguno', 'sin-clave', 'cifrante'), (modo, cofre) => {
        const crear = () => crearApp({
          pool, modo, rol: ROL, registrar: () => undefined,
          ...(cofre === 'ninguno' ? {} : { cofre: cofre === 'cifrante' ? COFRE : new CofreSecretos(null) }),
          ...(modo === 'demo' ? { demo: configDemo() } : {}),
        });
        if (cofre === 'cifrante') expect(crear).not.toThrow();
        else expect(crear).toThrow(/FHN_CLAVE_CIFRADO/);
      }),
      { seed: 202, numRuns: 30 },
    );
  }, LARGO);
});

describe('a13ad11: dirección del cliente', () => {
  const ipv4 = fc.tuple(fc.integer({ min: 1, max: 223 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 254 }))
    .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);
  const contexto = (socket: string, cabeceras: Record<string, string>) => ({
    env: { incoming: { socket: { remoteAddress: socket } } },
    req: { header: (n: string) => cabeceras[n.toLowerCase()] },
  }) as unknown as Parameters<typeof ipDeSolicitud>[0];

  it('B198: la cabecera de IP del proxy solo se cree si el socket viene de una red de confianza', () => {
    fc.assert(
      fc.property(ipv4.filter((s) => !s.startsWith('10.')), ipv4, fc.constantFrom<string[]>([], ['10.0.0.0/8'], ['10.0.0.0/8', '192.0.2.0/24']), (socket, falsa, redes) => {
        // Un cliente directo (socket fuera de las redes del proxy) no elige su dirección escribiendo la cabecera.
        const directa = ipDeSolicitud(contexto(socket, { 'fly-client-ip': falsa }), 0, 'fly-client-ip', redes);
        expect(directa).toBe(ipDeSolicitud(contexto(socket, {}), 0, 'fly-client-ip', redes));
        // Desde el proxy de confianza, la cabecera sí manda.
        if (redes.length) {
          expect(ipDeSolicitud(contexto('10.1.2.3', { 'fly-client-ip': falsa }), 0, 'fly-client-ip', redes))
            .toBe(ipDeSolicitud(contexto(falsa, {}), 0, undefined, redes));
        }
      }),
      { seed: 198, numRuns: 500 },
    );
  }, LARGO);
});
