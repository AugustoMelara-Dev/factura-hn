/**
 * Regresiones de 74a8eea (modo de prueba y errores del SDK):
 * - B80: sin almacén, emitir/anular/registrarAutorizacion fallaban con TypeError en vez de ALMACEN_REQUERIDO.
 * - B81: en CJS, `index` y `pruebas` llevaban cada uno su copia de las clases: `instanceof ErrorValidacion` fallaba.
 * - B82: un documento con CAI ficticio (DEMO00-…) se imprimía como factura real, sin leyenda.
 * - B83: la exportación sumaba documentos de prueba a los reportes fiscales.
 * - B84: los rangos de un CAI ficticio vencido salían como «por reportar al SAR».
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  AlmacenFiscalMemoria,
  anular,
  documentosNoUtilizados,
  emitir,
  exportarTexto,
  registrarAutorizacion,
  renderizarHTML,
  renderizarTexto,
  type DocumentoFiscal,
} from '../../src';

const SEMILLA = 748;
const LEYENDA = 'DOCUMENTO DE PRUEBA — SIN VALOR FISCAL';
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
type Aut = Parameters<typeof registrarAutorizacion>[1];
/** CAI ficticio como lo escribiría alguien: mayúsculas o minúsculas, espacios en los bordes. */
const caiDemo = fc.tuple(fc.constantFrom('DEMO00-NO-VALIDO-', 'demo00-no-valido-', 'Demo00-No-Valido-'), fc.integer({ min: 0, max: 9999 }), fc.constantFrom('', ' '))
  .map(([p, n, e]) => `${e}${p}0000-0000-${String(n).padStart(4, '0')}-01${e}`);

describe('74a8eea: modo de prueba y errores del SDK', () => {
  it('B80: sin un almacén válido, emitir, anular y registrarAutorizacion dan ALMACEN_REQUERIDO, nunca TypeError', async () => {
    const sinAlmacen = fc.constantFrom<unknown>(undefined, null, {}, 0, 'almacen', { transaccion: 1 }, []);
    const operacion = fc.constantFrom('emitir' as const, 'anular' as const, 'registrarAutorizacion' as const);
    await fc.assert(
      fc.asyncProperty(sinAlmacen, operacion, async (almacen, op) => {
        const a = almacen as AlmacenFiscalMemoria;
        const intento =
          op === 'emitir'
            ? emitir({ emisor: EMISOR, lineas: [{ descripcion: 'x', cantidad: '1', precioUnitario: '1' }] }, { almacen: a, establecimiento: '000', puntoEmision: '001' })
            : op === 'anular'
              ? anular('000-001-01-00000001', { almacen: a, motivo: 'Error' })
              : registrarAutorizacion(a, { cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', tipoDocumento: '01', establecimiento: '000', puntoEmision: '001', rangoInicial: 1, rangoFinal: 10, fechaLimiteEmision: '2027-06-30' } as Aut);
        const e = await intento.then(() => null, (x: unknown) => x);
        expect(e, `${op} con ${JSON.stringify(almacen)}`).not.toBeInstanceOf(TypeError);
        expect((e as { errores?: Array<{ codigo: string }> }).errores?.map((p) => p.codigo), op).toEqual(['ALMACEN_REQUERIDO']);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  // Ejemplo (estructural): la propiedad es del paquete compilado, no de una entrada. Con una sola definición de la
  // clase en el CJS, `instanceof` funciona entre `factura-hn` y `factura-hn/pruebas`.
  it('B81: el CJS compilado define ErrorValidacion una sola vez (index y pruebas la comparten)', () => {
    const dist = join(__dirname, '..', '..', 'dist');
    const definiciones = readdirSync(dist)
      .filter((f) => f.endsWith('.cjs'))
      .map((f) => (readFileSync(join(dist, f), 'utf8').match(/class ErrorValidacion\b|ErrorValidacion = class\b/g) ?? []).length)
      .reduce((s, n) => s + n, 0);
    expect(definiciones).toBe(1);
  });

  it('B82: todo documento con un CAI ficticio lleva la leyenda de prueba en el HTML y en el ticket', async () => {
    await fc.assert(
      fc.asyncProperty(caiDemo, fc.integer({ min: 1, max: 100_000 }), fc.constantFrom('HNL' as const, 'USD' as const), async (cai, precio, moneda) => {
        const almacen = new AlmacenFiscalMemoria();
        await registrarAutorizacion(almacen, { cai, tipoDocumento: '01', establecimiento: '000', puntoEmision: '001', rangoInicial: 1, rangoFinal: 10, fechaLimiteEmision: '2027-06-30' } as Aut);
        const doc = await emitir(
          { emisor: EMISOR, cliente: { nombre: 'Cliente de Prueba', rtn: '99990000000002' }, ...(moneda === 'USD' ? { moneda, tipoCambio: '24.5' } : {}), lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: `${precio / 100}` }] },
          { almacen, establecimiento: '000', puntoEmision: '001' },
        );
        expect(renderizarHTML(doc), cai).toContain(LEYENDA);
        expect(renderizarTexto(doc), cai).toContain(LEYENDA);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B83: la exportación contiene exactamente los documentos reales, nunca los de prueba', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }), async (secuencia) => {
        const almacen = new AlmacenFiscalMemoria();
        // Un punto de prueba y otro real (CAI inventado sin el prefijo de prueba: el SDK lo trata como real).
        await registrarAutorizacion(almacen, { cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', tipoDocumento: '01', establecimiento: '000', puntoEmision: '001', rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: '2027-06-30' } as Aut);
        await registrarAutorizacion(almacen, { cai: 'FICTICIO-SIN-VALOR-0000-01', tipoDocumento: '01', establecimiento: '000', puntoEmision: '002', rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: '2027-06-30' } as Aut);
        const docs: DocumentoFiscal[] = [];
        for (const real of secuencia) {
          docs.push(await emitir({ emisor: EMISOR, lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10.00' }] }, { almacen, establecimiento: '000', puntoEmision: real ? '002' : '001' }));
        }
        const jsonl = exportarTexto(docs, { formato: 'jsonl' }).split('\n').filter((l) => l.trim().startsWith('{'));
        const exportados = jsonl.map((l) => (JSON.parse(l) as DocumentoFiscal).numero).sort();
        const reales = docs.filter((d) => d.numero.startsWith('000-002')).map((d) => d.numero).sort();
        expect(exportados, JSON.stringify(secuencia)).toEqual(reales);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B84: una autorización con CAI ficticio nunca aparece en los documentos no utilizados por reportar al SAR', () => {
    fc.assert(
      fc.property(caiDemo, fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 0, max: 1000 }), fc.option(fc.nat(), { nil: null }), (cai, inicio, largo, ultimo) => {
        const aut = { cai, tipoDocumento: '01' as const, establecimiento: '000', puntoEmision: '001', rangoInicial: inicio, rangoFinal: inicio + largo, fechaLimiteEmision: '2026-01-31' };
        const r = documentosNoUtilizados([aut as Aut], ultimo === null ? null : inicio - 1 + (ultimo % (largo + 1)), { hoy: '2026-11-18' });
        expect(r, cai).toEqual([]);
      }),
      { seed: SEMILLA, numRuns: 1000 },
    );
  });
});
