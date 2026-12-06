/**
 * Piso físico de PostgreSQL en esta máquina: un viaje de ida y vuelta (`SELECT 1`) y una confirmación con escritura
 * durable (INSERT de una fila + COMMIT con fsync). Ninguna emisión puede bajar de un viaje con confirmación.
 *
 *   pnpm --filter @factura-hn/api exec tsx bench/piso-postgres.ts [n=500]
 */
import { performance } from 'node:perf_hooks';
import pg from 'pg';

const N = Number(process.argv.find((a) => a.startsWith('n='))?.slice(2) ?? 500);
const url = process.env.FHN_PG_URL ?? 'postgres://postgres@127.0.0.1:54329/postgres';
const c = new pg.Client({ connectionString: url });
await c.connect();
const medir = async (nombre: string, fn: () => Promise<unknown>) => {
  for (let i = 0; i < 50; i++) await fn();
  const ms: number[] = [];
  for (let i = 0; i < N; i++) {
    const t = performance.now();
    await fn();
    ms.push(performance.now() - t);
  }
  ms.sort((a, b) => a - b);
  const q = (p: number) => +ms[Math.min(ms.length - 1, Math.floor(p * ms.length))]!.toFixed(3);
  console.log(JSON.stringify({ operacion: nombre, n: N, medianaMs: q(0.5), p99Ms: q(0.99) }));
};
await c.query('CREATE TEMP TABLE IF NOT EXISTS piso_tmp (x int)');
await c.query('CREATE TABLE IF NOT EXISTS fhn_banco_piso (id bigserial PRIMARY KEY, datos json)');
const ajustes = await c.query("SELECT name, setting FROM pg_settings WHERE name IN ('fsync','synchronous_commit','wal_sync_method','full_page_writes')");
console.log(JSON.stringify(Object.fromEntries(ajustes.rows.map((r) => [r.name, r.setting]))));
await medir('viaje_select_1', () => c.query('SELECT 1'));
await medir('insert_confirmado_fsync', () => c.query('INSERT INTO fhn_banco_piso (datos) VALUES ($1)', ['{"a":1}']));
await medir('begin_insert_commit_3_viajes', async () => {
  await c.query('BEGIN');
  await c.query('INSERT INTO fhn_banco_piso (datos) VALUES ($1)', ['{"a":1}']);
  await c.query('COMMIT');
});
await c.query('DROP TABLE fhn_banco_piso');
await c.end();
