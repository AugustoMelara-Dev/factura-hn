# Mini POS fuera de línea (SDK + SQLite)

La caja emite facturas sin internet: el SDK y la base (`node:sqlite`) viven en el mismo equipo. Requiere
Node 22.13 o más nuevo.

Desde la raíz del repositorio, en dos comandos:

```bash
pnpm install
POS_DEMO=1 pnpm --filter @factura-hn/ejemplo-pos-offline start   # compila el SDK y abre http://127.0.0.1:3000
```

En PowerShell, el segundo comando es:

```powershell
$env:POS_DEMO = '1'; pnpm --filter @factura-hn/ejemplo-pos-offline start
```

`$env:` deja la variable puesta en esa terminal hasta cerrarla.

Si el puerto 3000 está ocupado, usa otro con `PUERTO` (`PUERTO=3005 POS_DEMO=1 pnpm --filter @factura-hn/ejemplo-pos-offline start`; en PowerShell,
`$env:PUERTO = '3005'`).

La base queda en `examples/pos-offline/pos.db` (`POS_DB` para cambiarla). Al volver a arrancar, la caja sigue
con su CAI y su numeración: el CAI ficticio solo se registra la primera vez. Para empezar de cero, borra
`pos.db`.

`POS_DEMO=1` registra un **CAI ficticio** (sin validez fiscal). Con tus datos reales: `POS_EMISOR=emisor.json`,
`POS_PUNTO=001` y registra el CAI de tu resolución con `registrarAutorizacion(pos.almacen, …)`.

Qué muestra (`src/pos.ts`):

- **Sin duplicados.** El navegador genera una clave por venta y la conserva hasta tener respuesta. La clave se
  guarda con `alEmitir`, en la misma transacción que el documento: un reintento devuelve la misma factura y una
  venta rechazada no consume número.
- **Cola de salida.** Lo emitido y lo anulado (`alAnular`) entra a `pos_salida` en la misma transacción.
  Cada evento conserva la instantánea del documento que corresponde a su estado: los reintentos llevan el
  mismo `id` y contenido, aunque la factura se anule mientras está pendiente. Las bases anteriores se
  actualizan al arrancar y sus filas pendientes reconstruyen la instantánea del evento antes del primer
  envío con esta versión. Se preservan los ids y las marcas de entrega. El receptor debe deduplicar por `id`.
- **Estado del CAI** con las alertas de vencimiento y de fin de rango (Arts. 59 y 62).
- **Anulación** (Art. 41): `POST /api/documentos/{numero}/anular`.

El servidor escucha solo en 127.0.0.1 y no tiene usuarios: es la caja de un solo equipo. Para que otra
página abierta en el navegador no pueda emitir ni anular, acepta solo `Host` 127.0.0.1/localhost con su
puerto, `Origin` propio y POST con `application/json`. Una clave reutilizada con otra venta da
`CLAVE_VENTA_USADA` (no devuelve el ticket anterior). Para varias cajas
en red usa la API (`docs/api.md`).

Configura `POS_SINCRONIZAR_URL` con la URL HTTPS directa de la oficina central. El POS envía en orden y
deja pendientes las entregas desde el primer fallo, incluidas las redirecciones. Para probar un receptor
local sin TLS, configura `POS_SINCRONIZAR_HTTP_PRUEBA=1` y usa una URL `http://127.0.0.1` o `http://[::1]`
con el puerto del receptor: la excepción solo permite enviar documentos de prueba.

Documentación: [fuera de línea](https://augustomelara-dev.github.io/factura-hn/guias/fuera-de-linea/).
