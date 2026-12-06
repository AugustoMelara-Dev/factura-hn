# Autoalojamiento con Docker

La API de factura-hn y su base PostgreSQL corren en un equipo del negocio con Docker Compose. Así varias
cajas de la red local emiten contra el mismo correlativo, y el servidor queda en el establecimiento que el
negocio registra (el Art. 47 pide registrar «el establecimiento donde se encuentre el servidor»).

Necesitas Docker con Compose v2 y unos 300 MB de disco para las imágenes.

Compose y CI usan el mismo índice oficial de PostgreSQL, fijado por digest. En la imagen
16.16-alpine3.24 para `linux/amd64`, el entrypoint usa `gosu` solo al arrancar como `root`:
cambia al usuario `postgres` y lo reemplaza por el proceso de arranque. `gosu` no atiende
consultas SQL ni peticiones de la API. El escaneo marca CVE-2025-68121 en la versión de Go
con que se compiló; en el binario examinado no se identificaron funciones de `crypto/tls`
ni una ruta a la reanudación TLS afectada. El aviso sigue en el inventario. Esta evaluación
no se extiende a las bibliotecas que sí usa el servidor, como OpenSSL y libxml2.

## Probar en 5 minutos

```bash
git clone https://github.com/AugustoMelara-Dev/factura-hn.git
cd factura-hn
docker compose up -d --build --wait     # otro puerto: FHN_PUERTO=8788 docker compose up -d --build --wait
```

El tenant `demo` usa un emisor y un CAI **ficticios** (`DEMO00-NO-VALIDO-…`): lo que emitas ahí no tiene
validez fiscal. Su llave de caja sale una vez en el log (`docker compose logs api`), en un bloque que dice
«CAI FICTICIO». Con ella, la primera factura sale en tres pasos (en PowerShell, ver la [guía de la API](api.md)):

```bash
LLAVE=$(docker compose exec -T api factura-hn-api demo llave --solo-llave)   # 1. otra llave de caja del demo
VENTA="venta-$(date +%s)"                                                     #    una clave nueva por venta
PDF=$(curl -sf -X POST http://127.0.0.1:8787/v1/documentos \
  -H "authorization: Bearer $LLAVE" -H "idempotency-key: $VENTA" -H "content-type: application/json" \
  --data-binary @packages/api/ejemplos/factura.json | sed -n 's/.*"pdf":"\([^"]*\)".*/\1/p')   # 2. emite
curl -f -H "authorization: Bearer $LLAVE" -o factura.pdf "http://127.0.0.1:8787$PDF"          # 3. el PDF
```

También puedes abrir <http://127.0.0.1:8787/docs>, pulsar **Authorize** y pegar la llave. `GET /v1/sesion` dice
con qué llave hablas y qué falta para emitir.

Para empezar de cero (borra **todos** los datos): `docker compose down -v`.

## La consola del operador

Las llaves y los tenants se crean con la consola `factura-hn-api`. En la demostración local se puede ejecutar
dentro del contenedor de la API:

```bash
docker compose exec api factura-hn-api ayuda          # lista los comandos
docker compose exec api factura-hn-api <comando> --help
```

En la instalación de un negocio se ejecuta en un contenedor puntual que recibe la conexión del dueño:

```bash
docker compose -f docker-compose.yml -f docker-compose.negocio.yml run --rm operador ayuda
```

