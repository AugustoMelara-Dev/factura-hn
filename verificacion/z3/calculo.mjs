// Propiedades 1 y 2: totales del documento, ISV por la regla del Art. 9 y precios con ISV incluido
// (packages/core/src/calculo.ts: impuestoArt9, baseDesdePrecioConISV, calcularCentavos, validarLineas).
//
// Uso: node verificacion/z3/calculo.mjs
import { azar, evaluar, Informe, iniciarZ3, nucleo, verificar } from './comun.mjs';
import { crearModelo, MAXIMO_ESCALADO, MONTO_MAXIMO_CENTAVOS, TASAS } from './modelo.mjs';

const { Z, cerrar } = await iniciarZ3();
const core = await nucleo();
const m = crearModelo(Z);
const informe = new Informe('z3: cálculo de totales e ISV (calculo.ts)', 'z3-calculo.txt');
const M = MONTO_MAXIMO_CENTAVOS;
const I = m.I;

// ---------------------------------------------------------------------------------------------------------
// Terminación del ciclo de baseDesdePrecioConISV: cuántas vueltas da como máximo.
// ---------------------------------------------------------------------------------------------------------
const T = Z.Int.const('T');
const rangoT = [T.ge(0), T.le(M)];
informe.linea('## Precio con ISV incluido: terminación del ciclo `while` de baseDesdePrecioConISV');
let VUELTAS = 0;
for (const [nombre, tasa] of Object.entries(TASAS)) {
  // La menor cantidad de vueltas k tal que, para todo T del rango, el ciclo ya terminó tras k vueltas.
  let k = 0;
  for (; k <= 6; k++) {
    const s = new Z.Solver();
    s.add(...rangoT, Z.Not(m.baseDesdePrecioConISV(T, tasa, k).terminado));
    if ((await s.check()) === 'unsat') break;
  }
  VUELTAS = Math.max(VUELTAS, k);
  await verificar(Z, informe, {
    id: `P2.0-${nombre}`, nombre: `al ${tasa} % el ciclo termina en a lo sumo ${k} vuelta(s) para todo 0 ≤ T ≤ 10^15 − 1`,
    hipotesis: rangoT, tesis: m.baseDesdePrecioConISV(T, tasa, k).terminado, variables: [['T', T]],
  });
  if (k > 0) {
    await verificar(Z, informe, {
      id: `P2.0-${nombre}-cota`, nombre: `al ${tasa} % hay totales que necesitan exactamente ${k} vuelta(s) (la cota es justa)`,
      esperado: 'contraejemplo', hipotesis: rangoT, tesis: m.baseDesdePrecioConISV(T, tasa, k - 1).terminado, variables: [['T', T]],
      confirmar: (v) => {
        const r = core.baseDesdePrecioConISV(v.T, tasa);
        return `baseDesdePrecioConISV(${v.T}n, ${tasa}) = { base: ${r.base}, isv: ${r.isv}, ajuste: ${r.ajuste} }`;
      },
    });
  }
}
informe.linea(`Con ${VUELTAS} vueltas desenrolladas el modelo es exactamente el ciclo del código en todo el rango.`);

