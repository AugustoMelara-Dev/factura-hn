/**
 * B27 (corregido en 73ef5d7). Las claves de idempotencia del modo SDK local vivían en un Map del proceso: un
 * reintento del agente después de reiniciar el servidor MCP emitía otra factura, y dos intentos simultáneos con la
 * misma clave (el Map se consultaba antes de emitir) emitían dos. Ahora la clave se guarda en la misma base SQLite,
 * dentro de la transacción de la emisión.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { backendLocal, baseEnArchivo, documentoDe } from './ayuda-mcp';

const VENTA = { lineas: [{ descripcion: 'Café molido', cantidad: 1, precioUnitario: '50.00' }] };
const SEMILLA = 20261127;

describe('claves de idempotencia del MCP local', () => {
  it('B27: con la misma clave, intentos simultáneos y un reinicio del servidor dan un solo documento', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[A-Za-z0-9_-]{8,40}$/),
        fc.integer({ min: 2, max: 5 }), // intentos simultáneos en el primer proceso
        fc.integer({ min: 1, max: 3 }), // reintentos después de «reiniciar» (otra instancia, misma base)
        async (clave, simultaneos, tras) => {
          const db = baseEnArchivo();
          const { backend } = await backendLocal({ db });
          const primeros = await Promise.all(Array.from({ length: simultaneos }, () => backend.emitir(VENTA as never, clave)));
          const numeros = new Set(primeros.map((r) => documentoDe(r).numero));
          for (let i = 0; i < tras; i++) {
            const { backend: otro } = await backendLocal({ db, registrar: false });
            numeros.add(documentoDe(await otro.emitir(VENTA as never, clave)).numero);
          }
          db.close();
          expect([...numeros]).toEqual(['000-001-01-00000001']);
        },
      ),
      { seed: SEMILLA, numRuns: 25 },
    );
  }, 120_000);
});
