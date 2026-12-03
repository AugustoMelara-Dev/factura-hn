#!/usr/bin/env node
/**
 * Corre pruebas de regresión en otro commit: crea un checkout temporal (git worktree, sin rama), instala las
 * dependencias de ese commit, copia allí las pruebas pedidas y las corre con vitest. Sirve para demostrar que una
 * prueba falla en el commit anterior a una corrección y pasa en el actual.
 *
 *   node verificacion/regresiones/correr-en-commit.mjs <commit> <paquete> <prueba.test.ts> [más pruebas…]
 *
 * <paquete> es la carpeta en packages/ (core, sqlite, postgres, api…). Cada prueba se copia a
 * packages/<paquete>/test/regresiones/ del checkout temporal. Imprime una línea JSON por prueba:
 * { commit, prueba, paso } y sale con 0 aunque fallen (el que llama decide qué esperaba). FHN_PROP_SEMILLA y
 * FHN_PROP_CORRIDAS se pasan tal cual. Si hay FHN_PG_URL, cada corrida usa una base nueva en ese servidor
 * (`fhn_reg_<azar>`), que se borra al final: el esquema de un commit viejo no puede compartir base con el actual.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

const [commit, paquete, ...pruebas] = process.argv.slice(2);
if (!commit || !paquete || pruebas.length === 0) {
  console.error('Uso: correr-en-commit.mjs <commit> <paquete> <prueba.test.ts>…');
  process.exit(2);
}
const raiz = resolve(new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const correr = (cmd, args, cwd, extra = {}) =>
  spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32', env: { ...process.env, ...extra } });

/** Corre SQL de administración con el pg del monorepo, sin depender de psql. */
async function admin(sql) {
  const { default: pg } = await import(new URL('../../packages/postgres/node_modules/pg/lib/index.js', import.meta.url).href);
  const c = new pg.Client({ connectionString: process.env.FHN_PG_URL });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}
let urlPg;
let base;
if (process.env.FHN_PG_URL) {
  base = `fhn_reg_${randomBytes(5).toString('hex')}`;
  await admin(`CREATE DATABASE ${base}`);
  const u = new URL(process.env.FHN_PG_URL);
  u.pathname = `/${base}`;
  urlPg = u.toString();
}

const dir = join(mkdtempSync(join(tmpdir(), 'fhn-regresion-')), 'repo');
const alta = correr('git', ['worktree', 'add', '--detach', dir, commit], raiz);
if (alta.status !== 0) {
  console.error(alta.stderr);
  process.exit(2);
}
try {
  const inst = correr('pnpm', ['install', '--frozen-lockfile', '--prefer-offline', '--ignore-scripts'], dir);
  if (inst.status !== 0) throw new Error(`pnpm install en ${commit}: ${inst.stderr.slice(-2000)}`);
  // Las pruebas de api, mcp y adaptadores importan los paquetes compilados del monorepo.
  const build = correr('pnpm', ['-r', '--filter', './packages/*', 'build'], dir);
  if (build.status !== 0) console.error(`Aviso: el build de ${commit} falló; se corren las pruebas igual.\n${build.stdout.slice(-1500)}`);
  // En commits viejos el paquete puede no tener fast-check: se enlaza el de hoy (misma versión que corre en main).
  const fcDestino = join(dir, 'packages', paquete, 'node_modules', 'fast-check');
  if (!existsSync(fcDestino)) {
    mkdirSync(join(dir, 'packages', paquete, 'node_modules'), { recursive: true });
    symlinkSync(realpathSync(join(raiz, 'packages', 'core', 'node_modules', 'fast-check')), fcDestino, 'junction');
  }
  const destino = join(dir, 'packages', paquete, 'test', 'regresiones');
  mkdirSync(destino, { recursive: true });
  for (const p of pruebas) {
    const archivo = resolve(p);
    if (!existsSync(archivo)) throw new Error(`No existe ${archivo}`);
    copyFileSync(archivo, join(destino, basename(archivo)));
    const r = correr('pnpm', ['exec', 'vitest', 'run', `test/regresiones/${basename(archivo)}`], join(dir, 'packages', paquete), urlPg ? { FHN_PG_URL: urlPg } : {});
    const salida = `${r.stdout}\n${r.stderr}`;
    console.log(JSON.stringify({ commit, prueba: basename(archivo), paso: r.status === 0, cola: salida.split('\n').filter((l) => /✓|×|FAIL|Tests|Seed|seed|Counterexample|Error/.test(l)).slice(-12) }));
  }
} finally {
  correr('git', ['worktree', 'remove', '--force', dir], raiz);
  rmSync(dir, { recursive: true, force: true });
  if (base) await admin(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
}
