# Colecciones de Bruno y Postman

Generadas de `packages/api/openapi.json` con `pnpm colecciones` (script `generar.mjs`; los cuerpos de ejemplo,
con datos ficticios, están en `ejemplos.mjs`). No edites `bruno/` ni `postman/` a mano: la CI las regenera y falla
si no coinciden con las versionadas.

- `bruno/`: colección de Bruno (formato `.bru`), un archivo `<operationId>.bru` por operación, la carpeta
  `primera-factura` (sesión, emitir y PDF, con pruebas) y el entorno `demo`.
- `postman/`: la misma colección en formato Postman v2.1 y el entorno `demo`.

«Emitir la factura» en **Primera factura** verifica `GET /v1/sesion` antes de cada POST, incluso al ejecutar
solo ese paso. Usa la misma llave `fhn_test_` en ambas solicitudes y cancela la emisión si el tenant no
está en modo de prueba, si la sesión no puede emitir o si no se puede verificar.

**Postman:** antes de pegar o usar la llave de prueba, desactiva **Automatically follow redirects** en
**Settings → General** y mantenlo desactivado mientras uses la colección. Desactivarlo solo en «Emitir la
factura» no basta: el GET de comprobación usa el ajuste global. Usa una versión con `pm.execution.skipRequest()`.
Si prefieres no cambiar el ajuste global, usa «Emitir la factura» en Bruno: su GET usa `maxRedirects: 0`.

Cómo usarlas, y cómo generar un cliente en Python u otro lenguaje: sección «Colecciones de Bruno y Postman, y
clientes en otros lenguajes» de [docs/api.md](../docs/api.md).

Correr la primera factura con la CLI de Bruno, con la API en marcha y una llave de caja del demo en `FHN_LLAVE`
(el entorno `demo` la lee de ahí, o de `bruno/.env`, que git ignora; así no pasa por la línea de órdenes):

```bash
export FHN_LLAVE=$(docker compose exec -T api factura-hn-api demo llave --solo-llave)
pnpm --filter @factura-hn/colecciones bruno
```

Al regenerar, `generar.mjs` reemplaza y borra solo lo suyo: los `.bru` de las carpetas, `bruno.json`,
`environments/demo.bru` y los dos archivos de `postman/`. Tus otros entornos (`bruno/environments/*.bru`), tu
`bruno/.env` y otros archivos de `postman/` se conservan. Una solicitud propia guardada dentro de `bruno/` sí se
borra: guárdala en otra colección.
