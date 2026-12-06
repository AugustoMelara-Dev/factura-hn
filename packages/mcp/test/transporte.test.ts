import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { isJSONRPCRequest, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { expect, it, vi } from 'vitest';
import { transporteCancelable } from '../src/transporte';

it('conserva el flujo de cada solicitud, los metadatos, el progreso y las notificaciones sin ID', async () => {
  const send = vi.fn<Transport['send']>(async () => {});
  const original = vi.fn();
  const base: Transport = {
    start: async () => {}, send, close: async () => base.onclose?.(), onmessage: original,
    sessionId: 'sesion', setProtocolVersion: vi.fn(),
  };
  const transporte = transporteCancelable(base);
  const recibidos: JSONRPCMessage[] = [];
  const extra = { requestInfo: { headers: { 'x-fixture': 'prueba' } } };
  transporte.onmessage = (mensaje, info) => { recibidos.push(mensaje); expect(info).toBe(extra); };
  await transporte.start();
  try {
    expect(transporte.sessionId).toBe('sesion');
    transporte.setProtocolVersion?.('2025-06-18');
    expect(base.setProtocolVersion).toHaveBeenCalledWith('2025-06-18');
    const ids = [0, '0', '', ':0', 9];
    for (const id of ids) base.onmessage?.({ jsonrpc: '2.0', id, method: 'tools/list' }, extra);
    const internos = recibidos.filter(isJSONRPCRequest).map((m) => m.id);
    expect(new Set(internos).size).toBe(ids.length);
    for (const [i, id] of internos.entries()) {
      const opciones = { relatedRequestId: id, resumptionToken: 'cursor', onresumptiontoken: vi.fn() };
      const progreso = { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 0, progress: 1 } } as const;
      await transporte.send(progreso, opciones);
      expect(send).toHaveBeenLastCalledWith(progreso, { ...opciones, relatedRequestId: ids[i] });
      await transporte.send({ jsonrpc: '2.0', id, result: {} });
      expect(send).toHaveBeenLastCalledWith({ jsonrpc: '2.0', id: ids[i], result: {} }, undefined);
    }
    for (const method of ['notifications/cancelled', 'notifications/otra']) {
      const mensaje = { jsonrpc: '2.0', method, params: { razon: 'dato' } } as const;
      base.onmessage?.(mensaje, extra);
      expect(recibidos.at(-1)).toBe(mensaje);
      expect(original).toHaveBeenLastCalledWith(mensaje, extra);
    }
  } finally {
    await transporte.close();
  }
  expect(base.onmessage).toBe(original);
});
