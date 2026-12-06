#!/usr/bin/env node
/**
 * Corre las campañas caras de propiedades (Postgres, API y MCP) en varios procesos a la vez.
 *
 *   FHN_PG_URL=postgres://postgres@127.0.0.1:54329/postgres node verificacion/propiedades/correr-campanas.mjs [concurrencia]
 *
 * Cada trabajo es un proceso de vitest con su propia semilla y su propia base (`fhn_p_<campaña>_<n>`, se crea al
 * empezar y se borra al terminar), para que los tenants, la cola de webhooks y las sesiones de un proceso no se mezclen
 * con los de otro. Cada proceso agrega su línea a `resultados/<campaña>.jsonl` (casos, semilla y resultado).
 *
 * Las propiedades y sus garantías son las mismas que con un solo proceso: cada caso usa transacciones durables, RLS y
 * los mismos bloqueos. Solo cambia cuántos casos corren a la vez. Con 11 procesos, en una máquina con Postgres en
 * Docker con 4 CPU, la equivalencia pasa de unos 3 casos por segundo a unos 27.
 *
 * Variables:
 * - `FHN_PG_URL`: servidor de pruebas (cualquier base; se usa para crear y borrar las de cada trabajo).
 * - `FHN_CAMPANAS`: JSON con las campañas a correr (por omisión, las cuatro de abajo).
 */
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const RESULTADOS = join(RAIZ, 'verificacion', 'propiedades', 'resultados');
const URL_PG = process.env.FHN_PG_URL;
if (!URL_PG) {
  console.error('Falta FHN_PG_URL.');
  process.exit(2);
}
const concurrencia = Number(process.argv[2] ?? 11);

// `corridas` es FHN_PROP_CORRIDAS: cada propiedad cara corre una fracción (ver core/test/propiedades/config.ts), de modo
// que cada trabajo hace 5 000 casos.
const campanas = process.env.FHN_CAMPANAS
  ? JSON.parse(process.env.FHN_CAMPANAS)
  : [
      { id: 'equivalencia-postgres', paquete: 'postgres', archivo: 'test/propiedades/equivalencia.prop.test.ts', filtro: 'reinicio con otro pool', corridas: 50000, semilla: 20261500, trabajos: 20 },
      { id: 'correlativos-postgres', paquete: 'postgres', archivo: 'test/propiedades/correlativos.prop.test.ts', filtro: 'varios pools', corridas: 20000, semilla: 20261600, trabajos: 20 },
      { id: 'aislamiento-api', paquete: 'api', archivo: 'test/propiedades/aislamiento.prop.test.ts', filtro: 'aislamiento', corridas: 100000, semilla: 20261700, trabajos: 20 },
      { id: 'aislamiento-mcp', paquete: 'mcp', archivo: 'test/propiedades/aislamiento.prop.test.ts', filtro: 'aislamiento', corridas: 100000, semilla: 20261800, trabajos: 20 },
    ];

const cola = campanas.flatMap((c) =>
  Array.from({ length: c.trabajos }, (_, i) => ({ ...c, semilla: c.semilla + i + 1, base: `fhn_p_${c.id.replace(/-/g, '_')}_${i + 1}` })),
);

async function admin(sql) {
  const { default: pg } = await import(new URL('../../packages/postgres/node_modules/pg/lib/index.js', import.meta.url).href);
  const c = new pg.Client({ connectionString: URL_PG });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

const urlDe = (base) => {
  const u = new URL(URL_PG);
  u.pathname = `/${base}`;
  return u.toString();
};

async function correr(t) {
  await admin(`DROP DATABASE IF EXISTS ${t.base} WITH (FORCE)`);
  await admin(`CREATE DATABASE ${t.base}`);
  const inicio = Date.now();
  const informe = join(RESULTADOS, `${t.id}.jsonl`);
  const codigo = await new Promise((listo) => {
    const p = spawn(process.execPath, [join(RAIZ, 'node_modules', 'vitest', 'vitest.mjs'), 'run', t.archivo, '-t', t.filtro], {
      cwd: join(RAIZ, 'packages', t.paquete),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FHN_PG_URL: urlDe(t.base), FHN_PROP_CORRIDAS: String(t.corridas), FHN_PROP_SEMILLA: String(t.semilla), FHN_PROP_INFORME: informe },
    });
    const salida = [];
    p.stdout.on('data', (d) => salida.push(d));
    p.stderr.on('data', (d) => salida.push(d));
    p.on('close', (c) => {
      if (c !== 0) console.error(Buffer.concat(salida).toString().slice(-4000));
      listo(c);
    });
  });
  await admin(`DROP DATABASE IF EXISTS ${t.base} WITH (FORCE)`).catch(() => undefined);
  console.log(`${t.id} semilla ${t.semilla}: ${codigo === 0 ? 'ok' : `FALLÓ (código ${codigo})`} en ${Math.round((Date.now() - inicio) / 1000)} s`);
  return codigo === 0;
}

mkdirSync(RESULTADOS, { recursive: true });
let siguiente = 0;
let fallos = 0;
await Promise.all(
  Array.from({ length: concurrencia }, async () => {
    while (siguiente < cola.length) if (!(await correr(cola[siguiente++]))) fallos++;
  }),
);
for (const c of campanas) {
  const lineas = readFileSync(join(RESULTADOS, `${c.id}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const casos = lineas.reduce((s, l) => s + l.casos, 0);
  console.log(`${c.id}: ${casos} casos en total, ${lineas.filter((l) => l.fallo).length} corridas con fallo`);
}
if (fallos) appendFileSync(join(RESULTADOS, 'fallos.txt'), `${new Date().toISOString()} ${fallos} trabajos fallaron\n`);
process.exit(fallos ? 1 : 0);
