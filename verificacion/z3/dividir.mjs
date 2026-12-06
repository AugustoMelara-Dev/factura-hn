// Propiedad 3: `dividirRedondeando` (packages/core/src/dinero.ts) redondea al entero más cercano y, en un empate
// exacto (fracción = ½), se aleja de cero, como dice su comentario («mitad lejos de cero: la regla del Art. 9»).
//
// Uso: node verificacion/z3/dividir.mjs
import { azar, evaluar, Informe, iniciarZ3, nucleo, verificar } from './comun.mjs';
import { crearModelo, MONTO_MAXIMO_CENTAVOS } from './modelo.mjs';

const { Z, cerrar } = await iniciarZ3();
const core = await nucleo();
const m = crearModelo(Z);
const informe = new Informe('z3: dividirRedondeando (dinero.ts)', 'z3-dividir.txt');
const M = MONTO_MAXIMO_CENTAVOS;

const n = Z.Int.const('n');
const d = Z.Int.const('d');
const r = m.dividirRedondeando(n, d);
const distancia = m.abs(r.mul(d).mul(2).sub(n.mul(2))); // |2·r·d − 2·n| = 2·|d|·|r − n/d|
const enRango = [n.ge(-M), n.le(M), d.ge(-M), d.le(M), d.neq(0)];
const variables = [['n', n], ['d', d], ['r', r]];
const confirmar = (v) => `dividirRedondeando(${v.n}n, ${v.d}n) = ${core.dividirRedondeando(v.n, v.d)}n`;

// Especificación (d ≠ 0):
const masCercano = distancia.le(m.abs(d)); // |r − n/d| ≤ ½
const empateLejosDeCero = Z.Implies(distancia.eq(m.abs(d)), m.abs(r.mul(d)).gt(m.abs(n))); // empate → |r| > |n/d|
const signo = Z.And(Z.Implies(n.mul(d).ge(0), r.ge(0)), Z.Implies(n.mul(d).le(0), r.le(0)));
const especificacion = Z.And(masCercano, empateLejosDeCero, signo);

informe.linea('Rango: |n| ≤ MONTO_MAXIMO_CENTAVOS = 10^15 − 1, 0 < |d| ≤ MONTO_MAXIMO_CENTAVOS.');
await verificar(Z, informe, { id: 'P3.1', nombre: 'el resultado es el entero más cercano a n/d (|r − n/d| ≤ ½)', hipotesis: enRango, tesis: masCercano, variables, confirmar });
await verificar(Z, informe, { id: 'P3.2', nombre: 'en un empate exacto (n/d = k + ½) el resultado se aleja de cero', hipotesis: enRango, tesis: empateLejosDeCero, variables, confirmar });
await verificar(Z, informe, { id: 'P3.3', nombre: 'el signo del resultado es el de n/d (o el resultado es 0)', hipotesis: enRango, tesis: signo, variables, confirmar });
await verificar(Z, informe, {
  id: 'P3.4', nombre: 'simetría: dividirRedondeando(−n, d) = −dividirRedondeando(n, d)', hipotesis: enRango,
  tesis: m.dividirRedondeando(n.neg(), d).eq(r.neg()), variables, confirmar,
});
// La especificación determina un único entero: si otro entero r2 la cumple, r2 = r. Así P3.1-P3.3 no son una
// especificación floja que cualquier redondeo cumpliría.
{
  const r2 = Z.Int.const('r2');
  const dist2 = m.abs(r2.mul(d).mul(2).sub(n.mul(2)));
  const espec2 = Z.And(dist2.le(m.abs(d)), Z.Implies(dist2.eq(m.abs(d)), m.abs(r2.mul(d)).gt(m.abs(n))));
  await verificar(Z, informe, {
    id: 'P3.5', nombre: 'la especificación admite un solo entero (cualquier r2 que la cumpla es igual a r)',
    hipotesis: [...enRango, espec2], tesis: r2.eq(r), variables: [...variables, ['r2', r2]],
  });
}
informe.linea('');
informe.linea('Sin cota (enteros arbitrarios, d ≠ 0): cubre los productos de `bruto` (cantidad × precio hasta ~10^39).');
await verificar(Z, informe, { id: 'P3.6', nombre: 'especificación completa (P3.1-P3.3) para todo entero n y todo d ≠ 0', hipotesis: [d.neq(0)], tesis: especificacion, variables, confirmar });

// Control de no vacuidad: dos redondeos alterados deben violar la especificación.
informe.linea('');
informe.linea('Mutantes (deben dar contraejemplo):');
{
  const abs = m.abs;
  const negativo = Z.Xor(n.lt(0), d.lt(0));
  const q = abs(n).mul(2).add(abs(d)).sub(1).div(abs(d).mul(2)); // empates hacia cero
  const rm = Z.If(negativo, q.neg(), q);
  const dm = abs(rm.mul(d).mul(2).sub(n.mul(2)));
  await verificar(Z, informe, {
    id: 'P3.M1', nombre: 'mutante «empates hacia cero» contra P3.2', esperado: 'contraejemplo', hipotesis: enRango,
    tesis: Z.Implies(dm.eq(abs(d)), abs(rm.mul(d)).gt(abs(n))), variables: [['n', n], ['d', d], ['r_mutante', rm]],
    confirmar,
  });
  const qt = abs(n).div(abs(d)); // truncar
  const rt = Z.If(negativo, qt.neg(), qt);
  await verificar(Z, informe, {
    id: 'P3.M2', nombre: 'mutante «truncar» contra P3.1', esperado: 'contraejemplo', hipotesis: enRango,
    tesis: abs(rt.mul(d).mul(2).sub(n.mul(2))).le(abs(d)), variables: [['n', n], ['d', d], ['r_mutante', rt]], confirmar,
  });
}

// Fidelidad del modelo: el modelo de z3 y el código real dan lo mismo en muestras (empates incluidos).
informe.linea('');
{
  const g = azar(3n);
  let casos = 0;
  let distintos = 0;
  const probar = async (a, b) => {
    casos += 1;
    const esperado = await evaluar(Z, m.dividirRedondeando(Z.Int.val(a), Z.Int.val(b)));
    const real = core.dividirRedondeando(a, b);
    if (esperado !== real) {
      distintos += 1;
      if (distintos <= 5) informe.falla(`fidelidad: modelo ${esperado} ≠ código ${real} para (${a}, ${b})`);
    }
  };
  for (const a of [0n, 1n, -1n, 5n, -5n, 50n, -50n, 150n, -150n, M, -M]) for (const b of [1n, -1n, 2n, -2n, 100n, -100n, 3n, M, -M]) await probar(a, b);
  for (let i = 0; i < 2000; i++) {
    const b = (g.siguiente() & 1n ? 1n : -1n) * (g.logaritmico(M) + 1n);
    if (i % 2 === 0) await probar((g.siguiente() & 1n ? 1n : -1n) * g.logaritmico(M), b);
    // La otra mitad son empates exactos: n / (2b) = (2k + 1) / 2.
    else await probar((2n * g.entre(-1000n, 1000n) + 1n) * b, 2n * b);
  }
  informe.linea(`Fidelidad modelo z3 ↔ código real: ${casos} casos, ${distintos} distintos.`);
}

const fallas = informe.cerrar();
cerrar();
process.exit(fallas ? 1 : 0);
