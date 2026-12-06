/**
 * Regresiones de 0f61444 (los avisos de la nota de crédito pasan a ser errores):
 * - B51: el tope de la nota de crédito comparaba cada nota sola y solo avisaba: varias notas acreditaban más que el
 *   original.
 * - B52: ISV a una tasa que el original no tenía, o sobre un original exonerado, solo avisaba y se emitía.
 * - B53: no se bloqueaba la serie del original: dos cajas a la vez podían emitir notas que juntas lo superaban.
 * - B54: `referencia.numero` se guardaba como se escribía (sin guiones) y esas notas no contaban en lo acreditado.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AlmacenFiscalMemoria, emitir, registrarAutorizacion, type DocumentoEntrada, type DocumentoFiscal } from '../../src';

const SEMILLA = 61444;
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
const CLIENTE = { nombre: 'Cliente de Prueba', rtn: '99990000000002' };
const texto = (c: number): string => `${Math.trunc(c / 100)}.${String(c % 100).padStart(2, '0')}`;
const cent = (n: number): bigint => BigInt(Math.round(n * 100));
type Linea = DocumentoEntrada['lineas'][number];

async function preparar() {
  const almacen = new AlmacenFiscalMemoria();
  const auts = [['01', '001', '0001'], ['06', '001', '0002'], ['06', '002', '0003'], ['06', '003', '0004']] as const;
  for (const [tipo, punto, sufijo] of auts) {
    await registrarAutorizacion(almacen, {
      cai: `DEMO00-NO-VALIDO-0000-0000-${sufijo}-${tipo}`, prueba: true, tipoDocumento: tipo, establecimiento: '000',
      puntoEmision: punto, rangoInicial: 1, rangoFinal: 1000, fechaLimiteEmision: '2027-06-30',
    } as Parameters<typeof registrarAutorizacion>[1]);
  }
  return almacen;
}
const factura = (almacen: AlmacenFiscalMemoria, lineas: Linea[], extra: Partial<DocumentoEntrada> = {}) =>
  emitir({ emisor: EMISOR, cliente: CLIENTE, lineas, ...extra }, { almacen, establecimiento: '000', puntoEmision: '001' });
const nota = (almacen: AlmacenFiscalMemoria, original: DocumentoFiscal, lineas: Linea[], punto = '001', numero = original.numero) =>
  emitir(
    {
      tipoDocumento: '06', emisor: EMISOR, cliente: CLIENTE, motivo: 'Devolución',
      referencia: { cai: original.cai, numero, fecha: original.fechaEmision }, lineas,
    },
    { almacen, establecimiento: '000', puntoEmision: punto },
  );
const codigosDe = (e: unknown) => ((e as { errores?: Array<{ codigo: string }> }).errores ?? []).map((p) => p.codigo);
const linea = (precio: number, isv: Linea['isv'] = 'ISV15'): Linea => ({ descripcion: 'Artículo', cantidad: '1', precioUnitario: texto(precio), isv });

describe('0f61444: tope y tasa de la nota de crédito', () => {
  it('B51: la suma de las notas de crédito emitidas nunca supera el total del original, y solo se rechaza la que no cabe', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 100, max: 1_000_000 }),
        fc.array(fc.integer({ min: 1, max: 100 }), { minLength: 2, maxLength: 5 }), // cada nota: % del precio original
        async (precio, porcentajes) => {
          const almacen = await preparar();
          const f = await factura(almacen, [linea(precio)]);
          let acreditado = 0n;
          for (const p of porcentajes) {
            const r = await nota(almacen, f, [linea(Math.max(1, Math.floor((precio * p) / 100)))]).then(
              (d) => ({ d }), (e: unknown) => ({ e }),
            );
            if ('d' in r) acreditado += cent(r.d.totales.total);
            else expect(codigosDe(r.e)).toContain('NOTA_SUPERA_ORIGINAL');
          }
          expect(acreditado <= cent(f.totales.total), `acreditado ${acreditado} centavos sobre un total de ${f.totales.total}`).toBe(true);
        },
      ),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B52: una nota con ISV a una tasa que el original no tiene, o sobre un original exonerado, no se emite: se rechaza con NOTA_TASA_DISTINTA', async () => {
    const caso = fc.constantFrom(
      { original: 'ISV15' as const, nota: 'ISV18' as const, exonerado: false },
      { original: 'ISV18' as const, nota: 'ISV15' as const, exonerado: false },
      { original: 'EXENTO' as const, nota: 'ISV15' as const, exonerado: false },
      { original: 'ISV15' as const, nota: 'ISV15' as const, exonerado: true },
    );
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 100, max: 1_000_000 }), fc.integer({ min: 1, max: 50 }), caso, async (precio, pct, c) => {
        const almacen = await preparar();
        const f = await factura(almacen, [linea(precio, c.original)], c.exonerado ? { exoneracion: { registroSAG: 'SAG-0001' } } : {});
        const r = await nota(almacen, f, [linea(Math.max(1, Math.floor((precio * pct) / 100)), c.nota)]).then(
          (d) => ({ d }), (e: unknown) => ({ e }),
        );
        // Desde 9c05751 el tope se mide también por tasa: el rechazo puede llegar como NOTA_SUPERA_ORIGINAL de esa tasa.
        expect(('e' in r ? codigosDe(r.e) : ['emitida']).join(','), JSON.stringify(c)).toMatch(/NOTA_TASA_DISTINTA|NOTA_SUPERA_ORIGINAL/);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B53: notas concurrentes desde varias cajas sobre el mismo original no acreditan, juntas, más que su total', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 100, max: 1_000_000 }),
        fc.array(fc.integer({ min: 40, max: 100 }), { minLength: 2, maxLength: 3 }),
        async (precio, porcentajes) => {
          const almacen = await preparar();
          const f = await factura(almacen, [linea(precio)]);
          const intentos = await Promise.allSettled(
            porcentajes.map((p, i) => nota(almacen, f, [linea(Math.max(1, Math.floor((precio * p) / 100)))], `00${i + 1}`)),
          );
          const acreditado = intentos.reduce((s, r) => (r.status === 'fulfilled' ? s + cent(r.value.totales.total) : s), 0n);
          expect(acreditado <= cent(f.totales.total), `acreditado ${acreditado} sobre ${f.totales.total}`).toBe(true);
        },
      ),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B54: la referencia se guarda con guiones aunque se escriba sin ellos, y cuenta en lo acreditado', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 100, max: 1_000_000 }), fc.integer({ min: 51, max: 100 }), async (precio, pct) => {
        const almacen = await preparar();
        const f = await factura(almacen, [linea(precio)]);
        const precioNota = Math.max(1, Math.floor((precio * pct) / 100));
        const primera = await nota(almacen, f, [linea(precioNota)], '001', f.numero.replace(/-/g, ''));
        expect(primera.referencia?.numero).toBe(f.numero);
        // Más de la mitad ya acreditada: otra igual ya no cabe.
        const segunda = await nota(almacen, f, [linea(precioNota)]).then(() => 'emitida', (e: unknown) => codigosDe(e).join(','));
        expect(segunda).toContain('NOTA_SUPERA_ORIGINAL');
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });
});
