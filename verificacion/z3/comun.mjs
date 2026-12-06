// Utilidades comunes de las verificaciones con z3 (paquete npm z3-solver, compilado a WebAssembly).
//
// Cada propiedad se verifica pidiendo a z3 un contraejemplo de su negación bajo las hipótesis declaradas:
// - unsat   → no existe contraejemplo: la propiedad queda DEMOSTRADA dentro de los rangos de las hipótesis.
// - sat     → z3 da un contraejemplo concreto, que el script vuelve a ejecutar con el código real (dist).
// - unknown → z3 no decidió (tiempo agotado o teoría incompleta): se informa como NO DECIDIDO.
//
// Antes de cada prueba se comprueba que las hipótesis sean satisfacibles; si no lo fueran, la «demostración»
// sería vacía y se informa como error.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { init } from 'z3-solver';

const aqui = dirname(fileURLToPath(import.meta.url));
export const RAIZ = join(aqui, '..', '..');
export const RESULTADOS = join(aqui, '..', 'resultados');

/** Importa el núcleo compilado (packages/core/dist). Hace falta `pnpm --filter factura-hn build` antes. */
export async function nucleo() {
  const ruta = join(RAIZ, 'packages', 'core', 'dist', 'index.js');
  if (!existsSync(ruta)) {
    throw new Error(`No existe ${ruta}. Compila el núcleo primero: pnpm --filter factura-hn build`);
  }
  return import(pathToFileURL(ruta).href);
}

export async function iniciarZ3() {
  const z3 = await init();
  const Z = new z3.Context('verificacion');
  return { Z, cerrar: () => z3.em.PThread.terminateAllThreads() };
}

/** Registro de resultados de un script, con salida a consola y a verificacion/resultados/<archivo>. */
export class Informe {
  constructor(titulo, archivo) {
    this.titulo = titulo;
    this.archivo = archivo;
    this.lineas = [`# ${titulo}`, `Fecha: ${new Date().toISOString()}`, ''];
    this.fallas = 0;
  }
  linea(texto = '') {
    console.log(texto);
    this.lineas.push(texto);
  }
  falla(texto) {
    this.fallas += 1;
    this.linea(`FALLA: ${texto}`);
  }
  cerrar() {
    this.linea('');
    this.linea(this.fallas === 0 ? 'RESULTADO: todo conforme a lo esperado.' : `RESULTADO: ${this.fallas} resultado(s) distinto(s) de lo esperado.`);
    mkdirSync(RESULTADOS, { recursive: true });
    writeFileSync(join(RESULTADOS, this.archivo), this.lineas.join('\n') + '\n');
    return this.fallas;
  }
}

/**
 * Busca un contraejemplo de `tesis` bajo `hipotesis`.
 * @param {object} p
 * @param {string} p.id identificador corto (P3.1)
 * @param {string} p.nombre enunciado en palabras
 * @param {Array} p.hipotesis restricciones (Bool de z3)
 * @param {*} p.tesis afirmación (Bool de z3)
 * @param {Array<[string, *]>} p.variables variables a mostrar en un contraejemplo
 * @param {'demostrado'|'contraejemplo'} [p.esperado='demostrado'] lo esperado (un mutante espera contraejemplo)
 * @param {(valores: Record<string, bigint|boolean>) => string} [p.confirmar] vuelve a ejecutar el código real con
 *   los valores del contraejemplo y describe lo que obtuvo
 * @param {number} [p.timeoutMs=120000]
 */
export async function verificar(Z, informe, p) {
  const esperado = p.esperado ?? 'demostrado';
  const timeout = p.timeoutMs ?? 120_000;
  // No vacuidad: las hipótesis deben admitir al menos un caso.
  const previo = new Z.Solver();
  previo.set('timeout', timeout);
  previo.add(...p.hipotesis);
  const satisfacibles = await previo.check();
  if (satisfacibles !== 'sat') {
    informe.falla(`${p.id} ${p.nombre}: las hipótesis no son satisfacibles (${satisfacibles}); la prueba sería vacía.`);
    return;
  }
  const s = new Z.Solver();
  s.set('timeout', timeout);
  s.add(...p.hipotesis);
  s.add(Z.Not(p.tesis));
  const inicio = performance.now();
  const r = await s.check();
  const ms = Math.round(performance.now() - inicio);
  if (r === 'unsat') {
    const ok = esperado === 'demostrado';
    informe.linea(`[DEMOSTRADO] ${p.id} ${p.nombre} (z3: unsat en ${ms} ms)`);
    if (!ok) informe.falla(`${p.id}: se esperaba un contraejemplo (mutante) y z3 demostró la propiedad.`);
    return;
  }
  if (r === 'sat') {
    const m = s.model();
    const valores = {};
    for (const [nombre, expr] of p.variables ?? []) {
      const v = m.eval(expr, true);
      valores[nombre] = aValor(Z, v);
    }
    const texto = Object.entries(valores).map(([k, v]) => `${k}=${v}`).join(', ');
    const confirmacion = p.confirmar ? ` | código real: ${p.confirmar(valores)}` : '';
    informe.linea(`[CONTRAEJEMPLO] ${p.id} ${p.nombre} (z3: sat en ${ms} ms): ${texto}${confirmacion}`);
    if (esperado !== 'contraejemplo') informe.falla(`${p.id}: contraejemplo a una propiedad que se esperaba demostrada.`);
    return valores;
  }
  informe.linea(`[NO DECIDIDO] ${p.id} ${p.nombre} (z3: ${r} tras ${ms} ms, razón: ${s.reasonUnknown?.() ?? 'desconocida'})`);
  informe.falla(`${p.id}: z3 no decidió dentro de ${timeout} ms.`);
}

/** Valor JavaScript de una constante de z3: boolean o bigint. */
function aValor(Z, v) {
  if (Z.isBool(v)) return Z.isTrue(v);
  if (Z.isIntVal(v)) return v.value();
  throw new Error(`No es una constante entera ni booleana: ${v}`);
}

/** Evalúa una expresión de z3 sin variables libres y devuelve su valor (bigint o boolean). */
export async function evaluar(Z, expr) {
  return aValor(Z, await Z.simplify(expr));
}

/** Generador pseudoaleatorio determinista (xorshift64*) para muestras reproducibles. */
export function azar(semilla = 0x9e3779b97f4a7c15n) {
  let x = BigInt.asUintN(64, semilla);
  const siguiente = () => {
    x ^= x >> 12n;
    x ^= BigInt.asUintN(64, x << 25n);
    x ^= x >> 27n;
    return BigInt.asUintN(64, x * 0x2545f4914f6cdd1dn);
  };
  /** Entero uniforme en [a, b] (bigint). */
  const entre = (a, b) => {
    const ancho = b - a + 1n;
    let r = 0n;
    for (let bits = 0n; (1n << bits) < ancho * 1024n; bits += 64n) r = (r << 64n) | siguiente();
    return a + (r % ancho);
  };
  /** Magnitud con distribución logarítmica en [0, max]: cubre montos chicos y grandes. */
  const logaritmico = (max) => {
    const digitos = BigInt(max.toString().length);
    const d = entre(0n, digitos);
    const tope = 10n ** d - 1n < max ? 10n ** d - 1n : max;
    return entre(0n, tope);
  };
  return { siguiente, entre, logaritmico };
}
