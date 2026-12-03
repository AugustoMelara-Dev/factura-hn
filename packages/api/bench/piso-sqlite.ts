/**
 * Piso físico de SQLite (node:sqlite, WAL) en esta máquina: una transacción de escritura mínima
 * (BEGIN IMMEDIATE + INSERT + COMMIT) con la sincronización por defecto del adaptador.
 *
 *   pnpm --filter @factura-hn/api exec tsx bench/piso-sqlite.ts [n=2000]
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const N = Number(process.argv.find((a) => a.startsWith('n='))?.slice(2) ?? 2000);
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const dir = mkdtempSync(join(tmpdir(), 'fhn-piso-'));
const db = new DatabaseSync(join(dir, 'piso.db'));
db.exec('PRAGMA journal_mode = WAL');
console.log(JSON.stringify({ synchronous: db.prepare('PRAGMA synchronous').get() }));
db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, datos TEXT)');
const ins = db.prepare('INSERT INTO t (datos) VALUES (?)');
const medir = (nombre: string, fn: () => void) => {
  for (let i = 0; i < 100; i++) fn();
  const ms: number[] = [];
  for (let i = 0; i < N; i++) {
    const t = performance.now();
    fn();
    ms.push(performance.now() - t);
  }
  ms.sort((a, b) => a - b);
  const q = (p: number) => +ms[Math.min(ms.length - 1, Math.floor(p * ms.length))]!.toFixed(4);
  console.log(JSON.stringify({ operacion: nombre, n: N, medianaMs: q(0.5), p99Ms: q(0.99) }));
};
const datos = JSON.stringify({ a: 'x'.repeat(1500) });
medir('transaccion_minima', () => {
  db.exec('BEGIN IMMEDIATE');
  ins.run(datos);
  db.exec('COMMIT');
});
medir('prepare_por_llamada', () => {
  db.prepare('SELECT datos FROM t WHERE id = ?').get(1);
});
db.close();
rmSync(dir, { recursive: true, force: true });
