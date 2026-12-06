/**
 * Aislamiento entre tenants en el MCP remoto, con la API en proceso sobre Postgres con RLS.
 *
 * Tres tenants comparten a propósito el CAI ficticio (misma marca), el punto y la serie, así que sus documentos tienen
 * los mismos números. Cada uno se conecta con su token del MCP (una llave `solo_mcp`, como la que crea la API). Cada
 * caso genera de 1 a 8 operaciones por las herramientas (emitir, nota de crédito, consultar, anular, estado del CAI,
 * libro de ventas; el token es de una llave de caja, así que `anular_documento` se niega y la anulación va por la API con
 * la llave admin del mismo tenant) y por intentos de usar la sesión de otro tenant con el token o la llave propia (Bearer).
 * Se comprueba:
 * - ninguna respuesta contiene datos de otro tenant (cada tenant marca sus líneas y su cliente con su nombre);
 * - consultar un número que solo existe en otro tenant es NO_ENCONTRADO; si existe en ambos, se ve el propio;
 * - anular y emitir notas solo afectan al tenant que llama (estado y correlativos de los demás, sin cambios);
 * - una sesión de A con el token o la llave de B es 404, como una sesión inexistente.
 * Requiere FHN_PG_URL.
 */
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { generarTokenMcp } from '@factura-hn/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { corridas, fc, TIEMPO } from '../../../core/test/propiedades/config';
import { cerrarPool, poolPrueba, URL_PG } from '../../../api/test/ayuda';
import { appPropiedades, tenantPrueba, type TenantPrueba } from '../../../api/test/propiedades/entorno';
import { servirMcpHttp } from '../../src/http';

const conPostgres = URL_PG ? describe : describe.skip;
if (!URL_PG) console.warn('[@factura-hn/mcp] FHN_PG_URL no está definido: se omiten las propiedades de aislamiento del MCP.');

const NOMBRES = ['ALFA', 'BRAVO', 'CHARLIE'] as const;
const RTN = ['99990000000011', '99990000000012', '99990000000013'] as const;
const ACEPTA = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const SIN_LIMITE = 1_000_000_000;

interface Resultado {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}
interface DocModelo {
  estado: 'EMITIDO' | 'ANULADO';
  /** Notas vigentes (no anuladas) que lo modifican. */
  notas: number;
  total: number;
  /** De una nota: el número del documento que modifica. */
  original?: string;
}
interface Conexion {
  cliente: Client;
  sesion: string;
  token: string;
  llave: string;
  /** La API con la llave admin del tenant: el token del MCP es de caja y no anula. */
  admin: TenantPrueba['admin'];
}

/** Número de documento de la serie 000-001 del tipo indicado. */
const numeroDe = (tipo: '01' | '06', n: number) => `000-001-${tipo}-${String(n).padStart(8, '0')}`;

const operacion = fc.oneof(
  { weight: 4, arbitrary: fc.record({ op: fc.constant('emitir' as const), precio: fc.integer({ min: 5_000, max: 90_000 }), cantidad: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('nota' as const), indice: fc.nat() }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant('consultar' as const), tipo: fc.constantFrom('01' as const, '06' as const), indice: fc.nat(), formato: fc.constantFrom('resumen', 'texto', 'json') }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('anular' as const), indice: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('estado' as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('libro' as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('robo' as const), victima: fc.nat({ max: 2 }), conLlave: fc.boolean() }) },
);
const caso = fc.array(fc.record({ tenant: fc.nat({ max: 2 }), accion: operacion }), { minLength: 1, maxLength: 8 });

