// Corre TLC sobre cada modelo y cada variante, y compara con lo esperado:
// - «cumple»: TLC agota el espacio de estados sin violaciones.
// - «viola»: TLC encuentra un contraejemplo de la invariante o propiedad objetivo (mutantes y observaciones).
// Guarda un resumen por corrida en verificacion/resultados/tlc/ y uno general en verificacion/resultados/tlc-resumen.txt.
//
// Uso: node verificacion/tla/correr-tlc.mjs [prefijo]   (p. ej. «Idempotencia» corre solo ese modelo)
// Requiere Java 11+ y verificacion/herramientas/tla2tools.jar (ver verificacion/README.md).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const aqui = dirname(fileURLToPath(import.meta.url));
const JAR = join(aqui, '..', 'herramientas', 'tla2tools.jar');
const RESULTADOS = join(aqui, '..', 'resultados');

/** Qué se espera de cada corrida. `objetivo`: invariante o propiedad que el contraejemplo debe violar. */
export const CORRIDAS = [
  { modelo: 'Correlativos', cfg: 'Correlativos', esperado: 'cumple' },
  { modelo: 'Correlativos', cfg: 'Correlativos_mut_reloj_antes_del_bloqueo', esperado: 'viola', objetivo: 'ConfirmadoDentroDelLimite' },
  { modelo: 'Correlativos', cfg: 'Correlativos_mut_sin_revision_final', esperado: 'viola', objetivo: 'ConfirmadoDentroDelLimite' },
  { modelo: 'Correlativos', cfg: 'Correlativos_sin_vigencia_con_revision', esperado: 'cumple' },
  { modelo: 'Correlativos', cfg: 'Correlativos_sin_cronologia', esperado: 'cumple' },
  { modelo: 'Correlativos', cfg: 'Correlativos_sin_bloqueo_con_unico', esperado: 'cumple' },
  { modelo: 'Correlativos', cfg: 'Correlativos_mut_sin_bloqueo', esperado: 'viola', objetivo: 'SinDuplicados' },
  { modelo: 'Correlativos', cfg: 'Correlativos_mut_serie_retrocede', esperado: 'viola', objetivo: 'SerieNoRetrocede' },
  { modelo: 'Correlativos', cfg: 'Correlativos_mut_serie_no_cubre', esperado: 'viola', objetivo: 'SerieCubreLoEmitido' },
  { modelo: 'Correlativos', cfg: 'Correlativos_mut_reserva_aparte', esperado: 'viola', objetivo: 'SinHuecos' },
  { modelo: 'Correlativos', cfg: 'Correlativos_mut_sin_vigencia', esperado: 'viola', objetivo: 'FechaDentroDelLimite' },
  { modelo: 'Correlativos', cfg: 'Correlativos_mut_sin_fin_de_rango', esperado: 'viola', objetivo: 'DentroDelRango' },
  { modelo: 'Correlativos', cfg: 'Correlativos_mut_sin_cronologia', esperado: 'viola', objetivo: 'OrdenCronologico' },
  { modelo: 'Idempotencia', cfg: 'Idempotencia', esperado: 'cumple' },
  { modelo: 'Idempotencia', cfg: 'Idempotencia_sin_candado', esperado: 'cumple' },
  { modelo: 'Idempotencia', cfg: 'Idempotencia_sin_unico', esperado: 'cumple' },
  { modelo: 'Idempotencia', cfg: 'Idempotencia_mut_sin_candado_ni_unico', esperado: 'viola', objetivo: 'AloSumoUnDocumento' },
  { modelo: 'Idempotencia', cfg: 'Idempotencia_mut_sin_revisar_filas', esperado: 'viola', objetivo: 'Respuestas201Coinciden' },
  { modelo: 'Idempotencia', cfg: 'Idempotencia_mut_sin_comparar_huella', esperado: 'viola', objetivo: 'HuellaRespetada' },
  { modelo: 'Idempotencia', cfg: 'Idempotencia_mut_sin_releer', esperado: 'viola', objetivo: 'SinError500' },
  { modelo: 'NotasAnulacion', cfg: 'NotasAnulacion', esperado: 'cumple' },
  { modelo: 'NotasAnulacion', cfg: 'NotasAnulacion_sin_ya_anulado', esperado: 'cumple' },
  { modelo: 'NotasAnulacion', cfg: 'NotasAnulacion_mut_sin_bloqueo_original', esperado: 'viola', objetivo: 'SaldoRespetado' },
  { modelo: 'NotasAnulacion', cfg: 'NotasAnulacion_mut_sin_bloqueo_original_anulacion', esperado: 'viola', objetivo: 'OriginalAnuladoSinNotas' },
  { modelo: 'NotasAnulacion', cfg: 'NotasAnulacion_mut_sin_revisar_notas', esperado: 'viola', objetivo: 'OriginalAnuladoSinNotas' },
  { modelo: 'NotasAnulacion', cfg: 'NotasAnulacion_mut_reanular', esperado: 'viola', objetivo: 'AnuladoInmutable' },
  { modelo: 'CuotaMensual', cfg: 'CuotaMensual', esperado: 'cumple' },
  { modelo: 'CuotaMensual', cfg: 'CuotaMensual_demo', esperado: 'cumple' },
  { modelo: 'CuotaMensual', cfg: 'CuotaMensual_mut_sin_bloqueo_fila', esperado: 'viola', objetivo: 'NuncaSobreElLimite' },
  { modelo: 'CuotaMensual', cfg: 'CuotaMensual_mut_contador', esperado: 'viola', objetivo: 'ContadorExacto' },
  { modelo: 'CuotaMensual', cfg: 'CuotaMensual_mut_demo_sin_candado', esperado: 'viola', objetivo: 'NuncaSobreElLimite' },
];

