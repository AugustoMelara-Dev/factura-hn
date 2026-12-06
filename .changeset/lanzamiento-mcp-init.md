---
"@factura-hn/mcp": minor
---

`init --demo` dice qué hizo y qué pegar, paso por paso, y `init` sin bandera sugiere primero el modo de prueba. Cada
error trae su solución (si no tiene una propia, la del SDK), y los errores de arranque dicen qué cambiar en la
configuración del cliente. La consola de la API crea un token del MCP para una caja con
`factura-hn-api llave crear <tenant> --rol caja --caja 000-001 --mcp`: se usa como Bearer en `/mcp` o, en ChatGPT y
otros clientes que solo aceptan una URL, en `/mcp/<token>`. El README nombra el binario `factura-hn-mcp` y cómo usarlo
con el paquete instalado en el proyecto. Por HTTP, una llave de caja emite en su propia caja.

**Cambio incompatible:** la ruta `/mcp/<token>` está apagada por defecto; el servidor HTTP del MCP la acepta con
`FHN_MCP_URL_LEGADA=1` (ver la revisión de seguridad del MCP).