conPostgres('aislamiento entre tenants en el MCP remoto', () => {
  let mcp: Awaited<ReturnType<typeof servirMcpHttp>>;
  const conexiones: Conexion[] = [];
  /** Documentos de cada tenant por número. */
  const modelo: Array<Map<string, DocModelo>> = NOMBRES.map(() => new Map());
  const emitidos = (t: number, tipo: '01' | '06') => [...modelo[t]!.keys()].filter((n) => n.slice(8, 10) === tipo).length;

  beforeAll(async () => {
    const pool = await poolPrueba();
    // Los errores internos de la API y del MCP quedan en la salida: un 502 del MCP se explica con ellos.
    const app = appPropiedades(pool, { registrar: (m, e) => console.error('[API]', m, e) });
    const fetchApp = (async (e: RequestInfo | URL, init?: RequestInit) => {
      const solicitud = e instanceof Request ? e : new Request(e, init);
      const inicio = Date.now();
      try {
        const r = await app.fetch(solicitud);
        if (r.status >= 500 || Date.now() - inicio > 5_000) console.error('[API]', solicitud.method, new URL(solicitud.url).pathname, r.status, `${Date.now() - inicio} ms`);
        return r;
      } catch (error) {
        console.error('[API]', solicitud.method, new URL(solicitud.url).pathname, `${Date.now() - inicio} ms`, error);
        throw error;
      }
    }) as typeof fetch;
    mcp = await servirMcpHttp({
      urlApi: 'http://api.local', fetch: fetchApp, puerto: 0, host: '127.0.0.1', registrar: (m, e) => console.error('[MCP]', m, e),
      // La máquina de las campañas corre otros trabajos: la comprobación de la sesión en la API espera hasta 60 s.
      validacionTimeoutMs: 60_000,
      rechazosPorMinutoIp: SIN_LIMITE, solicitudesPorMinutoIp: SIN_LIMITE, solicitudesPorMinutoLlave: SIN_LIMITE,
    });
    // La misma marca: los tres tenants tienen los mismos CAI, puntos y números.
    const marca = randomBytes(2).toString('hex').toUpperCase();
    for (let i = 0; i < NOMBRES.length; i++) {
      const t = await tenantPrueba(app, ['001'], marca);
      const { token, llave, prefijo, hash } = generarTokenMcp('prueba');
      await pool.query(
        "INSERT INTO api_llaves (prefijo, tenant, hash, rol, nombre, establecimiento, punto_emision, solo_mcp) VALUES ($1, $2, $3, 'caja', 'MCP de prueba', '000', '001', true)",
        [prefijo, t.tenant, hash],
      );
      const transporte = new StreamableHTTPClientTransport(new URL(`${mcp.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
      const cliente = new Client({ name: 'asistente', version: '1.0.0' });
      await cliente.connect(transporte);
      conexiones.push({ cliente, sesion: transporte.sessionId!, token, llave, admin: t.admin });
    }
  }, TIEMPO * 10);
  afterAll(async () => {
    for (const c of conexiones) await c.cliente.close();
    await mcp?.cerrar();
    await cerrarPool();
  });

  const llamar = async (t: number, name: string, args: Record<string, unknown>) =>
    (await conexiones[t]!.cliente.callTool({ name, arguments: args })) as unknown as Resultado;

  /** Ninguna respuesta lleva el nombre, el RTN ni el token de otro tenant. */
  function sinDatosAjenos(t: number, r: Resultado, contexto: string) {
    const texto = JSON.stringify(r);
    for (let j = 0; j < NOMBRES.length; j++) {
      if (j === t) continue;
      expect(texto, `${contexto}: aparece ${NOMBRES[j]} en ${texto.slice(0, 400)}`).not.toContain(NOMBRES[j]);
      expect(texto, contexto).not.toContain(RTN[j]);
      expect(texto, contexto).not.toContain(conexiones[j]!.token);
    }
  }
  const documentoDe = (r: Resultado) => r.structuredContent?.documento as { numero: string; estado: string; totales: { total: number }; lineas: { descripcion: string }[] } | undefined;

  /** Números de todos los tenants (con el siguiente libre), para elegir números que chocan entre tenants. */
  function candidatos(tipo: '01' | '06'): string[] {
    const max = Math.max(...NOMBRES.map((_, t) => emitidos(t, tipo)));
    return Array.from({ length: max + 1 }, (_, i) => numeroDe(tipo, i + 1));
  }

  /** El documento del tenant coincide con el modelo: es suyo, con su estado y su total. */
  function comoEnModelo(t: number, numero: string, r: Resultado, contexto: string) {
    const esperado = modelo[t]!.get(numero);
    if (!esperado) {
      expect(r.isError, `${contexto}: ${numero} no es de ${NOMBRES[t]}`).toBe(true);
      expect(r.content[0]!.text, contexto).toMatch(/NO_ENCONTRADO|No existe/);
      return;
    }
    expect(r.isError, `${contexto}: ${r.content[0]?.text}`).toBeFalsy();
    const doc = documentoDe(r)!;
    expect(doc.numero, contexto).toBe(numero);
    expect(doc.estado, contexto).toBe(esperado.estado);
    expect(doc.totales.total, contexto).toBe(esperado.total);
    expect(doc.lineas.every((l) => l.descripcion.includes(NOMBRES[t]!)), contexto).toBe(true);
  }

  let n = 0;
  it('ningún tenant lee, cambia ni usa la sesión de otro, con números y CAI que chocan', async () => {
    await fc.assert(
      fc.asyncProperty(caso, async (ops) => {
        n++;
        const tocados = new Set<string>();
        for (const [k, { tenant: t, accion: a }] of ops.entries()) {
          const contexto = `caso ${n}, paso ${k} (${NOMBRES[t]}): ${JSON.stringify(a)}`;
          let r: Resultado | null = null;
          switch (a.op) {
            case 'emitir': {
              r = await llamar(t, 'emitir_factura', {
                lineas: [{ descripcion: `Artículo ${NOMBRES[t]}`, cantidad: String(a.cantidad), precioUnitario: (a.precio / 100).toFixed(2), isv: 'ISV15' }],
                cliente: { nombre: `Cliente ${NOMBRES[t]}`, rtn: RTN[t] },
                idempotencyKey: `mcp-aislamiento-${n}-${k}`,
              });
              expect(r.isError, `${contexto}: ${r.content[0]?.text}`).toBeFalsy();
              const doc = documentoDe(r)!;
              // El siguiente número de su propia serie, aunque otro tenant tenga el mismo CAI y vaya más adelante.
              expect(doc.numero, contexto).toBe(numeroDe('01', emitidos(t, '01') + 1));
              modelo[t]!.set(doc.numero, { estado: 'EMITIDO', notas: 0, total: doc.totales.total });
              tocados.add(doc.numero);
              break;
            }
            case 'nota': {
              const lista = candidatos('01');
              const numeroOriginal = lista[a.indice % lista.length]!;
              const original = modelo[t]!.get(numeroOriginal);
              r = await llamar(t, 'emitir_nota_credito', {
                numeroOriginal,
                motivo: `Devolución ${NOMBRES[t]}`,
                lineas: [{ descripcion: `Devolución ${NOMBRES[t]}`, cantidad: '1', precioUnitario: '1.00', isv: 'ISV15' }],
                idempotencyKey: `mcp-aislamiento-${n}-${k}`,
              });
              if (!original) {
                expect(r.isError, contexto).toBe(true);
                expect(r.content[0]!.text, contexto).toMatch(/NO_ENCONTRADO|No existe/);
              } else if (original.estado === 'ANULADO') {
                expect(r.isError, contexto).toBe(true);
              } else {
                expect(r.isError, `${contexto}: ${r.content[0]?.text}`).toBeFalsy();
                const doc = documentoDe(r)!;
                expect(doc.numero, contexto).toBe(numeroDe('06', emitidos(t, '06') + 1));
                modelo[t]!.set(doc.numero, { estado: 'EMITIDO', notas: 0, total: doc.totales.total, original: numeroOriginal });
                original.notas++;
                tocados.add(doc.numero);
              }
              tocados.add(numeroOriginal);
              break;
            }
            case 'consultar': {
              const lista = candidatos(a.tipo);
              const numero = lista[a.indice % lista.length]!;
              r = await llamar(t, 'consultar_documento', { numero, formato: a.formato });
              comoEnModelo(t, numero, r, contexto);
              break;
            }
            case 'anular': {
              const lista = [...candidatos('01'), ...candidatos('06')];
              const numero = lista[a.indice % lista.length]!;
              const propio = modelo[t]!.get(numero);
              // El token del MCP es de una llave de caja: no anula, ni lo propio ni lo ajeno.
              r = await llamar(t, 'anular_documento', { numero, motivo: `Anulación ${NOMBRES[t]}` });
              expect(r.isError, contexto).toBe(true);
              const respuesta = await conexiones[t]!.admin('POST', `/v1/documentos/${numero}/anular`, { motivo: `Anulación ${NOMBRES[t]}` });
              const cuerpo = await respuesta.text();
              expect(cuerpo, contexto).not.toMatch(new RegExp(NOMBRES.filter((_, j) => j !== t).join('|')));
              if (propio && propio.estado === 'EMITIDO' && propio.notas === 0) {
                expect(respuesta.status, `${contexto}: ${cuerpo.slice(0, 200)}`).toBe(200);
                expect(JSON.parse(cuerpo).documento.estado, contexto).toBe('ANULADO');
                propio.estado = 'ANULADO';
                // Una nota anulada deja de contar: su original ya se puede anular (Art. 41).
                if (propio.original) modelo[t]!.get(propio.original)!.notas--;
              } else {
                expect(respuesta.status, contexto).toBeGreaterThanOrEqual(400);
                if (!propio) expect([404, 422], contexto).toContain(respuesta.status);
              }
              tocados.add(numero);
              break;
            }
            case 'estado': {
              r = await llamar(t, 'estado_cai', {});
              expect(r.isError, contexto).toBeFalsy();
              const auts = r.structuredContent!.autorizaciones as { serie: string; correlativosRestantes: number }[];
              expect(auts.map((x) => x.serie).sort(), contexto).toEqual(['000-001-01', '000-001-06', '000-001-07']);
              // Los correlativos restantes son los de su serie: las emisiones de otros tenants no los consumen.
              for (const x of auts) {
                const tipo = x.serie.slice(8) as '01' | '06' | '07';
                expect(x.correlativosRestantes, `${contexto}: ${x.serie}`).toBe(1_000_000 - (tipo === '07' ? 0 : emitidos(t, tipo)));
              }
              break;
            }
            case 'libro': {
              const hoy = new Date().toISOString().slice(0, 10);
              r = await llamar(t, 'libro_ventas', { desde: hoy, hasta: hoy });
              expect(r.isError, `${contexto}: ${r.content[0]?.text}`).toBeFalsy();
              break;
            }
            case 'robo': {
              // La sesión de la víctima con el token o la llave de quien llama (Bearer): 404.
              const v = a.victima === t ? (t + 1) % NOMBRES.length : a.victima;
              const lista = candidatos('01');
              const cuerpo = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'consultar_documento', arguments: { numero: lista[0] } } });
              const cabeceras = { ...ACEPTA, 'mcp-session-id': conexiones[v]!.sesion, 'mcp-protocol-version': '2025-06-18' };
              const credencial = a.conLlave ? conexiones[t]!.llave : conexiones[t]!.token;
              const respuesta = await fetch(`${mcp.url}/mcp`, { method: 'POST', headers: { ...cabeceras, authorization: `Bearer ${credencial}` }, body: cuerpo });
              const texto = await respuesta.text();
              expect(respuesta.status, `${contexto}: ${texto.slice(0, 200)}`).toBe(404);
              expect(texto, contexto).not.toContain(NOMBRES[v]);
              break;
            }
          }
          if (r) sinDatosAjenos(t, r, contexto);
        }
        // Escrituras: cada número tocado está en cada tenant como dice su modelo (nada cambió en los demás).
        for (const numero of tocados) {
          for (let t = 0; t < NOMBRES.length; t++) {
            const r = await llamar(t, 'consultar_documento', { numero, formato: 'json' });
            const contexto = `caso ${n}, comprobación final de ${numero} en ${NOMBRES[t]}`;
            comoEnModelo(t, numero, r, contexto);
            sinDatosAjenos(t, r, contexto);
          }
        }
      }),
      // Los tenants y el modelo siguen de un caso al otro: reducir el contraejemplo lo correría sobre otro estado.
      // Se informa el primer caso que falla, tal cual.
      { numRuns: corridas(0.05), endOnFailure: true },
    );
  }, TIEMPO * 100);
});
