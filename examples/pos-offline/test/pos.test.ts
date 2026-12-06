import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { eventosAuditoria, registrarAutorizacion, renderizarTexto } from 'factura-hn';
import { crearPOS, prepararEnvio } from '../src/pos';

// node:sqlite se carga con require para que el empaquetador de las pruebas no intente resolverlo.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Pulpería Ejemplo', nombreComercial: 'Pulpería Ejemplo', direccionCasaMatriz: 'Ciudad Ejemplo',
  direccionEstablecimiento: 'Ciudad Ejemplo', telefono: '0000-0001', correo: 'v@ejemplo.example',
};
const reloj = () => new Date('2026-11-18T15:00:00Z');

async function posListo(rangoFinal = 50, puerto?: number) {
  const db = new DatabaseSync(':memory:');
  const pos = crearPOS({ db, emisor: EMISOR, establecimiento: '000', puntoEmision: '001', reloj, puerto });
  await registrarAutorizacion(pos.almacen, {
    cai: 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-01', tipoDocumento: '01', establecimiento: '000', puntoEmision: '001',
    rangoInicial: 1, rangoFinal, fechaLimiteEmision: '2027-10-31',
  }, { reloj });
  return { db, pos };
}

const venta = { lineas: [{ descripcion: 'Café', cantidad: 2, precioUnitario: '57.50' }] };

