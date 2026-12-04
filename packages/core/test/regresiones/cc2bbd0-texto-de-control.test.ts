/**
 * Regresiones de cc2bbd0: un NUL o una mitad suelta de un par sustituto UTF-16 no se pueden guardar en `jsonb` de
 * PostgreSQL (listado y anulación terminaban en 500), y los demás controles la impresora los toma como comandos.
 * - B92: la emisión aceptaba esos caracteres en cualquier texto del documento.
 * - B93: `anular` y `corregirFechaAdelantada` aceptaban un motivo con ellos.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AlmacenFiscalMemoria, anular, corregirFechaAdelantada, emitir, registrarAutorizacion, type DocumentoEntrada } from '../../src';

const SEMILLA = 22882;
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
const caja = { establecimiento: '000', puntoEmision: '001' };
async function preparar() {
  const almacen = new AlmacenFiscalMemoria();
  await registrarAutorizacion(almacen, {
    cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', prueba: true, tipoDocumento: '01', ...caja,
    rangoInicial: 1, rangoFinal: 1000, fechaLimiteEmision: '2027-06-30',
  } as Parameters<typeof registrarAutorizacion>[1]);
  return almacen;
}
/** C0 sin tabulador ni saltos de línea, DEL, C1, o una mitad suelta de un par sustituto. */
const prohibido = fc.oneof(
  fc.integer({ min: 0, max: 0x9f }).filter((c) => ![0x09, 0x0a, 0x0d].includes(c) && (c < 0x20 || c >= 0x7f)),
  fc.integer({ min: 0xd800, max: 0xdfff }),
).map((c) => String.fromCharCode(c));
/** El carácter va por dentro del texto (entre letras): el recorte de espacios de los extremos no lo quita. */
const conProhibido = fc.tuple(fc.stringMatching(/^[A-Za-zñ][A-Za-zñ ]{0,8}[A-Za-zñ]$/), prohibido, fc.nat()).map(([base, c, k]) => {
  const i = 1 + (k % (base.length - 1));
  return base.slice(0, i) + c + base.slice(i);
});
const codigosDe = (e: unknown) => ((e as { errores?: Array<{ codigo: string }> }).errores ?? []).map((p) => p.codigo);

describe('cc2bbd0: textos con caracteres no permitidos', () => {
  it('B92: un carácter de control o un sustituto suelto en cualquier texto de la entrada se rechaza sin consumir número', async () => {
    const campo = fc.constantFrom('cliente.nombre', 'cliente.direccion', 'lineas.descripcion', 'observaciones', 'condicionPago');
    await fc.assert(
      fc.asyncProperty(campo, conProhibido, async (c, texto) => {
        const almacen = await preparar();
        const entrada: DocumentoEntrada = {
          emisor: EMISOR, cliente: { nombre: 'Cliente de Prueba' }, lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10.00' }],
        };
        if (c === 'cliente.nombre') entrada.cliente = { nombre: texto };
        else if (c === 'cliente.direccion') entrada.cliente = { nombre: 'Cliente', direccion: texto };
        else if (c === 'lineas.descripcion') entrada.lineas = [{ descripcion: texto, cantidad: '1', precioUnitario: '10.00' }];
        else (entrada as unknown as Record<string, unknown>)[c] = texto;
        const r = await emitir(entrada, { almacen, ...caja }).then(() => ['emitido'], codigosDe);
        expect(r, `${c} = ${JSON.stringify(texto)}`).toContain('TEXTO_CARACTER_NO_PERMITIDO');
        expect(await almacen.transaccion((tx) => tx.documentos())).toEqual([]);
      }),
      { seed: SEMILLA, numRuns: 300 },
    );
  });

  it('B93: anular o corregir la fecha con un motivo que lleva esos caracteres se rechaza y el documento queda EMITIDO', async () => {
    await fc.assert(
      fc.asyncProperty(conProhibido, fc.boolean(), async (motivo, corregir) => {
        const almacen = await preparar();
        const reloj = () => new Date('2026-11-19T18:00:00Z'); // un día adelantado: corregible
        const doc = await emitir(
          { emisor: EMISOR, lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10.00' }] },
          { almacen, ...caja, ...(corregir ? { opciones: { reloj } } : {}) },
        );
        const r = corregir
          ? await corregirFechaAdelantada(almacen, { identificador: '000-001-01', motivo }).then(() => ['corregido'], codigosDe)
          : await anular(doc.numero, { almacen, motivo }).then(() => ['anulado'], codigosDe);
        expect(r, JSON.stringify(motivo)).toContain('TEXTO_CARACTER_NO_PERMITIDO');
        expect((await almacen.transaccion((tx) => tx.buscarDocumento(doc.numero)))!.estado).toBe('EMITIDO');
      }),
      { seed: SEMILLA, numRuns: 200 },
    );
  });
});
