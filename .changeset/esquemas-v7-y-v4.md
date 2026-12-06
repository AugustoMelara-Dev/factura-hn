---
"@factura-hn/postgres": minor
"@factura-hn/sqlite": minor
"factura-hn": patch
---

**Cambio en la API pública:** `VERSION_ESQUEMA_POSTGRES` pasa de 5 a 7 y `VERSION_ESQUEMA_SQLITE`, de 3 a 4;
`ESQUEMA_POSTGRES` y `ESQUEMA_SQLITE` cambian en consecuencia. Las migraciones son aditivas y las aplica `migrar()`:

- PostgreSQL v6: índice parcial `fhn_documentos_serie_emitidos` para la última fecha de una serie.
- PostgreSQL v7: columna generada `referencia` en `fhn_documentos` con su índice, en lugar del índice sobre la expresión
  JSON (que con RLS no se usaba). Quien lea `fhn_documentos` con `SELECT *` verá la columna nueva.
- SQLite v4: el mismo índice parcial para la última fecha.

Además, emitir lee el reloj después de bloquear la serie: si la autorización vence entre la lectura y la confirmación,
la emisión falla con `AUTORIZACION_VENCIDA` en lugar de guardar un documento emitido fuera de plazo.