// ---------------------------------------------------------------------------------------------------------
// Propiedad 2: el ISV (Art. 9) y los precios con ISV incluido.
// ---------------------------------------------------------------------------------------------------------
informe.linea('');
informe.linea('## Propiedad 2: redondeo del ISV (Ley del ISV, Art. 9)');
informe.linea('Regla que implementa impuestoArt9: ISV = base × tasa / 100 redondeado a centavos; una fracción < 0.005 baja,');
informe.linea('una fracción ≥ 0.005 sube. En centésimos de centavo: con e = base × tasa (ISV exacto × 100),');
informe.linea('ISV = ⌊e / 100⌋ si e mod 100 < 50, y ⌊e / 100⌋ + 1 si e mod 100 ≥ 50.');
const b = Z.Int.const('base');
const rangoB = [b.ge(0), b.le(M)];
for (const [nombre, tasa] of Object.entries(TASAS)) {
  const isv = m.impuestoArt9(b, tasa);
  const e = b.mul(tasa);
  const vars = [['base', b], ['isv', isv]];
  const confirmar = (v) => `impuestoArt9(${v.base}n, ${tasa}) = ${core.impuestoArt9(v.base, tasa)}n`;
  await verificar(Z, informe, {
    id: `P2.1a-${nombre}`, nombre: `ISV ${tasa} %: nunca cobra más que el exacto + ½ centavo (100·ISV ≤ base·tasa + 50)`,
    hipotesis: rangoB, tesis: isv.mul(100).le(e.add(50)), variables: vars, confirmar,
  });
  await verificar(Z, informe, {
    id: `P2.1b-${nombre}`, nombre: `ISV ${tasa} %: nunca cobra ½ centavo o más por debajo del exacto (100·ISV > base·tasa − 50)`,
    hipotesis: rangoB, tesis: isv.mul(100).gt(e.sub(50)), variables: vars, confirmar,
  });
  await verificar(Z, informe, {
    id: `P2.1c-${nombre}`, nombre: `ISV ${tasa} %: es exactamente la regla del Art. 9 (fracción < 0.005 baja, ≥ 0.005 sube)`,
    hipotesis: rangoB,
    tesis: Z.And(
      Z.Implies(e.mod(100).lt(50), isv.eq(e.div(100))),
      Z.Implies(e.mod(100).ge(50), isv.eq(e.div(100).add(1))),
    ),
    variables: vars, confirmar,
  });
}
// Mutante: redondear siempre hacia arriba (techo) cobra de más.
{
  const techo = b.mul(15).add(99).div(100);
  await verificar(Z, informe, {
    id: 'P2.1-M1', nombre: 'mutante «ISV con techo» contra P2.1a (debe cobrar de más en algún caso)', esperado: 'contraejemplo',
    hipotesis: rangoB, tesis: techo.mul(100).le(b.mul(15).add(50)), variables: [['base', b], ['isv_mutante', techo]],
    confirmar: (v) => `impuestoArt9(${v.base}n, 15) = ${core.impuestoArt9(v.base, 15)}n`,
  });
}

