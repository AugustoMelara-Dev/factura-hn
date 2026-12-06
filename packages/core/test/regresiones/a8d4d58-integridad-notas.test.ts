/**
 * Regresiones de a8d4d58 (integridad de documentos y notas). Una prueba por defecto; las que no se pueden
 * reproducir en el commit anterior están anotadas en los resultados con el motivo.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  AlmacenFiscalMemoria,
  anular,
  calcularDocumento,
  corregirFechaAdelantada,
  crearFacturador,
  emitir,
  filaLibroVentas,
  lineaLibroVentasCSV,
  parsearDecimal,
  problemaDeTipo,
  registrarAutorizacion,
  textoSeguroCSV,
  TIPOS_NO_EMITIBLES_POR_SISTEMA,
  validarAutorizacion,
  validarEntrada,
  validarLineas,
  type AlmacenFiscal,
  type DocumentoEntrada,
  type DocumentoFiscal,
} from '../../src';

const SEMILLA = 84458;
const MAXIMO = 10n ** 15n - 1n;
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
const CLIENTE = { nombre: 'Cliente de Prueba', rtn: '99990000000002' };
const LINEAS = [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10.00' }];
type Aut = Parameters<typeof registrarAutorizacion>[1];
const aut = (tipo: '01' | '06' | '07', sufijo: string, extra: Partial<Aut> = {}): Aut => ({
  cai: `DEMO00-NO-VALIDO-0000-0000-${sufijo}-${tipo}`, prueba: true, tipoDocumento: tipo, establecimiento: '000', puntoEmision: '001',
  rangoInicial: 1, rangoFinal: 1000, fechaLimiteEmision: '2027-06-30', ...extra,
} as Aut);
async function preparar(extra: Partial<Aut> = {}) {
  const almacen = new AlmacenFiscalMemoria();
  for (const [tipo, sufijo] of [['01', '0001'], ['06', '0002'], ['07', '0003']] as const) await registrarAutorizacion(almacen, aut(tipo, sufijo, extra));
  return almacen;
}
const caja = { establecimiento: '000', puntoEmision: '001' };
const nota = (original: Pick<DocumentoFiscal, 'cai' | 'numero' | 'fechaEmision'>, extra: Partial<DocumentoEntrada> = {}): DocumentoEntrada => ({
  tipoDocumento: '06', emisor: EMISOR, cliente: CLIENTE, motivo: 'Ajuste',
  referencia: { cai: original.cai, numero: original.numero, fecha: original.fechaEmision }, lineas: LINEAS, ...extra,
});
const codigosDe = (e: unknown) => ((e as { errores?: Array<{ codigo: string }> }).errores ?? []).map((p) => p.codigo);
const intentar = <T>(p: Promise<T>) => p.then((v) => ({ v }), (e: unknown) => ({ e }));
const digitos = (n: number) => fc.array(fc.integer({ min: 0, max: 9 }), { minLength: n, maxLength: n }).map((d) => d.join(''));
const rtn = digitos(10).map((d) => `9999${d}`);
/** Observa los bloqueos y lecturas que una operación hace dentro de la transacción. */
function observado(almacen: AlmacenFiscal, pasos: string[]): AlmacenFiscal {
  return {
    transaccion: (fn) => almacen.transaccion((tx) => fn({
      ...tx,
      bloquearSerie: (id) => { pasos.push(`bloqueo:${id}`); return tx.bloquearSerie(id); },
      buscarDocumento: (numero) => { pasos.push(`lectura:${numero}`); return tx.buscarDocumento(numero); },
    })),
  };
}

