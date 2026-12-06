// Solo en el servidor: la llave de API nunca debe llegar al navegador. `server-only` hace fallar el build si
// un componente 'use client' importa este archivo (directa o indirectamente).
import 'server-only';
import { crearCliente } from '@factura-hn/cliente';
import { urlApi } from '../../url-api';

export async function fhnDePrueba(): Promise<ReturnType<typeof crearCliente>> {
  const llave = process.env.FHN_LLAVE;
  if (!llave) {
    throw new Error(
      'Falta FHN_LLAVE (llave de caja de la API). Con la API del repositorio en Docker, crea una de prueba: ' +
        'FHN_LLAVE=$(docker compose exec -T api factura-hn-api demo llave --solo-llave) en bash, o ' +
        '$env:FHN_LLAVE = docker compose exec -T api factura-hn-api demo llave --solo-llave en PowerShell.',
    );
  }
  const cliente = crearCliente({ url: urlApi(process.env.FHN_API_URL), llave, redirect: 'error' });
  await cliente.exigirTenantDePrueba();
  return cliente;
}
