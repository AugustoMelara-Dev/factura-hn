/**
 * Defectos del MCP remoto (HTTP) corregidos en be3aa51. La API se simula con `fetch`: cada llave tiene su tenant
 * en un Map, y la prueba decide qué responde la API en cada momento.
 *
 * B210: la ruta con el token (`/mcp/<token>`, credencial en la URL) estaba habilitada por defecto.
 * B211: los 401/429/503 reenviaban al cliente el mensaje de la API.
 * B212: la llave solo se validaba en `initialize`: la sesión seguía tras revocarla o cambiarle el alcance.
 * B213: una sesión inactiva seguía usable hasta el siguiente barrido.
 * B214: los cupos se comprobaban antes de `await connect` y la sesión se registraba tarde: `initialize`
 * simultáneos superaban `maxSesiones`.
 * B215: las validaciones de llave contra la API no tenían plazo ni límite de concurrencia.
 * B216: el límite de rechazos por dirección no contaba las validaciones en vuelo: una ráfaga paralela lo evadía.
 * B217: al llenarse el cupo de una dirección se cerraba la sesión más vieja aunque fuera de otro tenant.
 * B218: la cabecera de IP del cliente (`Fly-Client-IP`) se creía desde cualquier socket.
 * B219: los bytes de los eventos guardados se medían en unidades UTF-16 sin el marco SSE, y una sesión liberada
 * seguía guardando eventos.
 * B220: un `initialize` sin Accept o Content-Type correctos gastaba una validación contra la API, y el 401 no traía
 * `WWW-Authenticate: Bearer`.
 */
import type { IncomingMessage } from 'node:http';
import { generarTokenMcp } from '@factura-hn/api';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { direccionDelCliente, EventosEnMemoria, servirMcpHttp } from '../../src/http';

const SEMILLA = 3052;
const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'prueba', version: '1.0.0' } } };
const ACEPTA = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Api = (llave: string, req: Request) => Response | Promise<Response>;
const sesionDe = (tenant: string, rol = 'caja') => Response.json({ sesion: { tenant, modoTenant: 'prueba', llave: { id: tenant, rol } } });

/** Servidor MCP HTTP con la API simulada por `api` (recibe la llave del Bearer). */
async function servidor(api: Api, o: Record<string, unknown> = {}) {
  const fetchApi = (async (e: RequestInfo | URL, init?: RequestInit) => {
    const r = e instanceof Request ? e : new Request(e, init);
    return api(String(r.headers.get('authorization')).replace(/^Bearer /, ''), r);
  }) as typeof fetch;
  return servirMcpHttp({ urlApi: 'http://127.0.0.1:9', puerto: 0, host: '127.0.0.1', registrar: () => undefined, fetch: fetchApi, ...o } as Parameters<typeof servirMcpHttp>[0]);
}
/** Cierra el servidor sin colgar la prueba si quedaron solicitudes abiertas (en el commit anterior, sin plazo). */
const cerrar = (s: { cerrar: () => Promise<void> }) => Promise.race([s.cerrar(), pausa(2_000)]);
const llaveNueva = () => generarTokenMcp('prueba').llave;
const iniciar = (url: string, llave: string, extra: Record<string, string> = {}, signal?: AbortSignal) =>
  fetch(`${url}/mcp`, { method: 'POST', headers: { ...ACEPTA, authorization: `Bearer ${llave}`, ...extra }, body: JSON.stringify(INIT), signal });
