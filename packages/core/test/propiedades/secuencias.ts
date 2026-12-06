/**
 * Secuencias de comandos generadas para las propiedades sobre documentos reales.
 *
 * Una secuencia registra autorizaciones, emite facturas y notas de crédito y débito (con los caminos de error:
 * autorización vencida, rango agotado, nota mayor que el saldo, original de otro tenant…), anula, consulta y lista,
 * con un reloj fijo que avanza (y a veces retrocede) por comandos. Se ejecuta con el código real (`crearFacturador`,
 * `anular`, `corregirFechaAdelantada`) sobre cualquier `AlmacenFiscal`: la misma secuencia da la misma bitácora de
 * resultados en cualquier almacén correcto.
 *
 * `verificarInvariantes` comprueba sobre una ejecución, con un modelo independiente del código:
 * - correlativos: cada emisión toma el menor número mayor que el último consumido entre los rangos de las
 *   autorizaciones vigentes ese día; sin números repetidos; si no hay número, no se emite;
 * - fuera del rango o después de la fecha límite no se emite;
 * - notas de crédito en lempiras, con RTN, y la suma de las vigentes nunca pasa del total (ni del gravado ni del ISV
 *   por tasa) del original;
 * - un documento anulado nunca cambia;
 * - el total en letras se lee de vuelta como `totales.total` (analizador independiente de verificacion/z3);
 * - totales = gravado + exento + exonerado + ISV, y el ISV sigue el redondeo del Art. 9.
 *
 * Datos ficticios: RTN 9999…, CAI `DEMO00-NO-VALIDO-…` (autorizaciones de prueba).
 */
import {
  calcularDocumento,
  corregirFechaAdelantada,
  crearFacturador,
  ErrorValidacion,
  eventosAuditoria,
  fechaHonduras,
  identificadorDeNumero,
  normalizarCAI,
  redondearDecimal,
  renderizarHTML,
  rtnDelCliente,
  type AlmacenFiscal,
  type DocumentoFiscal,
  type FiltroDocumentos,
  type LineaEntrada,
  type TratamientoISV,
} from '../../src';
import { notaEnLempiras } from '../../src/documento';
import { parsear as parsearLetras } from '../../../../verificacion/z3/analizador-letras.mjs';
import { fc } from './config';

export const EMISOR = {
  rtn: '99990000000001',
  razonSocial: 'Comercial Ejemplo S. de R.L.',
  nombreComercial: 'Comercial Ejemplo',
  direccionCasaMatriz: 'Barrio El Centro, Ciudad Ejemplo',
  direccionEstablecimiento: 'Barrio El Centro, Ciudad Ejemplo',
  telefono: '0000-0001',
  correo: 'ventas@ejemplo.example',
};
export const PUNTOS = ['001', '002'] as const;
const RTN = ['99990000000101', '99990000000202'] as const;
const DIA = 86_400_000;

export type Tipo = '01' | '06' | '07';
/** CAI ficticio número `n` de un tipo. */
export const caiFicticio = (n: number, tipo: Tipo) => `DEMO00-NO-VALIDO-0000-0000-${String(n).padStart(8, '0')}-${tipo}`;

export interface LineaGen {
  cantidad: string;
  precio: string;
  isv: TratamientoISV;
  descuento?: string;
}
export interface VentaGen {
  lineas: LineaGen[];
  incluye: boolean;
  exonerado: boolean;
  moneda: 'HNL' | 'USD';
  tipoCambio: string;
  cliente: 'ninguno' | 'rtn' | 'otroRtn';
}
/** Documento al que apunta una nota, anulación o consulta: uno propio, uno del otro tenant o un número inventado. */
export interface RefGen {
  de: 'propio' | 'ajeno' | 'inventado';
  indice: number;
  punto: number;
  tipo: Tipo;
  correlativo: number;
  cai: number;
}
export type LineasNota = { modo: 'copia' } | { modo: 'parte'; porcentaje: number } | { modo: 'libre'; lineas: LineaGen[] };

export type Comando =
  | { op: 'reloj'; minutos: number }
  | { op: 'registrar'; t: number; punto: number; tipo: Tipo; cai: number; inicio: number; tamano: number; limite: number }
  | { op: 'factura'; t: number; punto: number; venta: VentaGen; salto: boolean }
  | { op: 'nota'; t: number; punto: number; tipo: '06' | '07'; ref: RefGen; lineas: LineasNota; cliente: 'original' | 'mismo' | 'otro' }
  | { op: 'anular'; t: number; ref: RefGen; motivo: string }
  | { op: 'buscar'; t: number; ref: RefGen }
  | { op: 'listar'; t: number; desde?: number; hasta?: number; punto?: number; tipo?: Tipo; ref?: RefGen }
  | { op: 'eventos'; t: number; punto?: number; tipo?: Tipo; evento?: 'DOCUMENTO_EMITIDO' | 'DOCUMENTO_ANULADO' | 'AUTORIZACION_REGISTRADA' }
  | { op: 'corregir'; t: number; punto: number; tipo: Tipo }
  | { op: 'reiniciar' };

