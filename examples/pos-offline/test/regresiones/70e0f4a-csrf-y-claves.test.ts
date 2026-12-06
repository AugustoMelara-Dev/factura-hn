/**
 * Defectos del POS corregidos en 70e0f4a.
 *
 * B31: el POS aceptaba solicitudes con otro Host u Origin y POST sin JSON: otra página del navegador (CSRF) o un
 * nombre que resuelve a 127.0.0.1 (DNS rebinding) podía anular facturas.
 * B32: una clave de venta reutilizada con otra venta devolvía la factura anterior, y dos sincronizaciones
 * simultáneas enviaban dos veces los mismos avisos.
 *
 * Barrido con semilla fija (sin fast-check: los ejemplos no lo tienen como dependencia).
 */
import { describe, expect, it } from 'vitest';
import { azar, entero, palabra, posListo, precio, servir, uno } from './ayuda-pos';

const SEMILLA = 3104;

describe('POS: CSRF, DNS rebinding y claves de venta (70e0f4a)', () => {
  it('B31: con otro Host, otro Origin o sin JSON, no se anula; con todo correcto, sí', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 30; caso++) {
      let pos!: Awaited<ReturnType<typeof posListo>>;
      const s = await servir((req, res) => pos.manejador(req, res));
      pos = await posListo(s.puerto);
      try {
        const { documento } = await pos.vender(`venta-${caso}-0001`, { lineas: [{ descripcion: palabra(r), cantidad: '1', precioUnitario: precio(r) }] });
        const ruta = `/api/documentos/${documento.numero}/anular`;
        const bien = { host: `127.0.0.1:${s.puerto}`, 'content-type': 'application/json' };
        const malo = uno(r, [
          { host: `${palabra(r)}.example:${s.puerto}` },
          { host: `localhost:${s.puerto + 1}` },
          { origin: `https://${palabra(r)}.example` },
          { origin: `http://127.0.0.1:${s.puerto + 1}` },
          { 'content-type': uno(r, ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) },
        ] as Array<Record<string, string>>);
        const estado = await s.pedir(ruta, { headers: { ...bien, ...malo }, body: JSON.stringify({ motivo: 'Prueba' }) });
        expect([caso, estado >= 400]).toEqual([caso, true]);
        expect((await pos.documento(documento.numero))!.estado).toBe('EMITIDO');
        expect(await s.pedir(ruta, { headers: bien, body: JSON.stringify({ motivo: 'Prueba' }) })).toBe(200);
        expect((await pos.documento(documento.numero))!.estado).toBe('ANULADO');
      } finally {
        await s.cerrar();
      }
    }
  }, 120_000);

  it('B32: la misma clave con otra venta es un error, y dos sincronizaciones simultáneas no repiten avisos', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 25; caso++) {
      const pos = await posListo();
      const clave = `venta-${entero(r, 1000, 999_999)}-${caso}`;
      const a = { lineas: [{ descripcion: palabra(r), cantidad: String(entero(r, 1, 9)), precioUnitario: precio(r) }] };
      const b = { lineas: [{ ...a.lineas[0]!, precioUnitario: (Number(a.lineas[0]!.precioUnitario) + 0.01).toFixed(2) }] };
      const primera = await pos.vender(clave, a);
      const otra = await pos.vender(clave, b).then((x) => x.documento.numero, (e: { errores?: Array<{ codigo: string }> }) => e.errores?.[0]?.codigo ?? 'error');
      expect([caso, otra]).toEqual([caso, 'CLAVE_VENTA_USADA']);
      expect(primera.documento.numero).toBe('000-001-01-00000001');

      const n = entero(r, 1, 4);
      for (let i = 0; i < n; i++) await pos.vender(`${clave}-extra-${i}`, a);
      const enviados: number[] = [];
      const enviar = async (aviso: { id: number }) => {
        await new Promise((res) => setTimeout(res, entero(r, 1, 5)));
        enviados.push(aviso.id);
      };
      await Promise.all([pos.sincronizar(enviar), pos.sincronizar(enviar), pos.sincronizar(enviar)]);
      expect(new Set(enviados).size).toBe(enviados.length);
    }
  }, 120_000);
});
