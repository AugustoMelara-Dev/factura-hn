// Propiedad 4: conversión a letras (packages/core/src/letras.ts). z3 no es la herramienta adecuada para cadenas,
// así que esta verificación es exhaustiva y por muestras: un analizador independiente (escrito desde la gramática
// de los numerales del español, no desde letras.ts) lee el texto producido y debe recuperar exactamente el monto.
//
// Para cada caso se comprueba:
// 1. parsear(centavosEnLetras(x)) === x (el texto identifica el monto sin ambigüedad);
// 2. la gramática: apócope ante sustantivo (UN, VEINTIÚN; nunca UNO ni VEINTIUNO), «MIL» y no «UN MIL»,
//    «CIEN» solo y «CIENTO» seguido de algo, «Y» solo entre decenas (≥ 30) y unidades, «UN MILLÓN/BILLÓN» en
//    singular y «MILLONES/BILLONES» en plural, «DE» antes de la moneda solo tras MILLÓN, MILLONES, BILLÓN o
//    BILLONES, moneda en singular solo con 1 entero, centavos en dos cifras «NN/100».
//
// Uso: node verificacion/z3/letras.mjs
import { azar, Informe, nucleo } from './comun.mjs';
import { MONTO_MAXIMO_CENTAVOS } from './modelo.mjs';
import { ErrorGramatica, parsear } from './analizador-letras.mjs';

const core = await nucleo();
const informe = new Informe('Conversión a letras (letras.ts): analizador independiente', 'letras.txt');

// --- Verificación -------------------------------------------------------------------------------------------
let casos = 0;
let errores = 0;
const probar = (centavos, moneda = 'HNL', texto = core.centavosEnLetras(centavos, moneda)) => {
  casos += 1;
  let obtenido;
  try {
    obtenido = parsear(texto, moneda);
  } catch (e) {
    if (!(e instanceof ErrorGramatica)) throw e;
    obtenido = `error de gramática (${e.message})`;
  }
  if (obtenido !== centavos) {
    errores += 1;
    if (errores <= 10) informe.falla(`centavosEnLetras(${centavos}n, '${moneda}') = «${texto}» → ${obtenido}`);
  }
};

// Autocomprobación del analizador: textos mal formados deben rechazarse (si no, la verificación sería débil).
for (const malo of [
  'UNO LEMPIRAS CON 00/100', 'VEINTIUNO LEMPIRAS CON 00/100', 'UN MIL LEMPIRAS CON 00/100', 'CIENTO LEMPIRAS CON 00/100',
  'UN MILLÓN LEMPIRAS CON 00/100', 'DOS MILLONES LEMPIRAS CON 00/100', 'UN LEMPIRAS CON 00/100', 'DOS LEMPIRA CON 00/100',
  'VEINTE Y UN LEMPIRAS CON 00/100', 'UN MILLONES DE LEMPIRAS CON 00/100', 'DOS MILLÓN DE LEMPIRAS CON 00/100',
  'CIEN UN LEMPIRAS CON 00/100', 'DOS LEMPIRAS CON 5/100', 'MIL DE LEMPIRAS CON 00/100', 'TREINTA Y LEMPIRAS CON 00/100',
]) {
  let rechazado = false;
  try {
    parsear(malo);
  } catch (e) {
    if (!(e instanceof ErrorGramatica)) throw e;
    rechazado = true;
  }
  if (!rechazado) informe.falla(`el analizador aceptó un texto mal formado: «${malo}»`);
}
informe.linea('Autocomprobación: el analizador rechaza 15 textos mal formados (UNO, UN MIL, CIENTO solo, falta de DE, etc.).');

const inicio = performance.now();
// 1. Exhaustivo: todos los enteros de 0 a 999 999, con centavos variados (incluye 00 y 99).
for (let e = 0n; e <= 999_999n; e++) probar(e * 100n + ((e * 37n) % 100n));
const exhaustivos = casos;
informe.linea(`Exhaustivo: enteros 0…999 999 → ${exhaustivos} casos.`);

// 2. Todos los centavos 0…99 sobre enteros representativos.
for (const e of [0n, 1n, 2n, 21n, 100n, 1_000_000n, 1_000_000_000_000n]) for (let c = 0n; c < 100n; c++) probar(e * 100n + c);

// 3. Combinaciones de bloques difíciles en cada escala: billones (≤ 9 por el tope), millones, miles y unidades.
const dificiles = [0n, 1n, 2n, 9n, 10n, 11n, 15n, 16n, 20n, 21n, 22n, 29n, 30n, 31n, 99n, 100n, 101n, 110n, 121n, 199n, 200n, 501n, 999n];
const millones = [0n, 1n, 2n, 21n, 100n, 101n, 1000n, 1001n, 2001n, 21_000n, 21_021n, 100_000n, 101_101n, 999_999n];
let combinaciones = 0;
for (const bi of [0n, 1n, 2n, 9n]) for (const mi of millones) for (const ma of dificiles) for (const u of dificiles) {
  const e = bi * 10n ** 12n + mi * 10n ** 6n + ma * 1000n + u;
  const c = e * 100n + (e % 100n);
  if (c > MONTO_MAXIMO_CENTAVOS) continue;
  probar(c);
  combinaciones += 1;
}
informe.linea(`Combinaciones de bloques difíciles (billones × millones × miles × unidades): ${combinaciones} casos.`);

// 4. Muestras aleatorias (distribución logarítmica) hasta MONTO_MAXIMO_CENTAVOS, y el máximo exacto.
const g = azar(11n);
for (let i = 0; i < 200_000; i++) probar(g.logaritmico(MONTO_MAXIMO_CENTAVOS));
probar(MONTO_MAXIMO_CENTAVOS);
// 5. Dólares y la entrada decimal de montoEnLetras (texto con 2 decimales).
for (let i = 0; i < 20_000; i++) probar(g.logaritmico(MONTO_MAXIMO_CENTAVOS), 'USD');
for (let i = 0; i < 20_000; i++) {
  const c = g.logaritmico(MONTO_MAXIMO_CENTAVOS);
  probar(c, 'HNL', core.montoEnLetras(core.centavosATexto(c)));
}
const segundos = ((performance.now() - inicio) / 1000).toFixed(1);
informe.linea(`Total: ${casos} casos en ${segundos} s; ${errores} con error.`);
informe.linea('Ejemplos:');
for (const c of [0n, 100n, 2_100n, 100_000n, 100_100n, 2_100_000n, 100_000_000n, 200_100_000_000n, 100_000_000_000_000n, MONTO_MAXIMO_CENTAVOS]) {
  informe.linea(`  ${c} → ${core.centavosEnLetras(c)}`);
}
if (casos < 1_000_000) informe.falla(`se esperaban al menos 1 000 000 de casos y hubo ${casos}`);
process.exit(informe.cerrar() ? 1 : 0);