informe.linea('');
informe.linea('## Propiedad 2 (cont.): precio con ISV incluido, baseDesdePrecioConISV(T, tasa)');
informe.linea('Lo que promete su comentario: ISV impreso = impuestoArt9(base); base + ISV ≤ T (se cobra de menos, nunca de');
informe.linea('más); el ajuste (T − base − ISV) nunca pasa de 1 centavo por tasa; f(b) = b + ISV(b) crece de 1 en 1 o de 2 en 2.');
for (const [nombre, tasa] of Object.entries(TASAS)) {
  const r = m.baseDesdePrecioConISV(T, tasa, VUELTAS);
  const f = (x) => x.add(m.impuestoArt9(x, tasa));
  const vars = [['T', T], ['base', r.base], ['isv', r.isv], ['ajuste', r.ajuste]];
  const confirmar = (v) => {
    const c = core.baseDesdePrecioConISV(v.T, tasa);
    return `baseDesdePrecioConISV(${v.T}n, ${tasa}) = { base: ${c.base}, isv: ${c.isv}, ajuste: ${c.ajuste} }`;
  };
  await verificar(Z, informe, {
    id: `P2.2a-${nombre}`, nombre: `${tasa} %: base ≥ 0, ISV = impuestoArt9(base) y base + ISV ≤ T (nunca cobra más que el precio)`,
    hipotesis: rangoT, tesis: Z.And(r.base.ge(0), r.isv.eq(m.impuestoArt9(r.base, tasa)), r.base.add(r.isv).le(T)), variables: vars, confirmar,
  });
  await verificar(Z, informe, {
    id: `P2.2b-${nombre}`, nombre: `${tasa} %: el ajuste por redondeo es 0 o 1 centavo`,
    hipotesis: rangoT, tesis: Z.And(r.ajuste.ge(0), r.ajuste.le(1)), variables: vars, confirmar,
  });
  await verificar(Z, informe, {
    id: `P2.2c-${nombre}`, nombre: `${tasa} %: la base es la mayor posible (base + 1 + ISV(base + 1) > T)`,
    hipotesis: [...rangoT, T.gt(0)], tesis: f(r.base.add(1)).gt(T), variables: vars, confirmar,
  });
  {
    const x = Z.Int.const('x');
    await verificar(Z, informe, {
      id: `P2.2d-${nombre}`, nombre: `${tasa} %: si existe una base exacta x con x + ISV(x) = T, el ajuste es 0 (el precio se respeta)`,
      hipotesis: [...rangoT, x.ge(0), f(x).eq(T)], tesis: r.ajuste.eq(0), variables: [...vars, ['x', x]], confirmar,
    });
  }
  await verificar(Z, informe, {
    id: `P2.2e-${nombre}`, nombre: `${tasa} %: f(b) = b + ISV(b) crece de 1 en 1 o de 2 en 2 (0 ≤ b ≤ 10^15 − 1)`,
    hipotesis: rangoB, tesis: Z.And(f(b.add(1)).sub(f(b)).ge(1), f(b.add(1)).sub(f(b)).le(2)), variables: [['base', b]],
  });
}
// Periodicidad del ajuste: al 15 % f(b + 20) = f(b) + 23 y al 18 % f(b + 50) = f(b) + 59, así que el ajuste se
// repite con período 23 y 59. Con eso la proporción de totales que requieren ajuste es exacta.
for (const [nombre, tasa, periodoBase, periodoT] of [['ISV15', 15, 20n, 23n], ['ISV18', 18, 50n, 59n]]) {
  const r1 = m.baseDesdePrecioConISV(T, tasa, VUELTAS);
  const r2 = m.baseDesdePrecioConISV(T.add(periodoT), tasa, VUELTAS);
  await verificar(Z, informe, {
    id: `P2.3-${nombre}`, nombre: `${tasa} %: el ajuste tiene período ${periodoT} (ajuste(T + ${periodoT}) = ajuste(T) y base(T + ${periodoT}) = base(T) + ${periodoBase})`,
    hipotesis: [T.ge(1), T.le(M - periodoT)], tesis: Z.And(r2.ajuste.eq(r1.ajuste), r2.base.eq(r1.base.add(periodoBase))),
    variables: [['T', T]],
  });
  let conAjuste = 0;
  for (let t = 1n; t <= periodoT; t++) if (core.baseDesdePrecioConISV(t, tasa).ajuste !== 0n) conAjuste += 1;
  informe.linea(`  ${tasa} %: en un período (T = 1…${periodoT}) el código real da ${conAjuste} totales con ajuste: ` +
    `${conAjuste}/${periodoT} = ${(100 * conAjuste / Number(periodoT)).toFixed(2)} % de los totales (el comentario dice ≈${tasa === 15 ? 13 : 15} %).`);
}
// Mutantes: sin el ciclo, la base calculada de un solo golpe falla alguna de las promesas.
{
  const confirmar = (v) => {
    const c = core.baseDesdePrecioConISV(v.T, 15);
    return `baseDesdePrecioConISV(${v.T}n, 15) = { base: ${c.base}, isv: ${c.isv}, ajuste: ${c.ajuste} }`;
  };
  const redondeada = m.dividirRedondeando(T.mul(100), I(115));
  await verificar(Z, informe, {
    id: 'P2.2-M1', nombre: 'mutante «base = 100·T / 115 redondeada, sin ciclo» contra P2.2a (debe cobrar de más en algún caso)',
    esperado: 'contraejemplo', hipotesis: rangoT, tesis: redondeada.add(m.impuestoArt9(redondeada, 15)).le(T),
    variables: [['T', T], ['base_mutante', redondeada]], confirmar,
  });
  const truncada = T.mul(100).div(115);
  await verificar(Z, informe, {
    id: 'P2.2-M2', nombre: 'mutante «base = ⌊100·T / 115⌋, sin ciclo» contra P2.2c (debe quedarse corta en algún caso)',
    esperado: 'contraejemplo', hipotesis: [...rangoT, T.gt(0)], tesis: truncada.add(1).add(m.impuestoArt9(truncada.add(1), 15)).gt(T),
    variables: [['T', T], ['base_mutante', truncada]], confirmar,
  });
}

