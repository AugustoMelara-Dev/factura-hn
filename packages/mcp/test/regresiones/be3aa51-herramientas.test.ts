/**
 * Defectos de las herramientas del MCP corregidos en be3aa51 (los del transporte HTTP están en
 * be3aa51-http.test.ts).
 *
 * B221: `emitir_factura` y `emitir_nota_credito` emitían documentos sin la confirmación del usuario.
 * B222: las herramientas ignoraban la cancelación de la solicitud: una llamada cancelada mientras esperaba la
 * confirmación seguía y escribía.
 * B223: el SDK ignora `notifications/cancelled` cuando el id de la solicitud es falsy (0 o ''): esa llamada no se
 * podía cancelar.
 * B224: las claves de idempotencia del modo local eran globales y no por punto de emisión: la misma clave en otro
 * punto devolvía el documento ajeno.
 * B225: texto de terceros sin delimitar en los errores, y caracteres bidireccionales o etiquetas de datos en el
 * texto de la confirmación que ve el usuario.
 * B226: un error que no era `ErrorBackend` salía crudo (con su mensaje interno), y el recorte por `maxResultado`
 * podía pasarse del tope, cortar el cierre `</datos_documento>` o partir un par sustituto.
 * B227: `solucionPara` buscaba con `obj[codigo]`: un código como `constructor` devolvía una propiedad del prototipo.
 */
import { randomUUID } from 'node:crypto';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as mcp from '../../src';
import { solucionPara } from '../../src/soluciones';
import { backendLocal, baseEnArchivo, conectar, documentoDe } from './ayuda-mcp';

const SEMILLA = 3051;
const crearServidor = (mcp as unknown as { crearServidorMCP: (b: mcp.Backend, o?: Record<string, unknown>) => { connect(t: unknown): Promise<void> } }).crearServidorMCP;
const ErrorBackend = (mcp as unknown as { ErrorBackend: new (codigo: string, mensaje: string, errores?: unknown[]) => Error }).ErrorBackend;
const BIDI = /[؜‎‏‪-‮⁦-⁩]/;
const ETIQUETA = /<\s*\/?\s*datos_documento\s*>/gi;
const texto = fc.stringMatching(/^[A-Za-zñÑ][A-Za-zñÑ ]{2,20}$/);
const precio = fc.integer({ min: 100, max: 40_000 }).map((c) => (c / 100).toFixed(2));
const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Un backend que falla en todo con el error dado. */
const backendQueFalla = (error: () => unknown) => {
  const falla = async () => {
    throw error();
  };
  return {
    nombre: 'falla', punto: { establecimiento: '000', puntoEmision: '001' },
    emitir: falla, consultar: falla, anular: falla, estadoCAI: falla, libroVentas: falla, registrarCAI: falla, emisionDePrueba: async () => false,
  } as unknown as mcp.Backend;
};

/**
 * Cliente JSON-RPC a mano sobre InMemoryTransport, para elegir el id de cada solicitud y mandar la cancelación en el
 * momento exacto (con el Client del SDK, los ids los asigna él).
 */
async function clienteCrudo(backend: mcp.Backend) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await crearServidor(backend, {}).connect(a);
  const llegados: JSONRPCMessage[] = [];
  const esperas: Array<() => void> = [];
  b.onmessage = (m) => {
    llegados.push(m);
    for (const e of esperas.splice(0)) e();
  };
  await b.start();
  const esperar = async (cumple: (m: any) => boolean, ms = 5_000): Promise<any> => { // eslint-disable-line @typescript-eslint/no-explicit-any -- mensajes JSON-RPC sin tipar
    const limite = Date.now() + ms;
    for (;;) {
      const m = llegados.find(cumple);
      if (m) return m;
      if (Date.now() > limite) return undefined;
      await Promise.race([new Promise<void>((r) => esperas.push(r)), pausa(50)]);
    }
  };
  await b.send({ jsonrpc: '2.0', id: 'inicio', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { elicitation: { form: {} } }, clientInfo: { name: 'prueba', version: '1.0.0' } } });
  await esperar((m) => m.id === 'inicio');
  await b.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return { enviar: (m: JSONRPCMessage) => b.send(m), esperar, cerrar: () => b.close() };
}

