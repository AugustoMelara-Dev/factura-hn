/**
 * B234 (corregido en 3c05d87). La cola de sincronización guardaba solo el número y, al enviar, leía el estado actual
 * del documento: el aviso `documento.emitido` de una factura que se anuló antes de sincronizar salía como ANULADO.
 * Ahora cada aviso lleva el documento como estaba en ese evento.
 *
 * B235: la URL de sincronización (POS_SINCRONIZAR_URL) se aceptaba con HTTP remoto, credenciales o fragmento: la
 * caja arrancaba y mandaba las facturas en claro. Ahora el arranque se detiene con un mensaje.
 *
 * Barrido con semilla fija (sin fast-check: los ejemplos no lo tienen como dependencia).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { azar, entero, palabra, posListo, precio, uno } from './ayuda-pos';

/** Un puerto libre de 127.0.0.1. */
const puertoLibre = () => new Promise<number>((r) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address() as { port: number };
    s.close(() => r(port));
  });
});

const SEMILLA = 23_405;

describe('POS: cola de sincronización (3c05d87)', () => {
  it('B234: cada aviso lleva el estado del documento en su evento, aunque se haya anulado antes de enviar', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 25; caso++) {
      const pos = await posListo();
      const n = entero(r, 1, 6);
      const numeros: string[] = [];
      for (let i = 0; i < n; i++) {
        numeros.push((await pos.vender(`venta-${caso}-${i}-0000`, { lineas: [{ descripcion: palabra(r), cantidad: '1', precioUnitario: precio(r) }] })).documento.numero);
      }
      const anulados = numeros.filter(() => r() < 0.5);
      for (const numero of anulados) await pos.anular(numero, 'Error de digitación');
      const avisos: Array<{ evento: string; numero: string; estado: string }> = [];
      await pos.sincronizar(async (a: { evento: string; documento: { numero: string; estado: string } }) => {
        avisos.push({ evento: a.evento, numero: a.documento.numero, estado: a.documento.estado });
      });
      const esperado = [
        ...numeros.map((numero) => ({ evento: 'documento.emitido', numero, estado: 'EMITIDO' })),
        ...anulados.map((numero) => ({ evento: 'documento.anulado', numero, estado: 'ANULADO' })),
      ];
      expect([caso, avisos]).toEqual([caso, esperado]);
    }
  }, 120_000);

  it('B235: con una URL de sincronización sin HTTPS, con credenciales o con fragmento, la caja no arranca', async () => {
    // Ejemplo con barrido: es el arranque del proceso (servidor.ts con tsx), con un plazo por si arranca igual.
    const r = azar(SEMILLA);
    const paquete = fileURLToPath(new URL('../..', import.meta.url));
    const tsx = pathToFileURL(join(paquete, '..', '..', 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs')).href;
    for (let caso = 0; caso < 6; caso++) {
      const anfitrion = `${palabra(r)}.example`;
      const url = uno(r, [
        `http://${anfitrion}/avisos`, `https://usuario:clave@${anfitrion}/avisos`, `https://${anfitrion}/avisos#${palabra(r)}`,
        `http://127.0.0.1:${entero(r, 1024, 65_000)}/avisos`, `ftp://${anfitrion}/avisos`, `https://${palabra(r)}@${anfitrion}/`,
      ]);
      const dir = mkdtempSync(join(tmpdir(), 'fhn-reg-pos-'));
      const p = spawnSync(process.execPath, ['--import', tsx, 'src/servidor.ts'], {
        cwd: paquete, encoding: 'utf8', timeout: 15_000,
        env: { ...process.env, POS_DB: join(dir, 'pos.db'), POS_DEMO: '1', PUERTO: String(await puertoLibre()), POS_SINCRONIZAR_URL: url, POS_SINCRONIZAR_HTTP_PRUEBA: '' },
      });
      expect([url, p.stdout.includes('Caja en'), /POS_SINCRONIZAR_URL/.test(p.stderr), p.status !== 0]).toEqual([url, false, true, true]);
    }
  }, 180_000);
});
