import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage, RequestId } from '@modelcontextprotocol/sdk/types.js';

// El receptor del SDK 1.32.2 ignora la cancelación si el ID es falsy. Al entregar
// una solicitud a cualquiera de los dos receptores, «0» representa el número 0
// y «:» distingue cada ID de texto, incluso la cadena vacía. No hay tabla de IDs.
function codificar(id: RequestId): RequestId {
  if (typeof id === 'string') return `:${id}`;
  return id === 0 ? '0' : id;
}

function restaurar(id: RequestId): RequestId {
  if (id === '0') return 0;
  return typeof id === 'string' && id.startsWith(':') ? id.slice(1) : id;
}

function traducir(mensaje: JSONRPCMessage): JSONRPCMessage {
  if ('method' in mensaje) {
    if ('id' in mensaje) return { ...mensaje, id: codificar(mensaje.id) };
    // Solo esta notificación refiere al ID de la solicitud del emisor. Un token de
    // progreso, aunque sea 0, es otro identificador y viaja sin ninguna conversión.
    if (mensaje.method === 'notifications/cancelled') {
      const id = mensaje.params?.requestId;
      if (typeof id === 'number' || typeof id === 'string') {
        return { ...mensaje, params: { ...mensaje.params, requestId: codificar(id) } };
      }
    }
    return mensaje;
  }
  return mensaje.id == null ? mensaje : { ...mensaje, id: restaurar(mensaje.id) };
}

/** Mantiene el ID original en la respuesta, en el flujo HTTP y en los eventos de replay. */
export function transporteCancelable(base: Transport): Transport {
  const adaptado: Transport = {
    get sessionId() { return base.sessionId; },
    setProtocolVersion: base.setProtocolVersion?.bind(base),
    close: () => base.close(),
    send(mensaje, opciones) {
      return base.send(traducir(mensaje), opciones?.relatedRequestId === undefined
        ? opciones
        : { ...opciones, relatedRequestId: restaurar(opciones.relatedRequestId) });
    },
    async start() {
      const { onmessage, onerror, onclose } = base;
      const restaurarCallbacks = () => {
        base.onmessage = onmessage;
        base.onerror = onerror;
        base.onclose = onclose;
      };
      base.onmessage = (mensaje, extra) => {
        onmessage?.(mensaje, extra);
        adaptado.onmessage?.(traducir(mensaje), extra);
      };
      base.onerror = (error) => {
        onerror?.(error);
        adaptado.onerror?.(error);
      };
      base.onclose = () => {
        restaurarCallbacks();
        onclose?.();
        adaptado.onclose?.();
      };
      try {
        await base.start();
      } catch (error) {
        restaurarCallbacks();
        throw error;
      }
    },
  };
  return adaptado;
}