/** Lo que dijo TLC: resultado, propiedad violada, estados distintos, diámetro y la traza (si hubo). */
export function analizar(salida) {
  const lineas = salida.split(/\r?\n/);
  const sinErrores = /Model checking completed\. No error has been found\./.test(salida);
  const inv = /Invariant (\w+) is violated/.exec(salida);
  const accion = /Action property (\w+)\b.*is violated/.exec(salida) ?? /Temporal properties were violated/.exec(salida);
  const propiedadAccion = accion ? (accion[1] ?? /PROPERTIES (\w+)/.exec(salida)?.[1] ?? 'propiedad temporal') : null;
  const finales = [...salida.matchAll(/([\d.,]+) states generated, ([\d.,]+) distinct states found, ([\d.,]+) states left on queue/g)].pop();
  const num = (t) => (t ? Number(t.replace(/[.,]/g, '')) : null);
  const diametro = num(/depth of the complete state graph search is (\d+)/.exec(salida)?.[1]);
  const inicioTraza = lineas.findIndex((l) => /^Error: (Invariant|Action property|Temporal)/.test(l) || /is violated/.test(l));
  const finTraza = lineas.findIndex((l, i) => i > inicioTraza && /states generated/.test(l));
  return {
    resultado: sinErrores ? 'cumple' : inv || accion ? 'viola' : 'error',
    violada: inv?.[1] ?? propiedadAccion,
    generados: num(finales?.[1]),
    distintos: num(finales?.[2]),
    diametro,
    pasos: (salida.match(/^State \d+:/gm) ?? []).length,
    traza: inicioTraza >= 0 ? lineas.slice(inicioTraza, finTraza > 0 ? finTraza : undefined).join('\n') : '',
    resumen: lineas.filter((l) => /^(TLC2 Version|Model checking completed|Error:|Finished in|.*distinct states found|The depth|.*is violated|Running )/.test(l)).join('\n'),
  };
}

export function correrTLC(filtro = '') {
  if (!existsSync(JAR)) {
    console.error(`Falta ${JAR}. Descárgalo como dice verificacion/README.md (tla2tools.jar v1.8.0).`);
    return 1;
  }
  mkdirSync(join(RESULTADOS, 'tlc'), { recursive: true });
  const filas = [];
  let fallas = 0;
  for (const c of CORRIDAS.filter((x) => x.cfg.startsWith(filtro))) {
    const meta = join(tmpdir(), `factura-hn-tlc-${c.cfg}-${process.pid}`);
    const inicio = performance.now();
    const r = spawnSync('java', [
      '-XX:+UseParallelGC', '-cp', JAR, 'tlc2.TLC', '-workers', 'auto', '-deadlock', '-cleanup', '-noGenerateSpecTE',
      '-metadir', meta, `${c.modelo}.tla`, '-config', `${c.cfg}.cfg`,
    ], { cwd: aqui, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    try {
      rmSync(meta, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows puede retener los archivos de TLC unos instantes; es un directorio temporal.
    }
    const segundos = ((performance.now() - inicio) / 1000).toFixed(1);
    const salida = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    const a = analizar(salida);
    const ok = a.resultado === c.esperado && (c.esperado !== 'viola' || a.violada === c.objetivo);
    if (!ok) fallas += 1;
    const estado = ok ? 'OK   ' : 'FALLA';
    const detalle = a.resultado === 'viola' ? `viola ${a.violada}` : a.resultado;
    const linea = `${estado} ${c.cfg.padEnd(52)} esperado: ${(c.esperado === 'viola' ? `viola ${c.objetivo}` : 'cumple').padEnd(34)} ` +
      `obtenido: ${detalle.padEnd(34)} estados distintos: ${String(a.distintos ?? '?').padStart(9)}  ` +
      (a.resultado === 'viola' ? `traza de ${a.pasos} estados` : `diámetro: ${a.diametro ?? '-'}`) + `  (${segundos} s)`;
    console.log(linea);
    filas.push(linea);
    writeFileSync(join(RESULTADOS, 'tlc', `${c.cfg}.txt`), [
      `Modelo: ${c.modelo}.tla   Configuración: ${c.cfg}.cfg`,
      `Esperado: ${c.esperado === 'viola' ? `contraejemplo de ${c.objetivo}` : 'sin violaciones (espacio de estados agotado)'}`,
      `Obtenido: ${detalle}   Estados generados: ${a.generados ?? '?'}   Estados distintos: ${a.distintos ?? '?'}   ${a.resultado === 'viola' ? `Traza: ${a.pasos} estados` : `Diámetro: ${a.diametro ?? '-'}`}   Tiempo: ${segundos} s`,
      '',
      '--- Resumen de TLC ---',
      a.resumen,
      ...(a.traza ? ['', '--- Traza del contraejemplo ---', a.traza] : []),
      ...(a.resultado === 'error' ? ['', '--- Salida completa ---', salida] : []),
      '',
    ].join('\n'));
  }
  writeFileSync(join(RESULTADOS, 'tlc-resumen.txt'), [
    `# TLC: ${new Date().toISOString()}`,
    ...filas,
    '',
    fallas === 0 ? 'RESULTADO: todas las corridas dieron lo esperado.' : `RESULTADO: ${fallas} corrida(s) distinta(s) de lo esperado.`,
    '',
  ].join('\n'));
  console.log(fallas === 0 ? 'TLC: todas las corridas dieron lo esperado.' : `TLC: ${fallas} corrida(s) distinta(s) de lo esperado.`);
  return fallas ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = correrTLC(process.argv[2] ?? '');
}
