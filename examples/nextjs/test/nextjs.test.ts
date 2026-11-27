import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { crearApp, crearTenant, firmar, migrarApi } from '@factura-hn/api';
import { crearCliente } from '@factura-hn/cliente';
import { crearRegistroAvisos } from '../../avisos';
import { urlApi } from '../../url-api';
import { emitirVenta } from '../app/acciones';
import { GET as descargarPDF } from '../app/facturas/[numero]/route';
import { POST as webhook } from '../app/api/webhooks/factura-hn/route';
import { enlacePDF, firmaValida } from '../lib/enlaces';
import { fhnDePrueba } from '../lib/fhn';
import { facturarVenta } from '../lib/ventas';

describe('server-only', () => {
  const raiz = fileURLToPath(new URL('..', import.meta.url));
  const archivos = (dir: string): string[] =>
    readdirSync(join(raiz, dir)).flatMap((f) => (statSync(join(raiz, dir, f)).isDirectory() ? archivos(join(dir, f)) : [join(dir, f)]));
  it('lo que toca la llave o los secretos importa server-only, y ningún componente de cliente lo importa', () => {
    for (const f of ['lib/fhn.ts', 'lib/ventas.ts', 'lib/enlaces.ts']) {
      expect(readFileSync(join(raiz, f), 'utf8'), f).toMatch(/^import 'server-only';$/m);
    }
    const clientes = archivos('app').filter((f) => /\.tsx?$/.test(f) && /^'use client';/.test(readFileSync(join(raiz, f), 'utf8')));
    expect(clientes.length).toBeGreaterThan(0);
    for (const f of clientes) {
      // Los tipos (`import type`) se borran al compilar; un import de valor de lib/ llevaría la llave al navegador.
      expect(readFileSync(join(raiz, f), 'utf8'), f).not.toMatch(/^import (?!type )[^;]*from '\.\.?\/(\.\.\/)*lib\//m);
    }
  });
});

describe('variables que faltan', () => {
  it('el error dice el comando que las crea', async () => {
    const antes = { llave: process.env.FHN_LLAVE, secreto: process.env.FHN_SECRETO_ENLACES };
    delete process.env.FHN_LLAVE;
    delete process.env.FHN_SECRETO_ENLACES;
    try {
      await expect(fhnDePrueba()).rejects.toThrow('docker compose exec -T api factura-hn-api demo llave --solo-llave');
      expect(() => enlacePDF('000-001-01-00000001')).toThrow('crypto.randomUUID()+crypto.randomUUID()');
    } finally {
      if (antes.llave !== undefined) process.env.FHN_LLAVE = antes.llave;
      if (antes.secreto !== undefined) process.env.FHN_SECRETO_ENLACES = antes.secreto;
    }
  });
});

it('la server action no emite si no se puede verificar el modo de prueba', async () => {
  const datos = new FormData();
  datos.set('clave', 'venta-prueba-1');
  const llamadas: string[] = [];
  vi.stubEnv('FHN_API_URL', 'https://api.example');
  vi.stubEnv('FHN_LLAVE', 'fhn_test_solo-prueba');
  vi.stubGlobal('fetch', async (req: Request) => {
    llamadas.push(`${req.method} ${new URL(req.url).pathname}`);
    return Response.json({ sesion: { modoTenant: 'produccion' } });
  });
  try {
    expect(await emitirVenta({ tipo: 'inicial' }, datos)).toMatchObject({ tipo: 'error', clave: 'venta-prueba-1' });
    expect(llamadas).toEqual(['GET /v1/sesion']);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

describe('route handler de webhooks', () => {
  it('conserva los ids vigentes al llenarse y admite entregas nuevas tras el vencimiento', async () => {
    const procesar = crearRegistroAvisos(1, 60_000);
    const efecto = vi.fn();
    vi.useFakeTimers();
    try {
      expect(await procesar('primero', efecto)).toBe(true);
      expect(await procesar('segundo', efecto)).toBe(false);
      expect(await procesar('primero', efecto)).toBe(true);
      expect(efecto).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(60_000);
      expect(await procesar('segundo', efecto)).toBe(true);
      expect(efecto).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('204 con firma válida, 400 sin ella o con otro secreto', async () => {
    process.env.FHN_SECRETO_WEBHOOK = 'secreto-next';
    const cuerpo = JSON.stringify({ id: '5', evento: 'documento.emitido', creado: new Date().toISOString(), datos: {} });
    const t = Math.floor(Date.now() / 1000);
    const pedir = (firma?: string) => webhook(new Request('http://x/api/webhooks/factura-hn', { method: 'POST', body: cuerpo, headers: firma ? { 'x-facturahn-firma': firma } : {} }));
    expect((await pedir(firmar('secreto-next', cuerpo, t))).status).toBe(204);
    expect((await pedir()).status).toBe(400);
    expect((await pedir(firmar('otro', cuerpo, t))).status).toBe(400);
    // Dos firmas (rotación del secreto), una válida y otra no: se acepta.
    expect((await pedir(firmar(['secreto-viejo', 'secreto-next'], cuerpo, t))).status).toBe(204);
    expect((await pedir(firmar(['secreto-next', 'secreto-viejo'], cuerpo, t))).status).toBe(204);
    expect((await pedir(firmar(['secreto-viejo', 'otro'], cuerpo, t))).status).toBe(400);
  });

  it('rechaza el cuerpo grande o malformado', async () => {
    const secreto = 'secreto-next';
    vi.stubEnv('FHN_SECRETO_WEBHOOK', secreto);
    const t = Math.floor(Date.now() / 1000);
    const pedir = (body: string) => webhook(new Request('http://x/api/webhooks/factura-hn', {
      method: 'POST', body, headers: { 'x-facturahn-firma': firmar(secreto, body, t) },
    }));
    try {
      expect((await pedir('á'.repeat(256 * 1024))).status).toBe(413);
      expect((await pedir('{')).status).toBe(400);
      expect((await pedir('{"id":null}')).status).toBe(400);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('dos entregas firmadas del mismo aviso comparten un solo efecto', async () => {
    const secreto = randomUUID();
    vi.stubEnv('FHN_SECRETO_WEBHOOK', secreto);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const body = JSON.stringify({ id: randomUUID(), evento: 'webhook.prueba', creado: new Date().toISOString(), datos: {} });
      const headers = { 'x-facturahn-firma': firmar(secreto, body, Math.floor(Date.now() / 1000)) };
      const enviar = () => webhook(new Request('http://localhost/api/webhooks/factura-hn', { method: 'POST', headers, body }));
      expect((await Promise.all([enviar(), enviar()])).map((r) => r.status)).toEqual([204, 204]);
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

it('la URL de caja conserva el prefijo HTTPS y limita HTTP al equipo local', () => {
  expect(urlApi()).toBe('http://127.0.0.1:8787');
  expect(urlApi('http://[::1]:8787/')).toBe('http://[::1]:8787');
  expect(urlApi('https://api.example/facturacion/')).toBe('https://api.example/facturacion');
  expect(() => urlApi('http://api.example')).toThrow('FHN_API_URL');
});

it('sirve el PDF firmado con la misma llave de prueba y el destino verificado', async () => {
  const llave = `fhn_test_${randomUUID()}`;
  const numero = '000-001-01-00000001';
  vi.stubEnv('FHN_LLAVE', llave);
  vi.stubEnv('FHN_SECRETO_ENLACES', randomUUID());
  vi.stubEnv('FHN_API_URL', 'https://api.example/fhn/');
  const rutas: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, opciones?: RequestInit) => {
    const req = new Request(input, opciones);
    expect(req.headers.get('authorization')).toBe(`Bearer ${llave}`);
    expect(req.redirect).toBe('error');
    rutas.push(req.url);
    if (req.url.endsWith('/sesion')) return Response.json({ sesion: { modoTenant: 'prueba' } });
    return new Response('%PDF-prueba');
  });
  try {
    const respuesta = await descargarPDF(new Request(new URL(enlacePDF(numero), 'http://localhost')), { params: Promise.resolve({ numero }) });
    expect(respuesta.status).toBe(200);
    expect(await respuesta.text()).toBe('%PDF-prueba');
    expect(rutas).toEqual(['https://api.example/fhn/v1/sesion', `https://api.example/fhn/v1/documentos/${numero}.pdf`]);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

const URL_PG = process.env.FHN_PG_URL;
describe.skipIf(!URL_PG)('server action contra la API', () => {
  const pool = new pg.Pool({ connectionString: URL_PG, max: 5 });
  afterAll(() => pool.end());

  it('emite una vez por clave, da una clave nueva y devuelve los errores fiscales', async () => {
    await migrarApi(pool);
    const tenant = `next-${randomUUID().slice(0, 8)}`;
    const { llaveAdmin } = await crearTenant(pool, { tenant, nombre: tenant });
    const api = crearApp({ pool, modo: 'local' });
    const fetchApi = ((e: RequestInfo | URL, init?: RequestInit) => api.fetch(e instanceof Request ? e : new Request(e, init))) as typeof fetch;
    const admin = crearCliente({ url: 'http://api', llave: llaveAdmin, fetch: fetchApi });
    await admin.api.POST('/v1/emisores', { body: { rtn: '99990000000001', razonSocial: 'Café Copán', nombreComercial: 'Café Copán', direccionCasaMatriz: 'Copán', direccionEstablecimiento: 'Copán', telefono: '0000-0004', correo: 'c@ejemplo.example' } });
    await admin.registrarAutorizacion({ cai: 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-01', tipoDocumento: '01', establecimiento: '000', puntoEmision: '001', rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: '2027-10-31' });

    // Como en producción: la app usa una llave de caja, atada a su punto de emisión.
    const { data } = await admin.api.POST('/v1/llaves', { body: { nombre: 'next', rol: 'caja', establecimiento: '000', puntoEmision: '001' } });
    const fhn = crearCliente({ url: 'http://api', llave: (data as { secreto: string }).secreto, fetch: fetchApi });
    const formulario = (campos: Record<string, string>) => {
      const f = new FormData();
      for (const [k, v] of Object.entries(campos)) f.set(k, v);
      return f;
    };
    process.env.FHN_SECRETO_ENLACES = 'x'.repeat(40);
    let n = 0;
    const nueva = () => `clave-nueva-${String(++n).padStart(4, '0')}`;
    const venta = { descripcion: 'Café molido 1 lb', cantidad: '2', precio: '120.00', cliente: 'Hotel Plaza', rtn: '99990000000002' };

    // Venta 1: se emite y el formulario recibe una clave nueva.
    const r1 = await facturarVenta(fhn, formulario({ ...venta, clave: 'clave-inicial-1' }), nueva);
    // Precio con ISV incluido (Ley del ISV, Art. 9, en la lectura de factura-hn): el total puede quedar un centavo abajo del precio, nunca arriba.
    expect(r1).toMatchObject({ tipo: 'emitida', numero: '000-001-01-00000001', total: 239.99, repetida: false, clave: 'clave-nueva-0001' });
    // Doble clic con la misma clave: la misma factura.
    expect(await facturarVenta(fhn, formulario({ ...venta, clave: 'clave-inicial-1' }), nueva)).toMatchObject({ numero: '000-001-01-00000001', repetida: true });

    // Venta 2 con un error: la clave vigente (no la de la venta 1) sigue disponible para corregir.
    const r2 = await facturarVenta(fhn, formulario({ ...venta, clave: 'clave-nueva-0001', precio: '-3' }), nueva);
    expect(r2).toMatchObject({ tipo: 'error', clave: 'clave-nueva-0001' });
    // Corregida, con el mismo contenido que la venta 1 (frecuente en una cafetería): es una factura NUEVA.
    const r3 = await facturarVenta(fhn, formulario({ ...venta, clave: r2.tipo === 'error' ? r2.clave : '' }), nueva);
    expect(r3).toMatchObject({ tipo: 'emitida', numero: '000-001-01-00000002', repetida: false });

    expect(await facturarVenta(fhn, formulario({ ...venta, clave: 'x' }), nueva)).toMatchObject({ tipo: 'error', mensajes: ['Formulario vencido: vuelve a intentar.'] });

    // El PDF solo sale con el enlace firmado de esa factura.
    const pdf = r1.tipo === 'emitida' ? r1.pdf : '';
    const enlace = new URL(pdf, 'http://x');
    const firma = enlace.searchParams.get('firma');
    const exp = enlace.searchParams.get('exp');
    expect(firma).toMatch(/^[A-Za-z0-9_-]+$/); // base64url, sin + / = que rompan la URL
    expect(exp).toMatch(/^\d+$/);
    expect(firmaValida('000-001-01-00000001', firma, exp)).toBe(true);
    expect(firmaValida('000-001-01-00000002', firma, exp)).toBe(false);
    expect(firmaValida('000-001-01-00000001', null, exp)).toBe(false);
    expect(firmaValida('000-001-01-00000001', firma, null)).toBe(false);
    // Vencido, o con un exp distinto al firmado: no vale.
    expect(firmaValida('000-001-01-00000001', firma, String(Number(exp) - 1))).toBe(false);
    expect(firmaValida('000-001-01-00000001', firma, String(Number(exp) + 60_000))).toBe(false);

    // Quién atiende va a la bitácora; impreso solo si se marca.
    const r4 = await facturarVenta(fhn, formulario({ ...venta, clave: 'clave-cajero-1', operador: 'Rosa Mejía', imprimirOperador: 'on' }), nueva);
    const numero4 = r4.tipo === 'emitida' ? r4.numero : '';
    expect(await fhn.descargar(numero4, 'txt')).toContain('Atendido por: Rosa Mejía');
    const bit = (await admin.api.GET('/v1/bitacora', { params: { query: {} } })).data as unknown as { eventos: { numero?: string; operador?: string; actor: string }[] };
    expect(bit.eventos.find((e) => e.numero === numero4)).toMatchObject({ operador: 'Rosa Mejía', actor: expect.stringMatching(/\(caja: next\)$/) });
  });
});
