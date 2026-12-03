// Traducción a z3 (enteros matemáticos, Int) de la aritmética de packages/core/src/dinero.ts y calculo.ts.
//
// Correspondencia con el código (bigint de JavaScript):
// - `a / b` de bigint trunca hacia cero. Aquí solo se divide con numerador ≥ 0 y divisor > 0 (el código toma
//   valores absolutos antes de dividir), y en ese caso el `div` de z3 (división euclídea) coincide con la
//   truncación. La equivalencia se comprueba además ejecutando el código real (ver «fidelidad» en cada script).
// - Las comparaciones, sumas y productos de bigint son exactos, como Int de z3: no hay desbordamiento que modelar.

/** Constantes del código (calculo.ts). */
export const MONTO_MAXIMO_CENTAVOS = 10n ** 15n - 1n;
export const TASAS = { ISV15: 15, ISV18: 18 };
/** Number.MAX_SAFE_INTEGER × 10^4: primera cota de `decimalRepresentable` para cantidad y precio (4 decimales). */
export const MAXIMO_ESCALADO = BigInt(Number.MAX_SAFE_INTEGER) * 10n ** 4n;

export function crearModelo(Z) {
  const I = (v) => Z.Int.val(v);
  const abs = (x) => Z.If(x.lt(0), x.neg(), x);

  /**
   * dinero.ts `dividirRedondeando(numerador, denominador)`:
   *   negativo = numerador < 0n !== denominador < 0n
   *   n = |numerador|; d = |denominador|; q = (n * 2n + d) / (d * 2n); return negativo ? -q : q
   * (el caso denominador = 0 lanza ErrorMonto; las hipótesis lo excluyen).
   */
  function dividirRedondeando(numerador, denominador) {
    const negativo = Z.Xor(numerador.lt(0), denominador.lt(0));
    const n = abs(numerador);
    const d = abs(denominador);
    const q = n.mul(2).add(d).div(d.mul(2));
    return Z.If(negativo, q.neg(), q);
  }

  /** calculo.ts `impuestoArt9(base, tasa)` = dividirRedondeando(base × tasa, 100). */
  const impuestoArt9 = (base, tasa) => dividirRedondeando(base.mul(tasa), I(100));

  /**
   * calculo.ts `baseDesdePrecioConISV(T, tasa)`:
   *   if (T <= 0n) return { base: 0n, isv: 0n, ajuste: 0n };
   *   let base = ((T * 2n + 1n) * 100n) / (BigInt(100 + tasa) * 2n) + 1n;
   *   while (base > 0n && base + impuestoArt9(base, tasa) > T) base -= 1n;
   * El ciclo se desenrolla `vueltas` veces; `terminado` dice si tras esas vueltas la condición del ciclo ya es
   * falsa. Si se demuestra `terminado` para todo T del rango, el desenrollado es exactamente el ciclo.
   */
  function baseDesdePrecioConISV(T, tasa, vueltas) {
    const sigue = (b) => Z.And(b.gt(0), b.add(impuestoArt9(b, tasa)).gt(T));
    const cotaInicial = T.mul(2).add(1).mul(100).div(I(BigInt(100 + tasa) * 2n)).add(1);
    let base = cotaInicial;
    for (let i = 0; i < vueltas; i++) base = Z.If(sigue(base), base.sub(1), base);
    const terminado = Z.Or(T.le(0), Z.Not(sigue(base)));
    base = Z.If(T.le(0), I(0), base);
    const isv = Z.If(T.le(0), I(0), impuestoArt9(base, tasa));
    const ajuste = Z.If(T.le(0), I(0), T.sub(base).sub(isv));
    return { base, isv, ajuste, terminado, cotaInicial };
  }

  /** calculo.ts `bruto(l)`: dividirRedondeando(cantidad × precio, 1 000 000) (diezmilésimas × diezmilésimas → centavos). */
  const bruto = (cantidad, precio) => dividirRedondeando(cantidad.mul(precio), I(1_000_000));

  /**
   * Tope de calculo.ts `validarLineas` (precios sin ISV, sin exoneración, ISV por grupo):
   *   totalMaximo = sinISV + G15 + impuestoArt9(G15, 15) + G18 + impuestoArt9(G18, 18) ≤ MONTO_MAXIMO_CENTAVOS
   * donde sinISV = G0 + GE (EXENTO y GRAVADO0 van al mismo grupo en la validación).
   */
  const totalMaximo = (g) =>
    g.G0.add(g.GE).add(g.G15).add(impuestoArt9(g.G15, TASAS.ISV15)).add(g.G18).add(impuestoArt9(g.G18, TASAS.ISV18));

  /**
   * calculo.ts `calcularCentavos`, a partir de los importes netos por grupo de tasa (Σ bruto − descuento de las
   * líneas de cada grupo): `grupos.ISV15`, `ISV18`, `GRAVADO0`, `EXENTO`. Los totales solo dependen de esas
   * cuatro sumas y de las dos opciones.
   */
  function totales(g, incluye, exonerado, vueltas) {
    const g15 = baseDesdePrecioConISV(g.G15, TASAS.ISV15, vueltas);
    const g18 = baseDesdePrecioConISV(g.G18, TASAS.ISV18, vueltas);
    const base15 = Z.If(incluye, g15.base, g.G15);
    const base18 = Z.If(incluye, g18.base, g.G18);
    const cero = I(0);
    const importeExonerado = Z.If(exonerado, base15.add(base18), cero);
    const importeGravado15 = Z.If(exonerado, cero, base15);
    const importeGravado18 = Z.If(exonerado, cero, base18);
    const isv15 = Z.If(exonerado, cero, impuestoArt9(base15, TASAS.ISV15));
    const isv18 = Z.If(exonerado, cero, impuestoArt9(base18, TASAS.ISV18));
    // ajuste = (g15?.ajuste ?? 0n) + (g18?.ajuste ?? 0n): g15/g18 solo existen con precios con ISV incluido.
    const ajustePorRedondeo = Z.If(exonerado, cero, Z.If(incluye, g15.ajuste.add(g18.ajuste), cero));
    const importeExento = g.GE;
    const importeGravado0 = g.G0;
    const subtotal = importeExonerado.add(importeExento).add(importeGravado0).add(importeGravado15).add(importeGravado18);
    const total = subtotal.add(isv15).add(isv18);
    return {
      subtotal, importeExonerado, importeExento, importeGravado15, importeGravado18, importeGravado0,
      baseCreditoFiscal: importeGravado15.add(importeGravado18), isv15, isv18, total, ajustePorRedondeo,
      // Auxiliares para enunciar propiedades:
      base15, base18, ajuste15: g15.ajuste, ajuste18: g18.ajuste,
      terminado: Z.And(g15.terminado, g18.terminado),
    };
  }

  return { I, abs, dividirRedondeando, impuestoArt9, baseDesdePrecioConISV, bruto, totalMaximo, totales };
}
