// Corre todas las verificaciones formales: z3 (aritmética), el analizador de letras, TLC (concurrencia), las
// regresiones de contraejemplos ya corregidos y los contraejemplos abiertos, con el código real. Sale con código ≠ 0
// si alguna verificación no da lo esperado.
//
// Uso: node verificacion/correr-todo.mjs [--sin-compilar] [--sin-tlc] [--estricto]
//   --sin-compilar  no recompila packages/core (usa el dist que haya)
//   --sin-tlc       omite TLC (por ejemplo, sin Java)
//   --estricto      un contraejemplo abierto (verificacion/contraejemplos/) también hace fallar la corrida
//
// verificacion/contraejemplos/*.test.mjs: contraejemplos abiertos. Afirman la propiedad deseada y FALLAN mientras el
//   código no cambie; se informan como ABIERTO.
// verificacion/regresiones/*.test.mjs: contraejemplos corregidos. Deben PASAR; si fallan, la corrida falla. Cada
//   archivo declara en su cabecera «// Contraejemplo: <id>» y «// Corregido en: <commit> <asunto>».
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { correrTLC } from './tla/correr-tlc.mjs';

const aqui = dirname(fileURLToPath(import.meta.url));
const raiz = join(aqui, '..');
const opciones = new Set(process.argv.slice(2));
const resultados = [];

function correr(nombre, comando, args) {
  console.log(`\n=== ${nombre} ===`);
  const r = spawnSync(comando, args, { cwd: raiz, stdio: 'inherit', shell: process.platform === 'win32' && comando === 'pnpm' });
  const ok = r.status === 0;
  resultados.push([nombre, ok]);
  return ok;
}

const pruebasEn = (dir) =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => join(dir, f)) : [];
const cabecera = (archivo, campo) => new RegExp(`^// ${campo}: (.+)$`, 'm').exec(readFileSync(archivo, 'utf8'))?.[1]?.trim();
const correrPruebas = (archivos) => spawnSync(process.execPath, ['--test', ...archivos], { cwd: raiz, stdio: 'inherit' }).status === 0;

if (!opciones.has('--sin-compilar')) {
  if (!correr('Compilación del núcleo (pnpm --filter factura-hn build)', 'pnpm', ['--filter', 'factura-hn', 'build'])) {
    console.error('No se pudo compilar el núcleo.');
    process.exit(1);
  }
}
correr('z3: dividirRedondeando (propiedad 3)', process.execPath, [join(aqui, 'z3', 'dividir.mjs')]);
correr('z3: totales e ISV (propiedades 1 y 2)', process.execPath, [join(aqui, 'z3', 'calculo.mjs')]);
correr('Letras: analizador independiente (propiedad 4)', process.execPath, [join(aqui, 'z3', 'letras.mjs')]);
if (!opciones.has('--sin-tlc')) {
  console.log('\n=== TLC: modelos y sus mutantes ===');
  resultados.push(['TLC: modelos y sus mutantes', correrTLC() === 0]);
}

// Contraejemplos corregidos: cada regresión debe pasar.
const corregidos = [];
for (const archivo of pruebasEn(join(aqui, 'regresiones'))) {
  const id = cabecera(archivo, 'Contraejemplo') ?? archivo;
  const commit = cabecera(archivo, 'Corregido en')?.split(/\s+/)[0] ?? '?';
  console.log(`\n=== Regresión del contraejemplo ${id} (corregido en ${commit}) ===`);
  const ok = correrPruebas([archivo]);
  resultados.push([`Regresión del contraejemplo ${id}`, ok]);
  if (ok) corregidos.push(`${id} (${commit})`);
}

// Contraejemplos abiertos: pruebas que afirman la propiedad deseada y fallan mientras el código no cambie.
const abiertas = pruebasEn(join(aqui, 'contraejemplos'));
let abiertos = false;
if (abiertas.length) {
  console.log('\n=== Contraejemplos abiertos (se espera que estas pruebas fallen) ===');
  abiertos = !correrPruebas(abiertas);
}

console.log('\n=== Resumen ===');
for (const [nombre, ok] of resultados) console.log(`${ok ? 'OK   ' : 'FALLA'} ${nombre}`);
for (const c of corregidos) console.log(`CORREGIDO ${c}: la regresión pasa con el código actual.`);
if (!abiertas.length) console.log('Sin contraejemplos abiertos.');
else if (abiertos) console.log(`ABIERTO ${abiertas.length} contraejemplo(s) reproducido(s) con el código real (ver verificacion/README.md).`);
else console.log('Las pruebas de contraejemplos abiertos pasan: el comportamiento ya cambió; pásalas a regresiones/ y actualiza verificacion/README.md.');
const fallas = resultados.filter(([, ok]) => !ok).length + (opciones.has('--estricto') && abiertos ? 1 : 0);
console.log(fallas ? `RESULTADO: ${fallas} verificación(es) con fallas.` : 'RESULTADO: todas las verificaciones dieron lo esperado.');
process.exit(fallas ? 1 : 0);