export interface Secuencia {
  /** Instante inicial (ms desde 1970). */
  inicio: number;
  comandos: Comando[];
}

// --- Generadores ---------------------------------------------------------------------------------------------

// Casi todo en el tenant 0 y el punto 001, para que las operaciones se encuentren entre sí.
const tenant = fc.constantFrom(0, 0, 0, 0, 1);
const punto = fc.constantFrom(0, 0, 0, 1);
const tipo = fc.constantFrom<Tipo>('01', '01', '06', '06', '07');
const centavosATexto = (c: number) => `${Math.floor(c / 100)}.${String(c % 100).padStart(2, '0')}`;
const precio = fc.oneof(
  { weight: 5, arbitrary: fc.integer({ min: 1, max: 500_000 }).map(centavosATexto) },
  { weight: 2, arbitrary: fc.integer({ min: 1, max: 99_999_999 }).map((d) => `${Math.floor(d / 10_000)}.${String(d % 10_000).padStart(4, '0')}`) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 2_000_000_000 }).map(centavosATexto) },
);
const linea: fc.Arbitrary<LineaGen> = fc.record(
  {
    cantidad: fc.constantFrom('1', '1', '2', '3', '0.5', '1.25', '12', '0.001'),
    precio,
    isv: fc.constantFrom<TratamientoISV>('ISV15', 'ISV15', 'ISV18', 'GRAVADO0', 'EXENTO'),
    descuento: fc.oneof(fc.constant('0.10'), fc.integer({ min: 0, max: 100_000 }).map(centavosATexto)),
  },
  { requiredKeys: ['cantidad', 'precio', 'isv'] },
);
const lineas = fc.array(linea, { minLength: 1, maxLength: 3 });
const venta: fc.Arbitrary<VentaGen> = fc.record({
  lineas,
  incluye: fc.boolean(),
  exonerado: fc.oneof({ weight: 6, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
  moneda: fc.oneof({ weight: 5, arbitrary: fc.constant('HNL' as const) }, { weight: 1, arbitrary: fc.constant('USD' as const) }),
  tipoCambio: fc.constantFrom('24.6512', '25', '24.123456'),
  cliente: fc.constantFrom('ninguno', 'rtn', 'rtn', 'otroRtn'),
});
const ref: fc.Arbitrary<RefGen> = fc.record({
  de: fc.constantFrom('propio', 'propio', 'propio', 'propio', 'ajeno', 'inventado'),
  indice: fc.nat({ max: 50 }),
  punto,
  tipo: fc.constantFrom<Tipo>('01', '01', '01', '01', '01', '01', '01', '01', '06', '07'),
  correlativo: fc.integer({ min: 1, max: 30 }),
  cai: fc.integer({ min: 0, max: 2 }),
});
const registrar = fc.record({
  op: fc.constant('registrar' as const),
  t: tenant,
  punto,
  tipo,
  cai: fc.integer({ min: 0, max: 2 }),
  inicio: fc.integer({ min: 1, max: 20 }),
  tamano: fc.integer({ min: 1, max: 8 }),
  limite: fc.integer({ min: -2, max: 30 }),
});
/** Un registro que casi siempre deja emitir: rango amplio y fecha límite lejana. */
const registroUtil = (t: number, tipo: Tipo) =>
  fc.record({
    op: fc.constant('registrar' as const),
    t: fc.constant(t),
    punto: fc.constant(0),
    tipo: fc.constant(tipo),
    cai: fc.integer({ min: 0, max: 2 }),
    inicio: fc.integer({ min: 1, max: 5 }),
    tamano: fc.integer({ min: 2, max: 10 }),
    limite: fc.integer({ min: 3, max: 30 }),
  });
const comando: fc.Arbitrary<Comando> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ op: fc.constant('reloj' as const), minutos: fc.oneof(fc.integer({ min: 0, max: 600 }), fc.integer({ min: 600, max: 3 * 1440 }), fc.constantFrom(9 * 1440, -1440, -2 * 1440)) }) },
  { weight: 2, arbitrary: registrar },
  { weight: 8, arbitrary: fc.record({ op: fc.constant('factura' as const), t: tenant, punto, venta, salto: fc.boolean() }) },
  {
    weight: 7,
    arbitrary: fc.record({
      op: fc.constant('nota' as const),
      t: tenant,
      punto,
      tipo: fc.constantFrom<'06' | '07'>('06', '06', '06', '07'),
      ref,
      lineas: fc.oneof(
        { weight: 4, arbitrary: fc.constant({ modo: 'copia' as const }) },
        { weight: 3, arbitrary: fc.record({ modo: fc.constant('parte' as const), porcentaje: fc.integer({ min: 1, max: 100 }) }) },
        { weight: 1, arbitrary: fc.record({ modo: fc.constant('libre' as const), lineas }) },
      ),
      cliente: fc.constantFrom('original', 'mismo', 'mismo', 'otro'),
    }),
  },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('anular' as const), t: tenant, ref, motivo: fc.constantFrom('Error de captura', ' ', 'Devolución total') }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('buscar' as const), t: tenant, ref }) },
  {
    weight: 1,
    arbitrary: fc.record(
      { op: fc.constant('listar' as const), t: tenant, desde: fc.integer({ min: -1, max: 10 }), hasta: fc.integer({ min: -1, max: 10 }), punto, tipo, ref },
      { requiredKeys: ['op', 't'] },
    ),
  },
  {
    weight: 1,
    arbitrary: fc.record(
      { op: fc.constant('eventos' as const), t: tenant, punto, tipo, evento: fc.constantFrom('DOCUMENTO_EMITIDO' as const, 'DOCUMENTO_ANULADO' as const, 'AUTORIZACION_REGISTRADA' as const) },
      { requiredKeys: ['op', 't'] },
    ),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('corregir' as const), t: tenant, punto, tipo }) },
);

