/**
 * Aislamiento total entre tenants en la API (modo alojado, RLS), con la app en proceso y Postgres.
 *
 * Tres tenants con el mismo emisor, los mismos CAI ficticios, los mismos puntos de emisión (y por tanto los mismos
 * números de documento) y claves de idempotencia que chocan a propósito; cada uno con llave admin, llaves de caja
 * de 001 y 002 y un webhook a la misma URL. Cada caso genera operaciones al azar (emitir, leer en JSON y en PDF,
 * anular, listar, bitácora, libro de ventas, llaves) con llaves y números elegidos de cualquiera de los tenants, y
 * las compara con un modelo por tenant:
 * - una lectura, un PDF (también de la caché de PDF), un listado, la bitácora, el libro de ventas o la lista de
 *   llaves nunca traen datos de otro tenant: cada documento servido es byte a byte el del modelo de ese tenant;
 * - ninguna escritura afecta a otro tenant: cada emisión toma el siguiente número de su propia serie, una anulación
 *   solo encuentra los documentos propios, y los documentos de los demás siguen iguales;
 * - cada entrega de webhook va firmada con el secreto de un solo tenant y solo trae documentos de ese tenant.
 *
 * El tenant se prepara una vez por corrida. Requiere FHN_PG_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { corridas, fc, TIEMPO } from '../../../core/test/propiedades/config';
import { despacharWebhooks, verificarFirmaWebhook } from '../../src/webhooks';
import { cerrarPool, cofrePrueba, poolPrueba, ROL, URL_PG, type Cliente } from '../ayuda';
import { appPropiedades, tenantPrueba, type TenantPrueba } from './entorno';

const conPostgres = URL_PG ? describe : describe.skip;
if (!URL_PG) console.warn('[@factura-hn/api] FHN_PG_URL no está definido: se omiten las propiedades de aislamiento.');

const TENANTS = 3;
const URL_WEBHOOK = 'https://hooks.ejemplo.example/factura-hn';
const DIA = 86_400_000;
const fecha = (dias: number) => new Date(Date.now() + dias * DIA).toISOString().slice(0, 10);
const credencial = fc.constantFrom('admin', '001', '002');
/** Documento elegido de cualquier tenant (los números chocan) o un número que quizá nadie emitió. */
const eleccion = fc.record({ de: fc.integer({ min: 0, max: TENANTS - 1 }), indice: fc.nat(), punto: fc.constantFrom('001', '002'), correlativo: fc.integer({ min: 1, max: 40 }) });
const operacion = fc.oneof(
  { weight: 4, arbitrary: fc.record({ op: fc.constant('emitir' as const), t: fc.nat({ max: TENANTS - 1 }), cred: credencial, punto: fc.constantFrom('001', '002'), centavos: fc.integer({ min: 1, max: 869_000 }) }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant('leer' as const), t: fc.nat({ max: TENANTS - 1 }), cred: credencial, doc: eleccion, pdf: fc.boolean(), formato: fc.constantFrom('carta', 'ticket') }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('anular' as const), t: fc.nat({ max: TENANTS - 1 }), doc: eleccion }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('listar' as const), t: fc.nat({ max: TENANTS - 1 }), cred: credencial }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('bitacora' as const), t: fc.nat({ max: TENANTS - 1 }) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('libro' as const), t: fc.nat({ max: TENANTS - 1 }), cred: credencial }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('llaves' as const), t: fc.nat({ max: TENANTS - 1 }) }) },
);

interface Modelo {
  /** Número → JSON del documento (versión vigente). */
  docs: Map<string, string>;
  /** Número → JSON del documento al emitirse. */
  emitidos: Map<string, string>;
  /** Último correlativo por punto. */
  ultimo: Map<string, number>;
  prefijos: Set<string>;
  secreto: string;
}

/** JSON con las claves ordenadas: la cola de webhooks guarda el cuerpo en jsonb, que no conserva el orden. */
const canonico = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))) : x,
  );

