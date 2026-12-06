/**
 * Defectos de la tienda Express corregidos en 3c05d87.
 *
 * B228: las rutas `/pedidos` no autorizaban cada pedido (IDOR): cualquiera emitía o descargaba la factura de
 * cualquier pedido.
 * B229: la tienda emitía aunque la llave fuera de un tenant real (sin comprobación previa en modo de prueba).
 * B230: el registro de avisos procesados crecía sin límite y `aviso.id` no se validaba.
 * B233: un error 5xx de la API llegaba al navegador con el mensaje de la API.
 *
 * Barrido con semilla fija (sin fast-check: los ejemplos no lo tienen como dependencia).
 */
import { ErrorFacturaHN } from '@factura-hn/cliente';
import { describe, expect, it } from 'vitest';
import { azar, entero, fhnFalso, firmar, numeroFactura, palabra, tienda, uno } from './ayuda-tienda';

const SEMILLA = 22_830;
const JSON_ = { 'content-type': 'application/json' };
const pedidoDe = (id: string, numeroFactura?: string) => ({ id, numeroFactura, articulos: [{ descripcion: 'Cemento', cantidad: 1, precioConISV: '245.00' }] });
const enviarAviso = (base: string, cuerpo: string) =>
  fetch(`${base}/webhooks/factura-hn`, { method: 'POST', headers: { ...JSON_, 'x-facturahn-firma': firmar(cuerpo) }, body: cuerpo }).then(async (r) => (await r.arrayBuffer(), r.status));

describe('tienda Express: autorización, tenant de prueba, avisos y errores (3c05d87)', () => {
  it('B228: si la sesión no está autorizada para el pedido, no se emite ni se descarga su factura', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 20; caso++) {
      const { fhn, llamadas } = fhnFalso();
      const id = String(entero(r, 1, 99_999));
      const numero = numeroFactura(r);
      const negar = uno(r, [() => false, async () => false, () => undefined as unknown as boolean, () => 'si' as unknown as boolean]);
      const t = await tienda({ fhn, modo: 'autorizado', autorizarPedido: negar, buscarPedido: async (x: string) => pedidoDe(x, numero) });
      try {
        const e = await fetch(`${t.base}/pedidos/${id}/factura`, { method: 'POST', headers: JSON_, body: '{}' });
        const d = await fetch(`${t.base}/pedidos/${id}/factura.pdf`);
        await Promise.all([e.arrayBuffer(), d.arrayBuffer()]);
        expect([caso, e.status, d.status, llamadas]).toEqual([caso, 404, 404, []]);
      } finally {
        await t.cerrar();
      }
    }
  }, 60_000);

  it('B229: en modo de prueba, con una llave que no es de un tenant de prueba no se emite', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 15; caso++) {
      const { fhn, llamadas } = fhnFalso({ tenantDePrueba: false });
      const t = await tienda({ fhn, modo: 'prueba', buscarPedido: async (x: string) => pedidoDe(x, numeroFactura(r)) });
      try {
        const id = String(entero(r, 1, 99_999));
        const e = await fetch(`${t.base}/pedidos/${id}/factura`, { method: 'POST', headers: JSON_, body: '{}' });
        await e.arrayBuffer();
        expect(e.status).toBeGreaterThanOrEqual(500);
        expect(llamadas.filter((l) => !l.startsWith('preflight'))).toEqual([]);
      } finally {
        await t.cerrar();
      }
    }
  }, 60_000);

  it('B230: un aviso con id no válido se rechaza sin procesarlo, y el registro de avisos tiene tope', async () => {
    const r = azar(SEMILLA);
    const procesados: unknown[] = [];
    const t = await tienda({ fhn: fhnFalso().fhn, modo: 'autorizado', autorizarPedido: () => true, buscarPedido: async () => null, alRecibirAviso: async (a: { id: unknown }) => void procesados.push(a.id) });
    try {
      for (let caso = 0; caso < 30; caso++) {
        const id = uno<unknown>(r, ['', ' ', `${palabra(r)} ${palabra(r)}`, 'x'.repeat(entero(r, 129, 400)), entero(r, 1, 999), null, { a: 1 }, `../${palabra(r)}`, `${palabra(r)}\n`]);
        const estado = await enviarAviso(t.base, JSON.stringify({ id, evento: 'documento.emitido', datos: {} }));
        expect([id, estado]).toEqual([id, 400]);
      }
      expect(procesados).toEqual([]);
      // Ids válidos y distintos: a partir del tope se responde 503 en vez de guardar uno más.
      const estados: number[] = [];
      for (let i = 0; i < 1_010; i++) estados.push(await enviarAviso(t.base, JSON.stringify({ id: `aviso-${i}`, evento: 'documento.emitido', datos: {} })));
      expect(estados.filter((e) => e === 503).length).toBeGreaterThan(0);
    } finally {
      await t.cerrar();
    }
  }, 120_000);

  it('B233: un 5xx de la API no lleva su mensaje al navegador', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 20; caso++) {
      const mensaje = `fallo interno ${palabra(r)} ${entero(r, 1000, 9999)}`;
      const estado = uno(r, [500, 502, 503, 504]);
      const { fhn } = fhnFalso({ falla: () => new ErrorFacturaHN(estado, 'ERROR_INTERNO', mensaje, [], []) });
      const t = await tienda({ fhn, modo: 'autorizado', autorizarPedido: () => true, buscarPedido: async (x: string) => pedidoDe(x) });
      try {
        const e = await fetch(`${t.base}/pedidos/${entero(r, 1, 999)}/factura`, { method: 'POST', headers: JSON_, body: '{}' });
        const cuerpo = await e.text();
        expect(e.status).toBeGreaterThanOrEqual(500);
        expect([caso, cuerpo.includes(mensaje)]).toEqual([caso, false]);
      } finally {
        await t.cerrar();
      }
    }
  }, 60_000);
});
