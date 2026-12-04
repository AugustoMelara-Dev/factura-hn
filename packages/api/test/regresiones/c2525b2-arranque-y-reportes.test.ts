/**
 * Regresiones de c2525b2 (seguridad, reportes acotados y API con rol propio). Cada `it` es un defecto del commit
 * anterior (746c60b). Las pruebas de arranque usan una base nueva por corrida en el mismo servidor, así ven una
 * instalación nueva tanto hoy como en el commit anterior.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import fc from 'fast-check';
import pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrarApi } from '../../src/esquema';
import { crearLlaveOperador, crearTenant } from '../../src/operador';
import { arrancar } from '../../src/servidor';
import { CofreSecretos, despacharWebhooks } from '../../src/webhooks';
import { cerrarPool, poolPrueba, ROL, tenantListo, URL_PG, venta } from '../ayuda';

const conBase = describe.skipIf(!URL_PG);
afterAll(cerrarPool);
const LARGO = 600_000;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- cuerpos JSON de la API sin tipar en la prueba
const json = async (r: Response) => (await r.json()) as any;
const COFRE = new CofreSecretos(Buffer.alloc(32, 9).toString('base64'));
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LLAVE = /fhn_(?:(?:live|test)_)?([0-9a-f]{12})_[A-Za-z0-9_-]+/g;
const BASE = { PUERTO: '0', FHN_HOST: '127.0.0.1', FHN_ROL: ROL };

async function administrar(sql: string) {
  const c = new pg.Client({ connectionString: URL_PG });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}
/** Una base nueva en el servidor de pruebas; `url(usuario)` se conecta a ella como ese usuario. */
async function baseNueva() {
  const nombre = `fhn_reg_c2525b2_${randomBytes(5).toString('hex')}`;
  await administrar(`CREATE DATABASE ${nombre}`);
  const url = (usuario?: string) => {
    const u = new URL(URL_PG!);
    u.pathname = `/${nombre}`;
    if (usuario) u.username = usuario;
    return u.toString();
  };
  return { url, borrar: () => administrar(`DROP DATABASE IF EXISTS ${nombre} WITH (FORCE)`) };
}
type Arrancado = Awaited<ReturnType<typeof arrancar>>;
const intentarArrancar = (env: NodeJS.ProcessEnv) => arrancar(env).then((s): Arrancado | Error => s, (e: unknown) => e as Error);

let salida: string[];
beforeEach(() => {
  salida = [];
  for (const m of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void salida.push(a.map(String).join(' ')));
  }
});
afterEach(() => vi.restoreAllMocks());

