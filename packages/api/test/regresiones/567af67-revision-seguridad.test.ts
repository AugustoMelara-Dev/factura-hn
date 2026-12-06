/**
 * Regresiones de 567af67 (revisión de seguridad de la Fase 2). Cada `it` es un defecto del commit anterior.
 * Solo usa lo que existía allí: `crearApp`, `arrancar`, `iniciarLocal`, `despacharWebhooks`, `problemaDeURL`,
 * `CofreSecretos` y `../ayuda` (tenantListo, cliente, venta, poolPrueba).
 */
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { crearApp } from '../../src/app';
import { iniciarLocal } from '../../src/operador';
import { arrancar } from '../../src/servidor';
import { CofreSecretos, despacharWebhooks, problemaDeURL } from '../../src/webhooks';
import { cerrarPool, cliente, poolPrueba, ROL, tenantListo, URL_PG, venta } from '../ayuda';

const conBase = describe.skipIf(!URL_PG);
afterAll(cerrarPool);
/** Las corridas tocan la base muchas veces: el tope de vitest por prueba no alcanza en una máquina compartida. */
const LARGO = 600_000;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- cuerpos JSON de la API sin tipar en la prueba
const json = async (r: Response) => (await r.json()) as any;
const COFRE = new CofreSecretos(Buffer.alloc(32, 9).toString('base64'));
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };
const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('');

describe('567af67: destinos de webhook (SSRF)', () => {
  const g16 = fc.integer({ min: 0, max: 0xffff });
  const hex = (n: number) => n.toString(16);
  const resto = (n: number) => fc.array(g16, { minLength: n, maxLength: n }).map((gs) => gs.map(hex).join(':'));
  const privada4 = fc.oneof(
    fc.tuple(fc.constant(10), fc.nat(255)),
    fc.tuple(fc.constant(127), fc.nat(255)),
    fc.tuple(fc.constant(169), fc.constant(254)),
    fc.tuple(fc.constant(192), fc.constant(168)),
    fc.tuple(fc.constant(172), fc.integer({ min: 16, max: 31 })),
  ).chain(([a, b]) => fc.tuple(fc.constant(a), fc.constant(b), fc.nat(255), fc.nat(255)));
  const v4enGrupos = ([a, b, c, d]: number[]) => `${hex((a! << 8) | b!)}:${hex((c! << 8) | d!)}`;
  /** IPv6 que no son unicast pública: cada rama es un rango de la corrección. */
  const interna6 = fc.oneof(
    fc.tuple(fc.integer({ min: 0xfc00, max: 0xfdff }), resto(7)).map(([p, r]) => `${hex(p)}:${r}`), // ULA
    fc.tuple(fc.integer({ min: 0xfe80, max: 0xfebf }), resto(7)).map(([p, r]) => `${hex(p)}:${r}`), // enlace local
    fc.tuple(fc.integer({ min: 0xfec0, max: 0xfeff }), resto(7)).map(([p, r]) => `${hex(p)}:${r}`), // site-local
    privada4.map((v4) => `64:ff9b::${v4enGrupos(v4)}`), // NAT64 hacia la red interna
    resto(7).map((r) => `2002:${r}`), // 6to4
    resto(6).map((r) => `2001:db8:${r}`), // documentación
    resto(6).map((r) => `2001:0:${r}`), // Teredo
    privada4.map((v4) => `::ffff:${v4enGrupos(v4)}`), // IPv4 mapeada, en hexadecimal
    privada4.map((v4) => `::${v4enGrupos(v4)}`), // IPv4 compatible
    fc.tuple(fc.integer({ min: 0x4000, max: 0xfbff }), resto(7)).map(([p, r]) => `${hex(p)}:${r}`), // fuera de 2000::/3
  );
  const interna4 = fc.oneof(
    fc.tuple(fc.constant(198), fc.integer({ min: 18, max: 19 }), fc.nat(255), fc.nat(255)),
    fc.tuple(fc.constant(192), fc.constant(0), fc.constant(0), fc.nat(255)),
  ).map((o) => o.join('.'));

  it('B19: ninguna dirección interna o reservada (IPv6 completo, 198.18/15, 192.0.0/24) pasa como destino', () => {
    fc.assert(
      fc.property(fc.oneof(interna6.map((ip) => `[${ip}]`), interna4), (host) => {
        expect(problemaDeURL(`https://${host}/gancho`, false)).not.toBeNull();
      }),
      { seed: 19, numRuns: 3000 },
    );
    // Unicast pública de 2000::/3 fuera de los rangos especiales: sí se acepta.
    for (const ip of ['2606:4700:4700::1111', '2a00:1450:4001::200e']) expect(problemaDeURL(`https://[${ip}]/gancho`, false)).toBeNull();
  });
});