describe('a8d4d58: integridad de documentos y notas', () => {
  it('B142: una cantidad o precio aceptados se guardan sin perder precisión; si no se puede, MONTO_FUERA_DE_RANGO', () => {
    const decimal = fc.tuple(fc.bigInt({ min: 0n, max: 10n ** 20n }), fc.integer({ min: 0, max: 4 }), fc.integer({ min: 0, max: 9999 }))
      .map(([entero, dec, f]) => ({ texto: dec === 0 ? `${entero}` : `${entero}.${String(f % 10 ** dec).padStart(dec, '0')}`, exacto: entero * 10_000n + BigInt(dec === 0 ? 0 : (f % 10 ** dec) * 10 ** (4 - dec)) }))
      .filter((d) => d.exacto > 0n);
    fc.assert(
      fc.property(decimal, fc.boolean(), (d, esCantidad) => {
        const linea = esCantidad
          ? { descripcion: 'Artículo', cantidad: d.texto, precioUnitario: '0' }
          : { descripcion: 'Artículo', cantidad: '0.0001', precioUnitario: d.texto, isv: 'EXENTO' as const };
        const problemas = validarLineas([linea]).map((p) => p.codigo);
        if (problemas.length) {
          expect(problemas).toContain('MONTO_FUERA_DE_RANGO');
          return;
        }
        const l = calcularDocumento([linea]).lineas[0]!;
        const guardado = esCantidad ? l.cantidad : l.precioUnitario;
        expect(parsearDecimal(guardado, 4), `${d.texto} se guardó como ${guardado}`).toBe(d.exacto);
      }),
      { seed: SEMILLA, numRuns: 2000 },
    );
  });

  it('B143: la suma de los descuentos tiene el mismo tope que el total (MONTO_FUERA_DE_RANGO), aunque los netos sean cero', () => {
    fc.assert(
      fc.property(fc.array(fc.bigInt({ min: 10n ** 12n, max: 10n ** 15n - 1n }), { minLength: 1, maxLength: 4 }), (precios) => {
        const lineas = precios.map((c) => {
          const t = `${c / 100n}.${String(c % 100n).padStart(2, '0')}`;
          return { descripcion: 'Artículo', cantidad: '1', precioUnitario: t, descuento: t, isv: 'EXENTO' as const };
        });
        const suma = precios.reduce((s, c) => s + c, 0n);
        const fuera = validarLineas(lineas).some((p) => p.codigo === 'MONTO_FUERA_DE_RANGO');
        expect(fuera, `descuentos ${suma} centavos`).toBe(suma > MAXIMO);
      }),
      { seed: SEMILLA, numRuns: 1000 },
    );
  });

  it('B144: ningún texto que una hoja de cálculo lea como fórmula sale sin neutralizar, en ninguna columna de texto', () => {
    const peligroso = fc.tuple(
      fc.constantFrom('', ' ', '  ', ' '),
      fc.constantFrom('=', '+', '-', '@', '＝', '＋', '－', '＠'),
      fc.stringMatching(/^[A-Z0-9()+ ]{0,8}$/),
    ).map(([e, s, r]) => `${e}${s}${r}`);
    const control = fc.tuple(fc.constantFrom('\t', '\r', '\n'), fc.stringMatching(/^[A-Z0-9=]{0,6}$/)).map(([c, r]) => `${c}${r}`);
    const texto = fc.oneof(peligroso, control);
    fc.assert(
      fc.property(texto, texto, texto, texto, (fecha, numero, cai, moneda) => {
        for (const t of [fecha, numero, cai, moneda]) expect(textoSeguroCSV(t), JSON.stringify(t)).toMatch(/^'/);
        const linea = lineaLibroVentasCSV({
          fecha, tipoDocumento: 'Factura', numero, cai, clienteNombre: 'Cliente', clienteRTN: '', moneda, tipoCambio: null,
          totalMonedaOriginal: 1, importeExonerado: 0, importeExento: 1, importeGravado0: 0, importeGravado15: 0, importeGravado18: 0,
          isv15: 0, isv18: 0, total: 1, anulado: false,
        });
        for (const t of [fecha, numero, cai, moneda]) {
          const campo = t.includes('"') || /[,\r\n]/.test(t) ? `"'${t.replace(/"/g, '""')}"` : `'${t}`;
          expect(linea, JSON.stringify(t)).toContain(campo);
        }
      }),
      { seed: SEMILLA, numRuns: 1000 },
    );
  });

  it('B145: un tipo que no es clave propia de la tabla (p. ej. «constructor») nunca toma su motivo del prototipo', () => {
    const delPrototipo = fc.constantFrom(...Object.getOwnPropertyNames(Object.prototype));
    fc.assert(
      fc.property(fc.oneof(delPrototipo, fc.string({ maxLength: 12 })), (tipo) => {
        fc.pre(!Object.prototype.hasOwnProperty.call(TIPOS_NO_EMITIBLES_POR_SISTEMA, tipo));
        const p = problemaDeTipo(tipo);
        expect(p?.codigo, tipo).not.toBe('TIPO_NO_EMITIBLE');
        expect(p?.mensaje ?? '', tipo).not.toMatch(/function|native code|\[object/);
      }),
      { seed: SEMILLA, numRuns: 500 },
    );
  });

  it('B146: un RTN dado como identificación {tipo: RTN} cuenta como RTN en la nota y en el libro', async () => {
    await fc.assert(
      fc.asyncProperty(rtn, fc.boolean(), async (r, conGuiones) => {
        const almacen = await preparar();
        const f = await emitir({ emisor: EMISOR, cliente: { nombre: 'Cliente', rtn: r }, lineas: LINEAS }, { almacen, ...caja });
        const numero = conGuiones ? `${r.slice(0, 4)}-${r.slice(4, 8)}-${r.slice(8)}` : r;
        const cliente = { nombre: 'Cliente', identificacion: { tipo: 'RTN' as const, numero } };
        const res = await intentar(emitir(nota(f, { cliente }), { almacen, ...caja }));
        expect('e' in res ? codigosDe(res.e) : [], r).toEqual([]);
        if ('v' in res) expect(filaLibroVentas(res.v).clienteRTN).toBe(r);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B147: cliente.rtn y una identificación RTN distinta no se aceptan juntos; iguales, sí', () => {
    fc.assert(
      fc.property(rtn, rtn, fc.boolean(), (a, b, iguales) => {
        const otro = iguales ? `${a.slice(0, 4)}-${a.slice(4)}` : b;
        fc.pre(iguales || a !== b);
        const entrada: DocumentoEntrada = { emisor: EMISOR, cliente: { nombre: 'Cliente', rtn: a, identificacion: { tipo: 'RTN', numero: otro } }, lineas: LINEAS };
        const r = validarEntrada(entrada, aut('01', '0001'));
        expect(r.errores.some((e) => e.codigo === 'CLIENTE_RTN'), `${a} / ${otro}`).toBe(!iguales);
      }),
      { seed: SEMILLA, numRuns: 1000 },
    );
  });

  it('B148: una nota real no puede referenciar un CAI ficticio (DEMO00-…), escrito como sea', async () => {
    const variante = fc.tuple(fc.constantFrom('DEMO00-NO-VALIDO-', 'demo00-no-valido-', 'Demo00-No-Valido-'), digitos(4), fc.constantFrom('', ' ', '  '))
      .map(([p, d, e]) => `${e}${p}${d}-01${e}`);
    await fc.assert(
      fc.asyncProperty(variante, fc.constantFrom('06' as const, '07' as const), async (cai, tipo) => {
        const almacen = new AlmacenFiscalMemoria();
        // CAI inventado sin el prefijo de prueba: el SDK lo trata como una autorización real.
        await registrarAutorizacion(almacen, { ...aut(tipo, '0009'), cai: `FICTICIO-SIN-VALOR-0000-${tipo}`, prueba: false } as Aut);
        const externo = { cai, numero: '000-002-01-00000010', fechaEmision: '2026-10-01' };
        const r = await intentar(emitir(nota(externo, { tipoDocumento: tipo }), { almacen, ...caja }));
        expect('e' in r ? codigosDe(r.e) : ['emitida'], cai).toContain('REFERENCIA_MODO_MEZCLADO');
      }),
      { seed: SEMILLA, numRuns: 50 },
    );
  });

  it('B149: los campos que el integrador agrega a emisor, cliente, exoneración, referencia o autorización no quedan en el documento', async () => {
    const clave = fc.stringMatching(/^x[A-Za-z]{2,10}$/);
    await fc.assert(
      fc.asyncProperty(clave, fc.string({ maxLength: 10 }), async (k, valor) => {
        const almacen = new AlmacenFiscalMemoria();
        for (const [tipo, sufijo] of [['01', '0001'], ['06', '0002']] as const) await registrarAutorizacion(almacen, { ...aut(tipo, sufijo), [k]: valor } as Aut);
        const f = await emitir({ emisor: EMISOR, cliente: CLIENTE, lineas: LINEAS }, { almacen, ...caja });
        const entrada = nota(f);
        const doc = await emitir({
          ...entrada,
          emisor: { ...EMISOR, [k]: valor },
          cliente: { ...CLIENTE, [k]: valor },
          exoneracion: { registroSAG: 'SAG-0001', [k]: valor },
          referencia: { ...entrada.referencia!, [k]: valor },
        } as DocumentoEntrada, { almacen, ...caja });
        for (const [donde, datos] of Object.entries({ emisor: doc.emisor, cliente: doc.cliente, exoneracion: doc.exoneracion, referencia: doc.referencia })) {
          expect(Object.keys(datos ?? {}), `${donde}.${k}`).not.toContain(k);
        }
        const auts = await almacen.transaccion((tx) => tx.autorizaciones('000-001-06'));
        expect(Object.keys(auts[0]!), `autorización.${k}`).not.toContain(k);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B150: el tipo de la referencia se valida antes de bloquear, y la serie del original se bloquea antes de leerlo aunque no exista', async () => {
    const tipoRef = fc.constantFrom('01', '04', '06', '07', '09', '10', '11', '12', '05');
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 50 }), tipoRef, fc.integer({ min: 1, max: 99_999 }), async (punto, tipo, correlativo) => {
        const almacen = await preparar();
        const numero = `000-${String(punto).padStart(3, '0')}-${tipo}-${String(correlativo).padStart(8, '0')}`;
        const pasos: string[] = [];
        const r = await intentar(emitir(nota({ cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', numero, fechaEmision: '2026-10-01' }), { almacen: observado(almacen, pasos), ...caja }));
        const valido = ['01', '10', '09', '04', '11', '12'].includes(tipo);
        if (!valido) {
          expect('e' in r ? codigosDe(r.e) : [], numero).toContain('REFERENCIA_TIPO');
          expect(pasos, numero).toEqual([]);
        } else {
          const lectura = pasos.indexOf(`lectura:${numero}`);
          const bloqueo = pasos.indexOf(`bloqueo:${numero.slice(0, 10)}`);
          expect(bloqueo, `${numero}: ${pasos.join(' ')}`).toBeGreaterThanOrEqual(0);
          expect(lectura === -1 || bloqueo < lectura, `${numero}: ${pasos.join(' ')}`).toBe(true);
        }
      }),
      { seed: SEMILLA, numRuns: 150 },
    );
  });

  it('B151: dos notas de débito cruzadas entre dos series de débito bloquean las series en el mismo orden', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 99 }), fc.boolean(), async (otroPunto, conFachada) => {
        const almacen = await preparar();
        const otra = { ...caja, puntoEmision: String(otroPunto).padStart(3, '0') };
        await registrarAutorizacion(almacen, { ...aut('07', '0004'), ...otra } as Aut);
        const f = await emitir({ emisor: EMISOR, cliente: CLIENTE, lineas: LINEAS }, { almacen, ...caja });
        const inicial = nota(f, { tipoDocumento: '07' });
        const debitoA = await emitir(inicial, { almacen, ...caja });
        const debitoB = await emitir(inicial, { almacen, ...otra });
        const ordenes: string[][] = [];
        for (const [desde, original] of [[caja, debitoB], [otra, debitoA]] as const) {
          const pasos: string[] = [];
          if (conFachada) {
            const fac = crearFacturador({ almacen: observado(almacen, pasos), emisor: EMISOR, ...desde });
            await fac.notaDebito({ original: original.numero, motivo: 'Flete', lineas: LINEAS });
          } else {
            await emitir(nota(original, { tipoDocumento: '07' }), { almacen: observado(almacen, pasos), ...desde });
          }
          ordenes.push(pasos.filter((p) => p.startsWith('bloqueo:')));
        }
        expect(ordenes[0], JSON.stringify(ordenes)).toEqual(ordenes[1]);
      }),
      { seed: SEMILLA, numRuns: 60 },
    );
  });

  it('B152: la fachada aplica la exoneración propia de la nota y no la hereda del original al omitirla', async () => {
    const exoneracion = fc.oneof(
      digitos(4).map((d) => ({ registroSAG: `SAG-${d}` })),
      fc.tuple(digitos(6), digitos(6)).map(([a, b]) => ({ ordenCompraExenta: `OCE-${a}`, constanciaRegistroExonerado: `CRE-${b}` })),
    );
    await fc.assert(
      fc.asyncProperty(exoneracion, fc.constantFrom('notaCredito' as const, 'notaDebito' as const), fc.boolean(), async (x, metodo, explicita) => {
        const fac = crearFacturador({ almacen: new AlmacenFiscalMemoria(), emisor: EMISOR });
        for (const [tipo, sufijo] of [['01', '0001'], ['06', '0002'], ['07', '0003']] as const) await fac.registrarAutorizacion(aut(tipo, sufijo));
        const original = await fac.emitir({ cliente: CLIENTE, exoneracion: x, lineas: LINEAS });
        // Sin exoneración, una nota de crédito con ISV sobre un original exonerado se rechaza: va exenta.
        const lineas = explicita ? LINEAS : LINEAS.map((l) => ({ ...l, isv: 'EXENTO' as const }));
        const doc = await fac[metodo]({ original: original.numero, motivo: 'Ajuste', lineas, ...(explicita ? { exoneracion: x } : {}) } as Parameters<typeof fac.notaCredito>[0]);
        expect(doc.exoneracion, JSON.stringify(x)).toEqual(explicita ? x : undefined);
      }),
      { seed: SEMILLA, numRuns: 60 },
    );
  });

  it('B154: una nota de débito no puede referenciar el número que ella misma va a recibir', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 5 }), async (previas) => {
        const almacen = await preparar();
        const f = await emitir({ emisor: EMISOR, cliente: CLIENTE, lineas: LINEAS }, { almacen, ...caja });
        for (let i = 0; i < previas; i++) await emitir(nota(f, { tipoDocumento: '07' }), { almacen, ...caja });
        const propio = { cai: 'DEMO00-NO-VALIDO-0000-0000-0003-07', numero: `000-001-07-${String(previas + 1).padStart(8, '0')}`, fechaEmision: f.fechaEmision };
        const r = await intentar(emitir(nota(propio, { tipoDocumento: '07' }), { almacen, ...caja }));
        expect('e' in r ? codigosDe(r.e) : ['emitida'], propio.numero).toContain('REFERENCIA_NO_EXISTE');
      }),
      { seed: SEMILLA, numRuns: 30 },
    );
  });

  it('B155: ninguna nota con un débito vigente que depende de ella se anula; de la última hacia atrás, todas', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 5 }), fc.nat(), async (largo, elegido) => {
        const almacen = await preparar();
        const cadena: DocumentoFiscal[] = [await emitir({ emisor: EMISOR, cliente: CLIENTE, lineas: LINEAS }, { almacen, ...caja })];
        cadena.push(await emitir(nota(cadena[0]!), { almacen, ...caja }));
        while (cadena.length < largo + 1) cadena.push(await emitir(nota(cadena.at(-1)!, { tipoDocumento: '07' }), { almacen, ...caja }));
        const i = elegido % (cadena.length - 1); // cualquiera menos el último
        const r = await intentar(anular(cadena[i]!.numero, { almacen, motivo: 'Error' }));
        expect('e' in r ? codigosDe(r.e) : ['anulado'], `${cadena[i]!.numero} con ${cadena[i + 1]!.numero} vigente`).toContain('DOCUMENTO_CON_NOTAS');
        for (const d of [...cadena].reverse()) expect((await anular(d.numero, { almacen, motivo: 'Error' })).estado).toBe('ANULADO');
      }),
      { seed: SEMILLA, numRuns: 60 },
    );
  });

  it('B156: corregirFechaAdelantada en la serie 07 anula débitos encadenados de la misma corrección', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 5 }), async (largo) => {
        const almacen = await preparar();
        const f = await emitir({ emisor: EMISOR, cliente: CLIENTE, lineas: LINEAS }, { almacen, ...caja });
        const reloj = () => new Date('2026-11-19T18:00:00Z');
        let anterior: DocumentoFiscal = f;
        const debitos: string[] = [];
        for (let i = 0; i < largo; i++) {
          anterior = await emitir(nota(anterior, { tipoDocumento: '07' }), { almacen, ...caja, opciones: { reloj } });
          debitos.push(anterior.numero);
        }
        const r = await intentar(corregirFechaAdelantada(almacen, { identificador: '000-001-07', motivo: 'Reloj adelantado' }));
        expect('e' in r ? codigosDe(r.e) : r.v.map((d) => d.numero).sort(), `${largo} débitos`).toEqual(debitos);
      }),
      { seed: SEMILLA, numRuns: 20 },
    );
  });

  it('B157: una nota sobre un número externo no se atribuye a un documento local posterior con otro CAI', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 99 }), digitos(4), async (punto, d) => {
        const almacen = await preparar();
        const local = { ...caja, puntoEmision: String(punto).padStart(3, '0') };
        const externo = { cai: `DEMO00-NO-VALIDO-EXTERNO-${d}`, numero: `000-${local.puntoEmision}-01-00000001`, fechaEmision: '2026-11-18' };
        await emitir(nota(externo), { almacen, ...caja });
        await registrarAutorizacion(almacen, { ...aut('01', '0005'), ...local } as Aut);
        const doc = await emitir({ emisor: EMISOR, cliente: CLIENTE, lineas: LINEAS }, { almacen, ...local });
        expect(doc.numero).toBe(externo.numero);
        const r = await intentar(anular(doc.numero, { almacen, motivo: 'Error en la factura local' }));
        expect('e' in r ? codigosDe(r.e) : [], doc.numero).toEqual([]);
      }),
      { seed: SEMILLA, numRuns: 50 },
    );
  });

  it('B158: una referencia a un número migrado con otro CAI que el del rango es REFERENCIA_CAI_NO_COINCIDE', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 500 }), fc.nat(), digitos(4), async (migrados, k, d) => {
        const almacen = new AlmacenFiscalMemoria();
        await registrarAutorizacion(almacen, aut('01', '0001', { ultimoEmitidoAntes: migrados }));
        await registrarAutorizacion(almacen, aut('06', '0002'));
        const numero = `000-001-01-${String((k % migrados) + 1).padStart(8, '0')}`;
        const otro = { cai: `DEMO00-NO-VALIDO-OTRO-${d}-01`, numero, fechaEmision: '2026-10-01' };
        const r = await intentar(emitir(nota(otro), { almacen, ...caja }));
        expect('e' in r ? codigosDe(r.e) : r.v.advertencias.map((p) => p.codigo), numero).toContain('REFERENCIA_CAI_NO_COINCIDE');
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B159: un CAI que empieza con guion se rechaza (en CSV, «-A1» es una fórmula)', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^-[0-9A-Z-]{0,30}$/), fc.constantFrom('', ' '), (cai, e) => {
        const problemas = validarAutorizacion({ ...aut('01', '0001'), cai: `${e}${cai}${e}`, prueba: false } as Aut);
        expect(problemas.map((p) => p.codigo), cai).toContain('CAI_FORMATO');
      }),
      { seed: SEMILLA, numRuns: 1000 },
    );
  });
});