/** Abre una sesión y devuelve cómo hacer ping en ella (estado HTTP). */
async function abrir(url: string, llave: string) {
  const r = await iniciar(url, llave);
  await r.text();
  const id = r.headers.get('mcp-session-id');
  const ping = async () => {
    const p = await fetch(`${url}/mcp`, {
      method: 'POST', headers: { ...ACEPTA, authorization: `Bearer ${llave}`, 'mcp-session-id': id ?? '', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    await p.text();
    return p.status;
  };
  return { estado: r.status, id, ping };
}

describe('MCP remoto (be3aa51)', () => {
  it('B210: por defecto, la ruta con el token en la URL no abre sesión', async () => {
    // Ejemplo repetido: el token lo genera la API al azar; no hay otro espacio de entradas que barrer.
    for (let i = 0; i < 10; i++) {
      {
        const { token } = generarTokenMcp('prueba');
        const s = await servidor(() => sesionDe('prueba'));
        try {
          const r = await fetch(`${s.url}/mcp/${token}`, { method: 'POST', headers: ACEPTA, body: JSON.stringify(INIT) });
          await r.text();
          expect(r.status).not.toBe(200);
          expect(r.headers.get('mcp-session-id')).toBeNull();
        } finally {
          await cerrar(s);
        }
      }
    }
  });

  it('B211: los rechazos de la API no reenvían su mensaje al cliente', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(401, 403, 429, 503), fc.stringMatching(/^[A-Za-z]{4,10} interno [a-z0-9]{6,16}$/), async (estado, mensaje) => {
        const s = await servidor(() => Response.json({ error: { codigo: 'NO_AUTENTICADO', mensaje } }, { status: estado }));
        try {
          const r = await iniciar(s.url, llaveNueva());
          const cuerpo = await r.text();
          expect(r.status).toBe(estado === 403 ? 401 : estado);
          expect(cuerpo).not.toContain(mensaje);
        } finally {
          await cerrar(s);
        }
      }),
      { seed: SEMILLA, numRuns: 30 },
    );
  });

  it('B212: una sesión abierta deja de servir cuando la API revoca la llave o le cambia el alcance', async () => {
    const cambio = fc.oneof(
      fc.constantFrom(401, 403).map((estado) => () => Response.json({ error: { codigo: 'NO_AUTENTICADO', mensaje: 'Revocada.' } }, { status: estado })),
      fc.constantFrom('admin', 'lectura').map((rol) => () => sesionDe('t', rol)),
      fc.constant(() => sesionDe('otro-tenant')),
    );
    await fc.assert(
      fc.asyncProperty(cambio, async (despues) => {
        let api: () => Response = () => sesionDe('t');
        const s = await servidor(() => api());
        try {
          const sesion = await abrir(s.url, llaveNueva());
          expect(sesion.estado).toBe(200);
          expect(await sesion.ping()).toBe(200);
          api = despues;
          expect(await sesion.ping()).not.toBe(200);
        } finally {
          await cerrar(s);
        }
      }),
      { seed: SEMILLA, numRuns: 15 },
    );
  });

  it('B213: una sesión que pasó el tiempo de inactividad ya no se usa, aunque no haya pasado el barrido', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1_000, max: 60_000 }), fc.integer({ min: 0, max: 5_000 }), async (inactiva, extra) => {
        const base = Date.now();
        const ahora = vi.spyOn(Date, 'now').mockReturnValue(base);
        const s = await servidor(() => sesionDe('t'), { sesionInactivaMs: inactiva });
        try {
          const sesion = await abrir(s.url, llaveNueva());
          expect(sesion.estado).toBe(200);
          ahora.mockReturnValue(base + inactiva + extra);
          expect(await sesion.ping()).toBe(404);
        } finally {
          ahora.mockRestore();
          await cerrar(s);
        }
      }),
      { seed: SEMILLA, numRuns: 10 },
    );
  });

  it('B214: initialize simultáneos no superan maxSesiones', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 4 }), async (max, sobra) => {
        // Las validaciones responden juntas (o a los 300 ms): así los initialize llegan a la vez al chequeo de cupo.
        const total = max + sobra;
        const pendientes: Array<() => void> = [];
        const soltar = () => pendientes.splice(0).forEach((f) => f());
        const tope = setTimeout(soltar, 300);
        const s = await servidor(async (llave) => {
          await new Promise<void>((listo) => {
            pendientes.push(listo);
            if (pendientes.length >= total) soltar();
          });
          return sesionDe(llave.slice(-12));
        }, { maxSesiones: max, sesionesPorIp: 100, sesionesPorTenant: 100, validacionesPorIp: 100 });
        try {
          const rs = await Promise.all(Array.from({ length: total }, () => iniciar(s.url, llaveNueva())));
          clearTimeout(tope);
          soltar();
          await Promise.all(rs.map((r) => r.text()));
          expect(rs.filter((r) => r.status === 200).length).toBeLessThanOrEqual(max);
        } finally {
          await cerrar(s);
        }
      }),
      { seed: SEMILLA, numRuns: 15 },
    );
  });

  it('B215: las validaciones contra la API tienen plazo y un tope de consultas en vuelo', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 30, max: 300 }), fc.integer({ min: 1, max: 3 }), async (plazo, tope) => {
        // La API no responde nunca (salvo que se cancele la consulta).
        const colgada: Api = (_l, req) => new Promise<Response>((_r, rechazar) => req.signal.addEventListener('abort', () => rechazar(req.signal.reason), { once: true }));
        const s = await servidor(colgada, { validacionTimeoutMs: plazo, maxValidaciones: tope, validacionesPorIp: 100 });
        try {
          const enVuelo = Array.from({ length: tope }, () => iniciar(s.url, llaveNueva(), {}, AbortSignal.timeout(plazo + 3_000)).then((r) => r.status, () => 'sin respuesta'));
          await pausa(10);
          // Con el tope lleno, la siguiente se rechaza enseguida, sin esperar a la API.
          const otra = await iniciar(s.url, llaveNueva(), {}, AbortSignal.timeout(1_000)).then((r) => r.status, () => 'sin respuesta');
          expect(otra).toBe(429);
          // Y las colgadas terminan al vencer el plazo.
          expect(await Promise.all(enVuelo)).toEqual(Array(tope).fill(502));
        } finally {
          await cerrar(s);
        }
      }),
      { seed: SEMILLA, numRuns: 8 },
    );
  }, 60_000);

  it('B216: una ráfaga paralela de llaves rechazadas no pasa del límite de rechazos por dirección', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 2, max: 8 }), async (limite, sobra) => {
        let consultas = 0;
        const s = await servidor(async () => {
          consultas++;
          await pausa(30);
          return Response.json({ error: { codigo: 'NO_AUTENTICADO', mensaje: 'No.' } }, { status: 401 });
        }, { rechazosPorMinutoIp: limite });
        try {
          const rs = await Promise.all(Array.from({ length: limite + sobra }, () => iniciar(s.url, llaveNueva())));
          await Promise.all(rs.map((r) => r.text()));
          expect(consultas).toBeLessThanOrEqual(limite);
        } finally {
          await cerrar(s);
        }
      }),
      { seed: SEMILLA, numRuns: 15 },
    );
  });

  it('B217: llenar el cupo de una dirección no cierra sesiones de otro tenant', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (cupo) => {
        const tenants = new Map<string, string>();
        const s = await servidor((llave) => sesionDe(tenants.get(llave) ?? 'desconocido'), { sesionesPorIp: cupo, sesionesPorTenant: 100, sesionesPorLlave: 100 });
        try {
          const deA: Array<Awaited<ReturnType<typeof abrir>>> = [];
          for (let i = 0; i < cupo; i++) {
            const llave = llaveNueva();
            tenants.set(llave, 'tenant-a');
            deA.push(await abrir(s.url, llave));
          }
          expect(deA.map((x) => x.estado)).toEqual(Array(cupo).fill(200));
          const llaveB = llaveNueva();
          tenants.set(llaveB, 'tenant-b');
          await abrir(s.url, llaveB);
          for (const sesion of deA) expect(await sesion.ping()).toBe(200);
        } finally {
          await cerrar(s);
        }
      }),
      { seed: SEMILLA, numRuns: 6 },
    );
  });

  it('B218: sin redes de confianza, la cabecera de IP del cliente no reemplaza la dirección del socket', () => {
    const ipv4 = fc.tuple(fc.nat(255), fc.nat(255), fc.nat(255), fc.nat(255)).map((p) => p.join('.'));
    fc.assert(
      fc.property(ipv4, ipv4, fc.constantFrom('fly-client-ip', 'x-real-ip', 'cf-connecting-ip'), (socket, cabecera, nombre) => {
        fc.pre(socket !== cabecera);
        const req = { socket: { remoteAddress: socket }, headers: { [nombre]: cabecera } } as unknown as IncomingMessage;
        expect(direccionDelCliente(req, 0, nombre)).toBe(socket);
      }),
      { seed: SEMILLA, numRuns: 500 },
    );
  });

  it('B219: cada evento ocupa sus bytes UTF-8 con el marco SSE, y una sesión liberada no guarda más', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.string({ unit: 'grapheme', maxLength: 40 }), { minLength: 1, maxLength: 8 }), async (textos) => {
        const global = { usados: 0, maximo: 64 * 1024 * 1024 };
        const eventos = new EventosEnMemoria(global);
        let esperado = 0;
        for (const t of textos) {
          const mensaje = { jsonrpc: '2.0' as const, method: 'notifications/message', params: { texto: t } };
          const id = await eventos.storeEvent('s', mensaje);
          esperado += Buffer.byteLength(`event: message\nid: ${id}\ndata: ${JSON.stringify(mensaje)}\n\n`);
        }
        expect(eventos.ocupados).toBe(esperado);
        expect(global.usados).toBe(esperado);
        eventos.liberar();
        await eventos.storeEvent('s', { jsonrpc: '2.0', method: 'notifications/message', params: { texto: textos[0] } });
        expect([eventos.ocupados, global.usados]).toEqual([0, 0]);
      }),
      { seed: SEMILLA, numRuns: 200 },
    );
  });

  it('B220: un initialize mal formado no consulta a la API, y el 401 pide Bearer', async () => {
    const accept = fc.constantFrom('application/json', 'text/event-stream', 'text/html', '*/*', '');
    const tipo = fc.constantFrom('text/plain', 'application/x-www-form-urlencoded', 'application/json');
    await fc.assert(
      fc.asyncProperty(accept, tipo, async (a, t) => {
        let consultas = 0;
        const s = await servidor(() => {
          consultas++;
          return sesionDe('t');
        });
        try {
          const r = await fetch(`${s.url}/mcp`, {
            method: 'POST', headers: { 'content-type': t, ...(a ? { accept: a } : {}), authorization: `Bearer ${llaveNueva()}` }, body: JSON.stringify(INIT),
          });
          await r.text();
          expect(r.status).toBeGreaterThanOrEqual(400);
          expect(consultas).toBe(0);
          const sin = await fetch(`${s.url}/mcp`, { method: 'POST', headers: ACEPTA, body: JSON.stringify(INIT) });
          await sin.text();
          expect(sin.status).toBe(401);
          expect(sin.headers.get('www-authenticate')).toBe('Bearer');
        } finally {
          await cerrar(s);
        }
      }),
      { seed: SEMILLA, numRuns: 15 },
    );
  });
});
