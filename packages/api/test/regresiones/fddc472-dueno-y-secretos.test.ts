/**
 * Regresiones de fddc472: con un dueño sin superusuario y RLS forzada, la revisión «un solo negocio» del modo local
 * no veía tenants ajenos sin llaves y arrancaba igual; la revisión de datos reales de la demostración leía tablas
 * homónimas de otro esquema del search_path (las temporales van primero) y daba un falso «vacío»; y los secretos de
 * webhook `plano:` nunca se recifraban al activar FHN_CLAVE_CIFRADO.
 *
 * Cada corrida usa un esquema nuevo de la base de pruebas (`search_path` en la URL), como `arranque.test.ts`.
 */
import { randomBytes } from 'node:crypto';
import fc from 'fast-check';
import pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrarApi } from '../../src/esquema';
import { crearTenant, datosRealesEnBase } from '../../src/operador';
import { arrancar } from '../../src/servidor';
import { CofreSecretos } from '../../src/webhooks';
import { cerrarPool, poolPrueba, ROL, tenantListo, URL_PG } from '../ayuda';

const LARGO = 600_000;
const hex = () => randomBytes(4).toString('hex');
const base = { PUERTO: '0', FHN_HOST: '127.0.0.1' };
const esquemas: string[] = [];
const roles: string[] = [];
const pools: pg.Pool[] = [];

beforeEach(() => {
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  for (const p of pools) await p.end().catch(() => undefined);
  if (URL_PG) {
    const p = await poolPrueba();
    for (const e of esquemas) await p.query(`DROP SCHEMA IF EXISTS ${e} CASCADE`).catch(() => undefined);
    for (const r of roles) {
      await p.query(`DROP OWNED BY ${r}`).catch(() => undefined);
      await p.query(`DROP ROLE IF EXISTS ${r}`).catch(() => undefined);
    }
  }
  await cerrarPool();
});

/** URL de la base de pruebas con un esquema nuevo (de `dueno`, si se da) y, si se pide, otro usuario. */
async function esquemaNuevo(dueno?: string) {
  const nombre = `prueba_fddc472_${hex()}`;
  await (await poolPrueba()).query(`CREATE SCHEMA ${nombre}${dueno ? ` AUTHORIZATION ${dueno}` : ''}; GRANT USAGE ON SCHEMA ${nombre} TO PUBLIC`);
  esquemas.push(nombre);
  const url = (usuario?: string) => {
    const u = new URL(URL_PG!);
    if (usuario) u.username = usuario;
    u.searchParams.set('options', `-c search_path=${nombre}`);
    return u.toString();
  };
  return Object.assign(url, { esquema: nombre });
}
const nuevoPool = (url: string, max = 2) => {
  const p = new pg.Pool({ connectionString: url, max });
  pools.push(p);
  return p;
};