conPostgres('aislamiento entre tenants en la API', () => {
  const tenants: TenantPrueba[] = [];
  const modelos: Modelo[] = [];
  beforeAll(async () => {
    const pool = await poolPrueba();
    const app = appPropiedades(pool);
    for (let i = 0; i < TENANTS; i++) {
      const t = await tenantPrueba(app, ['001', '002'], 'AAAA');
      const w = await t.admin('POST', '/v1/webhooks', { url: URL_WEBHOOK, eventos: ['documento.emitido', 'documento.anulado'] });
      if (w.status !== 201) throw new Error(`webhook: ${w.status} ${await w.text()}`);
      const { secreto } = (await w.json()) as { secreto: string };
      tenants.push(t);
      const prefijo = (llave: string) => llave.split('_')[2]!;
      modelos.push({
        docs: new Map(),
        emitidos: new Map(),
        ultimo: new Map(),
        prefijos: new Set([t.llaveAdmin, ...Object.values(t.llavesCaja)].map(prefijo)),
        secreto,
      });
    }
  });
  afterAll(cerrarPool);

  let caso = 0;
  it('ninguna lectura, listado, PDF, reporte o webhook trae datos de otro tenant, y ninguna escritura lo afecta', async () => {
    const pool = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(fc.array(operacion, { minLength: 1, maxLength: 8 }), async (ops) => {
        caso++;
        const emisionesDelCaso = new Map<number, number>();
        const emitidosEnCaso: Array<{ t: number; numero: string; estado: string }> = [];
        const api = (t: number, cred: string): Cliente => (cred === 'admin' ? tenants[t]!.admin : tenants[t]!.cajas[cred]!);
        const numeroDe = (e: { de: number; indice: number; punto: string; correlativo: number }) => {
          const lista = [...modelos[e.de]!.docs.keys()];
          return lista.length && e.indice % 3 ? lista[e.indice % lista.length]! : `000-${e.punto}-01-${String(e.correlativo).padStart(8, '0')}`;
        };
        const visible = (t: number, cred: string, numero: string) => modelos[t]!.docs.has(numero) && (cred === 'admin' || numero.startsWith(`000-${cred}-`));

        for (const [i, o] of ops.entries()) {
          const donde = `caso ${caso}, operación ${i} ${JSON.stringify(o)}`;
          const m = modelos[o.t]!;
          switch (o.op) {
            case 'emitir': {
              const punto = o.cred === 'admin' ? o.punto : o.cred;
              const k = emisionesDelCaso.get(o.t) ?? 0;
              emisionesDelCaso.set(o.t, k + 1);
              // La misma clave en cada tenant: el k-ésimo de cada uno choca con el k-ésimo de los demás.
              const clave = `aislamiento-${caso}-${k}`;
              // Hasta L 8,690 más el 15 %: no pasa de L 10,000, el tope de consumidor final (Art. 11).
              const precio = `${Math.floor(o.centavos / 100)}.${String(o.centavos % 100).padStart(2, '0')}`;
              const r = await api(o.t, o.cred)('POST', '/v1/documentos', {
                establecimiento: '000', puntoEmision: punto,
                documento: { lineas: [{ descripcion: `Artículo del tenant ${o.t}`, cantidad: 1, precioUnitario: precio }] },
              }, { 'idempotency-key': clave });
              const texto = await r.text();
              expect([r.status, r.headers.get('idempotency-replayed')], `${donde}: ${texto}`).toEqual([201, null]);
              const doc = (JSON.parse(texto) as { documento: { numero: string; correlativo: number } }).documento;
              const siguiente = (m.ultimo.get(punto) ?? 0) + 1;
              expect(doc.numero, donde).toBe(`000-${punto}-01-${String(siguiente).padStart(8, '0')}`);
              m.ultimo.set(punto, siguiente);
              m.docs.set(doc.numero, JSON.stringify(doc));
              m.emitidos.set(doc.numero, JSON.stringify(doc));
              emitidosEnCaso.push({ t: o.t, numero: doc.numero, estado: 'EMITIDO' });
              break;
            }
            case 'leer': {
              const numero = numeroDe(o.doc);
              const ruta = o.pdf ? `/v1/documentos/${numero}.pdf?formato=${o.formato}` : `/v1/documentos/${numero}`;
              const r = await api(o.t, o.cred)('GET', ruta);
              const cuerpo = o.pdf && r.status === 200 ? new TextDecoder().decode(await r.arrayBuffer()) : await r.text();
              if (!visible(o.t, o.cred, numero)) {
                expect(r.status, `${donde}: ${cuerpo.slice(0, 200)}`).toBe(404);
                break;
              }
              expect(r.status, `${donde}: ${cuerpo.slice(0, 200)}`).toBe(200);
              if (o.pdf) {
                expect(cuerpo, donde).toBe(`%PDF-prueba ${o.formato} ${m.docs.get(numero)}`);
              } else {
                expect(JSON.stringify((JSON.parse(cuerpo) as { documento: unknown }).documento), donde).toBe(m.docs.get(numero));
              }
              break;
            }
            case 'anular': {
              const numero = numeroDe(o.doc);
              const r = await tenants[o.t]!.admin('POST', `/v1/documentos/${numero}/anular`, { motivo: 'Error de captura' });
              const texto = await r.text();
              const previo = m.docs.get(numero);
              if (!previo) {
                expect([404, 422], `${donde}: ${texto}`).toContain(r.status);
                expect(texto, donde).toMatch(/NO_ENCONTRADO|DOCUMENTO_NO_ENCONTRADO/);
              } else if ((JSON.parse(previo) as { estado: string }).estado === 'ANULADO') {
                expect([r.status, texto.includes('YA_ANULADO')], `${donde}: ${texto}`).toEqual([422, true]);
              } else {
                expect(r.status, `${donde}: ${texto}`).toBe(200);
                const anulado = (JSON.parse(texto) as { documento: Record<string, unknown> }).documento;
                // Solo cambian estado y anulación; el resto es el documento del modelo de este tenant.
                const sin = (d: Record<string, unknown>) => JSON.stringify({ ...d, estado: undefined, anulacion: undefined });
                expect(sin(anulado), donde).toBe(sin(JSON.parse(previo) as Record<string, unknown>));
                m.docs.set(numero, JSON.stringify(anulado));
                emitidosEnCaso.push({ t: o.t, numero, estado: 'ANULADO' });
              }
              break;
            }
            case 'listar': {
              const r = await api(o.t, o.cred)('GET', `/v1/documentos?desde=${fecha(-2)}&hasta=${fecha(2)}&limite=100`);
              expect(r.status, donde).toBe(200);
              const { documentos } = (await r.json()) as { documentos: Array<{ numero: string }> };
              for (const d of documentos) {
                expect(visible(o.t, o.cred, d.numero), `${donde}: ${d.numero}`).toBe(true);
                expect(JSON.stringify(d), donde).toBe(m.docs.get(d.numero));
              }
              const esperados = [...m.docs.keys()].filter((n) => visible(o.t, o.cred, n)).length;
              expect(documentos.length, donde).toBe(Math.min(esperados, 100));
              break;
            }
            case 'bitacora': {
              const r = await tenants[o.t]!.admin('GET', '/v1/bitacora?limite=100');
              expect(r.status, donde).toBe(200);
              const { eventos } = (await r.json()) as { eventos: Array<{ tipo?: string; numero?: string; detalle?: { total?: number } }> };
              for (const e of eventos) {
                if (!e.numero) continue;
                const d = m.docs.get(e.numero);
                expect(d, `${donde}: evento de ${e.numero}`).toBeDefined();
                if (e.detalle?.total !== undefined) expect(e.detalle.total, donde).toBe((JSON.parse(d!) as { totales: { total: number } }).totales.total);
              }
              break;
            }
            case 'libro': {
              const r = await api(o.t, o.cred)('GET', `/v1/libro-ventas?desde=${fecha(-2)}&hasta=${fecha(2)}`);
              const texto = await r.text();
              expect(r.status, `${donde}: ${texto.slice(0, 200)}`).toBe(200);
              const esperados = [...m.docs.keys()].filter((n) => visible(o.t, o.cred, n)).length;
              expect(r.headers.get('documentos-prueba-excluidos'), donde).toBe(String(esperados));
              break;
            }
            case 'llaves': {
              const r = await tenants[o.t]!.admin('GET', '/v1/llaves?limite=100');
              expect(r.status, donde).toBe(200);
              const { llaves } = (await r.json()) as { llaves: Array<{ prefijo: string }> };
              expect(new Set(llaves.map((l) => l.prefijo)), donde).toEqual(m.prefijos);
              break;
            }
          }
        }

        // Webhooks: cada entrega se verifica con el secreto de un solo tenant y trae solo sus documentos.
        const recibidas: Array<{ cuerpo: string; firma: string }> = [];
        await despacharWebhooks({
          pool, rol: ROL, cofre: cofrePrueba, permitirRedInterna: true, soloTenants: tenants.map((t) => t.tenant),
          fetch: (async (_url: string, init: RequestInit) => {
            recibidas.push({ cuerpo: String(init.body), firma: new Headers(init.headers).get('x-facturahn-firma') ?? '' });
            return new Response(null, { status: 200 });
          }) as unknown as typeof fetch,
        });
        const porTenant = modelos.map(() => [] as Array<{ numero: string; estado: string }>);
        for (const e of recibidas) {
          const de = modelos.map((m, t) => (verificarFirmaWebhook(e.cuerpo, e.firma, m.secreto) ? t : -1)).filter((t) => t >= 0);
          expect(de.length, `entrega ${e.cuerpo.slice(0, 200)}`).toBe(1);
          const t = de[0]!;
          const { evento, datos } = JSON.parse(e.cuerpo) as { evento: string; datos: { numero: string } };
          const esperado = evento === 'documento.emitido' ? modelos[t]!.emitidos.get(datos.numero) : modelos[t]!.docs.get(datos.numero);
          expect(esperado, `tenant ${t}: entrega de ${datos.numero}`).toBeDefined();
          expect(canonico(datos), `tenant ${t}: entrega de ${datos.numero}`).toBe(canonico(JSON.parse(esperado!)));
          porTenant[t]!.push({ numero: datos.numero, estado: evento === 'documento.emitido' ? 'EMITIDO' : 'ANULADO' });
        }
        for (let t = 0; t < TENANTS; t++) {
          const esperadas = emitidosEnCaso.filter((x) => x.t === t).map((x) => `${x.numero} ${x.estado}`).sort();
          expect(porTenant[t]!.map((x) => `${x.numero} ${x.estado}`).sort(), `entregas del tenant ${t}, caso ${caso}`).toEqual(esperadas);
        }
      }),
      // Los tenants y el modelo siguen de un caso al otro: reducir el contraejemplo lo correría sobre otro estado.
      // Se informa el primer caso que falla, tal cual.
      { numRuns: corridas(0.05), endOnFailure: true },
    );
  }, TIEMPO * 100);
});

