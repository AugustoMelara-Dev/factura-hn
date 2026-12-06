---
"@factura-hn/cliente": minor
"@factura-hn/mcp": minor
---

Revisión de seguridad de la API REST, del cliente y del MCP.

**Cambios incompatibles de la API REST** (la imagen de Docker, que `@factura-hn/cliente` consume):

- **Lecturas de una caja:** una llave de caja lee solo los documentos, las autorizaciones y el libro de ventas de
  su punto de emisión.
  - `GET /v1/documentos/{numero}` de otro punto da 404.
  - Un `identificador` de otro punto da 403 `CAJA_NO_AUTORIZADA`.
  - Una llave de caja sin punto completo recibe 403 `CAJA_SIN_PUNTO`.

  Antes leía todo el tenant: para consultar otras cajas, usa una llave admin.
- **Notas entre cajas:** una caja no emite notas sobre un documento de otro punto. El rechazo no consume número.
- **Límites:**
  - El límite de solicitudes también es por tenant y suma todas sus llaves.
  - Un tenant tiene a lo sumo 100 llaves activas y 100 webhooks.
  - La lista de documentos admite 2 consultas a la vez por llave y 4 por tenant.
  - Se renderizan a lo sumo 2 PDF a la vez; los demás reciben 503 `PDF_SATURADO`.
- **Paginación:** las listas de llaves, webhooks y autorizaciones se paginan con `limite` y `cursor`.
- **Arranque:**
  - Fuera del modo local, la API no arranca sin cofre cifrante (`FHN_CLAVE_CIFRADO`).
  - La cabecera de IP de un proxy solo se cree si la conexión viene de una red de `FHN_IP_CLIENTE_REDES`.
  - En modo demo, la API se niega a migrar una base con datos reales.

Además, en la API:

- **Idempotencia:**
  - La misma `Idempotency-Key` en dos cajas da un documento a cada una.
  - Los reintentos simultáneos con el rango casi agotado devuelven todos el documento ganador.
- **PDF:** el mismo PDF pedido varias veces se renderiza una sola vez.
- **Webhooks:**
  - Tras desactivar un webhook o su tenant, no sale nada más.
  - Tras rotar el secreto, todo se firma con el nuevo.
  - Reclamar una entrega no cambia su calendario de reintentos.
- **Cabeceras:** toda respuesta lleva `X-Frame-Options: DENY`. Un 401 o 413 no publica el modo del tenant ni la
  cuota de la llave.

**Cliente:** valida las respuestas de la API. Con la opción `redirect`, ninguna solicitud ni descarga sigue
redirecciones. Tipos nuevos de la paginación (`limite`, `cursor`) de llaves, webhooks y autorizaciones.

**Cambios incompatibles del MCP:**

- **Token en la URL:** por HTTP, la ruta con el token en la URL (`/mcp/<token>`) ya no abre sesión por defecto:
  responde 404. Antes estaba siempre activa. `FHN_MCP_URL_LEGADA=1` la habilita, solo para tokens de llaves de caja.
  Para migrar sin habilitarla, conecta a `/mcp` y manda el último segmento de la URL como
  `Authorization: Bearer <token>`. ChatGPT, que solo acepta una URL, necesita `FHN_MCP_URL_LEGADA=1`.
- **Confirmación al emitir:** emitir una factura o una nota de crédito real pide confirmación al usuario
  (elicitación). En un cliente que no la ofrece, se niega salvo con `FHN_MCP_PERMITIR_EMISIONES_SIN_CONFIRMACION=1`.
  Una llamada cancelada mientras espera la confirmación no escribe.

Además, en el MCP:

- **Sesiones:**
  - Una sesión deja de servir si la API revoca la llave o le cambia el alcance.
  - Una sesión inactiva se descarta aunque no haya pasado el barrido.
  - Las aperturas simultáneas no superan el máximo de sesiones.
- **Validaciones contra la API:** tienen plazo y tope (`FHN_MCP_MAX_VALIDACIONES`,
  `FHN_MCP_VALIDACIONES_POR_IP`, `FHN_MCP_VALIDACION_TIMEOUT_MS`). Los rechazos por dirección también tienen tope.
- **Errores:** el MCP no reenvía al cliente el mensaje de un rechazo de la API ni el de un error interno.
- **Confirmación:** su texto no lleva caracteres bidireccionales ni etiquetas.
- **Idempotencia:** la misma clave en dos puntos de emisión da un documento en cada uno.
