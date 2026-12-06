// Cuenta las líneas propias de packages/*/src/**/*.ts y las separa en blanco, comentario y código.
// Excluye packages/cliente/src/esquema.ts, que se genera desde openapi.json.
//
// Uso: node verificacion/contar-lineas.mjs [--ref <commit>] [--json]
//   --ref   cuenta los archivos de ese commit (git ls-tree + git show) en lugar del árbol de trabajo
//   --json  imprime el resultado en JSON
//
// Una línea es «código» si la toca algún token del AST (las plantillas de varias líneas cuentan entera su
// extensión), «blanco» si solo tiene espacios y «comentario» en cualquier otro caso.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');
const ts = createRequire(join(raiz, 'package.json'))('typescript');
const EXCLUIDOS = new Set(['packages/cliente/src/esquema.ts']);

const args = process.argv.slice(2);
const ref = args.includes('--ref') ? args[args.indexOf('--ref') + 1] : undefined;

const incluir = (ruta) => /^packages\/[^/]+\/src\/.+\.ts$/.test(ruta) && !ruta.endsWith('.d.ts') && !EXCLUIDOS.has(ruta);

function archivosDelArbol() {
  const salida = [];
  const recorrer = (dir) => {
    for (const nombre of readdirSync(dir)) {
      const ruta = join(dir, nombre);
      if (statSync(ruta).isDirectory()) recorrer(ruta);
      else salida.push(relative(raiz, ruta).split(sep).join('/'));
    }
  };
  for (const paquete of readdirSync(join(raiz, 'packages'))) {
    const src = join(raiz, 'packages', paquete, 'src');
    try {
      if (statSync(src).isDirectory()) recorrer(src);
    } catch {
      // paquete sin src/
    }
  }
  return salida.filter(incluir).map((ruta) => [ruta, readFileSync(join(raiz, ruta), 'utf8')]);
}

function archivosDelCommit(commit) {
  const git = (...a) => execFileSync('git', a, { cwd: raiz, encoding: 'utf8', maxBuffer: 1 << 28 });
  return git('ls-tree', '-r', '--name-only', commit, 'packages')
    .split('\n')
    .filter(incluir)
    .map((ruta) => [ruta, git('show', `${commit}:${ruta}`)]);
}

function clasificar(ruta, texto) {
  const sf = ts.createSourceFile(ruta, texto, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lineas = texto.split(/\r?\n/);
  if (lineas.at(-1) === '') lineas.pop();
  const esCodigo = new Uint8Array(lineas.length);
  const marcar = (inicio, fin) => {
    const a = sf.getLineAndCharacterOfPosition(inicio).line;
    const b = sf.getLineAndCharacterOfPosition(Math.max(inicio, fin - 1)).line;
    for (let i = a; i <= b; i++) esCodigo[i] = 1;
  };
  const visitar = (nodo) => {
    // El JSDoc cuelga del AST como nodos: es comentario, no código.
    if (nodo.kind >= ts.SyntaxKind.FirstJSDocNode && nodo.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const hijos = nodo.getChildren(sf);
    if (hijos.length === 0) {
      if (nodo.kind !== ts.SyntaxKind.EndOfFileToken) marcar(nodo.getStart(sf), nodo.getEnd());
      return;
    }
    hijos.forEach(visitar);
  };
  visitar(sf);
  const r = { total: lineas.length, blanco: 0, comentario: 0, codigo: 0 };
  lineas.forEach((linea, i) => {
    if (esCodigo[i]) r.codigo++;
    else if (linea.trim() === '') r.blanco++;
    else r.comentario++;
  });
  return r;
}

const archivos = ref ? archivosDelCommit(ref) : archivosDelArbol();
const porPaquete = new Map();
for (const [ruta, texto] of archivos) {
  const paquete = ruta.split('/')[1];
  const acumulado = porPaquete.get(paquete) ?? { archivos: 0, total: 0, blanco: 0, comentario: 0, codigo: 0 };
  const r = clasificar(ruta, texto);
  acumulado.archivos++;
  for (const k of ['total', 'blanco', 'comentario', 'codigo']) acumulado[k] += r[k];
  porPaquete.set(paquete, acumulado);
}

const filas = [...porPaquete].sort(([, a], [, b]) => b.total - a.total);
const suma = { archivos: 0, total: 0, blanco: 0, comentario: 0, codigo: 0 };
for (const [, r] of filas) for (const k of Object.keys(suma)) suma[k] += r[k];

if (args.includes('--json')) {
  console.log(JSON.stringify({ ref: ref ?? 'árbol de trabajo', paquetes: Object.fromEntries(filas), total: suma }, null, 2));
} else {
  const col = (v, n) => String(v).padStart(n);
  console.log(`Líneas en packages/*/src/**/*.ts (${ref ?? 'árbol de trabajo'}), sin cliente/src/esquema.ts`);
  console.log(`${'paquete'.padEnd(10)}${col('archivos', 9)}${col('total', 8)}${col('blanco', 8)}${col('coment.', 8)}${col('código', 8)}`);
  for (const [nombre, r] of [...filas, ['TOTAL', suma]]) {
    console.log(`${nombre.padEnd(10)}${col(r.archivos, 9)}${col(r.total, 8)}${col(r.blanco, 8)}${col(r.comentario, 8)}${col(r.codigo, 8)}`);
  }
}
