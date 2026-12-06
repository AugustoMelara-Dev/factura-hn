/**
 * Regresiones de f9fbe7c: en un Postgres administrado (Supabase) los privilegios por defecto exponían tablas,
 * secuencias y funciones de factura-hn a los roles de su API de datos; y el ejemplo de curl de la demostración no
 * daba el total del inicio rápido (L 115.00) y llevaba acentos que Git Bash no manda en UTF-8.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import fc from 'fast-check';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { ejemplosDemo } from '../../src/demo';
import { migrarApi } from '../../src/esquema';
import { cerrarPool, poolPrueba, ROL, tenantListo, URL_PG } from '../ayuda';

afterAll(cerrarPool);
const LARGO = 600_000;
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };
const ROLES_DATOS = ['anon', 'authenticated', 'service_role'] as const;

async function administrar(sql: string) {
  const c = new pg.Client({ connectionString: URL_PG });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

const entorno = fc.record({
  urlApi: fc.constantFrom('https://api.ejemplo.example', 'http://localhost:8787', 'https://demo.ejemplo.example/api'),
  llave: fc.stringMatching(/^[0-9a-f]{12}$/).map((p) => `fhn_test_${p}_${'A'.repeat(43)}`),
  urlMcp: fc.option(fc.constant('https://mcp.ejemplo.example/mcp/fhnmcp_test_x'), { nil: null }),
});
const cuerpoCurl = (curl: string) => /-d '(.*)'$/s.exec(curl)![1]!;

describe.skipIf(!URL_PG)('f9fbe7c: Postgres administrado y ejemplos de la demostración', () => {
  it('B132: tras migrar, ningún rol de la API de datos ni PUBLIC tiene privilegios sobre los objetos fhn_*/api_*', async () => {
    const admin = await poolPrueba();
    // Los roles de la API de datos de Supabase; si faltan, se crean sin login (como en las demás pruebas).
    for (const r of ROLES_DATOS) {
      if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [r])).rowCount) await admin.query(`CREATE ROLE ${r} NOLOGIN`).catch(() => undefined);
    }
    await fc.assert(
      fc.asyncProperty(
        fc.subarray([...ROLES_DATOS], { minLength: 1 }),
        fc.subarray(['TABLES', 'SEQUENCES', 'FUNCTIONS'] as const, { minLength: 1 }),
        async (roles, clases) => {
          const nombre = `fhn_reg_f9fbe7c_${randomBytes(5).toString('hex')}`;
          await administrar(`CREATE DATABASE ${nombre}`);
          const u = new URL(URL_PG!);
          u.pathname = `/${nombre}`;
          const p = new pg.Pool({ connectionString: u.toString(), max: 2 });
          try {
            // Como en Supabase: lo nuevo del esquema se les da a esos roles por defecto.
            for (const clase of clases) {
              const privilegio = clase === 'FUNCTIONS' ? 'EXECUTE' : 'ALL';
              await p.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ${privilegio} ON ${clase} TO ${roles.join(', ')}`);
            }
            await migrarApi(p, ROL);
            for (const r of roles) {
              const { rows } = await p.query<{ objeto: string }>(
                `SELECT c.relname AS objeto FROM pg_class c
                  WHERE c.relnamespace = 'public'::regnamespace AND (c.relname LIKE 'fhn\\_%' OR c.relname LIKE 'api\\_%')
                    AND ((c.relkind IN ('r', 'p', 'v', 'm') AND has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE'))
                      OR (c.relkind = 'S' AND has_sequence_privilege($1, c.oid, 'USAGE, SELECT, UPDATE')))
                 UNION ALL
                 SELECT p.oid::regprocedure::text FROM pg_proc p
                  WHERE p.pronamespace = 'public'::regnamespace AND (p.proname LIKE 'fhn\\_%' OR p.proname LIKE 'api\\_%')
                    AND has_function_privilege($1, p.oid, 'EXECUTE')`,
                [r],
              );
              expect(rows.map((f) => f.objeto), r).toEqual([]);
            }
            // PUBLIC tampoco ejecuta las funciones; el rol de la aplicación conserva la autenticación.
            const publicas = (await p.query<{ f: string }>(
              `SELECT p.oid::regprocedure::text AS f FROM pg_proc p
                WHERE p.pronamespace = 'public'::regnamespace AND (p.proname LIKE 'fhn\\_%' OR p.proname LIKE 'api\\_%')
                  AND EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')`,
            )).rows;
            expect(publicas.map((f) => f.f)).toEqual([]);
            expect((await p.query("SELECT has_function_privilege($1, 'fhn_api_autenticar(text)', 'EXECUTE') AS puede", [ROL])).rows[0].puede).toBe(true);
          } finally {
            await p.end();
            await administrar(`DROP DATABASE IF EXISTS ${nombre} WITH (FORCE)`);
          }
        },
      ),
      { seed: 132, numRuns: 4 },
    );
  }, LARGO);

  it('B133: la venta del ejemplo de curl, emitida tal cual, da el total del inicio rápido: L 115.00', async () => {
    // Ejemplo: el cuerpo es fijo; solo varían la llave y las URL del entorno.
    const { admin } = await tenantListo(SIN_LIMITES);
    await fc.assert(
      fc.asyncProperty(entorno, async (o) => {
        const r = await admin('POST', '/v1/documentos', JSON.parse(cuerpoCurl(ejemplosDemo(o).curl)), { 'idempotency-key': randomUUID() });
        expect(r.status).toBe(201);
        expect(Number(((await r.json()) as { documento: { totales: { total: number | string } } }).documento.totales.total)).toBe(115);
      }),
      { seed: 133, numRuns: 5 },
    );
  }, LARGO);
});

describe('f9fbe7c: ejemplo de curl de la demostración', () => {
  it('B134: el cuerpo del ejemplo de curl es ASCII imprimible (Git Bash en Windows no manda la línea en UTF-8)', () => {
    fc.assert(
      fc.property(entorno, (o) => {
        expect(cuerpoCurl(ejemplosDemo(o).curl)).toMatch(/^[\x20-\x7e]+$/);
      }),
      { seed: 134, numRuns: 50 },
    );
  });
});
