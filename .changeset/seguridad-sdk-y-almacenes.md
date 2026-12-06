---
"factura-hn": minor
"@factura-hn/postgres": minor
"@factura-hn/sqlite": minor
---

Revisión de seguridad e integridad fiscal de documentos, notas y almacenes.

**Cambios incompatibles:**

- **Notas:**
  - Una nota real no puede referenciar un CAI ficticio (`DEMO00-…`), escrito como sea.
  - Una nota de débito no puede referenciar el número que ella misma va a recibir.
  - No se anula una nota de la que depende un débito vigente: se anulan de la última hacia atrás.
  - La exoneración de una nota es la suya: si se omite, ya no se hereda del original.
- **CAI:** un CAI que empieza con guion se rechaza (en una hoja de cálculo, «-A1» es una fórmula).
- **RTN del cliente:** `cliente.rtn` y una `cliente.identificacion` RTN distinta juntos dan error; iguales, se
  aceptan. Una identificación `{ tipo: 'RTN' }` cuenta como RTN en la nota y en el libro de ventas.
- **Montos:** una cantidad o un precio que no se puede guardar sin perder precisión, o una suma de descuentos por
  encima del tope del total, dan `MONTO_FUERA_DE_RANGO`.
- **Campos guardados:** el documento guarda solo los campos conocidos de emisor, cliente, exoneración, referencia y
  autorización. Los campos que agregue el integrador ya no quedan en él.
- **Exportación CSV:** todo texto que una hoja de cálculo leería como fórmula sale neutralizado, en cualquier
  columna de texto.
- **PostgreSQL y SQLite:** la base rechaza por sí sola:
  - un documento nuevo que no esté EMITIDO, que tenga un estado distinto en la columna y en el JSON, o que traiga
    anulación;
  - una anulación sin motivo, fecha y hora;
  - cambiar el identificador de una serie;
  - en SQLite, un `INSERT OR REPLACE` sobre documentos o series.

  Afecta a quien escribe directamente en las tablas `fhn_*` y a los adaptadores propios que no guardan la
  constancia de anulación completa.

Además:

- **Referencias:**
  - Una nota sobre un número externo no se atribuye a un documento local posterior con otro CAI.
  - Una referencia a un número migrado con otro CAI da `REFERENCIA_CAI_NO_COINCIDE`.
  - El tipo de la referencia se valida antes de bloquear la serie.
- **Bloqueos:** dos notas de débito cruzadas entre series bloquean las series en el mismo orden, sin
  interbloquearse.
- **Esquema:** se aplica completo o no se aplica (en SQLite, dentro de una transacción con bloqueo de escritura).
- **CLI:** `npx factura-hn init` y `demo` no escriben a través de enlaces simbólicos ni de enlaces duros, y no
  pisan un archivo creado entre la comprobación y la escritura. Dos ejecuciones a la vez no se mezclan.
