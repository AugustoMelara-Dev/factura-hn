/**
 * Aritmética monetaria exacta, sin punto flotante en la ruta de cálculo.
 *
 * Ley del ISV, Art. 9 (redactado por Decreto 135-94): «Cuando al calcular dicho gravamen, resulte una
 * fracción menor de 0.005 de Lempira, deberá reducirse el recargo hasta la cifra de centavos próxima
 * inferior, en cambio, si la fracción citada es igual o mayor de 0.005 de Lempira, entonces podrá subirse
 * … El recargo del impuesto al consumidor fuera de la regla … se considerará como hurto.»
 * (Ley del Impuesto sobre Ventas, Art. 9).
 *
 * Un `number` binario no representa 0.10 exactamente, así que:
 * - Las entradas (`number` o `string`) se leen por su texto decimal y se convierten a `bigint` escalado.
 *   Un `number` se lee con `String(n)`, que es la representación decimal más corta que vuelve al mismo
 *   valor: `89.5` → "89.5" exacto. Si trae más decimales de los permitidos (p. ej. `0.1 + 0.2` →
 *   "0.30000000000000004") se rechaza en lugar de redondearse en silencio.
 * - Todo el cálculo ocurre en `bigint` (centavos o diezmilésimas).
 * - La conversión a `number` solo ocurre a la salida (`deCentavos`) para mantener la API.
 *
 * test/sin-flotante.test.ts vigila esto de forma estructural.
 */

/** Un monto o cantidad tal como lo entrega el integrador. Se recomienda `string` ("19.99"). */
export type Monto = number | string;

export class ErrorMonto extends RangeError {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorMonto';
  }
}

const PATRON_DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
/** Exponente máximo aceptado en notación científica («1e30»). */
const EXPONENTE_MAXIMO = 30;
/** Dígitos máximos (enteros + decimales) de un monto escrito. */
const DIGITOS_MAXIMOS = 40;
/** La coma solo separa miles, en grupos de 3 («1,234.50»). «89,50» no es 8950 ni 89.50: es un error. */
const PATRON_MILES = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d*)?(?:[eE][+-]?\d+)?$/;

/**
 * El valor para un mensaje de error, sin poder lanzar: `String` lanza TypeError con `Object.create(null)` o con un
 * objeto cuyo `toString` lanza, y aquí todo error debe ser ErrorMonto.
 */
function textoDe(valor: unknown): string {
  try {
    return String(valor);
  } catch {
    return 'objeto';
  }
}

/** Descompone un decimal en signo, dígitos y exponente base 10: valor = signo · dígitos · 10^exp. */
function descomponer(valor: Monto): { negativo: boolean; digitos: bigint; exp: number } {
  let texto: string;
  if (typeof valor === 'number') {
    if (!Number.isFinite(valor)) throw new ErrorMonto(`Monto inválido: ${valor}`);
    texto = String(valor);
  } else if (typeof valor === 'string') {
    texto = valor.trim();
    if (texto.includes(',')) {
      if (!PATRON_MILES.test(texto)) {
        throw new ErrorMonto(
          `Monto inválido: "${valor}". La coma solo separa miles en grupos de 3 (1,234.50); el separador decimal es el punto (89.50).`,
        );
      }
      texto = texto.replace(/,/g, '');
    }
  } else {
    throw new ErrorMonto(`Monto inválido: ${textoDe(valor)}`);
  }
  const m = PATRON_DECIMAL.exec(texto);
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) throw new ErrorMonto(`Monto inválido: "${textoDe(valor)}"`);
  const enteros = m[2]!; // el grupo (\d*) siempre participa: a lo sumo es ''
  const fraccion = m[3] ?? '';
  // Tope de magnitud antes de cualquier potencia de 10: «1e10000000» cabe en 10 caracteres pero
  // `10n ** 10000000n` bloquea el proceso varios segundos. Ningún monto fiscal se acerca a estos topes
  // (los totales en letras ya fallan desde 10^15).
  const expTexto = Number(m[4] ?? 0);
  if (!Number.isSafeInteger(expTexto) || Math.abs(expTexto) > EXPONENTE_MAXIMO || enteros.length + fraccion.length > DIGITOS_MAXIMOS) {
    throw new ErrorMonto(`Monto fuera de rango: "${textoDe(valor)}"`);
  }
  const exp = expTexto - fraccion.length;
  return { negativo: m[1] === '-', digitos: BigInt(enteros + fraccion), exp }; // nunca vacío: se revisó arriba
}


function potencia10(n: number): bigint {
  return 10n ** BigInt(n);
}

/**
 * Texto libre (nombres, motivos) para una celda de CSV: si empieza con `= + - @`, tabulador o retorno, se
 * antepone `'` para que una hoja de cálculo no lo ejecute como fórmula (inyección de CSV). Solo para texto,
 * nunca para montos (un monto negativo empieza con `-`).
 */