describe.skipIf(!URL_PG)('fddc472: dueño sin superusuario, datos reales y secretos en claro', () => {
  it('B178: en modo local con un dueño sin BYPASSRLS, un tenant ajeno activo sin llaves impide arrancar; inactivo, no', async () => {
    const p = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ nombre: fc.stringMatching(/^[a-z][a-z0-9-]{2,15}$/), activo: fc.boolean() }), { minLength: 1, maxLength: 3 }),
        async (ajenos) => {
          const sufijo = hex();
          const [dueno, app, login] = [`fhn_dueno_${sufijo}`, `fhn_app_${sufijo}`, `fhn_api_${sufijo}`];
          roles.push(login, app, dueno);
          await p.query(`CREATE ROLE ${dueno} LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS`);
          const url = await esquemaNuevo(dueno);
          const env = { ...base, DATABASE_URL: url(login), FHN_MIGRAR_URL: url(dueno), FHN_ROL: app, FHN_MODO: 'local' };
          // Primer arranque: migra con el dueño y prepara el tenant local.
          await (await arrancar(env)).cerrar();
          // Otros negocios en la misma base, sin llaves (los inserta un superusuario, como una base heredada).
          const tenants = ajenos.map((a, i) => ({ ...a, tenant: `${a.nombre}-${i}` }));
          for (const t of tenants) {
            await p.query(`INSERT INTO ${url.esquema}.api_tenants (tenant, nombre, activo) VALUES ($1, $1, $2)`, [t.tenant, t.activo]);
          }
          const error = await arrancar(env).then(async (s) => {
            await s.cerrar();
            return null;
          }, (e: Error) => e.message);
          // Sin error, el arranque siguió con negocios ajenos (se compara la cadena vacía para que la falla sea legible).
          if (tenants.some((t) => t.activo)) expect(error ?? '', JSON.stringify(tenants)).toMatch(/otros negocios|FHN_MODO=alojado/);
          else expect(error).toBeNull();
        },
      ),
      { seed: 178, numRuns: 6 },
    );
  }, LARGO);

  it('B182: una tabla temporal homónima en la misma sesión no oculta los datos reales del esquema', async () => {
    // Hay al menos un negocio real en el esquema de la base de pruebas.
    await tenantListo();
    const TABLAS = [
      'api_tenants', 'api_llaves', 'api_emisores', 'api_idempotencia', 'api_webhooks', 'api_entregas', 'api_uso', 'api_bitacora',
      'fhn_documentos', 'fhn_autorizaciones', 'fhn_series', 'fhn_eventos', 'api_demo_entornos', 'api_webhooks_tenants',
    ];
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 3 }), async (demos) => {
        // Una sola conexión: las tablas temporales viven en la sesión que luego usa la revisión.
        const pool = nuevoPool(URL_PG!, 1);
        try {
          for (const t of TABLAS) await pool.query(`CREATE TEMP TABLE ${t} (tenant text, cai text, datos jsonb, modo text)`);
          // Lo que se ve en las temporales parece una base solo de demostración.
          for (let i = 0; i < demos; i++) {
            const tenant = `demo-${i}`;
            await pool.query("INSERT INTO api_tenants (tenant, modo) VALUES ($1, 'prueba')", [tenant]);
            await pool.query('INSERT INTO api_demo_entornos (tenant) VALUES ($1)', [tenant]);
            await pool.query("INSERT INTO fhn_autorizaciones (tenant, cai) VALUES ($1, 'DEMO00-NO-VALIDO-000000')", [tenant]);
          }
          expect((await datosRealesEnBase(pool)).length).toBeGreaterThan(0);
        } finally {
          await pool.end();
          pools.splice(pools.indexOf(pool), 1);
        }
      }),
      { seed: 182, numRuns: 4 },
    );
  }, LARGO);

  it('B183: al arrancar con FHN_CLAVE_CIFRADO, los secretos `plano:` (actual y anterior) quedan cifrados y se leen igual', async () => {
    const texto = fc.stringMatching(/^[A-Za-z0-9_-]{1,40}$/);
    await fc.assert(
      fc.asyncProperty(fc.array(fc.record({ secreto: texto, anterior: fc.option(texto, { nil: null }) }), { minLength: 1, maxLength: 4 }), async (webhooks) => {
        const url = await esquemaNuevo();
        const pool = nuevoPool(url());
        await migrarApi(pool, ROL);
        const tenant = `t-${hex()}`;
        await crearTenant(pool, { tenant, nombre: tenant });
        for (const [i, w] of webhooks.entries()) {
          await pool.query(
            `INSERT INTO api_webhooks (tenant, url, secreto, secreto_anterior, anterior_hasta, eventos)
             VALUES ($1, $2, $3, $4, $5, '{documento.emitido}')`,
            [tenant, `https://ejemplo.example/b183-${i}`, `plano:${w.secreto}`, w.anterior === null ? null : `plano:${w.anterior}`,
              w.anterior === null ? null : new Date('2099-01-01T00:00:00Z')],
          );
        }
        const clave = randomBytes(32).toString('base64');
        const cofre = new CofreSecretos(clave);
        const s = await arrancar({ ...base, DATABASE_URL: url(), FHN_ROL: ROL, FHN_MODO: 'alojado', FHN_CLAVE_CIFRADO: clave });
        await s.cerrar();
        const filas = (await pool.query<{ url: string; secreto: string; secreto_anterior: string | null }>(
          'SELECT url, secreto, secreto_anterior FROM api_webhooks ORDER BY url',
        )).rows;
        expect(filas).toHaveLength(webhooks.length);
        filas.forEach((f, i) => {
          const w = webhooks[i]!;
          expect(f.secreto, f.url).toMatch(/^gcm:/);
          expect(cofre.leer(f.secreto)).toBe(w.secreto);
          if (w.anterior === null) expect(f.secreto_anterior).toBeNull();
          else {
            expect(f.secreto_anterior, f.url).toMatch(/^gcm:/);
            expect(cofre.leer(f.secreto_anterior!)).toBe(w.anterior);
          }
        });
      }),
      { seed: 183, numRuns: 5 },
    );
  }, LARGO);
});