// ---------------------------------------------------------------------------------------------------------
// Propiedad 1: totales del documento.
// ---------------------------------------------------------------------------------------------------------
informe.linea('');
informe.linea('## Propiedad 1: totales de calcularCentavos');
informe.linea('Entradas: importes netos por grupo de tasa G15, G18, G0 (GRAVADO0), GE (EXENTO), ≥ 0, que pasan el tope de');
informe.linea('validarLineas (total con ISV por grupo ≤ 10^15 − 1), y las opciones preciosIncluyenISV y exonerado (las 4 combinaciones).');
const g = { G15: Z.Int.const('G15'), G18: Z.Int.const('G18'), G0: Z.Int.const('G0'), GE: Z.Int.const('GE') };
const incluye = Z.Bool.const('preciosIncluyenISV');
const exonerado = Z.Bool.const('exonerado');
const hipG = [g.G15.ge(0), g.G18.ge(0), g.G0.ge(0), g.GE.ge(0), m.totalMaximo(g).le(M)];
const t = m.totales(g, incluye, exonerado, VUELTAS);
const sumaG = g.G15.add(g.G18).add(g.G0).add(g.GE);
const varsG = [
  ['G15', g.G15], ['G18', g.G18], ['G0', g.G0], ['GE', g.GE], ['preciosIncluyenISV', incluye], ['exonerado', exonerado],
  ['total', t.total], ['ajustePorRedondeo', t.ajustePorRedondeo],
];
const lineasDe = (v) => [
  ['ISV15', v.G15], ['ISV18', v.G18], ['GRAVADO0', v.G0], ['EXENTO', v.GE],
].filter(([, c]) => c > 0n).map(([isv, c]) => ({ descripcion: 'x', cantidad: '1', precioUnitario: core.centavosATexto(c), isv }));
const confirmarG = (v) => {
  const lineas = lineasDe(v);
  if (!lineas.length) return 'sin líneas';
  const r = core.calcularCentavos(lineas, { preciosIncluyenISV: v.preciosIncluyenISV, exonerado: v.exonerado }).totales;
  return `calcularCentavos → total ${r.total}, ajustePorRedondeo ${r.ajustePorRedondeo}`;
};
const enTodos = (id, nombre, tesis, hip = []) =>
  verificar(Z, informe, { id, nombre, hipotesis: [...hipG, ...hip], tesis, variables: varsG, confirmar: confirmarG });

await enTodos('P1.1', 'total = gravado15 + gravado18 + gravado0 + exento + exonerado + isv15 + isv18 (ajustePorRedondeo no forma parte del total)',
  t.total.eq(t.importeGravado15.add(t.importeGravado18).add(t.importeGravado0).add(t.importeExento).add(t.importeExonerado).add(t.isv15).add(t.isv18)));
await enTodos('P1.2', 'subtotal + isv15 + isv18 = total y baseCreditoFiscal = gravado15 + gravado18',
  Z.And(t.subtotal.add(t.isv15).add(t.isv18).eq(t.total), t.baseCreditoFiscal.eq(t.importeGravado15.add(t.importeGravado18))));
await enTodos('P1.3', 'precios sin ISV y sin exoneración: total = ΣG + impuestoArt9(G15, 15) + impuestoArt9(G18, 18)',
  t.total.eq(sumaG.add(m.impuestoArt9(g.G15, 15)).add(m.impuestoArt9(g.G18, 18))), [Z.Not(incluye), Z.Not(exonerado)]);
await enTodos('P1.4', 'precios con ISV incluido y sin exoneración: total + ajustePorRedondeo = ΣG (suma de precios cobrados), ajuste de cada tasa ∈ {0, 1}',
  Z.And(t.total.add(t.ajustePorRedondeo).eq(sumaG), t.ajuste15.ge(0), t.ajuste15.le(1), t.ajuste18.ge(0), t.ajuste18.le(1),
    t.ajustePorRedondeo.ge(0), t.ajustePorRedondeo.le(2)),
  [incluye, Z.Not(exonerado)]);
await enTodos('P1.5', 'exonerado: sin ISV ni ajuste; total = ΣG (precios sin ISV) o total = base15 + base18 + G0 + GE ≤ ΣG (con ISV incluido)',
  Z.And(t.isv15.eq(0), t.isv18.eq(0), t.ajustePorRedondeo.eq(0), t.importeGravado15.eq(0), t.importeGravado18.eq(0),
    Z.Implies(Z.Not(incluye), t.total.eq(sumaG)), Z.Implies(incluye, Z.And(t.total.eq(t.base15.add(t.base18).add(g.G0).add(g.GE)), t.total.le(sumaG)))),
  [exonerado]);
await enTodos('P1.6', 'el tope de validarLineas cubre los 4 modos: 0 ≤ total ≤ 10^15 − 1 y todos los importes ≥ 0',
  Z.And(t.total.ge(0), t.total.le(M), t.subtotal.ge(0), t.isv15.ge(0), t.isv18.ge(0), t.importeExonerado.ge(0),
    t.importeGravado15.ge(0), t.importeGravado18.ge(0), t.ajustePorRedondeo.ge(0)));
await enTodos('P1.7', 'sin exoneración, el ISV impreso de cada tasa es impuestoArt9 del gravado impreso (tasa × base, Art. 9)',
  Z.And(t.isv15.eq(m.impuestoArt9(t.importeGravado15, 15)), t.isv18.eq(m.impuestoArt9(t.importeGravado18, 18))), [Z.Not(exonerado)]);