/** Instantes de 2026 a 2030, a cualquier hora (UTC). */
const inicio = fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2030, 11, 31) }).map((ms) => ms - (ms % 60_000));

/**
 * Secuencias de comandos. Empiezan con registros de factura y notas que dejan emitir (en el tenant 0 y a veces en el
 * 1) y otros 0 a 3 registros cualesquiera, y siguen con hasta `max` comandos
 * cualesquiera. Con `reinicios`, algunos comandos cierran y reabren el almacén.
 */
export function secuencias(o: { max?: number; reinicios?: boolean } = {}): fc.Arbitrary<Secuencia> {
  const cualquiera = o.reinicios
    ? fc.oneof({ weight: 12, arbitrary: comando }, { weight: 1, arbitrary: fc.constant({ op: 'reiniciar' as const }) })
    : comando;
  return fc
    .record({
      inicio,
      utiles: fc.tuple(registroUtil(0, '01'), registroUtil(0, '06'), registroUtil(0, '07'), fc.boolean(), registroUtil(1, '01'), registroUtil(1, '06')),
      preludio: fc.array(registrar, { maxLength: 3 }),
      comandos: fc.array(cualquiera, { maxLength: o.max ?? 20 }),
    })
    .map(({ inicio, utiles: [f, nc, nd, otro, f1, nc1], preludio, comandos }) => ({
      inicio,
      comandos: [f, nc, nd, ...(otro ? [f1, nc1] : []), ...preludio, ...comandos],
    }));
}

// --- Ejecución ----------------------------------------------------------------------------------------------

/** Dónde corre una secuencia: un almacén por tenant (0 y 1), aislados entre sí. */
export interface Mundo {
  almacen(t: number): AlmacenFiscal;
  /** Cierra los almacenes y los vuelve a abrir sobre los mismos datos (otra conexión, otro proceso). */
  reiniciar?(): Promise<void>;
}

export type Resultado = { ok: true; valor: unknown } | { ok: false; error: { clase: string; errores?: unknown; advertencias?: unknown; mensaje?: string } };

export interface Paso {
  comando: Comando;
  /** Instante y fecha de Honduras con que corrió el comando. */
  ahora: number;
  hoy: string;
  /** Tenant, serie y documento resueltos (si aplica). */
  t?: number;
  serie?: string;
  numero?: string;
  resultado: Resultado;
}

export interface Ejecucion {
  pasos: Paso[];
  /** Una línea JSON por paso: lo que se compara byte a byte entre almacenes. */
  bitacora: string[];
  /** Estado final por tenant: documentos, eventos y autorizaciones, en JSON. */
  final: string[];
  /** Documentos finales por tenant. */
  documentos: DocumentoFiscal[][];
}