Sin Docker (la API arrancada con `node packages/api/dist/servidor.js`, ver «Sin Docker» en la
[guía de la API](api.md#sin-docker)), la misma consola es `node packages/api/dist/cli.js <comando>`, con las mismas
variables `DATABASE_URL` y `FHN_MIGRAR_URL`.

## Poner en marcha un negocio

1. Usa `docker-compose.negocio.yml` junto a `docker-compose.yml`, en ese orden, para todas las operaciones del
   negocio. El proyecto usa otro volumen y desactiva la demostración. La preparación crea el tenant `local` vacío.
   Nunca conectes el volumen de la demostración a una instalación real.
2. **Credenciales antes del primer arranque.** Define estos valores en tu entorno o en un `.env` local sin
   versionar. Usa contraseñas aleatorias distintas para PostgreSQL y `fhn_api`. La de `fhn_api` va en
   `FHN_API_PASSWORD` y, la misma, en `DATABASE_URL`; en las URL, codifica sus caracteres reservados. Genera la clave del cofre con `openssl rand -base64 32` y guárdala con los respaldos.

   ```bash
   # .env (junto a docker-compose.yml)
   POSTGRES_PASSWORD=<contraseña-del-dueño>
   FHN_API_PASSWORD=<contraseña-del-rol-api>
   DATABASE_URL=postgres://fhn_api:<contraseña-del-rol-api>@db:5432/factura_hn
   FHN_CLAVE_CIFRADO=<salida-de-openssl-rand-base64-32>
   ```

   Proporciona `FHN_MIGRAR_URL=postgres://postgres:<contraseña-del-dueño>@db:5432/factura_hn` al ejecutar
   `operador` (desde un entorno o archivo `.env` sin versionar). Solo ese contenedor recibe la URL del dueño.
   Al crear la base en un volumen nuevo, `scripts/db-init/10-rol-api.sh` crea `fhn_api`, sin privilegios de
   dueño, con la contraseña de `FHN_API_PASSWORD`, antes de preparar la base:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.negocio.yml up -d --wait db
   docker compose -f docker-compose.yml -f docker-compose.negocio.yml run --rm --build operador
   docker compose -f docker-compose.yml -f docker-compose.negocio.yml up -d --build --wait api
   ```

   El operador migra, recifra los secretos de webhooks en claro y prepara `local` si falta. El contenedor
   de la API arranca con `fhn_api`, sin la credencial del dueño. Si detecta un esquema anterior, tenants
   de otros negocios activos o con llaves no revocadas, o un tenant `local` sin preparar, se niega a servir.

3. **Crea la llave admin** de tu negocio y guárdala en un gestor de contraseñas. No sale en el log del
   servidor: la consola la imprime solo en tu terminal.

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.negocio.yml run --rm operador llave crear local --rol admin --nombre Administración
   ```
4. **Configura con la llave admin** (desde `/docs` o con `curl`):
   - el emisor: `POST /v1/emisores` (los siete datos del Art. 10 num. 1);
   - cada CAI de tu resolución: `POST /v1/autorizaciones`, uno por tipo de documento y punto de emisión;
   - una llave de **caja** por punto de emisión: `POST /v1/llaves` con `rol: "caja"`, `establecimiento` y
     `puntoEmision`. Cada caja usa solo su llave.
5. **Cajas en la red local.** La API escucha en `127.0.0.1`. Para que otras computadoras la alcancen, pon
   delante un proxy con TLS (Caddy, nginx) en la IP del equipo. Define `FHN_PROXIES_DE_CONFIANZA` en el
   servicio `api` con la dirección del proxy tal como la ve
   la API (p. ej. `"172.18.0.5"`): así el límite de intentos distingue cada caja y una solicitud que no pase por
   el proxy no puede elegir su cubeta. También acepta el número de proxies (`"1"`), pero **solo si a la API se
   llega únicamente por el proxy**: deja el puerto publicado en `127.0.0.1` (ver «Límites de solicitudes» en la
   [guía de la API](api.md)).

## Respaldos

Los documentos fiscales no se borran ni se editan; el respaldo es lo que los protege de un disco dañado.
Los comandos de esta sección son los de la instalación de un negocio, con los dos archivos de Compose (en Bash).

```bash
# Respaldo diario (cópialo fuera del equipo: disco externo o nube del negocio)
compose=(docker compose -f docker-compose.yml -f docker-compose.negocio.yml)
"${compose[@]}" exec -T db pg_dump -U postgres -d factura_hn -Fc > respaldo-$(date +%F).dump
```

Para restaurar en una instalación nueva, antes de emitir nada, usa el mismo `.env` (las mismas contraseñas y la
misma `FHN_CLAVE_CIFRADO`). El volumen nuevo crea `fhn_api` como en el primer arranque; crea también `fhn_app`,
restaura y prepara la base con `operador`. Cambia `respaldo-AAAA-MM-DD.dump` por el nombre de tu respaldo:

```bash
compose=(docker compose -f docker-compose.yml -f docker-compose.negocio.yml)
"${compose[@]}" up -d --wait db
"${compose[@]}" exec -T db psql -U postgres -d factura_hn -c 'CREATE ROLE fhn_app NOLOGIN NOBYPASSRLS'
"${compose[@]}" exec -T db pg_restore -U postgres -d factura_hn --clean --if-exists --single-transaction --exit-on-error < respaldo-AAAA-MM-DD.dump
"${compose[@]}" run --rm --build operador
"${compose[@]}" up -d --build --wait api
```

Prueba la restauración al menos una vez. El Reglamento remite el plazo de conservación al de prescripción del Código Tributario (Arts. 5 y 43) y no lo fija: mientras tanto, conserva todo.

## Actualizar

Antes de actualizar, haz un respaldo y lee el `CHANGELOG.md`. Detén la API y cualquier worker de webhooks
antes de migrar. Si vienes de un esquema anterior a v13, la v13 separa el arrendamiento del calendario de
entrega: no mezcles workers viejos y nuevos contra esa base. Tras migrar, inicia todas las instancias con
la misma versión. Usa el mismo proyecto, volumen, roles y clave de cifrado de la instalación existente.

```bash
docker compose -f docker-compose.yml -f docker-compose.negocio.yml stop api
git pull
docker compose -f docker-compose.yml -f docker-compose.negocio.yml run --rm --build operador
docker compose -f docker-compose.yml -f docker-compose.negocio.yml up -d --build --wait api
```

Si la instalación anterior usaba otro proyecto o `docker-compose.override.yml`, conserva su respaldo y
restáuralo en el proyecto del negocio antes de emitir. El volumen nuevo empieza vacío; cambiar las variables
de Compose no cambia el método de autenticación de un volumen ya inicializado. Verifica el rol, la clave del
cofre y el último correlativo en la instalación restaurada antes de mover las cajas.

### Esquemas fiscales v7 (PostgreSQL) y v4 (SQLite)

Esta versión sube el esquema de las tablas `fhn_*` de PostgreSQL a v7 y el de SQLite a v4 (0.4.0 usa v4 y v2).
La actualización desde 0.4.0 se probó con los paquetes publicados y una base con datos; la prueba está en
`verificacion/actualizacion/`.

1. **Haz un respaldo antes**, con la API y las cajas detenidas. En Compose, el `pg_dump` de [Respaldos](#respaldos).
   Con SQLite, copia el archivo de la base con la aplicación cerrada (con sus archivos `-wal` y `-shm`, si existen)
   o usa `sqlite3 caja.db ".backup respaldo.db"`. La migración no se deshace: para volver a la versión anterior,
   restaura ese respaldo.
2. **La migración corre sola.**
   - La API la aplica al arrancar, o en la tarea `operador`.
   - Con el SDK y PostgreSQL, la aplica `await almacen.migrar()` al iniciar la aplicación, como hasta ahora.
   - En SQLite, la aplica `new AlmacenSQLite(db)` al abrir la base.

   No cambia ni borra ningún documento: números, estados, notas y bitácora se releen iguales, y los correlativos
   siguen donde quedaron.
   La API, además, sube su propio esquema (tablas `api_*`) de v10 a v14: solo agrega columnas y tablas. Los
   webhooks, sus secretos, las llaves y las claves de idempotencia siguen funcionando.
3. **Sin ventas mientras migra.** En PostgreSQL, una restricción nueva revisa cada documento existente y la columna
   nueva se calcula para cada uno: `ALTER TABLE` reescribe `fhn_documentos` y la bloquea mientras dura. Con muchos
   documentos, hazlo en una ventana sin ventas.
4. **Comprueba** que `SELECT clave FROM fhn_migraciones` incluye `esquema-v7` (y `rls-<rol>-v7` si usas RLS; con la
   API, también `api-v14-<rol>`).

**Si lees `fhn_documentos` con `SELECT *`.** La tabla tiene una columna más al final, `referencia`: el número del
documento que modifica una nota (el mismo valor que `datos->'referencia'->>'numero'`; vacía en las facturas). Es
una columna generada, de solo lectura.
- Un reporte que lee las columnas por nombre no cambia.
- Uno que las lee por posición, o que espera un número fijo de columnas, verá una de más.
- `INSERT INTO otra_tabla SELECT * FROM fhn_documentos` hacia una copia con las columnas viejas falla.
- Una vista creada antes con `SELECT *` conserva las columnas que tenía.

Nombra las columnas que necesitas. `pg_dump` no guarda la columna: PostgreSQL la vuelve a calcular al restaurar.

**Secretos de webhook en claro.** Una instalación local anterior guardaba los secretos con el prefijo `plano:`
porque no tenía clave de cifrado. La tarea `operador` los recifra con el dueño de las tablas y `FHN_CLAVE_CIFRADO`
antes de arrancar la API. Fuera de Compose puedes hacer lo mismo con la consola (`factura-hn-api migrar`)
o al arrancar con `FHN_MIGRAR_URL`. Con el cofre activo, la API no arranca si queda algún secreto en claro.

## Llaves

| Necesito | Comando |
|---|---|
| Ver las llaves (sin el secreto) | `GET /v1/llaves` con la llave admin |
| Otra llave de caja | `POST /v1/llaves` |
| Revocar una llave | `DELETE /v1/llaves/{prefijo}` |
| La primera llave admin del negocio | `docker compose -f docker-compose.yml -f docker-compose.negocio.yml run --rm operador llave crear local --rol admin --nombre Administración` |
| Perdí la llave admin | `docker compose -f docker-compose.yml -f docker-compose.negocio.yml run --rm operador llave crear local --rol admin --nombre "nueva"` |
| Perdí la llave de caja del demo | `docker compose exec api factura-hn-api demo llave` |

La base guarda solo el hash de cada llave: una llave perdida no se recupera, se reemplaza.

## Variables de entorno

| Variable | Por defecto | |
|---|---|---|
| `DATABASE_URL` | (obligatoria) | Conexión con la que corre la API (Postgres 13 o más reciente). En Compose, el rol `fhn_api`, que no es dueño de las tablas |
| `FHN_MIGRAR_URL` | — | Conexión del dueño de las tablas para migrar y para la consola. Si no se define y se mantiene la migración al arrancar, la API usa `DATABASE_URL` también para migrar y avisa en el log. En Compose del negocio, solo la recibe `operador` |
| `FHN_MIGRAR_AL_ARRANCAR` | `1` | `0`: la API exige el esquema al día y que `DATABASE_URL` no sea dueño, superusuario ni `BYPASSRLS`. La migración corre aparte (`factura-hn-api migrar`); en modo local sin `FHN_MIGRAR_URL`, prepara la base antes con `factura-hn-api migrar --preparar-local` |
| `FHN_MODO` | `local` | `local` (un negocio) o `alojado` (varios tenants). Sin definir, la API avisa en el log que corre en modo local. En modo local no arranca si hay tenants distintos de `local` y `demo` activos o con llaves no revocadas |
| `FHN_RETENCION_DIAS` | `30` | Días que se guarda la respuesta completa de una clave de idempotencia y una entrega de webhook terminada (mínimo 7). La clave en sí no caduca |
| `FHN_ROL` | `fhn_app` | Rol sin BYPASSRLS con el que corre cada transacción |
| `FHN_CLAVE_CIFRADO` | — | 32 bytes en base64 para cifrar los secretos de los webhooks. Obligatoria fuera del modo local; al arrancar con el dueño recifra los `plano:` de una instalación local anterior |
| `PUERTO` / `FHN_HOST` | `8787` / `0.0.0.0` | Puerto e interfaz del proceso (dentro del contenedor). Sin Docker, `FHN_HOST=127.0.0.1` en tu equipo: ver «Sin Docker» en la [guía de la API](api.md#sin-docker) |
| `FHN_DEMO` | — | `1`: crea el tenant de demostración con datos ficticios |
| `FHN_PUERTO` | `8787` | Puerto publicado en 127.0.0.1 por `docker-compose.yml` (variable de Compose, no de la API) |
| `FHN_PROXIES_DE_CONFIANZA` | `0` | Con un proxy (Caddy, nginx) delante de la API, la dirección del proxy (o varias, o rangos CIDR como `10.0.0.0/8`, separadas por comas): el límite de intentos usa la dirección de cada caja y no la del proxy. Un número de proxies (`1`) también sirve, pero solo si a la API se llega únicamente por el proxy (puerto publicado en `127.0.0.1`): si no, quien llegue directo elige su cubeta. Sin proxy, déjala en `0`: `X-Forwarded-For` lo escribe el cliente |
| `FHN_IP_CLIENTE_CABECERA` | — | Cabecera con la dirección del cliente que pone tu proxy de confianza, p. ej. `CF-Connecting-IP` detrás de Cloudflare. Tiene prioridad sobre `X-Forwarded-For` **solo si el socket viene de `FHN_IP_CLIENTE_REDES`**. Defínela solo si a la API se llega únicamente por ese proxy |
| `FHN_IP_CLIENTE_REDES` | — | Direcciones o rangos CIDR de los proxies cuyo `FHN_IP_CLIENTE_CABECERA` se cree, separados por comas (p. ej. `10.0.0.0/8`). Sin esta variable, la cabecera se ignora y la dirección es la del socket: una API accesible directa no elige su cubeta |

Las demás variables están en la [guía de la API](api.md#variables-de-entorno).

Referencia completa de la API: [guía de la API](api.md).
