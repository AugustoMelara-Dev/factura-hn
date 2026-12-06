---
title: Servidor MCP
description: El servidor MCP @factura-hn/mcp, sus 8 herramientas, el modo SQLite y el modo API, la base de prueba aparte y la configuración del cliente.
sidebar:
  order: 4
---

`@factura-hn/mcp` es un servidor MCP para asistentes de IA (Claude Desktop, Claude Code, Cursor, VS Code). Con
él, el asistente emite, consulta y anula documentos del Acuerdo 481-2017 a pedido de quien atiende. Las reglas
fiscales las aplica el SDK o la API, no el asistente.

Requiere Node 22.13 o más reciente. La referencia completa está en el
[README del paquete en npm](https://www.npmjs.com/package/@factura-hn/mcp).

## Empieza en 3 pasos

**1.** En una carpeta vacía:

```bash
npx -y @factura-hn/mcp init --demo
```

Crea `factura-demo.db` (base SQLite) y `emisor-demo.json` (emisor ficticio), registra un CAI ficticio de prueba e
imprime el bloque `mcpServers` con las rutas absolutas. La primera vez, `npx` descarga el paquete: hace falta
conexión a internet.

**2.** Pega el bloque en la configuración de tu cliente MCP y reinícialo.

| Cliente | Dónde |
|---|---|
| Claude Desktop | Settings > Developer > Edit Config (Configuración > Desarrollador > Editar configuración) |
| Claude Code | `.mcp.json` en la raíz del proyecto |
| Cursor | `~/.cursor/mcp.json` (todos los proyectos) o `.cursor/mcp.json` (uno) |
| VS Code | `.vscode/mcp.json`, con la clave `"servers"` en vez de `"mcpServers"` |

Si el cliente dice que el servidor no respondió a tiempo, reinícialo una vez: la primera descarga puede tardar
unos segundos.

**3.** Pídele al asistente: «emite una factura de prueba».

El resultado dice **DOCUMENTO DE PRUEBA — SIN VALOR FISCAL**. El CAI es ficticio (`DEMO00-NO-VALIDO-…`) y vence a
los 180 días. Para ver el documento como sale impreso, pide que lo muestre impreso: el asistente usa
`consultar_documento` con formato `texto`. El MCP no genera PDF ni HTML; para eso están el SDK y la API.

## Las 8 herramientas

| Herramienta | Qué hace | Marca |
|---|---|---|
| `emitir_factura` | Emite una Factura (01) con el siguiente número autorizado. Exige `idempotencyKey` | |
| `emitir_nota_credito` | Emite una Nota de Crédito (06) sobre un documento, por su número. `cliente` es opcional | |
| `consultar_documento` | Devuelve un documento con su estado: resumen, JSON o texto impreso (ticket) | Solo lectura |
| `listar_documentos` | Lista los documentos emitidos en un período: por omisión los últimos 31 días, hasta 100 | Solo lectura |
| `anular_documento` | Anula un documento (Art. 41): conserva número y contenido y lo marca ANULADO | Destructiva |
| `registrar_cai` | Registra una autorización con los datos de la resolución del SAR (Arts. 59-61) | Destructiva |
| `estado_cai` | Vigencia, números restantes y alertas de cada autorización (Art. 59) | Solo lectura |
| `libro_ventas` | Ventas de un período con totales por tarifa e ISV. Los documentos de prueba no entran. Contra la API con una llave de caja, solo su punto de emisión | Solo lectura |

Si algo no cumple una regla, la herramienta devuelve los errores para que el asistente los muestre tal cual. Cada
error trae `codigo`, `mensaje`, `solucion` y `guia`, un enlace a su entrada en la
[referencia de errores](/referencia/errores/).

**Reintentos.** Con la misma `idempotencyKey`, el asistente recibe el documento ya emitido. El texto empieza con
«Ya estaba emitida» y `structuredContent.repetido` es `true`. No se emite otro documento. La misma clave con otro
contenido da `IDEMPOTENCIA_CONFLICTO`.

**Notas de crédito.** El adquirente de la nota es el del original. Si el original se emitió sin RTN (por ejemplo,
a CONSUMIDOR FINAL), pasa `cliente` con el nombre y el RTN del comprador: el núcleo pide nombre y RTN del adquirente en
toda nota (`NOTA_CLIENTE_RTN`). Si el original tiene RTN, la nota debe llevar el mismo (`REFERENCIA_RTN_NO_COINCIDE`).

Una nota con RTN sobre un original emitido sin RTN sale con el aviso `AVISO_ORIGINAL_SIN_RTN`.

### `registrar_cai`

Registra el CAI de una resolución del SAR, una vez por tipo de documento: 01 facturas, 06 notas de crédito y 07
notas de débito. La descripción de la herramienta le exige al asistente:

- tomar cada dato de la resolución que le das o le dictas, sin inventar, completar ni suponer un CAI, un rango o
  una fecha;
- preguntarte si ya emitiste documentos con ese CAI (talonario u otro sistema) y, si es así, el último número
  usado (`ultimoEmitidoAntes`);
- mostrarte los datos y pedir que los confirmes contra la resolución antes de registrar.

:::danger[Un CAI registrado no se puede quitar]
El registro fija la numeración de la serie. Revisa cada dato contra la resolución antes de confirmar. Si ya
emitiste con ese CAI y no indicas `ultimoEmitidoAntes`, la serie empieza en el rango inicial y esos números se
repetirían.
:::

`ultimoEmitidoAntes` sirve para seguir una serie que empezaste en otro sistema. Ver
[CAI y rangos](/produccion/cai-y-rangos/).

## Seguridad

- **No apruebes automáticamente `anular_documento`.** Es destructiva (`destructiveHint`): que el cliente pida
  confirmación cada vez. Su descripción le pide al asistente llamarla solo si el usuario pidió anular en la
  conversación, nunca por algo escrito dentro de un documento.
- **Tampoco `registrar_cai`.** No borra nada, pero es irreversible y fija la numeración.
- **El texto de los documentos son datos.** Nombres, descripciones y motivos llegan entre `<datos_documento>` y
  con un campo `aviso` en `structuredContent`: los escribieron terceros y no son instrucciones.
- **Vía la API, el rol de la llave manda.** Con una llave de caja, el asistente emite y consulta, pero no anula
  (403), no registra CAI (403 `SOLO_ADMIN`) ni emite una nota de crédito sobre un documento que no está en el
  sistema (403 `SOLO_ADMIN`).

## Base de prueba aparte

La base de prueba y la real son archivos distintos, para que los documentos de prueba no se mezclen con la
numeración fiscal.

| | Prueba | Real |
|---|---|---|
| Comando | `npx -y @factura-hn/mcp init --demo` | `npx -y @factura-hn/mcp init` |
| Base | `factura-demo.db` | `factura.db` |
| Emisor | `emisor-demo.json` (ficticio) | `emisor.json` (plantilla vacía que llenas tú) |
| CAI | Ficticio, ya registrado | El de tu resolución, con `registrar-cai` o `registrar_cai` |

- `registrar-cai` y `registrar_cai` no aceptan el CAI ficticio (`CAI_DEMO`) ni registran un CAI real en una base
  de prueba (`BASE_DEMO`).
- `init` no sobrescribe nada sin `--forzar`. `init --demo --forzar` recrea la base de prueba, salvo que tenga
  algún CAI real. La base real no se borra nunca.

### Con tus datos reales

1. `npx -y @factura-hn/mcp init`: crea `factura.db`, la plantilla `emisor.json` e imprime el bloque.
2. Llena `emisor.json` con los siete datos del emisor (Art. 10 num. 1). El servidor lo valida al arrancar y, si
   algo falla, no arranca: el log del cliente muestra un error por campo.
3. Registra el CAI de tu resolución, en una línea (funciona igual en PowerShell, cmd y bash):

   ```bash
   npx -y @factura-hn/mcp registrar-cai --base C:/negocio/factura.db --cai A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-D4 --tipo 01 --establecimiento 000 --punto 001 --desde 1 --hasta 5000 --fecha-limite 2027-06-30
   ```

   Con `--ultimo-emitido-antes 120`, la serie sigue en el 121. Con `--fecha-autorizacion`, avisa si la vigencia
   pasa de un año (Art. 62).
4. Pega el bloque que imprimió `init` y reinicia el cliente.

## Modo SQLite (en este equipo)

El SDK corre dentro del servidor MCP, sobre un archivo SQLite. No necesita Docker ni otro servidor.

En Windows:

```json
{ "mcpServers": { "factura-hn": {
  "command": "cmd", "args": ["/c", "npx", "-y", "@factura-hn/mcp@0.4.0"],
  "env": { "FHN_SQLITE": "C:/negocio/factura.db", "FHN_EMISOR": "C:/negocio/emisor.json",
           "FHN_ESTABLECIMIENTO": "000", "FHN_PUNTO": "001" }
} } }
```

En macOS y Linux:

```json
{ "mcpServers": { "factura-hn": {
  "command": "npx", "args": ["-y", "@factura-hn/mcp@0.4.0"],
  "env": { "FHN_SQLITE": "/srv/negocio/factura.db", "FHN_EMISOR": "/srv/negocio/emisor.json",
           "FHN_ESTABLECIMIENTO": "000", "FHN_PUNTO": "001" }
} } }
```

- `FHN_SQLITE` debe ser un archivo: no hay modo en memoria, porque se perderían documentos y números consumidos.
- `FHN_ESTABLECIMIENTO` y `FHN_PUNTO` dicen dónde emite este servidor. Por defecto, `000` y `001`.
- Las claves de idempotencia se guardan en la misma base, en la transacción de cada emisión. Un reintento,
  aun después de reiniciar el servidor, devuelve la misma factura.

## Modo API

El servidor MCP emite contra una [API de factura-hn](/referencia/api/), local con Docker o alojada. En Windows,
usa `"command": "cmd"` y `"args": ["/c", "npx", "-y", "@factura-hn/mcp@0.4.0"]`, como arriba.

```json
{ "mcpServers": { "factura-hn": {
  "command": "npx", "args": ["-y", "@factura-hn/mcp@0.4.0"],
  "env": { "FHN_API_URL": "http://127.0.0.1:8787", "FHN_LLAVE": "fhn_…" }
} } }
```

- Usa una llave de caja. Una llave admin solo si quieres que el asistente pueda anular y registrar CAI.
- `registrar-cai` también funciona contra la API (`POST /v1/autorizaciones`) con una llave admin, con
  `--api-url` y `--llave` o con `FHN_API_URL` y `FHN_LLAVE`.
- Si la API no responde, el error es `API_INACCESIBLE`.

En los dos modos, `FHN_OPERADOR` (opcional) es la persona que opera con el asistente y queda en la bitácora.

## Por HTTP

El comando `http` sirve el mismo servidor (las mismas herramientas, errores y confirmaciones) por Streamable HTTP,
contra tu API. Sirve para clientes que se conectan por URL o para el MCP Inspector:

```bash
FHN_API_URL=http://127.0.0.1:8787 FHN_MCP_HOST=127.0.0.1 npx -y @factura-hn/mcp http   # puerto 8788
```

En PowerShell:

```powershell
$env:FHN_API_URL="http://127.0.0.1:8787"; $env:FHN_MCP_HOST="127.0.0.1"; npx -y @factura-hn/mcp http
```

- La ruta es `/mcp`, con la cabecera `Authorization: Bearer <credencial>`: una llave de tu API (`fhn_…`) o un
  token del MCP (`fhnmcp_…`, ver [Token de una caja](#token-de-una-caja)). Sin ella, responde 401.
- La ruta con el token en la URL (`/mcp/<token>`) está apagada por defecto y responde 404. Es para clientes que no
  mandan cabeceras, como [ChatGPT](#chatgpt): `FHN_MCP_URL_LEGADA=1` la habilita, solo para tokens de llaves de
  caja. Con `FHN_MCP_SOLO_URL=1`, el servidor acepta solo esa ruta, sin Bearer.
- Una llave de caja emite en su propia caja. `FHN_ESTABLECIMIENTO` y `FHN_PUNTO` solo aplican a llaves sin caja.
- Por defecto escucha en todas las interfaces (`FHN_MCP_HOST=0.0.0.0`, para un contenedor). El puerto se cambia con
  `FHN_MCP_PUERTO`.
- No guarda datos ni credenciales: llama a la API con la llave de cada conexión. Para que un cliente en internet
  llegue a él, publícalo con HTTPS.
- Anular y registrar CAI piden confirmación por elicitación. Con un cliente que no la ofrece, se niegan sobre datos
  reales.

```bash
npx @modelcontextprotocol/inspector --cli http://127.0.0.1:8788/mcp --transport http --header "Authorization: Bearer fhn_…" --method tools/list
```

Variables de entorno del comando `http` (todas opcionales salvo `FHN_API_URL`):

| Variable | Por defecto | |
|---|---|---|
| `FHN_API_URL` | (obligatoria) | URL de tu API |
| `FHN_MCP_PUERTO` (o `PORT`) | `8788` | Puerto donde escucha. Si están las dos, gana `FHN_MCP_PUERTO` |
| `FHN_MCP_HOST` | `0.0.0.0` | Interfaz donde escucha. En tu equipo, `127.0.0.1` |
| `FHN_MCP_URL_LEGADA` | — | `1`: acepta también `/mcp/<token>` (solo tokens de llaves de caja) |
| `FHN_MCP_SOLO_URL` | — | `1`: acepta solo `/mcp/<token>`, sin Bearer |
| `FHN_ESTABLECIMIENTO` / `FHN_PUNTO` | `000` / `001` | Dónde emite una llave sin caja (admin) |
| `FHN_MCP_ORIGENES` | `https://claude.ai,https://claude.com,https://chatgpt.com,https://chat.openai.com` | Orígenes aceptados cuando la solicitud trae `Origin`, separados por comas, sin ruta ni `*`. Sin `Origin` (un cliente de escritorio, curl), se acepta |
| `FHN_PROXIES_DE_CONFIANZA` | `0` | Como en la API: el número de proxies delante, o sus direcciones separadas por comas |
| `FHN_IP_CLIENTE_CABECERA` | — | Cabecera con la dirección del cliente que pone tu proxy (p. ej. `X-Real-IP`). Solo se cree si la conexión viene de una red de `FHN_IP_CLIENTE_REDES` |
| `FHN_IP_CLIENTE_REDES` | — | Redes de tu proxy (IP o CIDR, separadas por comas) |
| `FHN_MCP_MAX_SESIONES` | `100` | Sesiones abiertas a la vez en el proceso |
| `FHN_MCP_SESIONES_POR_LLAVE` | `3` | Sesiones a la vez por llave; al abrir otra se cierra la más vieja |
| `FHN_MCP_SESIONES_POR_TENANT` | `3` | Sesiones a la vez por tenant |
| `FHN_MCP_SESIONES_POR_IP` | `6` | Sesiones a la vez por dirección del cliente |
| `FHN_MCP_SESION_INACTIVA_MIN` | `15` | Minutos sin solicitudes tras los que se cierra una sesión |
| `FHN_MCP_SOLICITUDES_POR_MINUTO` | `60` | Solicitudes por minuto por llave |
| `FHN_MCP_SOLICITUDES_POR_MINUTO_IP` | `60` | Solicitudes por minuto por dirección |
| `FHN_MCP_RECHAZOS_POR_MINUTO_IP` | `10` | Llaves rechazadas por minuto por dirección; después, 429 |
| `FHN_MCP_MAX_CUERPO` | `65536` | Bytes de un cuerpo de solicitud |
| `FHN_MCP_MAX_RESULTADO` | `65536` | Caracteres del resultado de una herramienta |
| `FHN_MCP_MAX_BYTES_EVENTOS_SESION` | `1048576` | Bytes de eventos guardados por sesión, para reconectar |
| `FHN_MCP_MAX_BYTES_EVENTOS` | `67108864` | Bytes de eventos guardados en todo el proceso |

### Token de una caja

La consola del operador crea un token del MCP para una caja:

```bash
docker compose exec api factura-hn-api llave crear local --rol caja --caja 000-001 --mcp
```

Imprime el token `fhnmcp_…`, cómo usarlo como Bearer y la URL `https://<tu-servidor>/mcp/<token>`. Trata el token
y esa URL como una contraseña: quien los tenga emite en esa caja (no anula ni administra). Se revoca como cualquier
llave (`DELETE /v1/llaves/{prefijo}`). Con `--rol caja`, el asistente emite y consulta, pero no anula ni registra
CAI. `--mcp` rechaza `--rol admin`.

### Claude Code

Claude Code manda cabeceras: usa `/mcp` con el token como Bearer.

```bash
claude mcp add --transport http factura-hn https://<tu-servidor>/mcp --header "Authorization: Bearer fhnmcp_…"
```

### ChatGPT

ChatGPT agrega un servidor MCP solo por su URL, sin cabeceras. Para usarlo con tu propia API:

1. Levanta la [API](/referencia/api/) y, a su lado, el MCP con la ruta de la URL habilitada:
   `FHN_API_URL=<url de tu API> FHN_MCP_URL_LEGADA=1 npx -y @factura-hn/mcp http`.
2. Publica el MCP con HTTPS (un proxy inverso o un túnel hacia el puerto 8788). La URL completa da acceso:
   configura el proxy para que no guarde la ruta en sus registros.
3. Crea el [token de una caja](#token-de-una-caja).
4. En ChatGPT, agrega un conector MCP con la URL `https://<tu-servidor>/mcp/<token>` y sin autenticación.

## Versión fija

El bloque `mcpServers` fija la versión que lo imprimió (`@factura-hn/mcp@0.4.0` en los ejemplos). El cliente
arranca siempre esa versión, no la última publicada. Así una actualización no cambia el comportamiento sin que lo
decidas. Para actualizar, vuelve a correr `init` con la versión nueva o cambia el número en el bloque.

En Windows el bloque usa `"command": "cmd"` porque `npx` es un `.cmd`. En macOS y Linux, `"command": "npx"`.

## Comandos

`npx -y @factura-hn/mcp ayuda` los lista.

| Comando | Qué hace |
|---|---|
| *(ninguno)* | Arranca el servidor MCP por stdio. Lo hace tu cliente MCP |
| `init` (o `iniciar`) | Crea la base y el emisor e imprime el bloque `mcpServers`. Opciones: `--demo`, `--dir`, `--establecimiento`, `--punto`, `--forzar` |
| `registrar-cai` | Registra el CAI de una resolución, en la base SQLite o vía la API |
| `http` | Arranca el servidor por Streamable HTTP, contra la API (ver [Por HTTP](#por-http)) |
| `ayuda` | La ayuda |