function describir(e: unknown): Resultado {
  if (e instanceof ErrorValidacion) return { ok: false, error: { clase: 'ErrorValidacion', errores: e.errores, advertencias: e.advertencias } };
  const err = e as Error;
  return { ok: false, error: { clase: err?.constructor?.name ?? typeof e, mensaje: String(err?.message ?? e) } };
}

const textoLinea = (l: LineaGen): LineaEntrada => ({
  descripcion: 'Artículo de prueba',
  cantidad: l.cantidad,
  precioUnitario: l.precio,
  isv: l.isv,
  ...(l.descuento !== undefined ? { descuento: l.descuento } : {}),
});
const copiarLineas = (d: DocumentoFiscal): LineaEntrada[] =>
  d.lineas.map((l) => ({
    descripcion: l.descripcion,
    cantidad: String(l.cantidad),
    precioUnitario: String(l.precioUnitario),
    isv: l.isv,
    ...(l.descuento ? { descuento: String(l.descuento) } : {}),
  }));
/** Una línea con la misma tasa y cantidad que la primera del original y `porcentaje` % de su precio. */
const parteDe = (d: DocumentoFiscal, porcentaje: number): LineaEntrada[] => {
  const l = d.lineas[0]!;
  const p = redondearDecimal(l.precioUnitario, 4) * BigInt(porcentaje);
  const escalado = (p + 50n) / 100n; // 4 decimales
  const txt = `${escalado / 10_000n}.${String(escalado % 10_000n).padStart(4, '0')}`;
  return [{ descripcion: l.descripcion, cantidad: String(l.cantidad), precioUnitario: escalado > 0n ? txt : '0.0001', isv: l.isv }];
};

