/**
 * Idempotencia de `POST /v1/documentos` con la app en proceso y Postgres:
 * - la misma clave y el mismo cuerpo devuelven el mismo documento, byte a byte, y nunca se emite dos veces;
 * - la misma clave con otro cuerpo es 422 `IDEMPOTENCIA_CONFLICTO`;
 * - solicitudes duplicadas a la vez (con `Promise.all`, mezclando el cuerpo original y otro) emiten exactamente un
 *   documento: todas las respuestas 201 son la misma, todas las del otro cuerpo son 422, y ninguna es 500.
 *
 * Cada caso genera la venta, otra venta, la llave (admin o de caja) y un plan de solicitudes (un lote simultáneo y
 * repeticiones después). El tenant se prepara una vez por corrida; cada caso usa claves nuevas. Requiere FHN_PG_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { corridas, fc, TIEMPO } from '../../../core/test/propiedades/config';
import { cerrarPool, poolPrueba, URL_PG, type Cliente } from '../ayuda';
import { appPropiedades, tenantPrueba, type TenantPrueba } from './entorno';

const conPostgres = URL_PG ? describe : describe.skip;
if (!URL_PG) console.warn('[@factura-hn/api] FHN_PG_URL no está definido: se omiten las propiedades de idempotencia.');

const centavos = (c: number) => `${Math.floor(c / 100)}.${String(c % 100).padStart(2, '0')}`;
const linea = fc.record({
  descripcion: fc.constantFrom('Martillo', 'Clavos 1 lb', 'Cemento'),
  // Hasta 3 líneas de 2 × L 1,400 con 18 %: no pasa de L 10,000, el tope de consumidor final (Art. 11).
  cantidad: fc.integer({ min: 1, max: 2 }),
  precioUnitario: fc.integer({ min: 1, max: 140_000 }).map(centavos),
  isv: fc.constantFrom('ISV15', 'ISV18', 'EXENTO'),
});
const documento = fc.record({ lineas: fc.array(linea, { minLength: 1, maxLength: 3 }), preciosIncluyenISV: fc.boolean() });

const caso = fc.record({
  /** Sufijo de la clave: cualquier carácter visible permitido por la cabecera. */
  sufijo: fc.string({ unit: fc.integer({ min: 0x21, max: 0x7e }).map((c) => String.fromCharCode(c)), maxLength: 40 }),
  a: documento,
  b: documento,
  llave: fc.constantFrom('admin', 'caja'),
  /** Lote simultáneo: cada solicitud lleva el cuerpo A (true) o el B (false). */
  lote: fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
  /** Repeticiones después del lote, una tras otra. */
  despues: fc.array(fc.boolean(), { maxLength: 3 }),
});

conPostgres('idempotencia de POST /v1/documentos', () => {
  let t: TenantPrueba;
  let contarDocumentos: () => Promise<number>;
  beforeAll(async () => {
    const pool = await poolPrueba();
    t = await tenantPrueba(appPropiedades(pool), ['001']);
    contarDocumentos = async () => (await pool.query('SELECT count(*)::int AS n FROM fhn_documentos WHERE tenant = $1', [t.tenant])).rows[0]!.n as number;
  });
  afterAll(cerrarPool);

  let n = 0;
  it('misma clave y cuerpo: el mismo documento byte a byte y una sola emisión; otro cuerpo: 422; a la vez: exactamente uno', async () => {
    await fc.assert(
      fc.asyncProperty(caso, async (c) => {
        const clave = `p${++n}-${c.sufijo}`;
        const cuerpoA = { establecimiento: '000', puntoEmision: '001', documento: c.a };
        const cuerpoB = { establecimiento: '000', puntoEmision: '001', documento: c.b };
        const distintos = JSON.stringify(c.a) !== JSON.stringify(c.b);
        const api: Cliente = c.llave === 'admin' ? t.admin : t.cajas['001']!;
        const pedir = async (esA: boolean) => {
          const r = await api('POST', '/v1/documentos', esA ? cuerpoA : cuerpoB, { 'idempotency-key': clave });
          return { esA: esA || !distintos, estado: r.status, repetida: r.headers.get('idempotency-replayed'), texto: await r.text() };
        };
        const antes = await contarDocumentos();
        const respuestas = await Promise.all(c.lote.map(pedir));
        for (const esA of c.despues) respuestas.push(await pedir(esA));
        const contexto = `clave ${JSON.stringify(clave)}: ${JSON.stringify(respuestas.map((r) => [r.esA, r.estado, r.repetida, r.texto.slice(0, 160)]))}`;

        // Ningún 500; solo 201 y, para el otro cuerpo, 422 IDEMPOTENCIA_CONFLICTO.
        const exitos = respuestas.filter((r) => r.estado === 201);
        expect(exitos.length, contexto).toBeGreaterThan(0);
        const ganador = exitos[0]!.esA;
        for (const r of respuestas) {
          if (r.esA === ganador) {
            expect(r.estado, contexto).toBe(201);
            // Byte a byte: la respuesta repetida es la misma que la original.
            expect(r.texto, contexto).toBe(exitos[0]!.texto);
          } else {
            expect(r.estado, contexto).toBe(422);
            expect((JSON.parse(r.texto) as { error: { codigo: string } }).error.codigo, contexto).toBe('IDEMPOTENCIA_CONFLICTO');
          }
        }
        // Una sola emisión: un documento nuevo en el tenant y una sola respuesta no repetida.
        expect(exitos.filter((r) => r.repetida !== 'true').length, contexto).toBe(1);
        expect(await contarDocumentos(), contexto).toBe(antes + 1);
      }),
      { numRuns: corridas(0.05) },
    );
  }, TIEMPO * 100);
});