// Línea: importe = bruto − descuento, bruto = cantidad × precio redondeado a centavos.
informe.linea('');
{
  const cantidad = Z.Int.const('cantidad');
  const precio = Z.Int.const('precio');
  const descuento = Z.Int.const('descuento');
  const br = m.bruto(cantidad, precio);
  // Las cotas son la primera condición de decimalRepresentable; la segunda (ida y vuelta por Number) solo
  // restringe más las entradas, así que la propiedad vale también para el conjunto real.
  const hip = [cantidad.gt(0), cantidad.le(MAXIMO_ESCALADO), precio.ge(0), precio.le(MAXIMO_ESCALADO), descuento.ge(0), descuento.le(br)];
  await verificar(Z, informe, {
    id: 'P1.8', nombre: 'línea: bruto está a ½ centavo o menos de cantidad × precio exacto, e importe = bruto − descuento ≥ 0',
    hipotesis: hip,
    tesis: Z.And(m.abs(br.mul(2_000_000).sub(cantidad.mul(precio).mul(2))).le(1_000_000), br.sub(descuento).ge(0)),
    variables: [['cantidad', cantidad], ['precio', precio], ['descuento', descuento], ['bruto', br]],
  });
}

// ---------------------------------------------------------------------------------------------------------
// Fidelidad: el modelo de z3 y el código real dan los mismos totales.
// ---------------------------------------------------------------------------------------------------------
informe.linea('');
{
  const rnd = azar(7n);
  let casos = 0;
  let distintos = 0;
  const campos = ['total', 'ajustePorRedondeo', 'isv15', 'isv18', 'importeGravado15', 'importeGravado18', 'importeExonerado'];
  const comparar = async (G, inc, exo, real) => {
    casos += 1;
    const tm = m.totales({ G15: I(G.G15), G18: I(G.G18), G0: I(G.G0), GE: I(G.GE) }, Z.Bool.val(inc), Z.Bool.val(exo), VUELTAS);
    for (const c of campos) {
      const v = await evaluar(Z, tm[c]);
      if (v !== real[c]) {
        distintos += 1;
        if (distintos <= 5) informe.falla(`fidelidad: ${c} modelo ${v} ≠ código ${real[c]} (G=${JSON.stringify(G, (_, x) => (typeof x === 'bigint' ? String(x) : x))}, incluye=${inc}, exonerado=${exo})`);
        return;
      }
    }
  };
  const tasas = ['ISV15', 'ISV18', 'GRAVADO0', 'EXENTO'];
  for (let i = 0; i < 400; i++) {
    const inc = (i & 1) === 1;
    const exo = (i & 2) === 2;
    let lineas;
    if (i % 4 < 2) {
      // Documento de varias líneas con cantidades y precios de hasta 4 decimales y descuentos.
      lineas = Array.from({ length: Number(rnd.entre(1n, 4n)) }, () => {
        const cant = rnd.entre(1n, 10n ** BigInt(rnd.entre(1n, 8n)));
        const prec = rnd.logaritmico(10n ** 10n);
        const br = (cant * prec * 2n + 1_000_000n) / 2_000_000n;
        return {
          descripcion: 'x', cantidad: core.escaladoATexto(cant, 4), precioUnitario: core.escaladoATexto(prec, 4),
          isv: tasas[Number(rnd.entre(0n, 3n))], descuento: core.centavosATexto(br > 0n ? rnd.entre(0n, br) : 0n),
        };
      });
    } else {
      // Una línea por grupo, con montos grandes cerca del tope.
      const G = { G15: rnd.logaritmico(M / 3n), G18: rnd.logaritmico(M / 3n), G0: rnd.logaritmico(M / 10n), GE: rnd.logaritmico(M / 10n) };
      lineas = lineasDe(G);
      if (!lineas.length) continue;
    }
    const r = core.calcularCentavos(lineas, { preciosIncluyenISV: inc, exonerado: exo });
    const G = { G15: 0n, G18: 0n, G0: 0n, GE: 0n };
    const clave = { ISV15: 'G15', ISV18: 'G18', GRAVADO0: 'G0', EXENTO: 'GE' };
    for (const l of r.lineas) G[clave[l.entrada.isv]] += l.importe;
    await comparar(G, inc, exo, r.totales);
  }
  informe.linea(`Fidelidad modelo z3 ↔ calcularCentavos real: ${casos} documentos, ${distintos} distintos.`);
}

const fallas = informe.cerrar();
cerrar();
process.exit(fallas ? 1 : 0);