export async function ejecutar(s: Secuencia, mundo: Mundo): Promise<Ejecucion> {
  let ahora = s.inicio;
  const reloj = () => new Date(ahora);
  const fechaInicio = fechaHonduras(new Date(s.inicio));
  const enDias = (d: number) => new Date(Date.parse(`${fechaInicio}T00:00:00Z`) + d * DIA).toISOString().slice(0, 10);
  const emitidos: DocumentoFiscal[][] = [[], []];
  const series = [new Set<string>(), new Set<string>()];
  const pasos: Paso[] = [];
  const facturador = (t: number, p: number) =>
    crearFacturador({ almacen: mundo.almacen(t), emisor: EMISOR, establecimiento: '000', puntoEmision: PUNTOS[p], reloj, actor: `caja-${t}-${p}` });
  const inventado = (r: RefGen) => ({
    numero: `000-${PUNTOS[r.punto]}-${r.tipo}-${String(r.correlativo).padStart(8, '0')}`,
    cai: caiFicticio(r.cai, r.tipo),
    fecha: fechaHonduras(reloj()),
    doc: undefined as DocumentoFiscal | undefined,
  });
  const resolver = (r: RefGen, t: number) => {
    const todos = r.de === 'propio' ? emitidos[t]! : r.de === 'ajeno' ? emitidos[1 - t]! : [];
    const delTipo = todos.filter((d) => d.tipoDocumento === r.tipo);
    const lista = delTipo.length ? delTipo : todos;
    if (!lista.length) return inventado(r);
    const doc = lista[r.indice % lista.length]!;
    return { numero: doc.numero, cai: doc.cai, fecha: doc.fechaEmision, doc };
  };

  for (const c of s.comandos) {
    const paso: Omit<Paso, 'resultado'> = { comando: c, ahora, hoy: fechaHonduras(reloj()) };
    let resultado: Resultado;
    try {
      resultado = { ok: true, valor: await aplicar(c, paso) };
    } catch (e) {
      resultado = describir(e);
    }
    pasos.push({ ...paso, resultado });
  }

  async function aplicar(c: Comando, paso: Omit<Paso, 'resultado'>): Promise<unknown> {
    switch (c.op) {
      case 'reloj':
        ahora += c.minutos * 60_000;
        return ahora;
      case 'reiniciar':
        await mundo.reiniciar?.();
        return null;
      case 'registrar': {
        paso.t = c.t;
        paso.serie = `000-${PUNTOS[c.punto]}-${c.tipo}`;
        series[c.t]!.add(paso.serie);
        return facturador(c.t, c.punto).registrarAutorizacion({
          cai: caiFicticio(c.cai, c.tipo),
          tipoDocumento: c.tipo,
          rangoInicial: c.inicio,
          rangoFinal: c.inicio + c.tamano - 1,
          fechaLimiteEmision: enDias(c.limite),
          prueba: true,
        });
      }
      case 'factura': {
        paso.t = c.t;
        paso.serie = `000-${PUNTOS[c.punto]}-01`;
        series[c.t]!.add(paso.serie);
        const v = c.venta;
        const doc = await facturador(c.t, c.punto).emitir(
          {
            lineas: v.lineas.map(textoLinea),
            preciosIncluyenISV: v.incluye,
            ...(v.exonerado ? { exoneracion: { ordenCompraExenta: 'OCE-0001', constanciaRegistroExonerado: 'CRE-0001' } } : {}),
            ...(v.moneda === 'USD' ? { moneda: 'USD' as const, tipoCambio: v.tipoCambio } : {}),
            ...(v.cliente !== 'ninguno' ? { cliente: { nombre: 'Cliente Ejemplo', rtn: RTN[v.cliente === 'rtn' ? 0 : 1] } } : {}),
          },
          c.salto ? { confirmarSaltoDeFecha: true } : {},
        );
        emitidos[c.t]!.push(doc);
        paso.numero = doc.numero;
        return doc;
      }
      case 'nota': {
        paso.t = c.t;
        paso.serie = `000-${PUNTOS[c.punto]}-${c.tipo}`;
        series[c.t]!.add(paso.serie);
        const r = resolver(c.ref, c.t);
        const original = r.doc;
        const l =
          c.lineas.modo === 'copia' && original ? copiarLineas(original)
          : c.lineas.modo === 'parte' && original ? parteDe(original, c.lineas.porcentaje)
          : (c.lineas.modo === 'libre' ? c.lineas.lineas : [{ cantidad: '1', precio: '10.00', isv: 'ISV15' as const }]).map(textoLinea);
        const rtn = c.cliente === 'mismo' ? (original?.cliente.rtn ?? RTN[0]) : RTN[1];
        const f = facturador(c.t, c.punto);
        const entrada = {
          original: r.numero,
          motivo: 'Devolución de mercadería',
          lineas: l,
          ...(c.cliente !== 'original' ? { cliente: { nombre: 'Cliente Ejemplo', rtn } } : {}),
          // Sin el original en este almacén, la referencia va completa (como la copiaría quien tiene el documento).
          ...(c.ref.de !== 'propio' || !original
            ? { referencia: { cai: r.cai, fecha: r.fecha, ...(original && original.moneda !== 'HNL' ? { moneda: original.moneda, tipoCambio: original.tipoCambio } : {}) } }
            : {}),
        };
        const doc = c.tipo === '06' ? await f.notaCredito(entrada) : await f.notaDebito(entrada);
        emitidos[c.t]!.push(doc);
        paso.numero = doc.numero;
        return doc;
      }
      case 'anular': {
        paso.t = c.t;
        const r = resolver(c.ref, c.t);
        paso.numero = r.numero;
        return facturador(c.t, 0).anular(r.numero, c.motivo);
      }
      case 'buscar': {
        paso.t = c.t;
        const r = resolver(c.ref, c.t);
        paso.numero = r.numero;
        return facturador(c.t, 0).documento(r.numero);
      }
      case 'listar': {
        const filtro: FiltroDocumentos = {
          ...(c.desde !== undefined ? { desde: enDias(c.desde) } : {}),
          ...(c.hasta !== undefined ? { hasta: enDias(c.hasta) } : {}),
          ...(c.punto !== undefined ? { identificador: `000-${PUNTOS[c.punto]}-${c.tipo ?? '01'}` } : {}),
          ...(c.tipo !== undefined ? { tipoDocumento: c.tipo } : {}),
          ...(c.ref !== undefined ? { referencia: resolver(c.ref, c.t).numero } : {}),
        };
        return facturador(c.t, 0).documentos(filtro);
      }
      case 'eventos':
        return eventosAuditoria(mundo.almacen(c.t), {
          ...(c.punto !== undefined ? { identificador: `000-${PUNTOS[c.punto]}-${c.tipo ?? '01'}` } : {}),
          ...(c.evento !== undefined ? { tipo: c.evento } : {}),
        });
      case 'corregir':
        paso.t = c.t;
        paso.serie = `000-${PUNTOS[c.punto]}-${c.tipo}`;
        return corregirFechaAdelantada(mundo.almacen(c.t), { identificador: paso.serie, motivo: 'Reloj adelantado', reloj });
    }
  }

  const documentos: DocumentoFiscal[][] = [];
  const final: string[] = [];
  for (const t of [0, 1]) {
    const { docs, eventos, auts } = await mundo.almacen(t).transaccion(async (tx) => {
      const auts = [];
      for (const id of [...series[t]!].sort()) auts.push(await tx.autorizaciones(id));
      return { docs: await tx.documentos(), eventos: await tx.eventos(), auts };
    });
    documentos.push(docs);
    final.push(JSON.stringify({ docs, eventos, auts }));
  }
  return { pasos, bitacora: pasos.map((p) => JSON.stringify(p.resultado)), final, documentos };
}