export function textoSeguroCSV(s: string): string {
  return /^(?:[\t\r\n]|\s*[=+\-@＝＋－＠])/.test(s) ? `'${s}` : s;
}

/**
 * Divide redondeando a entero, mitad lejos de cero: la regla del Art. 9 de la Ley del ISV
 * (≥ 0.005 sube, < 0.005 baja) aplicada en la unidad que corresponda.
 */
export function dividirRedondeando(numerador: bigint, denominador: bigint): bigint {
  if (denominador === 0n) throw new ErrorMonto('División por cero');
  // `< 0n` → `<= 0n` en estas tres líneas es un mutante equivalente que se deja vivo (docs/calidad/mutacion.md): con numerador 0 el cociente es 0n
  // (y -0n === 0n), y un denominador 0 ya se rechazó arriba.
  const negativo = numerador < 0n !== denominador < 0n;
  const n = numerador < 0n ? -numerador : numerador;
  const d = denominador < 0n ? -denominador : denominador;
  const q = (n * 2n + d) / (d * 2n);
  return negativo ? -q : q;
}

/**
 * Lee un decimal como entero escalado (`escala` decimales), **sin redondear**.
 * Lanza `ErrorMonto` si trae más decimales significativos que `escala`.
 * @example parsearDecimal('19.99', 2) // 1999n
 */
export function parsearDecimal(valor: Monto, escala: number, campo = 'monto'): bigint {
  const { negativo, digitos, exp } = descomponer(valor);
  const desplazamiento = exp + escala;
  let r: bigint;
  // `>= 0` → `> 0` es un mutante equivalente que se deja vivo (docs/calidad/mutacion.md): con desplazamiento 0 la otra rama divide entre 10^0 = 1.
  if (desplazamiento >= 0) r = digitos * potencia10(desplazamiento);
  else {
    const div = potencia10(-desplazamiento);
    if (digitos % div !== 0n) {
      throw new ErrorMonto(`${campo} admite como máximo ${escala} decimales: "${textoDe(valor)}"`);
    }
    r = digitos / div;
  }
  return negativo ? -r : r;
}

/** Lee un decimal como entero escalado, redondeando (mitad lejos de cero) sobre su texto decimal exacto. */
export function redondearDecimal(valor: Monto, escala: number): bigint {
  const { negativo, digitos, exp } = descomponer(valor);
  const desplazamiento = exp + escala;
  // `>= 0` → `> 0` es un mutante equivalente que se deja vivo (docs/calidad/mutacion.md): dividirRedondeando(d, 10^0) = d.
  const r = desplazamiento >= 0 ? digitos * potencia10(desplazamiento) : dividirRedondeando(digitos, potencia10(-desplazamiento));
  return negativo ? -r : r;
}

/** Centavos como entero. Redondea a 2 decimales sobre el texto decimal: `aCentavos(1.005) === 101`. */
export function aCentavos(monto: Monto): number {
  return Number(redondearDecimal(monto, 2));
}

/**
 * Centavos → lempiras como `number`, solo para la salida de la API.
 * Es la única división en flotante permitida (ver test/sin-flotante.test.ts).
 */
export function deCentavos(centavos: number | bigint): number {
  return Number(centavos) / 100; // permitido: salida
}

/** Redondea un monto a 2 decimales. */
export function redondear2(monto: Monto): number {
  return deCentavos(redondearDecimal(monto, 2));
}

/** Centavos como texto decimal exacto: 123456n → "1234.56". Sin separadores de miles. */
export function centavosATexto(centavos: number | bigint): string {
  const c = BigInt(centavos);
  const negativo = c < 0n;
  const abs = negativo ? -c : c;
  const enteros = (abs / 100n).toString();
  const dec = (abs % 100n).toString().padStart(2, '0');
  return `${negativo ? '-' : ''}${enteros}.${dec}`;
}

/** Formatea un monto como "1,234.56". */
export function formatearMonto(monto: Monto): string {
  const [enteros, dec] = centavosATexto(redondearDecimal(monto, 2)).split('.');
  // Entre el signo «-» y el primer dígito no hay \B (límite de palabra), así que el signo no recibe coma.
  return `${enteros!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${dec}`;
}

/** Formatea con símbolo: "L 1,234.56" o "$ 1,234.56". */
export function formatearMoneda(monto: Monto, moneda: 'HNL' | 'USD' = 'HNL'): string {
  return `${moneda === 'HNL' ? 'L' : '$'} ${formatearMonto(monto)}`;
}

/** Texto decimal de un entero escalado, sin ceros sobrantes: (15000n, 4) → "1.5". */
export function escaladoATexto(valor: bigint, escala: number): string {
  const negativo = valor < 0n;
  const abs = negativo ? -valor : valor;
  const div = potencia10(escala);
  const fr = (abs % div).toString().padStart(escala, '0').replace(/0+$/, '');
  return `${negativo ? '-' : ''}${(abs / div).toString()}${fr ? '.' + fr : ''}`;
}
