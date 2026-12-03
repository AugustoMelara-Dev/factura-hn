/**
 * Defectos del MCP corregidos en 74a8eea.
 *
 * B86: un reintento con la misma `idempotencyKey` respondía «Emitida» como si fuera nueva: el asistente podía
 * informar dos facturas cuando había una.
 * B87: `emitir_nota_credito` no aceptaba `cliente`, así que una nota de crédito sobre una factura a CONSUMIDOR FINAL
 * (sin RTN, que la nota exige por los Arts. 26 y 28) era imposible.
 * B88: `estado_cai`, `libro_ventas` y `consultar_documento` no atrapaban los errores del backend: salían como error
 * de protocolo o sin el código, en vez de un resultado `isError` con el código y los mensajes.
 */
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as mcp from '../../src';
import { backendLocal, conectar } from './ayuda-mcp';

const SEMILLA = 7484;
const texto = fc.stringMatching(/^[A-Za-zÁÉÍÓÚáéíóúñÑ][A-Za-zÁÉÍÓÚáéíóúñÑ0-9 .,-]{2,24}$/).filter((s) => s.trim() === s);
const precio = fc.integer({ min: 100, max: 40_000 }).map((c) => (c / 100).toFixed(2));

describe('MCP: reintentos, notas de crédito y errores del backend (74a8eea)', () => {
  it('B86: los reintentos con la misma clave dicen que no se emitió otro documento', async () => {
    await fc.assert(
      fc.asyncProperty(texto, precio, fc.integer({ min: 1, max: 4 }), async (descripcion, p, reintentos) => {
        const { backend, db } = await backendLocal();
        const { llamar } = await conectar(backend);
        const venta = { lineas: [{ descripcion, cantidad: 1, precioUnitario: p }], idempotencyKey: randomUUID() };
        const primera = await llamar('emitir_factura', venta);
        expect(primera.error).toBe(false);
        expect(primera.texto.startsWith('Emitida')).toBe(true);
        for (let i = 0; i < reintentos; i++) {
          const otra = await llamar('emitir_factura', venta);
          expect(otra.datos.documento.numero).toBe(primera.datos.documento.numero);
          expect(otra.texto.startsWith('Emitida')).toBe(false);
          expect(otra.datos.repetido).toBe(true);
        }
        db.close();
      }),
      { seed: SEMILLA, numRuns: 20 },
    );
  }, 180_000);

  it('B87: una nota de crédito sobre una factura a CONSUMIDOR FINAL se emite con el cliente que da el usuario', async () => {
    await fc.assert(
      fc.asyncProperty(texto, fc.stringMatching(/^9999\d{10}$/), precio, async (nombre, rtn, p) => {
        const { backend, db } = await backendLocal();
        const { llamar } = await conectar(backend);
        const f = await llamar('emitir_factura', { lineas: [{ descripcion: 'Artículo', cantidad: 1, precioUnitario: p }], idempotencyKey: randomUUID() });
        expect(f.error).toBe(false);
        const nc = await llamar('emitir_nota_credito', {
          numeroOriginal: f.datos.documento.numero, motivo: 'Devolución', cliente: { nombre, rtn },
          lineas: [{ descripcion: 'Artículo', cantidad: 1, precioUnitario: p }], idempotencyKey: randomUUID(),
        });
        db.close();
        expect(nc.texto).not.toMatch(/REFERENCIA_SIN_RTN|CLIENTE_RTN|CLIENTE_NOMBRE/);
        expect(nc.error).toBe(false);
        expect(nc.datos.documento.cliente.rtn).toBe(rtn);
      }),
      { seed: SEMILLA, numRuns: 20 },
    );
  }, 180_000);

  it('B88: un error del backend en estado_cai, libro_ventas o consultar_documento llega como isError con su código', async () => {
    const ErrorBackend = (mcp as unknown as { ErrorBackend: new (codigo: string, mensaje: string, errores?: unknown[]) => Error }).ErrorBackend;
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('estado_cai', 'libro_ventas', 'consultar_documento'),
        fc.stringMatching(/^[A-Z][A-Z_]{2,20}$/),
        texto,
        async (herramienta, codigo, mensaje) => {
          const falla = async () => {
            throw new ErrorBackend(codigo, mensaje, [{ codigo, mensaje }]);
          };
          const backend = {
            nombre: 'falla', punto: { establecimiento: '000', puntoEmision: '001' },
            emitir: falla, consultar: falla, anular: falla, estadoCAI: falla, libroVentas: falla, registrarCAI: falla, emisionDePrueba: async () => false,
          } as unknown as mcp.Backend;
          const { llamar } = await conectar(backend);
          const args = herramienta === 'libro_ventas' ? { desde: '2026-11-01', hasta: '2026-11-30' }
            : herramienta === 'consultar_documento' ? { numero: '000-001-01-00000001' } : {};
          const r = await llamar(herramienta, args);
          expect(r.protocolo).toBe(false);
          expect(r.error).toBe(true);
          expect(r.datos?.codigo).toBe(codigo);
          expect(r.texto).toContain(mensaje);
        },
      ),
      { seed: SEMILLA, numRuns: 60 },
    );
  }, 120_000);
});
