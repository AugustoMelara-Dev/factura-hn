#!/usr/bin/env node
/**
 * Corre pruebas de regresión en otro commit: extrae ese commit en una carpeta temporal (git archive), instala las
 * dependencias de ese commit, copia allí las pruebas pedidas y las corre con vitest. Sirve para demostrar que una
 * prueba falla en el commit anterior a una corrección y pasa en el actual.
 *
 *   node verificacion/regresiones/correr-en-commit.mjs <commit> <paquete> <archivo> [más archivos…]
 *
 * <paquete> es la carpeta en packages/ (core, sqlite, postgres, api…). Cada archivo se copia a la misma ruta dentro
 * del paquete en la copia temporal (o a test/regresiones/ si viene de fuera del paquete), para que sus imports
 * relativos resuelvan igual que hoy. Solo se corren los *.test.*; los demás (ayudas compartidas) solo se copian.
 * Imprime una línea JSON por prueba: { commit, prueba, paso, cola } y sale con 0 aunque fallen (el que llama decide
 * qué esperaba). FHN_PROP_SEMILLA y FHN_PROP_CORRIDAS se pasan tal cual. Si hay FHN_PG_URL, cada corrida usa una base
 * nueva en ese servidor (`fhn_reg_<azar>`), que se borra al final: el esquema de un commit viejo no puede compartir
 * base con el actual.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const [commitPedido, paquete, ...pruebas] = process.argv.slice(2);
if (!commitPedido || !paquete || pruebas.length === 0) {
  console.error('Uso: correr-en-commit.mjs <commit> <paquete> <archivo>…');
  process.exit(2);
}
const raiz = resolve(new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
// Solo pnpm necesita la shell en Windows (es un .cmd). git y tar van sin shell: cmd.exe se come el «^» de «<hash>^» y
// se correría el commit de la corrección en vez de su padre.
const correr = (cmd, args, cwd, extra = {}) =>
  spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' && cmd === 'pnpm', env: { ...process.env, ...extra } });

/** Corre SQL de administración con el pg del monorepo, sin depender de psql. */
async function admin(sql) {
  const { default: pg } = await import(new URL('../../packages/postgres/node_modules/pg/lib/index.js', import.meta.url).href);
  const c = new pg.Client({ connectionString: process.env.FHN_PG_URL });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}
const resuelto = correr('git', ['rev-parse', '--verify', `${commitPedido}^{commit}`], raiz);
if (resuelto.status !== 0) {
  console.error(`No existe el commit ${commitPedido}: ${resuelto.stderr}`);
  process.exit(2);
}
const commit = resuelto.stdout.trim();

let urlPg;
let base;
if (process.env.FHN_PG_URL) {
  base = `fhn_reg_${randomBytes(5).toString('hex')}`;
  await admin(`CREATE DATABASE ${base}`);
  const u = new URL(process.env.FHN_PG_URL);
  u.pathname = `/${base}`;
  urlPg = u.toString();
}

const temporal = mkdtempSync(join(tmpdir(), 'fhn-regresion-'));
const dir = join(temporal, 'repo');
mkdirSync(dir, { recursive: true });
const alta = correr('git', ['archive', '--format=tar', '-o', join(temporal, 'repo.tar'), commit], raiz);
// Rutas relativas: el tar de GNU lee «C:» como un servidor remoto.
const extraer = alta.status === 0 ? correr('tar', ['-xf', '../repo.tar'], dir) : alta;
if (extraer.status !== 0) {
  console.error(alta.stderr || extraer.stderr);
  rmSync(temporal, { recursive: true, force: true });
  if (base) await admin(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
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
    mkdirSync(dirname(fcDestino), { recursive: true });
    symlinkSync(realpathSync(join(raiz, 'packages', 'core', 'node_modules', 'fast-check')), fcDestino, 'junction');
  }
  const raizPaquete = join(raiz, 'packages', paquete);
  const copiados = pruebas.map((p) => {
    const archivo = resolve(p);
    if (!existsSync(archivo)) throw new Error(`No existe ${archivo}`);
    const rel = relative(raizPaquete, archivo);
    const relDestino = rel.startsWith('..') || isAbsolute(rel) ? join('test', 'regresiones', basename(archivo)) : rel;
    const destino = join(dir, 'packages', paquete, relDestino);
    mkdirSync(dirname(destino), { recursive: true });
    copyFileSync(archivo, destino);
    return relDestino.split('\\').join('/');
  });
  for (const rel of copiados.filter((r) => /\.test\.[cm]?[jt]s$/.test(r))) {
    const r = correr('pnpm', ['exec', 'vitest', 'run', rel], join(dir, 'packages', paquete), urlPg ? { FHN_PG_URL: urlPg } : {});
    const salida = `${r.stdout}\n${r.stderr}`;
    const cola = salida.split('\n').filter((l) => /✓|×|FAIL|Tests|Seed|seed|Counterexample|Error/.test(l)).slice(-12);
    console.log(JSON.stringify({ commit: commitPedido, resuelto: commit, prueba: rel, paso: r.status === 0, cola }));
  }
} finally {
  rmSync(temporal, { recursive: true, force: true });
  if (base) await admin(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
}