// --- Invariantes --------------------------------------------------------------------------------------------

class Violacion extends Error {
  override name = 'Violacion';
}
function exigir(condicion: unknown, mensaje: () => string): asserts condicion {
  if (!condicion) throw new Violacion(mensaje());
}

const centavos = (v: number) => redondearDecimal(v, 2);
const codigos = (r: Resultado) => (!r.ok && r.error.clase === 'ErrorValidacion' ? (r.error.errores as { codigo: string }[]).map((p) => p.codigo) : []);

/** Totales y redondeo (Art. 9) de un documento real. */
export function verificarTotales(d: DocumentoFiscal): void {
  const t = d.totales;
  const [g15, g18, g0, ex, exo, i15, i18, total, ajuste] = [
    t.importeGravado15, t.importeGravado18, t.importeGravado0, t.importeExento, t.importeExonerado, t.isv15, t.isv18, t.total, t.ajustePorRedondeo,
  ].map(centavos) as bigint[];
  exigir(total === g15! + g18! + g0! + ex! + exo! + i15! + i18!, () => `${d.numero}: total ${total} ≠ gravado + exento + exonerado + ISV`);
  // Art. 9: el ISV impreso está a medio centavo o menos de la tasa por la base impresa, en cada grupo de tasa.
  for (const [base, isv, tasa] of [[g15!, i15!, 15n], [g18!, i18!, 18n]] as const) {
    const exacto = base * tasa; // en centésimos de centavo
    exigir(100n * isv <= exacto + 50n && 100n * isv >= exacto - 50n, () => `${d.numero}: ISV ${isv} con base ${base} al ${tasa} %: fuera del redondeo del Art. 9`);
  }
  const sumaImportes = d.lineas.reduce((s, l) => s + centavos(l.importe), 0n);
  if (d.preciosIncluyenISV && !d.exoneracion) {
    // Con ISV incluido no se cobra más que la suma de precios: total + ajuste = Σ importes, ajuste ∈ {0, 1} por tasa.
    exigir(total + ajuste! === sumaImportes, () => `${d.numero}: total + ajuste ≠ Σ importes de las líneas`);
    exigir(ajuste! >= 0n && ajuste! <= 2n && total <= sumaImportes, () => `${d.numero}: ajuste por redondeo ${ajuste} fuera de 0…2`);
  } else if (d.preciosIncluyenISV) {
    // Exonerado con precios que incluían el ISV: paga solo la base.
    exigir(ajuste === 0n && total <= sumaImportes, () => `${d.numero}: exonerado con ISV incluido cobra ${total} de ${sumaImportes}`);
  } else {
    exigir(ajuste === 0n, () => `${d.numero}: ajuste ${ajuste} sin ISV incluido`);
    exigir(g15! + g18! + g0! + ex! + exo! === sumaImportes, () => `${d.numero}: Σ grupos ≠ Σ importes`);
  }
  if (d.exoneracion) exigir(i15 === 0n && i18 === 0n && g15 === 0n && g18 === 0n, () => `${d.numero}: exonerado con ISV o gravado`);
}

/** El total en letras se lee de vuelta como el total, y está en el impreso. */
export function verificarLetras(d: DocumentoFiscal): void {
  const leido = parsearLetras(d.totales.totalEnLetras, d.moneda);
  exigir(leido === centavos(d.totales.total), () => `${d.numero}: «${d.totales.totalEnLetras}» se lee ${leido}, el total es ${centavos(d.totales.total)}`);
  exigir(renderizarHTML(d).includes(d.totales.totalEnLetras), () => `${d.numero}: el impreso no trae el total en letras`);
}

interface AutModelo { t: number; serie: string; cai: string; inicio: number; fin: number; limite: string }

/** Totales en lempiras de un original, por el camino que usa una nota sobre él. */
function totalesLempiras(d: DocumentoFiscal) {
  if (d.moneda === 'HNL') return d.totales;
  const { entrada } = notaEnLempiras({ tipoDocumento: '06', emisor: d.emisor, referencia: { cai: d.cai, numero: d.numero, fecha: d.fechaEmision, moneda: d.moneda, tipoCambio: d.tipoCambio }, lineas: copiarLineas(d) });
  return calcularDocumento(entrada.lineas, { preciosIncluyenISV: d.preciosIncluyenISV, exonerado: Boolean(d.exoneracion) }).totales;
}

