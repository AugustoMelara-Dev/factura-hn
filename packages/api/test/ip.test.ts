/** La cabecera de IP del proxy solo se cree si el socket viene de una red de confianza. */
import { describe, expect, it } from 'vitest';
import { ipDeSolicitud } from '../src/errores';

const solicitud = (socket: string, cabeceras: Record<string, string> = {}) => ({
  env: { incoming: { socket: { remoteAddress: socket } } },
  req: { header: (nombre: string) => cabeceras[nombre] },
});

describe('dirección del cliente', () => {
  it('sin redes configuradas, la cabecera se ignora y manda el socket', () => {
    expect(ipDeSolicitud(solicitud('10.0.0.1', { 'fly-client-ip': '203.0.113.7' }), 0, 'fly-client-ip')).toBe('10.0.0.1');
  });

  it('con la red del proxy, la cabecera se cree; desde otra dirección, no', () => {
    expect(ipDeSolicitud(solicitud('10.0.0.1', { 'fly-client-ip': '203.0.113.7' }), 0, 'fly-client-ip', ['10.0.0.0/8'])).toBe('203.0.113.7');
    expect(ipDeSolicitud(solicitud('192.0.2.5', { 'fly-client-ip': '203.0.113.7' }), 0, 'fly-client-ip', ['10.0.0.0/8'])).toBe('192.0.2.5');
  });
});