conBase('c2525b2: arranque, llaves de la consola, reportes y entregas', () => {
  it('B60: un reporte de período con más documentos que el tope se rechaza (422) antes de armarse en memoria', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 6 }), fc.constantFrom('/v1/libro-ventas', '/v1/libro-ventas?formato=csv', '/v1/exportacion', '/v1/exportacion?formato=txt'), async (maximo, n, ruta) => {
        const { admin } = await tenantListo({ ...SIN_LIMITES, maxDocumentosReporte: maximo } as Record<string, unknown>);
        let fecha = '';
        for (let i = 0; i < n; i++) {
          const r = await admin('POST', '/v1/documentos', venta(`${i + 1}.00`), { 'idempotency-key': randomUUID() });
          expect(r.status).toBe(201);
          fecha = (await json(r)).documento.fechaEmision;
        }
        const r = await admin('GET', `${ruta}${ruta.includes('?') ? '&' : '?'}desde=${fecha}&hasta=${fecha}`);
        const cuerpo = await r.text();
        expect(r.status).toBe(n > maximo ? 422 : 200);
        if (n > maximo) expect(JSON.parse(cuerpo).error.codigo).toBe('PERIODO_DEMASIADO_GRANDE');
      }),
      { seed: 60, numRuns: 10 },
    );
  }, LARGO);

  it('B64: con un dueño para migrar, la API corre como un rol LOGIN que no es superusuario ni dueño de las tablas', async () => {
    const b = await baseNueva();
    const login = `fhn_api_reg_${randomBytes(4).toString('hex')}`;
    let s: Arrancado | Error | null = null;
    try {
      s = await intentarArrancar({ ...BASE, DATABASE_URL: b.url(login), FHN_MIGRAR_URL: b.url(), FHN_MODO: 'local' });
      expect(s, s instanceof Error ? s.message : '').not.toBeInstanceOf(Error);
      const c = new pg.Client({ connectionString: b.url() });
      await c.connect();
      try {
        // Todas las conexiones del servidor a esta base: ninguna es del dueño ni de un superusuario.
        const { rows } = await c.query<{ usename: string; rolsuper: boolean; rolbypassrls: boolean }>(
          `SELECT a.usename, r.rolsuper, r.rolbypassrls FROM pg_stat_activity a JOIN pg_roles r ON r.rolname = a.usename
            WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()`,
        );
        expect(rows.length).toBeGreaterThan(0);
        for (const f of rows) expect(f).toEqual({ usename: login, rolsuper: false, rolbypassrls: false });
      } finally {
        await c.end();
      }
    } finally {
      if (s && !(s instanceof Error)) await s.cerrar();
      await b.borrar();
      await administrar(`DROP ROLE IF EXISTS ${login}`);
    }
  }, LARGO);

  it('B67: el arranque en modo local nunca imprime una llave del tenant local', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(undefined, 'local'), fc.constantFrom(undefined, '1'), async (modo, demo) => {
        salida.length = 0;
        const b = await baseNueva();
        try {
          const s = await intentarArrancar({ ...BASE, DATABASE_URL: b.url(), ...(modo ? { FHN_MODO: modo } : {}), ...(demo ? { FHN_DEMO: demo } : {}) });
          expect(s, s instanceof Error ? s.message : '').not.toBeInstanceOf(Error);
          await (s as Arrancado).cerrar();
          const prefijos = [...salida.join('\n').matchAll(LLAVE)].map((m) => m[1]!);
          const c = new pg.Client({ connectionString: b.url() });
          await c.connect();
          try {
            await c.query('BEGIN');
            await c.query("SELECT set_config('factura_hn.tenant', 'local', true)");
            const { rows } = await c.query("SELECT prefijo FROM api_llaves WHERE tenant = 'local' AND prefijo = ANY($1)", [prefijos]);
            await c.query('ROLLBACK');
            expect(rows).toEqual([]);
          } finally {
            await c.end();
          }
        } finally {
          await b.borrar();
        }
      }),
      { seed: 67, numRuns: 4 },
    );
  }, LARGO);

  it('B68: sin FHN_MODO avisa y no arranca en modo local si la base tiene tenants de otros negocios', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9]{2,10}$/), { minLength: 1, maxLength: 3 }), async (nombres) => {
        salida.length = 0;
        const b = await baseNueva();
        try {
          const p = new pg.Pool({ connectionString: b.url(), max: 2 });
          try {
            await migrarApi(p, ROL);
            for (const n of nombres) await crearTenant(p, { tenant: `negocio-${n}`, nombre: n });
          } finally {
            await p.end();
          }
          const s = await intentarArrancar({ ...BASE, DATABASE_URL: b.url() });
          if (!(s instanceof Error)) await s.cerrar();
          expect(s).toBeInstanceOf(Error);
          for (const n of nombres) expect((s as Error).message).toContain(`negocio-${n}`);
          expect(salida.join('\n')).toMatch(/FHN_MODO/);
        } finally {
          await b.borrar();
        }
      }),
      { seed: 68, numRuns: 4 },
    );
  }, LARGO);

  it('B69: la consola no crea una llave para un tenant que no existe y lo dice', async () => {
    const pool = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9-]{2,20}$/), fc.constantFrom('admin' as const, 'caja' as const), async (n, rol) => {
        const tenant = `no-existe-${n}-${randomBytes(3).toString('hex')}`;
        const r = await crearLlaveOperador(pool, { tenant, rol, nombre: 'x', ...(rol === 'caja' ? { establecimiento: '000', puntoEmision: '001' } : {}) })
          .then(() => null, (e: unknown) => e as Error);
        expect(r).toBeInstanceOf(Error);
        expect(r!.message).toMatch(/no existe/);
      }),
      { seed: 69, numRuns: 30 },
    );
  }, LARGO);

  it('B72: el id de cada entrega es un UUID, no la secuencia global de la instalación', async () => {
    const pool = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 2 }), fc.integer({ min: 1, max: 3 }), async (tenants, emisiones) => {
        const vistos: Array<{ cabecera: string | null; cuerpo: string }> = [];
        const nombres: string[] = [];
        const urls = new Set<string>();
        for (let t = 0; t < tenants; t++) {
          const { admin, tenant } = await tenantListo({ cofre: COFRE });
          nombres.push(tenant);
          const url = `http://127.0.0.1:9/b72-${tenant}`;
          urls.add(url);
          expect((await admin('POST', '/v1/webhooks', { url, eventos: ['documento.emitido'] })).status).toBe(201);
          for (let i = 0; i < emisiones; i++) expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
        }
        const fetchFalso = (async (url: string, init: RequestInit) => {
          if (urls.has(url)) vistos.push({ cabecera: new Headers(init.headers).get('x-facturahn-entrega'), cuerpo: String(init.body) });
          return new Response(null, { status: 200 });
        }) as unknown as typeof fetch;
        await despacharWebhooks({ pool, rol: ROL, cofre: COFRE, permitirRedInterna: true, fetch: fetchFalso, soloTenants: nombres } as Parameters<typeof despacharWebhooks>[0]);
        expect(vistos).toHaveLength(tenants * emisiones);
        for (const v of vistos) {
          expect(v.cabecera).toMatch(UUID);
          expect(JSON.parse(v.cuerpo).id).toBe(v.cabecera);
        }
        expect(new Set(vistos.map((v) => v.cabecera)).size).toBe(vistos.length);
      }),
      { seed: 72, numRuns: 5 },
    );
  }, LARGO);
});