/**
 * Invariantes de una ejecución (ver la cabecera). Lanza `Violacion` con el paso y el motivo.
 */
export function verificarInvariantes(e: Ejecucion): void {
  const auts: AutModelo[] = [];
  const ultimo = new Map<string, number>();
  /** Documentos vivos del modelo por tenant y número (versión más reciente). */
  const docs = [new Map<string, DocumentoFiscal>(), new Map<string, DocumentoFiscal>()];
  const anulados = [new Map<string, string>(), new Map<string, string>()];
  /** Notas de crédito emitidas con el original ya en el almacén: tenant|original → números. */
  const notasDe = new Map<string, string[]>();

  e.pasos.forEach((p, i) => {
    const c = p.comando;
    const donde = () => `paso ${i} (${JSON.stringify(c)}, hoy ${p.hoy})`;
    const r = p.resultado;
    if (c.op === 'registrar' && r.ok) {
      const a = r.valor as { cai: string; rangoInicial: number; rangoFinal: number; fechaLimiteEmision: string };
      auts.push({ t: c.t, serie: p.serie!, cai: a.cai, inicio: a.rangoInicial, fin: a.rangoFinal, limite: a.fechaLimiteEmision });
    }
    if (c.op === 'factura' || c.op === 'nota') {
      const clave = `${p.t}|${p.serie}`;
      const ult = ultimo.get(clave) ?? 0;
      // Modelo: el menor número mayor que el último consumido, entre los rangos de las autorizaciones vigentes hoy.
      const vigentes = auts.filter((a) => a.t === p.t && a.serie === p.serie && a.limite >= p.hoy && a.fin > ult);
      const esperado = vigentes.length ? Math.min(...vigentes.map((a) => Math.max(ult + 1, a.inicio))) : null;
      if (r.ok) {
        const d = r.valor as DocumentoFiscal;
        const aut = vigentes.find((a) => d.correlativo >= a.inicio && d.correlativo <= a.fin);
        exigir(esperado !== null && d.correlativo === esperado, () => `${donde()}: se emitió ${d.numero}; el modelo esperaba ${esperado ?? 'ningún número'}`);
        exigir(aut && normalizarCAI(aut.cai) === d.cai, () => `${donde()}: ${d.numero} no pertenece a una autorización vigente del CAI ${d.cai}`);
        exigir(d.fechaEmision === p.hoy && d.fechaEmision <= aut.limite && d.fechaLimiteEmision === aut.limite, () => `${donde()}: ${d.numero} con fecha ${d.fechaEmision} y límite ${d.fechaLimiteEmision}`);
        exigir(identificadorDeNumero(d.numero) === p.serie && d.estado === 'EMITIDO', () => `${donde()}: ${d.numero} fuera de la serie ${p.serie}`);
        exigir(!docs[p.t!]!.has(d.numero), () => `${donde()}: número repetido ${d.numero}`);
        ultimo.set(clave, d.correlativo);
        verificarTotales(d);
        verificarLetras(d);
        if (d.tipoDocumento === '06' || d.tipoDocumento === '07') {
          exigir(d.moneda === 'HNL', () => `${donde()}: nota ${d.numero} en ${d.moneda}`);
          exigir(rtnDelCliente(d.cliente) !== undefined, () => `${donde()}: nota ${d.numero} sin RTN del adquirente`);
        }
        if (d.tipoDocumento === '06') {
          const orig = docs[p.t!]!.get(d.referencia!.numero);
          if (orig && normalizarCAI(d.referencia!.cai) === orig.cai && d.referencia!.fecha === orig.fechaEmision) {
            exigir(orig.estado === 'EMITIDO', () => `${donde()}: nota de crédito sobre ${orig.numero} ANULADO`);
            const k = `${p.t}|${orig.numero}`;
            notasDe.set(k, [...(notasDe.get(k) ?? []), d.numero]);
          }
        }
        docs[p.t!]!.set(d.numero, d);
      } else {
        const cod = codigos(r);
        if (cod.some((k) => k === 'RANGO_AGOTADO' || k === 'AUTORIZACION_VENCIDA' || k === 'SIN_AUTORIZACION')) {
          exigir(esperado === null, () => `${donde()}: rechazada con ${cod.join(', ')} y el modelo tenía el número ${esperado}`);
        }
      }
    }
    if (c.op === 'anular' && r.ok) {
      const d = r.valor as DocumentoFiscal;
      const antes = docs[c.t]!.get(d.numero);
      exigir(antes && antes.estado === 'EMITIDO', () => `${donde()}: se anuló ${d.numero}, que no estaba EMITIDO en el modelo`);
      const sinEstado = (x: DocumentoFiscal) => JSON.stringify({ ...x, estado: undefined, anulacion: undefined });
      exigir(d.estado === 'ANULADO' && sinEstado(d) === sinEstado(antes), () => `${donde()}: al anular cambió algo más que estado y anulación`);
      anulados[c.t]!.set(d.numero, JSON.stringify(d));
      docs[c.t]!.set(d.numero, d);
    }
    if (c.op === 'corregir' && r.ok) {
      for (const d of r.valor as DocumentoFiscal[]) {
        const antes = docs[p.t!]!.get(d.numero);
        exigir(antes?.estado === 'EMITIDO' && d.fechaEmision > p.hoy, () => `${donde()}: corrección de ${d.numero}`);
        anulados[p.t!]!.set(d.numero, JSON.stringify(d));
        docs[p.t!]!.set(d.numero, d);
      }
    }
    if (c.op === 'anular' && !r.ok && anulados[c.t]!.has(p.numero!)) {
      exigir(codigos(r).includes('YA_ANULADO'), () => `${donde()}: reanular ${p.numero} no dio YA_ANULADO`);
    }
    if (c.op === 'buscar' && r.ok && r.valor) {
      const d = r.valor as DocumentoFiscal;
      const snap = anulados[c.t]!.get(d.numero);
      if (snap) exigir(JSON.stringify(d) === snap, () => `${donde()}: el anulado ${d.numero} cambió`);
      exigir(docs[c.t]!.has(d.numero), () => `${donde()}: buscar devolvió ${d.numero}, que el tenant ${c.t} no emitió`);
    }
    if (c.op === 'buscar' && r.ok && !r.valor) {
      exigir(!docs[c.t]!.has(p.numero!), () => `${donde()}: ${p.numero} desapareció`);
    }
    if (c.op === 'listar' && r.ok) {
      for (const d of r.valor as DocumentoFiscal[]) {
        exigir(docs[c.t]!.has(d.numero), () => `${donde()}: el listado trae ${d.numero}, que el tenant ${c.t} no emitió`);
        const snap = anulados[c.t]!.get(d.numero);
        if (snap) exigir(JSON.stringify(d) === snap, () => `${donde()}: el anulado ${d.numero} cambió`);
      }
    }
    // Saldo de notas de crédito: después de cada paso, Σ vigentes ≤ original (total y, por tasa, gravado e ISV).
    if ((c.op === 'nota' || c.op === 'anular') && r.ok) {
      for (const [k, numeros] of notasDe) {
        const [t, n] = k.split('|') as [string, string];
        const orig = docs[Number(t)]!.get(n)!;
        const vigentes = numeros.map((x) => docs[Number(t)]!.get(x)!).filter((x) => x.estado === 'EMITIDO');
        if (orig.estado === 'ANULADO') exigir(vigentes.length === 0, () => `${donde()}: ${n} ANULADO con notas vigentes`);
        const o = totalesLempiras(orig);
        for (const campo of ['total', 'importeGravado15', 'importeGravado18', 'isv15', 'isv18'] as const) {
          const suma = vigentes.reduce((s, x) => s + centavos(x.totales[campo]), 0n);
          const tope = centavos(o[campo]);
          exigir(suma <= tope, () => `${donde()}: las notas de crédito vigentes sobre ${n} suman ${suma} centavos en ${campo}, más que los ${tope} del original`);
        }
      }
    }
  });

  // Estado final: los anulados no cambiaron, ningún número se repite y cada serie avanza sin repetir.
  e.documentos.forEach((lista, t) => {
    const vistos = new Set<string>();
    for (const d of lista) {
      exigir(!vistos.has(d.numero), () => `final: ${d.numero} repetido en el tenant ${t}`);
      vistos.add(d.numero);
      const snap = anulados[t]!.get(d.numero);
      if (snap) exigir(JSON.stringify(d) === snap, () => `final: el anulado ${d.numero} cambió`);
      const modelo = docs[t]!.get(d.numero);
      exigir(modelo, () => `final: ${d.numero} en el tenant ${t} sin emisión que lo explique`);
      exigir(JSON.stringify(modelo) === JSON.stringify(d), () => `final: ${d.numero} difiere de lo que devolvió la operación`);
    }
    exigir(vistos.size === docs[t]!.size, () => `final: el tenant ${t} tiene ${vistos.size} documentos y el modelo ${docs[t]!.size}`);
  });
}
