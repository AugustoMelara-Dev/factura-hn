/**
 * Regresiones de 5a7a2cd: las entregas reclamadas juntas usaban la URL, el secreto y el estado leídos al reclamarlas
 * (enviaban a webhooks desactivados después del reclamo, firmaban con un secreto ya rotado y seguían con un tenant
 * desactivado), y
 * con un cofre cifrante una entrega con secreto `plano:` se firmaba y enviaba igual.
 *
 * El cambio ocurre dentro del `fetch` falso, durante el envío número `k`: así cae entre el reclamo y los envíos
 * siguientes del mismo reclamo (`paralelas: 1`, hasta 50 entregas por reclamo).
 */
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { crearApp } from '../../src/app';
import { CofreSecretos, despacharWebhooks, verificarFirmaWebhook } from '../../src/webhooks';
import { cerrarPool, cliente, poolPrueba, ROL, tenantListo, URL_PG, venta } from '../ayuda';

afterAll(cerrarPool);
const LARGO = 600_000;
const COFRE = new CofreSecretos(Buffer.alloc(32, 9).toString('base64'));
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- cuerpos JSON de la API sin tipar en la prueba
const json = async (r: Response) => (await r.json()) as any;
type Envio = { url: string; cuerpo: string; firma: string | null };

/** Tenant con un webhook y `n` entregas pendientes. */
async function conPendientes(n: number) {
  const t = await tenantListo({ ...SIN_LIMITES, cofre: COFRE });
  const url = `http://127.0.0.1:9/r5a7a2cd-${t.tenant}`;
  const alta = await json(await t.admin('POST', '/v1/webhooks', { url, eventos: ['documento.emitido'] }));
  for (let i = 0; i < n; i++) expect((await t.admin('POST', '/v1/documentos', venta(`${i + 1}.00`), { 'idempotency-key': randomUUID() })).status).toBe(201);
  return { ...t, url, id: (alta.webhook?.id ?? alta.id) as string, secreto: alta.secreto as string };
}
async function despachar(tenant: string, alEnviar: (e: Envio, numero: number) => Promise<void>) {
  const envios: Envio[] = [];
  const fetchFalso = (async (url: string, init: RequestInit) => {
    const e = { url, cuerpo: String(init.body), firma: new Headers(init.headers).get('x-facturahn-firma') };
    envios.push(e);
    await alEnviar(e, envios.length);
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  const pool = await poolPrueba();
  await despacharWebhooks({ pool, rol: ROL, cofre: COFRE, permitirRedInterna: true, fetch: fetchFalso, soloTenants: [tenant], paralelas: 1, lote: 50 } as Parameters<typeof despacharWebhooks>[0]);
  return envios;
}

describe.skipIf(!URL_PG)('5a7a2cd: cada envío usa la configuración vigente', () => {
  it('B172: tras desactivar el webhook no sale nada más de lo reclamado; tras rotar el secreto, todo se firma con el nuevo', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 5 }), fc.integer({ min: 1, max: 4 }), fc.constantFrom('desactivar', 'rotar'), async (n, kBruto, cambio) => {
        const k = Math.min(kBruto, n - 1);
        const t = await conPendientes(n);
        let nuevo: string | null = null;
        const envios = await despachar(t.tenant, async (_e, numero) => {
          if (numero !== k) return;
          if (cambio === 'desactivar') expect((await t.admin('DELETE', `/v1/webhooks/${t.id}`)).status).toBe(200);
          else {
            const r = await t.admin('POST', `/v1/webhooks/${t.id}/rotar-secreto`, { graciaHoras: 0 });
            expect(r.status).toBe(200);
            nuevo = (await json(r)).secreto;
          }
        });
        if (cambio === 'desactivar') expect(envios).toHaveLength(k);
        else {
          expect(envios).toHaveLength(n);
          for (const e of envios.slice(k)) {
            expect(verificarFirmaWebhook(e.cuerpo, e.firma, nuevo!)).toBe(true);
            expect(verificarFirmaWebhook(e.cuerpo, e.firma, t.secreto)).toBe(false);
          }
        }
      }),
      { seed: 172, numRuns: 8 },
    );
  }, LARGO);

  it('B173: tras desactivar el tenant no sale nada más de lo ya reclamado', async () => {
    const pool = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 5 }), fc.integer({ min: 1, max: 4 }), async (n, kBruto) => {
        const k = Math.min(kBruto, n - 1);
        const t = await conPendientes(n);
        const envios = await despachar(t.tenant, async (_e, numero) => {
          if (numero !== k) return;
          const c = await pool.connect();
          try {
            await c.query('BEGIN');
            await c.query("SELECT set_config('factura_hn.tenant', $1, true)", [t.tenant]);
            await c.query('UPDATE api_tenants SET activo = false WHERE tenant = $1', [t.tenant]);
            await c.query('COMMIT');
          } finally {
            c.release();
          }
        });
        expect(envios).toHaveLength(k);
      }),
      { seed: 173, numRuns: 6 },
    );
  }, LARGO);

  it('B175: con un cofre cifrante, una entrega cuyo secreto quedó en claro (`plano:`) no se firma ni se envía', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }), async (planos) => {
        const t = await tenantListo({ ...SIN_LIMITES, cofre: COFRE });
        // La misma empresa, con una app sin clave de cifrado: guarda el secreto con el prefijo `plano:`.
        const sinClave = cliente(crearApp({ pool: t.pool, modo: 'local', rol: ROL, registrar: () => undefined, ...SIN_LIMITES, cofre: new CofreSecretos(null) }), t.llaveAdmin);
        const urls = planos.map((_, i) => `http://127.0.0.1:9/b175-${t.tenant}-${i}`);
        for (let i = 0; i < planos.length; i++) {
          const r = await (planos[i] ? sinClave : t.admin)('POST', '/v1/webhooks', { url: urls[i], eventos: ['documento.emitido'] });
          expect(r.status).toBe(201);
        }
        expect((await t.admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
        const envios = await despachar(t.tenant, async () => undefined);
        urls.forEach((url, i) => expect(envios.filter((e) => e.url === url).length, url).toBe(planos[i] ? 0 : 1));
      }),
      { seed: 175, numRuns: 8 },
    );
  }, LARGO);
});
