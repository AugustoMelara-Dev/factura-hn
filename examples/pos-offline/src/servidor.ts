/**
 * Arranca la caja en http://127.0.0.1:3000 con la base SQLite en POS_DB (por defecto ./pos.db).
 *
 *   POS_EMISOR=emisor.json   datos del emisor (RTN, razón social, direcciones, teléfono, correo)
 *   POS_PUNTO=001            punto de emisión de esta caja (POS_ESTABLECIMIENTO=000)
 *   POS_DEMO=1               registra un CAI FICTICIO (sin validez fiscal) para probar
 *   POS_SINCRONIZAR_URL=…    cada 30 s envía lo emitido y anulado (POST JSON) cuando hay conexión
 *
 * Solo escucha en 127.0.0.1: la caja y el POS son el mismo equipo.
 */
import { createServer } from 'node:http';
import { prepararCaja } from './arranque';
import { prepararEnvio } from './pos';

const env = process.env;
const enviar = env.POS_SINCRONIZAR_URL ? prepararEnvio(env.POS_SINCRONIZAR_URL, env.POS_SINCRONIZAR_HTTP_PRUEBA === '1') : null;
const { pos, puerto, demoRegistrado } = await prepararCaja(env);
if (demoRegistrado) console.log('DEMO: CAI ficticio registrado. Los documentos no tienen validez fiscal.');
else if (env.POS_DEMO === '1') console.log('DEMO: la caja ya tiene el CAI ficticio; la numeración sigue donde quedó.');

createServer((req, res) => void pos.manejador(req, res)).listen(puerto, '127.0.0.1', () => console.log(`Caja en http://127.0.0.1:${puerto}`));

if (enviar) {
  setInterval(() => {
    void pos.sincronizar(enviar)
      .then((n) => { if (n) console.log(`Sincronizados: ${n}`); })
      .catch(() => console.error('No se pudo consultar la cola de sincronización.'));
  }, 30_000).unref();
}
