# Seguridad

Gracias por cuidar a quienes facturan con factura-hn.

## Versiones con soporte

Recibe correcciones de seguridad la versión más reciente publicada (0.x). Actualiza a ella antes de reportar.

## Reportar una vulnerabilidad

**No abras un issue público.** Repórtala en privado: pestaña **Security** del repositorio →
[**Report a vulnerability**](https://github.com/AugustoMelara-Dev/factura-hn/security/advisories/new). Solo la ven
quienes mantienen el proyecto.

Cuéntanos qué parte afecta (SDK, CLI, adaptadores, API, cliente, MCP, ejemplos), cómo reproducirla y qué
permite hacer. Usa datos ficticios, nunca los de un contribuyente real.

- Confirmamos que lo recibimos en 3 días hábiles.
- En 10 días hábiles te decimos si lo aceptamos y cómo lo vamos a corregir.
- Publicamos la corrección con un aviso (GHSA) y te damos crédito, si quieres.

## Lo que más nos interesa

- Fugas entre tenants en la API (RLS), autenticación y llaves, idempotencia.
- Cualquier forma de consumir, saltar o repetir un correlativo, o de modificar un documento emitido.
- Firma de webhooks y SSRF en sus destinos.
- Inyección (SQL, HTML del documento impreso, fórmulas en CSV) e instrucciones inyectadas a un asistente de IA
  a través del MCP.

## Fuera de alcance

- La configuración de tu propio servidor (TLS, contraseñas de la base, respaldos): ver
  `docs/autoalojamiento.md`.
- Un dueño de la base o DBA con acceso de escritura: `fhn_eventos` y `api_bitacora` son de solo agregar para el
  rol de la aplicación (sin `UPDATE` ni `DELETE`, con disparadores), pero el dueño de las tablas puede desactivar
  esos disparadores o editar filas. Si el DBA está en tu modelo de amenaza, replica la bitácora a un destino
  WORM o verifica una cadena de hashes fuera de la base.
- Una regla fiscal que no cuadra: abre un issue con la plantilla «Una regla fiscal que no cuadra».
