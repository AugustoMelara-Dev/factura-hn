// Corre todas las verificaciones formales: z3 (aritmética), el analizador de letras, TLC (concurrencia) y las
// reproducciones de contraejemplos con el código real. Sale con código ≠ 0 si alguna verificación no da lo esperado.
//
// Uso: node verificacion/correr-todo.mjs [--sin-compilar] [--sin-tlc] [--estricto]
//   --sin-compilar  no recompila packages/core (usa el dist que haya)
//   --sin-tlc       omite TLC (por ejemplo, sin Java)
//   --estricto      un contraejemplo abierto (verificacion/contraejemplos/) también hace fallar la corrida
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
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
  console.log('\n=== TLC: modelos M1-M4 y sus mutantes ===');
  resultados.push(['TLC: modelos M1-M4 y sus mutantes', correrTLC() === 0]);
}

// Contraejemplos abiertos: pruebas que afirman la propiedad deseada y fallan mientras el código no cambie.
const dirContra = join(aqui, 'contraejemplos');
const pruebas = readdirSync(dirContra).filter((f) => f.endsWith('.test.mjs')).map((f) => join(dirContra, f));
console.log('\n=== Contraejemplos abiertos (se espera que estas pruebas fallen) ===');
const contra = spawnSync(process.execPath, ['--test', ...pruebas], { cwd: raiz, stdio: 'inherit' });
const abiertos = contra.status !== 0;

console.log('\n=== Resumen ===');
for (const [nombre, ok] of resultados) console.log(`${ok ? 'OK   ' : 'FALLA'} ${nombre}`);
console.log(abiertos
  ? `ABIERTO ${pruebas.length} contraejemplo(s) reproducido(s) con el código real (ver verificacion/README.md).`
  : 'Las pruebas de contraejemplos pasan: el comportamiento ya cambió; actualiza verificacion/README.md.');
const fallas = resultados.filter(([, ok]) => !ok).length + (opciones.has('--estricto') && abiertos ? 1 : 0);
console.log(fallas ? `RESULTADO: ${fallas} verificación(es) con fallas.` : 'RESULTADO: todas las verificaciones dieron lo esperado.');
process.exit(fallas ? 1 : 0);
