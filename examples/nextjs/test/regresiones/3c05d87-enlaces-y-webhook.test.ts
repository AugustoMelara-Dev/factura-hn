/**
 * Defectos del ejemplo de Next.js corregidos en 3c05d87.
 *
 * B231: el receptor de webhooks no deduplicaba (cada reentrega se procesaba), leía el cuerpo entero antes de
 * verificar la firma y respondía 500 a un JSON mal formado con firma válida.
 * B232: los enlaces firmados al PDF no caducaban: uno filtrado servía para siempre.
 *
 * Barrido con semilla fija (sin fast-check: los ejemplos no lo tienen como dependencia).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { POST as webhook } from '../../app/api/webhooks/factura-hn/route';
import { GET as descargarPDF } from '../../app/facturas/[numero]/route';
import { enlacePDF } from '../../lib/enlaces';
import { azar, entero, entornoDePrueba, firmar, numeroFactura, palabra, uno } from './ayuda-next';

const SEMILLA = 23_132;
const SIETE_DIAS = 7 * 24 * 60 * 60 * 1000;
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
const avisoValido = (id: string) => JSON.stringify({ id, evento: 'documento.emitido', creado: '2026-11-24T15:00:00Z', datos: { numero: '000-001-01-00000001' } });
const enviar = (cuerpo: string, firma: string) =>
  webhook(new Request('http://127.0.0.1:3002/api/webhooks/factura-hn', { method: 'POST', headers: { 'content-type': 'application/json', 'x-facturahn-firma': firma }, body: cuerpo }))
    .then((x) => x.status, () => 'excepción');

describe('Next.js: enlaces que caducan y webhook (3c05d87)', () => {
  it('B231: JSON mal formado con firma válida es 400, un cuerpo enorme es 413, y las reentregas se procesan una vez', async () => {
    const r = azar(SEMILLA);
    entornoDePrueba();
    const secreto = 'secreto-de-webhook-de-prueba';
    for (let caso = 0; caso < 20; caso++) {
      const roto = uno(r, ['{', `{"id":"${palabra(r)}"`, 'no es json', '[1,2', `{"id":${entero(r, 1, 9)},}`]);
      expect([roto, await enviar(roto, firmar(roto, secreto))]).toEqual([roto, 400]);
      const enorme = `{"id":"x","relleno":"${'a'.repeat(256 * 1024 + entero(r, 1, 4096))}"}`;
      expect(await enviar(enorme, firmar(enorme, secreto))).toBe(413);
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (let caso = 0; caso < 20; caso++) {
      log.mockClear();
      const cuerpo = avisoValido(`aviso-${caso}-${entero(r, 1, 1e6)}`);
      const veces = entero(r, 2, 5);
      const estados = await Promise.all(Array.from({ length: veces }, () => enviar(cuerpo, firmar(cuerpo, secreto))));
      expect(estados.every((e) => e === 204)).toBe(true);
      expect([caso, log.mock.calls.length]).toEqual([caso, 1]);
    }
  }, 60_000);

  it('B232: un enlace al PDF deja de servir al pasar su vigencia', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 30; caso++) {
      const { llamadas } = entornoDePrueba();
      const numero = numeroFactura(r);
      const emitido = Date.now();
      const enlace = enlacePDF(numero);
      vi.spyOn(Date, 'now').mockReturnValue(emitido + SIETE_DIAS + entero(r, 1, 365 * 24 * 60 * 60 * 1000));
      const resp = await descargarPDF(new Request(`http://127.0.0.1:3002${enlace}`), { params: Promise.resolve({ numero }) })
        .catch((e: unknown) => new Response(String(e), { status: 599 }));
      expect([caso, resp.status, llamadas]).toEqual([caso, 404, []]);
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});