conBase('567af67: autenticación, llaves, períodos, webhooks y arranque', () => {
  it('B15: un secreto falso con un prefijo real no marca el último uso de la llave verdadera', async () => {
    const { pool, tenant, llaveAdmin } = await tenantListo();
    const prefijo = /^(.*?_[0-9a-f]{12}_)/.exec(llaveAdmin)![1]!;
    const uso = async () => (await pool.query('SELECT prefijo, ultimo_uso FROM api_llaves WHERE tenant = $1 ORDER BY prefijo', [tenant])).rows;
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom(...BASE64URL), { minLength: 43, maxLength: 43 }), fc.constantFrom('GET', 'POST'), async (secreto, metodo) => {
        const falsa = `${prefijo}${secreto.join('')}`;
        fc.pre(falsa !== llaveAdmin);
        const antes = await uso();
        // Una app nueva por intento: ningún estado en memoria evita la consulta a la base.
        const app = crearApp({ pool, modo: 'local', rol: ROL, registrar: () => undefined });
        const r = await cliente(app, falsa)(metodo, '/v1/autorizaciones', metodo === 'POST' ? {} : undefined);
        expect([401, 429]).toContain(r.status);
        expect(await uso()).toEqual(antes);
      }),
      { seed: 15, numRuns: 25 },
    );
  }, LARGO);

  it('B17: las funciones SECURITY DEFINER terminan su search_path en pg_temp; la autenticación solo da la llave pedida', async () => {
    const pool = await poolPrueba();
    const a = await tenantListo();
    const b = await tenantListo();
    const { rows } = await pool.query<{ proname: string; proconfig: string[] | null }>(
      `SELECT p.proname, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND n.nspname = current_schema() AND p.proname LIKE 'fhn\\_api\\_%'`,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const f of rows) {
      const ruta = (f.proconfig ?? []).find((x) => x.startsWith('search_path='));
      expect(ruta, f.proname).toBeDefined();
      expect(ruta!.split(',').map((s) => s.trim()).pop(), f.proname).toBe('pg_temp');
    }
    const prefijoDe = (llave: string) => /_([0-9a-f]{12})_/.exec(llave)![1]!;
    const reales = new Map([[prefijoDe(a.llaveAdmin), a.tenant], [prefijoDe(b.llaveAdmin), b.tenant]]);
    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.constantFrom(...reales.keys()), fc.stringMatching(/^[0-9a-f%_]{1,12}$/)), async (prefijo) => {
        const r = await pool.query<{ tenant: string }>('SELECT tenant FROM fhn_api_autenticar($1)', [prefijo]);
        expect(r.rows).toEqual(reales.has(prefijo) ? [{ tenant: reales.get(prefijo) }] : []);
      }),
      { seed: 17, numRuns: 200 },
    );
  }, LARGO);

  it('B20: lo pendiente de un webhook desactivado no se entrega', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 3 }), async (desactivar) => {
        const { admin, tenant } = await tenantListo({ cofre: COFRE });
        const pool = await poolPrueba();
        const urls = desactivar.map((_, i) => `http://127.0.0.1:9/b20-${tenant}-${i}`);
        const ids: string[] = [];
        for (const url of urls) {
          const w = await json(await admin('POST', '/v1/webhooks', { url, eventos: ['documento.emitido'] }));
          ids.push(w.webhook?.id ?? w.id);
        }
        expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
        for (let i = 0; i < ids.length; i++) if (desactivar[i]) expect((await admin('DELETE', `/v1/webhooks/${ids[i]}`)).status).toBe(200);
        const llamadas = new Map<string, number>();
        const fetchFalso = (async (url: string) => {
          llamadas.set(url, (llamadas.get(url) ?? 0) + 1);
          return new Response(null, { status: 200 });
        }) as unknown as typeof fetch;
        await despacharWebhooks({ pool, rol: ROL, cofre: COFRE, permitirRedInterna: true, fetch: fetchFalso, soloTenants: [tenant] } as Parameters<typeof despacharWebhooks>[0]);
        urls.forEach((url, i) => expect(llamadas.get(url) ?? 0, url).toBe(desactivar[i] ? 0 : 1));
      }),
      { seed: 20, numRuns: 6 },
    );
  }, LARGO);

  it('B21: FHN_MODO mal escrito no arranca (falla cerrado) y la demostración no ensucia el tenant local', async () => {
    const pool = await poolPrueba();
    const malEscrito = fc.oneof(
      fc.constantFrom('Local', 'LOCAL', 'alojado ', ' local', 'loca', 'alojada', 'produccion', 'hosted', 'true', '1'),
      fc.string({ minLength: 1, maxLength: 12 }),
    ).filter((m) => !['local', 'alojado', 'demo'].includes(m));
    await fc.assert(
      fc.asyncProperty(malEscrito, async (modo) => {
        const r = await arrancar({ DATABASE_URL: URL_PG, FHN_MODO: modo, FHN_ROL: ROL, PUERTO: '0', FHN_HOST: '127.0.0.1' }).then(
          (s) => s,
          (e: unknown) => e as Error,
        );
        if (!(r instanceof Error)) await r.cerrar();
        expect(r).toBeInstanceOf(Error);
        expect((r as Error).message).toMatch(/FHN_MODO/);
      }),
      { seed: 21, numRuns: 8 },
    );
    // La demostración va en su propio tenant: el local no recibe el CAI ni el emisor ficticios.
    await iniciarLocal(pool, { demo: true, rol: ROL });
    const { rows } = await pool.query(
      `SELECT (SELECT count(*)::int FROM fhn_autorizaciones WHERE tenant = 'local') AS cai_local,
              (SELECT count(*)::int FROM api_emisores WHERE tenant = 'local') AS emisor_local,
              (SELECT count(*)::int FROM fhn_autorizaciones WHERE tenant = 'demo') AS cai_demo`,
    );
    expect(rows[0].cai_local).toBe(0);
    expect(rows[0].emisor_local).toBe(0);
    expect(rows[0].cai_demo).toBeGreaterThan(0);
  }, LARGO);

  it('B22: una llave de caja siempre queda atada a un establecimiento y un punto', async () => {
    const { admin } = await tenantListo(SIN_LIMITES);
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.boolean(), async (conEst, conPunto) => {
        const r = await admin('POST', '/v1/llaves', {
          nombre: 'caja', rol: 'caja', ...(conEst ? { establecimiento: '000' } : {}), ...(conPunto ? { puntoEmision: '001' } : {}),
        });
        expect(r.status).toBe(conEst && conPunto ? 201 : 400);
      }),
      { seed: 22, numRuns: 16 },
    );
  }, LARGO);

  it('B23: un período invertido o de más de 366 días se rechaza con 400', async () => {
    const { admin } = await tenantListo(SIN_LIMITES);
    const DIA = 86_400_000;
    const fecha = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: Date.UTC(2020, 0, 1) / DIA, max: Date.UTC(2026, 11, 31) / DIA }),
        fc.oneof(fc.integer({ min: -400, max: -1 }), fc.integer({ min: 0, max: 366 }), fc.integer({ min: 367, max: 3000 })),
        fc.constantFrom('/v1/documentos', '/v1/libro-ventas'),
        async (dia, largo, ruta) => {
          const r = await admin('GET', `${ruta}?desde=${fecha(dia * DIA)}&hasta=${fecha((dia + largo) * DIA)}`);
          expect(r.status).toBe(largo < 0 || largo > 366 ? 400 : 200);
        },
      ),
      { seed: 23, numRuns: 60 },
    );
  }, LARGO);
});
