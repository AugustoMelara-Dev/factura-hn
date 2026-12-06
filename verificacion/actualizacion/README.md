# Actualización desde la versión publicada

Comprueba que una base creada con la última versión publicada en npm (0.4.0: esquema PostgreSQL v4, SQLite v2)
pasa a la de este repositorio (v7 y v4) sin perder nada y sigue emitiendo.

```bash
URL_PG=postgres://postgres@127.0.0.1:54329/fhn_actualizacion bash verificacion/actualizacion/repetir.sh
```

`repetir.sh` arma los paquetes del repositorio (`pnpm pack`) y hace el resto en un proyecto temporal:

1. **`preparar`:** crea la base (su nombre debe empezar con `fhn_`; si existe, la borra) y quita el archivo
   SQLite.
2. **`crear`:** instala `factura-hn`, `@factura-hn/postgres` y `@factura-hn/sqlite` desde npm y llena tres
   almacenes: dos tenants de PostgreSQL con RLS y el rol de la aplicación, y un archivo SQLite. En cada uno
   registra dos CAI de prueba, emite 30 facturas y 6 notas de crédito parciales (dos contra la misma factura) y
   anula 4 facturas. Guarda una foto de todo: documentos, estado de las series, autorizaciones y bitácora.
3. **`actualizar`:** instala encima los paquetes del repositorio, arranca como lo haría una aplicación
   (`migrar()` en PostgreSQL; SQLite migra al abrir) y comprueba:
   - la migración se aplicó: claves en `fhn_migraciones`, la columna `referencia`, los índices nuevos y el índice
     viejo borrado;
   - la columna `referencia` de cada documento viejo coincide con su JSON;
   - un segundo `migrar()` (otra réplica) no cambia nada;
   - cada documento, el estado de las series, las autorizaciones y la bitácora se releen idénticos;
   - las facturas siguen en el último correlativo + 1 y las notas también, sin huecos ni repetidos;
   - una nota contra una factura vieja que ya tenía notas parciales respeta el saldo, contando las viejas y la
     nueva;
   - se puede anular una factura vieja, y una anulada antes de actualizar no cambia;
   - con el rol de la aplicación, un tenant no ve ninguna fila del otro.

## Resultado

6 de diciembre de 2026, PostgreSQL 16.16, Node 24.22.1: 49 comprobaciones, 49 bien (`RESULTADO: todo bien`).

## API REST y webhooks

La API no se publica en npm. Por eso se probó aparte: se arrancó la API de la etiqueta `factura-hn@0.4.0` y, sobre
la misma base, la de este repositorio, con la configuración de «Poner en marcha un negocio» (`DATABASE_URL` con el
rol restringido y RLS, `FHN_MIGRAR_URL` con el dueño de las tablas). La API nueva migró sola al arrancar:
`esquema-v7`, `rls-<rol>-v7` y su propio esquema de v10 a v14.

Con 0.4.0 se crearon:
- 40 facturas en dos puntos de emisión;
- 6 notas de crédito parciales y totales;
- 4 anulaciones;
- claves de idempotencia repetidas;
- 2 webhooks con 51 entregas.

Después de actualizar, las 19 comprobaciones dieron bien:
- **Base de datos:** todas las filas de `fhn_*` y `api_*` quedaron idénticas en sus columnas existentes.
- **REST:** los 46 documentos se releen iguales, con el mismo PDF (sha256).
- **Idempotencia:** repetir una clave vieja devuelve la respuesta original sin emitir; con otro cuerpo, 422.
- **Correlativos:** siguen en último + 1 en cada serie.
- **Notas de crédito:** el saldo cuenta las notas viejas y una factura acreditada completa rechaza otra nota.
- **Anulaciones:** se puede anular una factura vieja; una ya anulada da `YA_ANULADO` y no cambia.
- **Webhooks:** el webhook de 0.4.0 recibe los eventos nuevos y las 61 entregas se verifican con su secreto
  original.
- **Aislamiento:** un tenant no ve los documentos ni los webhooks del otro.
