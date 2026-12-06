/**
 * Secretos de webhook en reposo: una base local con `plano:` se recifra al pasar a un modo con clave; `crearApp`
 * falla cerrado si el modo no es local y el cofre no cifra.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { crearApp } from '../src/app';
import { recifrarSecretosWebhook } from '../src/servidor';
import { CofreSecretos } from '../src/webhooks';
import { cerrarPool, cliente, poolPrueba, ROL, tenantListo, URL_PG } from './ayuda';

const conBase = describe.skipIf(!URL_PG);
afterAll(cerrarPool);

conBase('secretos de webhook en reposo', () => {
  it('recifra los secretos plano: con la clave configurada y deja de haberlos', async () => {
    const t = await tenantListo();
    const appLocalSinCofre = crearApp({ pool: t.pool, modo: 'local', rol: ROL, registrar: () => undefined });
    const admin = cliente(appLocalSinCofre, t.llaveAdmin);
    const alta = await admin('POST', '/v1/webhooks', { url: 'http://127.0.0.1:9/plano', eventos: ['documento.emitido'] });
    expect(alta.status).toBe(201);
    const { webhook, secreto } = (await alta.json()) as { webhook: { id: string }; secreto: string };
    const antes = (await t.pool.query('SELECT secreto FROM api_webhooks WHERE id = $1', [webhook.id])).rows[0].secreto as string;
    expect(antes.startsWith('plano:')).toBe(true);

    const cofre = new CofreSecretos(Buffer.alloc(32, 7).toString('base64'));
    expect(await recifrarSecretosWebhook(t.pool, cofre)).toBeGreaterThanOrEqual(1);
    const despues = (await t.pool.query('SELECT secreto FROM api_webhooks WHERE id = $1', [webhook.id])).rows[0].secreto as string;
    expect(despues.startsWith('gcm:')).toBe(true);
    expect(cofre.leer(despues)).toBe(secreto);
    expect((await t.pool.query('SELECT fhn_api_hay_secretos_planos() AS hay')).rows[0].hay).toBe(false);
    // Una segunda pasada no tiene nada que hacer.
    expect(await recifrarSecretosWebhook(t.pool, cofre)).toBe(0);
  });

  it('crearApp falla cerrado fuera del modo local si el cofre no cifra', async () => {
    const pool = await poolPrueba();
    expect(() => crearApp({ pool, modo: 'alojado', rol: ROL })).toThrow(/cofre|FHN_CLAVE_CIFRADO/i);
    expect(() => crearApp({ pool, modo: 'demo', rol: ROL })).toThrow(/cofre|FHN_CLAVE_CIFRADO/i);
    expect(() => crearApp({ pool, modo: 'local', rol: ROL })).not.toThrow();
  });
});
