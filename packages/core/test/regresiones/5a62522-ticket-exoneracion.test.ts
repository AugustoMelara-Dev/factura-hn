/**
 * Regresión de 5a62522: el ticket de texto imprimía «undefined» en la OCE o en la constancia cuando la exoneración
 * era solo del registro SAG (o le faltaba cualquiera de sus datos), y no explicaba la etiqueta G0.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AlmacenFiscalMemoria, emitir, registrarAutorizacion, renderizarTexto, type DocumentoFiscal } from '../../src';

const SEMILLA = 5622;
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};

describe('5a62522: ticket con exoneración parcial y leyenda G0', () => {
  it('B09: el ticket nunca imprime «undefined», con cualquier combinación de datos de exoneración, y explica G0 si hay G0', async () => {
    const almacen = new AlmacenFiscalMemoria();
    await registrarAutorizacion(almacen, {
      cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', tipoDocumento: '01', establecimiento: '000', puntoEmision: '001',
      rangoInicial: 1, rangoFinal: 10_000, fechaLimiteEmision: '2027-06-30',
    } as Parameters<typeof registrarAutorizacion>[1]);
    const exoneracion = fc.record(
      { ordenCompraExenta: fc.constant('OCE-0001'), constanciaRegistroExonerado: fc.constant('CRE-0001'), registroSAG: fc.constant('SAG-0001') },
      { requiredKeys: [] },
    );
    const isv = fc.constantFrom('ISV15' as const, 'EXENTO' as const, 'GRAVADO0' as const);
    await fc.assert(
      fc.asyncProperty(exoneracion, fc.array(isv, { minLength: 1, maxLength: 3 }), async (x, tratamientos) => {
        const doc = await emitir(
          { emisor: EMISOR, cliente: { nombre: 'Cliente de Prueba', rtn: '99990000000002' }, lineas: tratamientos.map((t) => ({ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10.00', isv: t })) },
          { almacen, establecimiento: '000', puntoEmision: '001' },
        );
        // El documento guardado (o leído de un JSONL) puede traer la exoneración con cualquier subconjunto de datos.
        const conExoneracion = { ...(JSON.parse(JSON.stringify(doc)) as DocumentoFiscal), exoneracion: x };
        const ticket = renderizarTexto(conExoneracion);
        expect(ticket, JSON.stringify(x)).not.toContain('undefined');
        expect(ticket.replace(/\s+/g, ' ').includes('G0=gravado 0%'), JSON.stringify(tratamientos)).toBe(tratamientos.includes('GRAVADO0'));
      }),
      { seed: SEMILLA, numRuns: 200 },
    );
  });
});
