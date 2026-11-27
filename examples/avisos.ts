/** Deduplicación en memoria para una instancia de ejemplo. En producción, registra el id y el efecto en una transacción. */
export function crearRegistroAvisos(limite = 1_000, vigenciaMs = 4 * 24 * 60 * 60 * 1_000) {
  const pendientes = new Map<string, Promise<void>>();
  const procesados = new Map<string, number>();
  return async function procesarUnaVez(id: string, procesar: () => Promise<void> | void): Promise<boolean> {
    const ahora = Date.now();
    for (const [anterior, vence] of procesados) {
      if (vence > ahora) break;
      procesados.delete(anterior);
    }
    if (procesados.has(id)) return true;
    const pendiente = pendientes.get(id);
    if (pendiente) {
      await pendiente;
      return true;
    }
    if (procesados.size + pendientes.size >= limite) return false;

    // Reserva antes de invocar el callback. Los reintentos simultáneos comparten también su resultado.
    const proceso = Promise.resolve().then(procesar);
    pendientes.set(id, proceso);
    try {
      await proceso;
      procesados.set(id, Date.now() + vigenciaMs);
      return true;
    } finally {
      pendientes.delete(id);
    }
  };
}