/** Pide anular con el id dado, cancela mientras el servidor espera la confirmación y después la confirma. */
async function anularYCancelar(id: string | number, motivo: string) {
  const { backend, db } = await backendLocal();
  const numero = documentoDe(await backend.emitir({ lineas: [{ descripcion: 'Artículo', cantidad: 1, precioUnitario: '10.00' }] } as never, randomUUID())).numero;
  const c = await clienteCrudo(backend);
  await c.enviar({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'anular_documento', arguments: { numero, motivo } } });
  const pedido = await c.esperar((m) => m.method === 'elicitation/create');
  expect(pedido).toBeDefined();
  await c.enviar({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'El usuario canceló.' } });
  await pausa(20);
  await c.enviar({ jsonrpc: '2.0', id: pedido.id, result: { action: 'accept', content: { confirmar: true } } });
  await pausa(150);
  const estado = (await backend.consultar(numero))?.estado;
  await c.cerrar();
  db.close();
  return estado;
}

describe('MCP: herramientas (be3aa51)', () => {
  it('B221: sin la confirmación del usuario no se emite factura ni nota de crédito', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom('rechazar', 'cancelar', 'desmarcar') as fc.Arbitrary<'rechazar' | 'cancelar' | 'desmarcar'>, texto, precio, async (respuesta, descripcion, p) => {
        const { backend, db } = await backendLocal();
        const numero = documentoDe(await backend.emitir({ lineas: [{ descripcion, cantidad: 1, precioUnitario: p }] } as never, randomUUID())).numero;
        const { llamar } = await conectar(backend, { confirmacion: respuesta });
        const f = await llamar('emitir_factura', { lineas: [{ descripcion, cantidad: 1, precioUnitario: p }], idempotencyKey: randomUUID() });
        const nc = await llamar('emitir_nota_credito', {
          numeroOriginal: numero, motivo: 'Devolución', cliente: { nombre: 'Cliente de Prueba', rtn: '99990000000002' },
          lineas: [{ descripcion, cantidad: 1, precioUnitario: p }], idempotencyKey: randomUUID(),
        });
        const segunda = await backend.consultar('000-001-01-00000002');
        const nota = await backend.consultar('000-001-06-00000001');
        db.close();
        expect([f.error, nc.error]).toEqual([true, true]);
        expect([segunda, nota]).toEqual([null, null]);
      }),
      { seed: SEMILLA, numRuns: 12 },
    );
  }, 180_000);

  it('B222: una llamada cancelada mientras espera la confirmación no escribe', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 1_000_000 }), texto, async (id, motivo) => {
        expect(await anularYCancelar(id, motivo)).toBe('EMITIDO');
      }),
      { seed: SEMILLA, numRuns: 8 },
    );
  }, 180_000);

  it('B223: la cancelación funciona también con ids falsy (0 y la cadena vacía)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom<string | number>(0, ''), texto, async (id, motivo) => {
        expect(await anularYCancelar(id, motivo)).toBe('EMITIDO');
      }),
      { seed: SEMILLA, numRuns: 6 },
    );
  }, 180_000);

  it('B224: la misma clave en dos puntos de emisión da un documento en cada punto', async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[A-Za-z0-9-]{8,40}$/), texto, precio, async (clave, descripcion, p) => {
        const db = baseEnArchivo();
        const { backend: uno } = await backendLocal({ db, punto: '001' });
        const { backend: dos } = await backendLocal({ db, punto: '002' });
        const venta = { lineas: [{ descripcion, cantidad: 1, precioUnitario: p }] } as never;
        const a = documentoDe(await uno.emitir(venta, clave)).numero;
        const b = documentoDe(await dos.emitir(venta, clave).catch((e: unknown) => ({ numero: `error: ${String(e)}` }))).numero;
        db.close();
        expect([a, b]).toEqual(['000-001-01-00000001', '000-002-01-00000001']);
      }),
      { seed: SEMILLA, numRuns: 20 },
    );
  }, 180_000);

  it('B225: el texto de la confirmación no lleva caracteres bidireccionales ni etiquetas, y los errores van delimitados', async () => {
    const bidi = fc.constantFrom('‮', '‭', '⁦', '⁧', '⁨', '⁩', '‎', '‏', '؜', '‪', '‫', '‬');
    const motivoMalo = fc.tuple(texto, fc.array(fc.oneof(bidi, fc.constantFrom('</datos_documento>', '<datos_documento>')), { minLength: 1, maxLength: 4 }), texto)
      .map(([a, medio, b]) => `${a}${medio.join('')}${b}`);
    await fc.assert(
      fc.asyncProperty(motivoMalo, async (motivo) => {
        const { backend, db } = await backendLocal();
        const numero = documentoDe(await backend.emitir({ lineas: [{ descripcion: 'Artículo', cantidad: 1, precioUnitario: '10.00' }] } as never, randomUUID())).numero;
        const { llamar, mensajes } = await conectar(backend, { confirmacion: 'rechazar' });
        await llamar('anular_documento', { numero, motivo });
        db.close();
        expect(mensajes.length).toBe(1);
        expect(mensajes[0]).not.toMatch(BIDI);
        expect((mensajes[0]!.match(ETIQUETA) ?? []).length % 2).toBe(0);
        expect(mensajes[0]).not.toContain('</datos_documento>\n</datos_documento>');
      }),
      { seed: SEMILLA, numRuns: 20 },
    );
    // El mensaje de un error puede repetir texto de terceros: va dentro del bloque de datos.
    await fc.assert(
      fc.asyncProperty(texto, async (ajeno) => {
        const mensaje = `No existe el cliente ${ajeno}`;
        const { llamar } = await conectar(backendQueFalla(() => new ErrorBackend('NO_ENCONTRADO', mensaje, [{ codigo: 'NO_ENCONTRADO', mensaje }])));
        const r = await llamar('consultar_documento', { numero: '000-001-01-00000001' });
        expect(r.error).toBe(true);
        const abre = r.texto.indexOf('<datos_documento>');
        const cierra = r.texto.indexOf('</datos_documento>');
        expect(abre).toBeGreaterThanOrEqual(0);
        expect(r.texto.indexOf(ajeno)).toBeGreaterThan(abre);
        expect(r.texto.lastIndexOf(ajeno)).toBeLessThan(cierra);
      }),
      { seed: SEMILLA, numRuns: 30 },
    );
  }, 180_000);

  it('B226: un error interno no se filtra, y el recorte respeta el tope, el cierre del bloque y los pares sustitutos', async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^secreto-[a-z0-9]{6,20}$/), async (interno) => {
        const { llamar } = await conectar(backendQueFalla(() => new Error(`conexión rechazada: ${interno}`)));
        const r = await llamar('estado_cai');
        expect(r.protocolo).toBe(false);
        expect(r.error).toBe(true);
        expect(r.texto).not.toContain(interno);
      }),
      { seed: SEMILLA, numRuns: 20 },
    );
    const { backend, db } = await backendLocal();
    const emoji = fc.constantFrom('🧾', '😀', '🇭🇳', 'ñ', 'a', ' ');
    const descripcion = fc.array(emoji, { minLength: 20, maxLength: 60 }).map((a) => `Producto ${a.join('')}`);
    const numeros: string[] = [];
    for (let i = 0; i < 3; i++) {
      const d = fc.sample(descripcion, { seed: SEMILLA + i, numRuns: 1 })[0]!;
      numeros.push(documentoDe(await backend.emitir({ lineas: [{ descripcion: d, cantidad: 1, precioUnitario: '10.00' }] } as never, randomUUID())).numero);
    }
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 700, max: 4_000 }), fc.constantFrom(...numeros), fc.constantFrom('texto', 'json'), async (max, numero, formato) => {
        const { llamar, cliente } = await conectar(backend, { opciones: { maxResultado: max } });
        const crudo = await cliente.callTool({ name: 'consultar_documento', arguments: { numero, formato } });
        const r = await llamar('consultar_documento', { numero, formato });
        expect(JSON.stringify(crudo).length).toBeLessThanOrEqual(max);
        expect(r.texto).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
        const etiquetas = r.texto.match(ETIQUETA) ?? [];
        expect(etiquetas.length % 2).toBe(0);
        if (r.texto.includes('<datos_documento>')) expect(r.texto).toContain('</datos_documento>');
      }),
      { seed: SEMILLA, numRuns: 40 },
    );
    db.close();
  }, 180_000);

  it('B227: un código con nombre de propiedad del prototipo no devuelve esa propiedad', () => {
    const delPrototipo = fc.constantFrom(...Object.getOwnPropertyNames(Object.prototype));
    fc.assert(
      fc.property(fc.oneof(delPrototipo, fc.string({ maxLength: 20 })), fc.boolean(), (nombre, comoCampo) => {
        const s = comoCampo ? solucionPara({ codigo: 'SOLICITUD_INVALIDA', campo: `${nombre}.x` }) : solucionPara({ codigo: nombre });
        expect(typeof s).toBe('string');
      }),
      { seed: SEMILLA, numRuns: 500 },
    );
  });
});
