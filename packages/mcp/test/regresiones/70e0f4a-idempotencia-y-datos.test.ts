/**
 * Defectos del MCP corregidos en 70e0f4a.
 *
 * B28: el ejecutable compilado no arrancaba en modo API porque `cli.ts` importaba `node:sqlite` arriba del todo.
 * B29: la clave de idempotencia era opcional (sin clave, el servidor inventaba una y un reintento emitía otra
 * factura) y no estaba atada al contenido: la misma clave con otra venta devolvía la factura anterior como si fuera
 * la nueva.
 * B30: el texto de los documentos (nombres, descripciones) llegaba al agente sin delimitar como datos.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { backendLocal, compilarCli, conectar } from './ayuda-mcp';

const SEMILLA = 7004;
const texto = (min: number, max: number) =>
  fc.stringMatching(new RegExp(`^[A-Za-zÁÉÍÓÚáéíóúñÑ][A-Za-zÁÉÍÓÚáéíóúñÑ0-9 .,:;!?¿¡-]{${min - 1},${max - 1}}$`)).filter((s) => s.trim() === s);
// Hasta L 400 × 20 con ISV: queda bajo el tope de CONSUMIDOR FINAL (L 10,000).
const centavos = fc.integer({ min: 100, max: 40_000 }).map((c) => (c / 100).toFixed(2));
const venta = fc.record({ descripcion: texto(3, 30), precio: centavos, cantidad: fc.integer({ min: 1, max: 20 }) });
const lineas = (v: { descripcion: string; precio: string; cantidad: number }) => [{ descripcion: v.descripcion, cantidad: v.cantidad, precioUnitario: v.precio }];

describe('MCP: idempotencia y texto de terceros (70e0f4a)', () => {
  it('B28: el ejecutable compilado arranca en modo API en un Node sin node:sqlite', async () => {
    // Ejemplo y no propiedad: es el arranque de un proceso, no hay espacio de entradas que barrer. Node 22.5 a 22.12
    // no carga node:sqlite sin bandera; aquí se simula con un gancho de resolución que lo rechaza (en Node 24, el
    // de estas pruebas, sí existe y el defecto no se vería).
    const { cli, borrar } = compilarCli();
    const sinSqlite = join(mkdtempSync(join(tmpdir(), 'fhn-reg-sqlite-')), 'sin-sqlite.mjs');
    writeFileSync(sinSqlite, [
      "import { registerHooks } from 'node:module';",
      'registerHooks({ resolve(e, c, siguiente) {',
      "  if (e === 'node:sqlite') throw Object.assign(new Error(`No such built-in module: ${e}`), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });",
      '  return siguiente(e, c);',
      '} });',
    ].join('\n'));
    try {
      const cliente = new Client({ name: 'prueba', version: '1.0.0' });
      const env = { ...process.env, FHN_API_URL: 'http://127.0.0.1:9', FHN_LLAVE: 'fhn_test_regresion' } as unknown as Record<string, string>;
      await cliente.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', pathToFileURL(sinSqlite).href, cli], env, stderr: 'pipe' }));
      expect((await cliente.listTools()).tools.map((t) => t.name)).toContain('emitir_factura');
      await cliente.close();
    } finally {
      borrar();
    }
  }, 180_000);

  it('B29: sin clave no se emite, y la misma clave con otra venta no devuelve la factura anterior', async () => {
    await fc.assert(
      fc.asyncProperty(venta, venta, fc.stringMatching(/^[A-Za-z0-9-]{8,40}$/), async (a, b, clave) => {
        fc.pre(a.descripcion !== b.descripcion || a.precio !== b.precio || a.cantidad !== b.cantidad);
        const { backend, db } = await backendLocal();
        const { llamar } = await conectar(backend);
        // Sin clave: error, y no se consume ningún número.
        const sinClave = await llamar('emitir_factura', { lineas: lineas(a) });
        expect(sinClave.error).toBe(true);
        const primera = await llamar('emitir_factura', { lineas: lineas(a), idempotencyKey: clave });
        expect(primera.error).toBe(false);
        expect(primera.datos.documento.numero).toBe('000-001-01-00000001');
        // Reintento de la misma venta: el mismo documento.
        expect((await llamar('emitir_factura', { lineas: lineas(a), idempotencyKey: clave })).datos?.documento?.numero).toBe('000-001-01-00000001');
        // Otra venta con la misma clave: conflicto, no la factura de la venta anterior.
        const otra = await llamar('emitir_factura', { lineas: lineas(b), idempotencyKey: clave });
        db.close();
        expect(otra.error).toBe(true);
        expect(otra.datos?.documento).toBeUndefined();
      }),
      { seed: SEMILLA, numRuns: 20 },
    );
  }, 180_000);

  it('B30: lo que escribió un tercero (cliente, descripción) llega solo dentro de <datos_documento>', async () => {
    await fc.assert(
      fc.asyncProperty(texto(4, 24), texto(4, 24), async (nombre, descripcion) => {
        const { backend, db } = await backendLocal();
        const { llamar } = await conectar(backend);
        const f = await llamar('emitir_factura', {
          cliente: { nombre }, lineas: [{ descripcion, cantidad: 1, precioUnitario: '10.00' }], idempotencyKey: randomUUID(),
        });
        expect(f.error).toBe(false);
        for (const formato of ['texto', 'json']) {
          const r = await llamar('consultar_documento', { numero: '000-001-01-00000001', formato });
          expect(r.texto.startsWith('<datos_documento>\n')).toBe(true);
          const fin = r.texto.indexOf('</datos_documento>');
          expect(fin).toBeGreaterThan(0);
          // Fuera del bloque no aparece nada de lo que escribió el tercero.
          expect(r.texto.slice(fin)).not.toContain(nombre);
          expect(r.texto.slice(fin)).not.toContain(descripcion);
          if (formato === 'json') expect(r.texto.slice(0, fin)).toContain(JSON.stringify(nombre).slice(1, -1));
        }
        db.close();
      }),
      { seed: SEMILLA, numRuns: 20 },
    );
  }, 180_000);
});
