'use server';

import { randomUUID } from 'node:crypto';
import { fhnDePrueba } from '../lib/fhn';
import { facturarVenta, type EstadoVenta } from '../lib/ventas';

export async function emitirVenta(_previo: EstadoVenta, datos: FormData): Promise<EstadoVenta> {
  const fhn = await fhnDePrueba().catch(() => null);
  if (!fhn) return { tipo: 'error', mensajes: ['No se pudo verificar el tenant de prueba.'], clave: String(datos.get('clave') ?? '') };
  return facturarVenta(fhn, datos, randomUUID);
}
