/**
 * Regresión de 17f941b: el cuerpo no se validaba como UTF-8. Un texto en Latin-1 (p. ej. «é» desde una consola de
 * Windows) se decodificaba con U+FFFD y quedaba guardado en un documento inmutable.
 */
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { cerrarPool, tenantListo, URL_PG } from '../ayuda';

afterAll(cerrarPool);
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };

describe.skipIf(!URL_PG)('17f941b: cuerpo en UTF-8 estricto', () => {
  it('B39: un cuerpo con bytes que no son UTF-8 se rechaza con 400 y no emite; el mismo texto en UTF-8 sí emite', async () => {
    const { app, llaveAdmin } = await tenantListo(SIN_LIMITES);
    const enviar = (bytes: Uint8Array<ArrayBuffer>) =>
      app.request('/v1/documentos', {
        method: 'POST',
        headers: { authorization: `Bearer ${llaveAdmin}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: bytes,
      });
    // Letras de Latin-1 que no son ASCII: en Latin-1 son un byte suelto ≥ 0x80, que nunca es UTF-8 válido así.
    const latina = fc.integer({ min: 0xc0, max: 0xff }).filter((c) => c !== 0xd7 && c !== 0xf7).map((c) => String.fromCharCode(c));
    const ascii = fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz ABC0123'.split(''));
    const descripcion = fc.tuple(fc.array(ascii, { maxLength: 8 }), latina, fc.array(fc.oneof(ascii, latina), { maxLength: 8 }))
      .map(([a, l, b]) => `${a.join('')}${l}${b.join('')}`.trim() || l);
    await fc.assert(
      fc.asyncProperty(descripcion, fc.integer({ min: 1, max: 99 }), async (texto, precio) => {
        const cuerpo = JSON.stringify({ establecimiento: '000', puntoEmision: '001', documento: { lineas: [{ descripcion: texto, cantidad: 1, precioUnitario: `${precio}.00` }] } });
        const malo = await enviar(new Uint8Array(Buffer.from(cuerpo, 'latin1')));
        expect(malo.status).toBe(400);
        expect(((await malo.json()) as { error: { codigo: string } }).error.codigo).toBe('CUERPO_NO_UTF8');
        const bueno = await enviar(new Uint8Array(Buffer.from(cuerpo, 'utf8')));
        expect(bueno.status).toBe(201);
        const doc = ((await bueno.json()) as { documento: { lineas: Array<{ descripcion: string }> } }).documento;
        expect(doc.lineas[0]!.descripcion).not.toContain('�');
      }),
      { seed: 39, numRuns: 40 },
    );
  }, 600_000);
});
