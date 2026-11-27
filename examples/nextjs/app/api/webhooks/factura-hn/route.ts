import { verificarFirmaWebhook, type AvisoWebhook } from '@factura-hn/cliente';
import { crearRegistroAvisos } from '../../../../../avisos';

const MAX_BYTES = 256 * 1024;
const eventos = new Set<AvisoWebhook['evento']>([
  'documento.emitido', 'documento.anulado', 'autorizacion.por_vencer', 'autorizacion.agotada', 'webhook.prueba',
]);
const procesarUnaVez = crearRegistroAvisos();

async function leerCuerpo(cuerpo: ReadableStream<Uint8Array>): Promise<string | null> {
  const lector = cuerpo.getReader();
  const bytes = new Uint8Array(MAX_BYTES);
  let longitud = 0;
  try {
    for (;;) {
      const parte = await lector.read();
      if (parte.done) break;
      if (longitud + parte.value.byteLength > MAX_BYTES) {
        void lector.cancel().catch(() => undefined);
        return null;
      }
      bytes.set(parte.value, longitud);
      longitud += parte.value.byteLength;
    }
  } finally {
    lector.releaseLock();
  }
  // La API firma bytes UTF-8. Rechaza UTF-8 inválido y conserva cualquier BOM al verificar.
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, longitud));
}

/**
 * Receptor de webhooks. La firma se verifica sobre el cuerpo crudo acotado, antes de parsear.
 */
export async function POST(req: Request): Promise<Response> {
  const firma = req.headers.get('x-facturahn-firma');
  const secreto = process.env.FHN_SECRETO_WEBHOOK ?? '';
  if (!firma || !secreto || !req.body) return new Response(null, { status: 400 });
  if (Number(req.headers.get('content-length')) > MAX_BYTES) return new Response(null, { status: 413 });

  let aviso: Partial<AvisoWebhook> | null;
  try {
    const cuerpo = await leerCuerpo(req.body);
    if (cuerpo === null) return new Response(null, { status: 413 });
    if (!(await verificarFirmaWebhook(cuerpo, firma, secreto))) return new Response(null, { status: 400 });
    aviso = JSON.parse(cuerpo) as Partial<AvisoWebhook> | null;
  } catch {
    return new Response(null, { status: 400 });
  }
  if (!aviso || typeof aviso !== 'object' || typeof aviso.id !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(aviso.id)
      || !aviso.evento || !eventos.has(aviso.evento) || typeof aviso.creado !== 'string' || !('datos' in aviso)) {
    return new Response(null, { status: 400 });
  }

  const aceptado = await procesarUnaVez(aviso.id, () => console.log('Aviso de factura-hn:', aviso.evento));
  return new Response(null, { status: aceptado ? 204 : 503 });
}
