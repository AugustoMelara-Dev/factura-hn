/**
 * Representación impresa con caché y cupo de concurrencia. El PDF de un documento es determinista y el documento
 * es inmutable (Art. 38); solo cambia al anularse (Art. 41), y `estado` forma parte de la clave. Un mismo PDF
 * pedido muchas veces se renderiza una vez. La concurrencia se limita en el proceso para que una caja no ocupe
 * el hilo principal con muchos PDFs a la vez.
 */
import { renderizarPDF, type OpcionesPDF } from '@factura-hn/pdf';
import type { DocumentoFiscal } from 'factura-hn';
import { ErrorApi, Semaforo, SemaforoSaturado } from './errores';

export interface EstadisticasCachePDF {
  /** Renderizados reales (sin contar los aciertos ni las solicitudes unidas a uno en curso). */
  renders: number;
  hits: number;
  misses: number;
  entradas: number;
  bytes: number;
  enVuelo: number;
}

type RenderPDF = (doc: DocumentoFiscal, opciones: OpcionesPDF) => Promise<Uint8Array>;

export interface OpcionesCachePDF {
  /** Entradas máximas de la caché LRU. Por defecto 256. */
  maxEntradas?: number;
  /** Bytes máximos de la caché. Por defecto 64 MiB. */
  maxBytes?: number;
  /** PDFs a la vez en el proceso. Por defecto 2; el resto recibe 503 `PDF_SATURADO`. */
  maxConcurrentes?: number;
  /** Solo pruebas: reemplaza `renderizarPDF`. */
  render?: RenderPDF;
}

/**
 * Caché LRU de PDFs y semáforo de renderizado. La clave incluye el tenant autenticado, número, formato y estado.
 * `estado` distingue un documento EMITIDO de uno ANULADO (la marca de agua y la leyenda cambian). Una solicitud
 * por la misma clave que ya está en curso espera esa promesa en vez de renderizar otra vez.
 */
export function crearCachePDF(o: OpcionesCachePDF = {}) {
  const maxEntradas = Math.max(1, Math.floor(o.maxEntradas ?? 256));
  const maxBytes = Math.max(1, Math.floor(o.maxBytes ?? 64 * 1024 * 1024));
  const render = o.render ?? renderizarPDF;
  const semaforo = new Semaforo(Math.max(1, Math.floor(o.maxConcurrentes ?? 2)), 0);
  const cache = new Map<string, Uint8Array>();
  const enVuelo = new Map<string, Promise<Uint8Array>>();
  let bytes = 0;
  let renders = 0;
  let hits = 0;
  let misses = 0;

  const leer = (k: string): Uint8Array | null => {
    const valor = cache.get(k);
    if (!valor) return null;
    // LRU: el más reciente va al final.
    cache.delete(k);
    cache.set(k, valor);
    hits++;
    return valor;
  };

  const guardar = (k: string, valor: Uint8Array) => {
    if (valor.byteLength > maxBytes) return;
    while (cache.size >= maxEntradas || bytes + valor.byteLength > maxBytes) {
      const primero = cache.entries().next();
      if (primero.done) break;
      const [viejaClave, viejoValor] = primero.value;
      cache.delete(viejaClave);
      bytes -= viejoValor.byteLength;
    }
    cache.set(k, valor);
    bytes += valor.byteLength;
  };

  const renderizar = (tenant: string, doc: DocumentoFiscal, opciones: OpcionesPDF = {}): Promise<Uint8Array> => {
    const k = JSON.stringify([tenant, doc.numero, opciones.formato ?? 'carta', doc.estado]);
    const enCache = leer(k);
    if (enCache) return Promise.resolve(enCache);
    const ya = enVuelo.get(k);
    if (ya) return ya;
    misses++;
    const p = semaforo.con(async () => {
      renders++;
      return render(doc, opciones);
    });
    const conCache = p
      .then((valor) => {
        guardar(k, valor);
        return valor;
      })
      .catch((e: unknown) => {
        if (e instanceof SemaforoSaturado) {
          throw new ErrorApi(503, 'PDF_SATURADO', 'Hay demasiadas representaciones impresas en curso. Espera y reintenta.', { reintentarEn: 1 });
        }
        throw e;
      })
      .finally(() => {
        if (enVuelo.get(k) === conCache) enVuelo.delete(k);
      });
    enVuelo.set(k, conCache);
    return conCache;
  };

  return {
    renderizar,
    estadisticas: (): EstadisticasCachePDF => ({ renders, hits, misses, entradas: cache.size, bytes, enVuelo: enVuelo.size }),
  };
}

export type CachePDF = ReturnType<typeof crearCachePDF>;
