/**
 * Regresiones de c2525b2 (render seguro). Un documento puede venir de un JSONL o de un almacén alterado: el render
 * no puede confiar en sus campos.
 * - B73: renderizarHTML no escapaba la moneda, las fechas ni el RTN del emisor.
 * - B74: renderizarTexto dejaba pasar ESC, GS, NUL y otros controles C0/C1 a la impresora ESC/POS.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AlmacenFiscalMemoria, emitir, registrarAutorizacion, renderizarHTML, renderizarTexto, type DocumentoFiscal } from '../../src';

const SEMILLA = 25252;
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};

async function documentos(): Promise<{ hnl: DocumentoFiscal; usd: DocumentoFiscal }> {
  const almacen = new AlmacenFiscalMemoria();
  await registrarAutorizacion(almacen, {
    cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', prueba: true, tipoDocumento: '01', establecimiento: '000', puntoEmision: '001',
    rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: '2027-06-30',
  } as Parameters<typeof registrarAutorizacion>[1]);
  const caja = { almacen, establecimiento: '000', puntoEmision: '001' };
  const lineas = [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10.00' }];
  const hnl = await emitir({ emisor: EMISOR, cliente: { nombre: 'Cliente de Prueba' }, lineas }, caja);
  const usd = await emitir({ emisor: EMISOR, cliente: { nombre: 'Cliente de Prueba' }, moneda: 'USD', tipoCambio: '24.5', lineas }, caja);
  return { hnl, usd };
}
/** Copia modificable del documento, como la que se lee de un JSONL. */
const copia = (d: DocumentoFiscal) => JSON.parse(JSON.stringify(d)) as DocumentoFiscal & Record<string, unknown>;

describe('c2525b2: render seguro', () => {
  it('B73: ningún campo de moneda, fecha o RTN del emisor alterado llega como marcado al HTML', async () => {
    const { usd } = await documentos();
    const campo = fc.constantFrom('moneda', 'fechaEmision', 'fechaLimiteEmision', 'emisor.rtn');
    const marcado = fc.tuple(fc.constantFrom('i', 'b', 'img', 'script', 'svg'), fc.integer({ min: 0, max: 999 })).map(([t, n]) => `<${t} data-x="${n}">`);
    await fc.assert(
      fc.asyncProperty(campo, marcado, async (c, m) => {
        const d = copia(usd);
        if (c === 'emisor.rtn') d.emisor = { ...d.emisor, rtn: m };
        else (d as Record<string, unknown>)[c] = m;
        const html = renderizarHTML(d);
        expect(html.includes(m), `${c} = ${m}`).toBe(false);
      }),
      { seed: SEMILLA, numRuns: 300 },
    );
  });

  it('B74: el ticket de texto nunca contiene controles C0/C1 (salvo el salto de línea), vengan de donde vengan', async () => {
    const { hnl } = await documentos();
    const control = fc.integer({ min: 0, max: 0x9f }).filter((c) => c !== 0x0a && (c < 0x20 || c >= 0x7f)).map((c) => String.fromCharCode(c));
    const texto = fc.array(fc.oneof(control, fc.constantFrom('a', 'B', ' ', 'ñ', '1')), { minLength: 1, maxLength: 20 }).map((cs) => cs.join(''));
    await fc.assert(
      fc.asyncProperty(texto, texto, async (nombre, descripcion) => {
        const d = copia(hnl);
        d.cliente = { ...d.cliente, nombre, nombreImpreso: nombre };
        d.lineas = [{ ...d.lineas[0]!, descripcion }];
        const ticket = renderizarTexto(d);
        const malo = [...ticket].find((ch) => /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(ch));
        expect(malo === undefined, `control U+${malo?.charCodeAt(0).toString(16)} en ${JSON.stringify([nombre, descripcion])}`).toBe(true);
      }),
      { seed: SEMILLA, numRuns: 500 },
    );
  });
});