describe('POS fuera de línea', () => {
  it('la misma clave no duplica la factura, ni siquiera con reintentos simultáneos', async () => {
    const { pos } = await posListo();
    const rs = await Promise.all(Array.from({ length: 5 }, () => pos.vender('venta-0001', venta).catch((e: Error) => e)));
    const docs = rs.filter((r): r is Awaited<ReturnType<typeof pos.vender>> => !(r instanceof Error));
    expect(new Set(docs.map((r) => r.documento.numero))).toEqual(new Set(['000-001-01-00000001']));
    // Los que corrieron a la vez que la primera emisión chocan con la clave y revierten: el número no se consume.
    const otra = await pos.vender('venta-0002', venta);
    expect(otra.documento.numero).toBe('000-001-01-00000002');
    expect((await pos.vender('venta-0001', venta)).repetida).toBe(true);
    // La misma clave con otra venta no devuelve el ticket de la primera: es un error.
    await expect(pos.vender('venta-0001', { lineas: [{ descripcion: 'Té', cantidad: '1', precioUnitario: '30.00' }] })).rejects.toMatchObject({
      errores: [expect.objectContaining({ codigo: 'CLAVE_VENTA_USADA' })],
    });
  });

  it('el cajero queda en la bitácora (apoya los controles de auditoría del Art. 53 num. 2; opcional, no lo exige el Reglamento) y se imprime solo si se pide', async () => {
    const { pos } = await posListo();
    const a = await pos.vender('venta-cajero-1', { ...venta, cajero: 'Rosa' });
    const b = await pos.vender('venta-cajero-2', { ...venta, cajero: 'Luis', imprimirCajero: true });
    expect(a.documento.operador).toBeUndefined();
    expect(renderizarTexto(b.documento)).toContain('Atendido por: Luis');
    // Otro cajero que reintenta la venta a (sin imprimir) recibe la misma factura.
    expect((await pos.vender('venta-cajero-1', { ...venta, cajero: 'Pedro' })).repetida).toBe(true);
    await pos.anular(a.documento.numero, 'Prueba', 'Supervisora');
    const ev = await eventosAuditoria(pos.almacen);
    expect(ev.filter((e) => e.numero).map((e) => [e.tipo, e.actor, e.operador])).toEqual([
      ['DOCUMENTO_EMITIDO', 'caja:000-001', 'Rosa'],
      ['DOCUMENTO_EMITIDO', 'caja:000-001', 'Luis'],
      ['DOCUMENTO_ANULADO', 'caja:000-001', 'Supervisora'],
    ]);
    await expect(pos.vender('venta-cajero-3', { ...venta, imprimirCajero: true })).rejects.toMatchObject({ errores: [expect.objectContaining({ codigo: 'CAJERO' })] });
  });

  it('una venta inválida no consume número ni deja la clave usada', async () => {
    const { pos } = await posListo();
    await expect(pos.vender('venta-mala-1', { lineas: [{ descripcion: 'x', cantidad: 1, precioUnitario: '-1' }] })).rejects.toThrow();
    const r = await pos.vender('venta-mala-1', venta);
    expect(r).toMatchObject({ repetida: false, documento: { numero: '000-001-01-00000001' } });
  });

  it('cola de salida: emitido y anulado se envían en orden; un fallo deja el resto para después', async () => {
    const { pos } = await posListo();
    await pos.vender('venta-a-0001', venta);
    await pos.vender('venta-b-0001', venta);
    await pos.anular('000-001-01-00000001', 'Error de digitación');
    expect(pos.pendientesDeEnviar()).toBe(3);
    const recibidos: string[] = [];
    let conexion = false;
    const enviar = async (a: { evento: string; documento: { numero: string; estado: string } }) => {
      if (!conexion && recibidos.length === 1) throw new Error('sin internet');
      recibidos.push(`${a.evento} ${a.documento.numero} ${a.documento.estado}`);
    };
    expect(await pos.sincronizar(enviar)).toBe(1);
    conexion = true;
    expect(await pos.sincronizar(enviar)).toBe(2);
    expect(recibidos).toEqual([
      'documento.emitido 000-001-01-00000001 EMITIDO', 'documento.emitido 000-001-01-00000002 EMITIDO', 'documento.anulado 000-001-01-00000001 ANULADO',
    ]);
    expect(pos.pendientesDeEnviar()).toBe(0);
  });

  it('migra una cola anterior y conserva la instantánea de cada evento en los reintentos', async () => {
    const { db, pos } = await posListo();
    const { documento } = await pos.vender('venta-legada-1', venta);
    await pos.anular(documento.numero, 'Error de digitación');
    db.exec('ALTER TABLE pos_salida DROP COLUMN documento');

    const migrado = crearPOS({ db, emisor: EMISOR, establecimiento: '000', puntoEmision: '001', reloj });
    const intentos: string[] = [];
    expect(await migrado.sincronizar(async (a) => {
      intentos.push(JSON.stringify(a));
      throw new Error('Respuesta perdida.');
    })).toBe(0);
    expect(await migrado.sincronizar(async (a) => { intentos.push(JSON.stringify(a)); })).toBe(2);
    expect(intentos[0]).toBe(intentos[1]);
    expect(JSON.parse(intentos[0]!)).toMatchObject({ id: 1, documento: { estado: 'EMITIDO' } });
    expect(JSON.parse(intentos[2]!)).toMatchObject({ id: 2, documento: { estado: 'ANULADO' } });
  });

  it('la sincronización exige HTTPS directo; HTTP local explícito nunca envía facturas reales', async () => {
    expect(() => prepararEnvio('http://127.0.0.1:9000')).toThrow('HTTPS');
    expect(() => prepararEnvio('http://central.example', true)).toThrow('HTTPS');
    const { pos } = await posListo();
    const { documento } = await pos.vender('venta-transporte-1', venta);
    const aviso = { id: 1, evento: 'documento.emitido', documento };
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    try {
      await expect(prepararEnvio('http://127.0.0.1:9000', true)(aviso)).rejects.toThrow('documentos de prueba');
      expect(fetch).not.toHaveBeenCalled();
      await prepararEnvio('https://central.example')(aviso);
      expect(fetch).toHaveBeenCalledWith(new URL('https://central.example'), expect.objectContaining({ redirect: 'error' }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('estado del CAI con alerta cuando se acerca el fin del rango', async () => {
    const { pos } = await posListo(10);
    for (let i = 0; i < 9; i++) await pos.vender(`venta-r-${String(i).padStart(4, '0')}`, venta);
    const e = await pos.estado();
    expect(e.autorizacion).toMatchObject({ correlativosRestantes: 1 });
    expect(e.autorizacion!.alertas.length).toBeGreaterThan(0);
  });

  it('por HTTP: página, venta, ticket, 422 con los errores y rutas desconocidas', async () => {
    let pos!: Awaited<ReturnType<typeof posListo>>['pos'];
    const srv = createServer((req, res) => void pos.manejador(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const puerto = (srv.address() as { port: number }).port;
    ({ pos } = await posListo(50, puerto));
    const base = `http://127.0.0.1:${puerto}`;
    const json = { 'content-type': 'application/json' };
    try {
      const pagina = await fetch(base);
      expect(pagina.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(await pagina.text()).toContain('Cobrar y emitir factura');
      const post = (cuerpo: unknown) => fetch(`${base}/api/ventas`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cuerpo) });
      const r = await post({ clave: 'http-venta-0001', ...venta });
      expect(r.status).toBe(201);
      const d = await r.json();
      expect(d.ticket).toContain('000-001-01-00000001');
      expect((await post({ clave: 'http-venta-0001', ...venta })).status).toBe(200);
      const malo = await post({ clave: 'http-venta-0002', lineas: [] });
      expect(malo.status).toBe(422);
      expect((await malo.json()).errores.length).toBeGreaterThan(0);
      expect((await post({ clave: 'no válida', ...venta })).status).toBe(422);
      expect((await fetch(`${base}/api/ventas`, { method: 'POST', headers: json, body: '{' })).status).toBe(400);
      expect(await (await fetch(`${base}/api/documentos/000-001-01-00000001.txt`)).text()).toContain('CAI');
      expect((await fetch(`${base}/api/documentos/000-001-01-00000099`)).status).toBe(404);
      expect((await fetch(`${base}/../etc/passwd`)).status).toBe(404);
      // Otra página del navegador (CSRF): sin JSON, con otro Origin o por otro nombre de anfitrión, no pasa.
      const anularUrl = `${base}/api/documentos/000-001-01-00000001/anular`;
      const cuerpoAnular = JSON.stringify({ motivo: 'Prueba' });
      expect((await fetch(anularUrl, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: cuerpoAnular })).status).toBe(415);
      expect((await fetch(anularUrl, { method: 'POST', headers: { ...json, origin: 'https://sitio-malo.example' }, body: cuerpoAnular })).status).toBe(403);
      const http = await import('node:http');
      const rebinding = await new Promise<number>((r) => {
        const q = http.request(anularUrl, { method: 'POST', headers: { ...json, host: `malo.example:${puerto}` } }, (s) => r(s.statusCode ?? 0));
        q.end(cuerpoAnular);
      });
      expect(rebinding).toBe(421);
      expect((await pos.documento('000-001-01-00000001'))!.estado).toBe('EMITIDO');
      const anulado = await fetch(anularUrl, { method: 'POST', headers: { ...json, origin: base }, body: cuerpoAnular });
      expect((await anulado.json()).estado).toBe('ANULADO');
    } finally {
      srv.close();
    }
  });

  it('sin puerto configurado, la revisión de anfitrión usa el puerto del socket (no se desactiva)', async () => {
    const { pos } = await posListo();
    const srv = createServer((req, res) => void pos.manejador(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const puerto = (srv.address() as { port: number }).port;
    const http = await import('node:http');
    const pedir = (host: string, origin?: string) => new Promise<number>((r) => {
      http.get(`http://127.0.0.1:${puerto}/api/documentos/000-001-01-00000001`, { headers: { host, ...(origin ? { origin } : {}) } }, (s) => {
        s.resume();
        r(s.statusCode ?? 0);
      });
    });
    try {
      await pos.vender('sin-puerto-0001', venta);
      expect(await pedir(`malo.example:${puerto}`)).toBe(421);
      expect(await pedir(`127.0.0.1:${puerto}`)).toBe(200);
      expect(await pedir(`localhost:${puerto}`, `http://localhost:${puerto}`)).toBe(200);
      expect(await pedir(`127.0.0.1:${puerto}`, 'https://sitio-malo.example')).toBe(403);
    } finally {
      srv.close();
    }
  });
});

describe('segunda corrida', () => {
  it('arrancar otra vez sobre la misma base no vuelve a registrar el CAI y la numeración sigue', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { randomUUID } = await import('node:crypto');
    const { prepararCaja } = await import('../src/arranque');
    const dir = mkdtempSync(join(tmpdir(), 'pos-segunda-'));
    const env = { POS_DEMO: '1', POS_DB: join(dir, 'pos.db'), PUERTO: '3000' };
    // Las bases abiertas se cierran antes de borrar el directorio (en Windows, un archivo abierto no se borra).
    const abiertas = new Set<() => void>();
    const abrir = async () => {
      const caja = await prepararCaja(env);
      abiertas.add(caja.cerrar);
      return { ...caja, cerrar: () => (abiertas.delete(caja.cerrar), caja.cerrar()) };
    };
    try {
      // Como en el navegador: una clave nueva por venta, nunca fija.
      const claveA = randomUUID();
      const primera = await abrir();
      expect(primera.demoRegistrado).toBe(true);
      const a = await primera.pos.vender(claveA, venta);
      primera.cerrar();

      const segunda = await abrir();
      expect(segunda.demoRegistrado).toBe(false);
      // El reintento de una venta de la corrida anterior devuelve su factura; una venta nueva toma el siguiente número.
      expect((await segunda.pos.vender(claveA, venta)).documento.numero).toBe(a.documento.numero);
      const b = await segunda.pos.vender(randomUUID(), venta);
      expect(b.repetida).toBe(false);
      expect(b.documento.correlativo).toBe(a.documento.correlativo + 1);
    } finally {
      for (const cerrar of abiertas) cerrar();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});
