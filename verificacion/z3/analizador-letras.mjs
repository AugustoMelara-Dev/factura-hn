// Analizador independiente de montos en letras: escrito desde la gramática de los numerales del español, no desde
// packages/core/src/letras.ts. Lo usan `letras.mjs` (verificación exhaustiva) y las pruebas de propiedades sobre
// documentos reales (packages/core/test/propiedades/secuencias.ts).
const UNIDADES = new Map([
  ['UN', 1], ['DOS', 2], ['TRES', 3], ['CUATRO', 4], ['CINCO', 5], ['SEIS', 6], ['SIETE', 7], ['OCHO', 8], ['NUEVE', 9],
  ['DIEZ', 10], ['ONCE', 11], ['DOCE', 12], ['TRECE', 13], ['CATORCE', 14], ['QUINCE', 15], ['DIECISÉIS', 16],
  ['DIECISIETE', 17], ['DIECIOCHO', 18], ['DIECINUEVE', 19], ['VEINTE', 20], ['VEINTIÚN', 21], ['VEINTIDÓS', 22],
  ['VEINTITRÉS', 23], ['VEINTICUATRO', 24], ['VEINTICINCO', 25], ['VEINTISÉIS', 26], ['VEINTISIETE', 27],
  ['VEINTIOCHO', 28], ['VEINTINUEVE', 29],
]);
const DECENAS = new Map([['TREINTA', 30], ['CUARENTA', 40], ['CINCUENTA', 50], ['SESENTA', 60], ['SETENTA', 70], ['OCHENTA', 80], ['NOVENTA', 90]]);
const CENTENAS = new Map([
  ['CIENTO', 100], ['DOSCIENTOS', 200], ['TRESCIENTOS', 300], ['CUATROCIENTOS', 400], ['QUINIENTOS', 500],
  ['SEISCIENTOS', 600], ['SETECIENTOS', 700], ['OCHOCIENTOS', 800], ['NOVECIENTOS', 900],
]);

export class ErrorGramatica extends Error {}
const exigir = (condicion, mensaje) => {
  if (!condicion) throw new ErrorGramatica(mensaje);
};

/** Numeral de 1 a 999 a partir de p.i; devuelve null si no empieza ahí. Toda unidad 1 está apocopada (UN). */
function menorQueMil(p) {
  const inicio = p.i;
  const t = p.tokens;
  if (t[p.i] === 'CIEN') {
    p.i += 1;
    return 100;
  }
  let valor = 0;
  if (CENTENAS.has(t[p.i])) {
    valor += CENTENAS.get(t[p.i]);
    p.i += 1;
  }
  if (DECENAS.has(t[p.i])) {
    valor += DECENAS.get(t[p.i]);
    p.i += 1;
    if (t[p.i] === 'Y') {
      p.i += 1;
      const u = UNIDADES.get(t[p.i]);
      exigir(u !== undefined && u <= 9, `«Y» debe ir seguida de una unidad: ${t.join(' ')}`);
      valor += u;
      p.i += 1;
    }
  } else if (UNIDADES.has(t[p.i])) {
    valor += UNIDADES.get(t[p.i]);
    p.i += 1;
  }
  if (p.i === inicio) return null;
  exigir(t[inicio] !== 'CIENTO' || valor > 100, `«CIENTO» sin complemento (debe ser «CIEN»): ${t.join(' ')}`);
  return valor;
}

/** Numeral menor que un millón: [X] MIL [Y] o Y. «UN MIL» no es válido: mil se dice «MIL». */
function menorQueMillon(p) {
  const inicio = p.i;
  const t = p.tokens;
  let valor = 0;
  const x = menorQueMil(p);
  if (t[p.i] === 'MIL') {
    exigir(x !== 1, `«UN MIL» en lugar de «MIL»: ${t.join(' ')}`);
    valor += (x ?? 1) * 1000;
    p.i += 1;
    const y = menorQueMil(p);
    valor += y ?? 0;
  } else {
    valor += x ?? 0;
  }
  return p.i === inicio ? null : valor;
}

/** Palabras del entero (sin la moneda) → número. */
function palabrasANumero(texto) {
  const tokens = texto.split(' ');
  exigir(tokens.every((w) => w.length > 0), `espacios dobles: «${texto}»`);
  if (texto === 'CERO') return 0n;
  const p = { tokens, i: 0 };
  let total = 0n;
  // Billones: menorQueMil + BILLÓN/BILLONES.
  {
    const guardado = p.i;
    const v = menorQueMil(p);
    if (v !== null && (tokens[p.i] === 'BILLÓN' || tokens[p.i] === 'BILLONES')) {
      exigir((tokens[p.i] === 'BILLÓN') === (v === 1), `número de BILLÓN/BILLONES: «${texto}»`);
      total += BigInt(v) * 10n ** 12n;
      p.i += 1;
    } else p.i = guardado;
  }
  // Millones: menorQueMillon + MILLÓN/MILLONES.
  {
    const guardado = p.i;
    const v = menorQueMillon(p);
    if (v !== null && (tokens[p.i] === 'MILLÓN' || tokens[p.i] === 'MILLONES')) {
      exigir((tokens[p.i] === 'MILLÓN') === (v === 1), `número de MILLÓN/MILLONES: «${texto}»`);
      total += BigInt(v) * 10n ** 6n;
      p.i += 1;
    } else p.i = guardado;
  }
  const resto = menorQueMillon(p);
  if (resto !== null) total += BigInt(resto);
  exigir(p.i === tokens.length, `palabras sobrantes desde «${tokens.slice(p.i).join(' ')}» en «${texto}»`);
  exigir(p.i > 0, `texto vacío`);
  return total;
}

const MONEDAS = { HNL: ['LEMPIRA', 'LEMPIRAS'], USD: ['DÓLAR', 'DÓLARES'] };

/** Texto completo «… [DE] LEMPIRAS CON NN/100» → centavos. */
export function parsear(texto, moneda = 'HNL') {
  const [singular, plural] = MONEDAS[moneda];
  const m = new RegExp(`^(.+?)( DE)? (${singular}|${plural}) CON (\\d{2})/100$`).exec(texto);
  exigir(m, `formato general: «${texto}»`);
  const [, palabras, de, sustantivo, centavos] = m;
  const enteros = palabrasANumero(palabras);
  const terminaEnEscala = /(?:^| )(?:MILLÓN|MILLONES|BILLÓN|BILLONES)$/.test(palabras);
  exigir(Boolean(de) === terminaEnEscala, `«DE» ${de ? 'sobra' : 'falta'}: «${texto}»`);
  exigir((sustantivo === singular) === (enteros === 1n), `singular/plural de la moneda: «${texto}»`);
  return enteros * 100n + BigInt(centavos);
}
