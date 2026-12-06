/**
 * Caché y cupo de concurrencia de los PDFs. No necesita base: usa un renderizador de prueba.
 */
import { describe, expect, it, vi } from 'vitest';
import type { DocumentoFiscal } from 'factura-hn';
import { crearCachePDF } from '../src/pdf';

const doc = (numero: string, razonSocial = 'Comercio ficticio'): DocumentoFiscal =>
  ({ numero, estado: 'EMITIDO', emisor: { razonSocial } }) as DocumentoFiscal;
const primerNumero = '000-001-01-00000001';
const tenantA = 'tenant-ficticio-a';
const tenantB = 'tenant-ficticio-b';
const docA = doc(primerNumero, 'Comercio ficticio A');
const docB = doc(primerNumero, 'Comercio ficticio B');
const pdfA = new Uint8Array([1, 2, 3]);
const pdfB = new Uint8Array([4, 5, 6]);

describe('caché de PDF', () => {
  it('N solicitudes del mismo PDF ejecutan un solo render real y luego salen de la caché', async () => {
    let renders = 0;
    const cache = crearCachePDF({
      render: async () => {
        renders++;
        await new Promise((r) => setTimeout(r, 10));
        return new Uint8Array([1, 2, 3]);
      },
    });
    const mismos = await Promise.all(Array.from({ length: 10 }, () => cache.renderizar(tenantA, docA, { formato: 'carta' })));
    expect(renders).toBe(1);
    expect(mismos.every((x) => x.byteLength === 3)).toBe(true);
    await cache.renderizar(tenantA, docA);
    expect(renders).toBe(1);
    expect(cache.estadisticas()).toMatchObject({ renders: 1, misses: 1, hits: 1 });
  });

  it('devuelve los bytes de cada tenant desde su propia entrada de caché', async () => {
    const render = vi.fn(async (documento: DocumentoFiscal) => documento === docA ? pdfA : pdfB);
    const cache = crearCachePDF({ render });

    expect(await cache.renderizar(tenantA, docA)).toEqual(pdfA);
    expect(await cache.renderizar(tenantB, docB)).toEqual(pdfB);
    expect(await cache.renderizar(tenantA, docA)).toEqual(pdfA);
    expect(await cache.renderizar(tenantB, docB)).toEqual(pdfB);
    expect(render).toHaveBeenCalledTimes(2);
    expect(cache.estadisticas()).toMatchObject({ entradas: 2, hits: 2 });
  });

  it('mantiene un renderizado en vuelo por tenant con el mismo número, formato y estado', async () => {
    let liberar!: () => void;
    const enCurso = new Promise<void>((resolver) => { liberar = resolver; });
    const render = vi.fn(async (documento: DocumentoFiscal) => {
      await enCurso;
      return documento === docA ? pdfA : pdfB;
    });
    const cache = crearCachePDF({ render, maxConcurrentes: 2 });
    const primeraA = cache.renderizar(tenantA, docA);
    const primeraB = cache.renderizar(tenantB, docB);
    const segundaA = cache.renderizar(tenantA, docA);
    const segundaB = cache.renderizar(tenantB, docB);
    const duranteRender = cache.estadisticas();
    liberar();

    expect(await Promise.all([primeraA, primeraB, segundaA, segundaB])).toEqual([pdfA, pdfB, pdfA, pdfB]);
    expect(render).toHaveBeenCalledTimes(2);
    expect(duranteRender).toMatchObject({ renders: 2, enVuelo: 2, entradas: 0 });
  });

  it('la caché LRU se acota: al pasar maxEntradas el PDF viejo se vuelve a renderizar', async () => {
    let renders = 0;
    const cache = crearCachePDF({
      maxEntradas: 1,
      render: async () => {
        renders++;
        return new Uint8Array([renders]);
      },
    });
    const uno = doc(primerNumero);
    const dos = doc('000-001-01-00000002');
    await cache.renderizar(tenantA, uno, { formato: 'carta' });
    await cache.renderizar(tenantA, dos, { formato: 'carta' });
    expect(cache.estadisticas()).toMatchObject({ renders: 2, entradas: 1 });
    await cache.renderizar(tenantA, uno, { formato: 'carta' });
    expect(cache.estadisticas().renders).toBe(3);
  });

  it('con la concurrencia saturada rechaza con 503 PDF_SATURADO', async () => {
    const pendientes: Array<() => void> = [];
    const cache = crearCachePDF({
      maxConcurrentes: 2,
      render: () => new Promise<Uint8Array>((resolver) => {
        pendientes.push(() => resolver(new Uint8Array([1])));
      }),
    });
    const primera = cache.renderizar(tenantA, doc(primerNumero));
    const segunda = cache.renderizar(tenantA, doc('000-001-01-00000002'));
    await vi.waitFor(() => expect(pendientes).toHaveLength(2));
    await expect(cache.renderizar(tenantA, doc('000-001-01-00000003'))).rejects.toMatchObject({ estado: 503, codigo: 'PDF_SATURADO' });
    pendientes.forEach((resolver) => resolver());
    await Promise.all([primera, segunda]);
  });
});
