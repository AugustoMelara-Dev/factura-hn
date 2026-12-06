---------------------------- MODULE Idempotencia ----------------------------
(***************************************************************************)
(* M2. POST /v1/documentos con la misma Idempotency-Key en paralelo        *)
(* (packages/api/src/app.ts, ruta emitirDocumento).                        *)
(*                                                                         *)
(* Pasos de cada solicitud, en el orden del código:                        *)
(*  1. buscarPrevia en una transacción de lectura aparte; si hay fila,     *)
(*     repetir(previa): 201 con el mismo número si la huella coincide,     *)
(*     422 IDEMPOTENCIA_CONFLICTO si no.                                   *)
(*  2. BEGIN; pg_advisory_xact_lock(hash(tenant, clave)); buscarPrevia     *)
(*     otra vez; si hay fila (ganadora), ROLLBACK y repetir(ganadora).     *)
(*  3. emitir: SELECT ... FOR UPDATE de la serie, INSERT del documento.    *)
(*  4. alEmitir: INSERT INTO api_idempotencia ... ON CONFLICT DO NOTHING;  *)
(*     si rowCount = 0, CONFLICTO: ROLLBACK, se relee la fila confirmada   *)
(*     y se responde repetir(confirmada).                                  *)
(*  5. COMMIT y respuesta 201.                                             *)
(* Clave primaria de api_idempotencia: (tenant, punto, clave). El modelo   *)
(* usa un solo tenant y un solo ámbito (punto).                            *)
(*                                                                         *)
(* El INSERT con ON CONFLICT sobre una fila que otra transacción insertó   *)
(* y no ha confirmado espera a que esa transacción termine (índice único): *)
(* si confirma, rowCount = 0; si revierte, el INSERT entra.                *)
(*                                                                         *)
(* Una caída del proceso o de la base dentro de la transacción la revierte *)
(* y libera los candados; el cliente que no recibió respuesta reintenta    *)
(* con la misma clave y el mismo cuerpo.                                   *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
  Solicitudes,    \* solicitudes con la misma clave
  Huella,         \* huella (SHA-256 del cuerpo) de cada solicitud
  SerieDe,        \* serie en la que emite cada solicitud (el cuerpo fija el punto de emisión)
  MaxCaidas,      \* caídas en total
  MaxReintentos,  \* reintentos de cada cliente que se quedó sin respuesta
  ConCandado,     \* pg_advisory_xact_lock por (tenant, clave) al abrir la transacción
  ConUnico,       \* clave primaria (tenant, punto, clave) de api_idempotencia
  RevisarFilas,   \* rowCount = 0 en el INSERT ... ON CONFLICT DO NOTHING → CONFLICTO y ROLLBACK
  CompararHuella, \* repetir() compara la huella guardada con la de la solicitud
  ReleerTrasConflicto \* tras un CONFLICTO sin ganadora se relee la fila confirmada (enTenant(c, buscarPrevia))

\* Valores de las corridas: r1 y r2 son el mismo cuerpo (huella A, serie S1); r3 es otro cuerpo (huella B) que
\* emite en otra serie (otro punto de emisión), así que no comparte el candado de la serie con r1 y r2.
SolicitudesModelo == {"r1", "r2", "r3"}
HuellaModelo == [r \in SolicitudesModelo |-> IF r = "r3" THEN "B" ELSE "A"]
SerieModelo == [r \in SolicitudesModelo |-> IF r = "r3" THEN "S2" ELSE "S1"]

Nadie == "nadie"
Series == {SerieDe[r] : r \in Solicitudes}
PasosEnTx == {"candado", "buscar", "serie", "documento", "idempotencia", "confirmar"}

VARIABLES
  idem,          \* filas confirmadas de api_idempotencia para la clave: [huella, num]
  docs,          \* documentos confirmados: num = <<serie, correlativo>>
  ultimo,        \* fhn_series.ultimo confirmado por serie
  candadoClave,  \* candado consultivo de la clave
  candadoSerie,  \* candado FOR UPDATE de cada serie
  pendiente,     \* solicitud con un INSERT en api_idempotencia sin confirmar
  pc, num, resp, reintentos, caidas

vars == <<idem, docs, ultimo, candadoClave, candadoSerie, pendiente, pc, num, resp, reintentos, caidas>>

Init ==
  /\ idem = {}
  /\ docs = << >>
  /\ ultimo = [s \in Series |-> 0]
  /\ candadoClave = Nadie
  /\ candadoSerie = [s \in Series |-> Nadie]
  /\ pendiente = [r \in Solicitudes |-> FALSE]
  /\ pc = [r \in Solicitudes |-> "previa"]
  /\ num = [r \in Solicitudes |-> <<"", 0>>]
  /\ resp = [r \in Solicitudes |-> {}]
  /\ reintentos = [r \in Solicitudes |-> 0]
  /\ caidas = 0

\* repetir(fila): 201 con el número guardado si la huella coincide; 422 si no.
Repetir(r, fila) == IF ~CompararHuella \/ fila.huella = Huella[r] THEN [codigo |-> 201, num |-> fila.num] ELSE [codigo |-> 422, num |-> fila.num]

Responder(r, x) == resp' = [resp EXCEPT ![r] = @ \cup {x}]

\* ROLLBACK: se sueltan los candados y se descarta el INSERT pendiente.
SoltarTodo(r) ==
  /\ candadoClave' = IF candadoClave = r THEN Nadie ELSE candadoClave
  /\ candadoSerie' = [s \in Series |-> IF candadoSerie[s] = r THEN Nadie ELSE candadoSerie[s]]
  /\ pendiente' = [pendiente EXCEPT ![r] = FALSE]

\* 1. const previa = await enTenant(c, buscarPrevia, false); if (previa) return repetir(previa);
Previa(r) ==
  /\ pc[r] = "previa"
  /\ IF idem # {}
     THEN \E fila \in idem : /\ Responder(r, Repetir(r, fila))
                             /\ pc' = [pc EXCEPT ![r] = "fin"]
     ELSE /\ pc' = [pc EXCEPT ![r] = "candado"]
          /\ UNCHANGED resp
  /\ UNCHANGED <<idem, docs, ultimo, candadoClave, candadoSerie, pendiente, num, reintentos, caidas>>

\* 2. BEGIN; SELECT pg_advisory_xact_lock(...)
Candado(r) ==
  /\ pc[r] = "candado"
  /\ IF ConCandado THEN candadoClave = Nadie /\ candadoClave' = r ELSE UNCHANGED candadoClave
  /\ pc' = [pc EXCEPT ![r] = "buscar"]
  /\ UNCHANGED <<idem, docs, ultimo, candadoSerie, pendiente, num, resp, reintentos, caidas>>

\* ganadora = await buscarPrevia(tx); if (ganadora) throw CONFLICTO;  → ROLLBACK; repetir(ganadora)
Buscar(r) ==
  /\ pc[r] = "buscar"
  /\ IF idem # {}
     THEN \E fila \in idem : /\ Responder(r, Repetir(r, fila))
                             /\ pc' = [pc EXCEPT ![r] = "fin"]
                             /\ SoltarTodo(r)
     ELSE /\ pc' = [pc EXCEPT ![r] = "serie"]
          /\ UNCHANGED <<resp, candadoClave, candadoSerie, pendiente>>
  /\ UNCHANGED <<idem, docs, ultimo, num, reintentos, caidas>>

\* 3. emitir: bloquearSerie (FOR UPDATE) y elección del correlativo siguiente.
Serie(r) ==
  /\ pc[r] = "serie"
  /\ candadoSerie[SerieDe[r]] = Nadie
  /\ candadoSerie' = [candadoSerie EXCEPT ![SerieDe[r]] = r]
  /\ num' = [num EXCEPT ![r] = <<SerieDe[r], ultimo[SerieDe[r]] + 1>>]
  /\ pc' = [pc EXCEPT ![r] = "documento"]
  /\ UNCHANGED <<idem, docs, ultimo, candadoClave, pendiente, resp, reintentos, caidas>>

\* guardarDocumento (sin confirmar).
Documento(r) ==
  /\ pc[r] = "documento"
  /\ pc' = [pc EXCEPT ![r] = "idempotencia"]
  /\ UNCHANGED <<idem, docs, ultimo, candadoClave, candadoSerie, pendiente, num, resp, reintentos, caidas>>

\* 4. INSERT INTO api_idempotencia ... ON CONFLICT DO NOTHING; if (r.rowCount === 0) throw CONFLICTO;
Idempotencia(r) ==
  /\ pc[r] = "idempotencia"
  /\ IF ConUnico /\ idem # {}
     THEN \* rowCount = 0
          IF RevisarFilas
          THEN /\ pc' = [pc EXCEPT ![r] = "conflicto"]
               /\ SoltarTodo(r)
          ELSE /\ pc' = [pc EXCEPT ![r] = "confirmar"]
               /\ UNCHANGED <<candadoClave, candadoSerie, pendiente>>
     ELSE \* Con la clave única, espera mientras otra transacción tenga el mismo INSERT sin confirmar.
          /\ ConUnico => \A o \in Solicitudes \ {r} : ~pendiente[o]
          /\ pendiente' = [pendiente EXCEPT ![r] = TRUE]
          /\ pc' = [pc EXCEPT ![r] = "confirmar"]
          /\ UNCHANGED <<candadoClave, candadoSerie>>
  /\ UNCHANGED <<idem, docs, ultimo, num, resp, reintentos, caidas>>

\* 5. COMMIT; la respuesta 201 sale después (puede perderse si el proceso cae justo ahí).
Confirmar(r) ==
  /\ pc[r] = "confirmar"
  /\ docs' = Append(docs, num[r])
  /\ ultimo' = [ultimo EXCEPT ![num[r][1]] = num[r][2]]
  /\ idem' = IF pendiente[r] THEN idem \cup {[huella |-> Huella[r], num |-> num[r]]} ELSE idem
  /\ SoltarTodo(r)
  /\ pc' = [pc EXCEPT ![r] = "responder"]
  /\ UNCHANGED <<num, resp, reintentos, caidas>>

Responder201(r) ==
  /\ pc[r] = "responder"
  /\ Responder(r, [codigo |-> 201, num |-> num[r]])
  /\ pc' = [pc EXCEPT ![r] = "fin"]
  /\ UNCHANGED <<idem, docs, ultimo, candadoClave, candadoSerie, pendiente, num, reintentos, caidas>>

\* catch (e): const confirmada = ganadora ?? await enTenant(c, buscarPrevia, false); if (!confirmada) throw e;
Conflicto(r) ==
  /\ pc[r] = "conflicto"
  /\ IF ReleerTrasConflicto /\ idem # {}
     THEN \E fila \in idem : Responder(r, Repetir(r, fila))
     ELSE Responder(r, [codigo |-> 500, num |-> <<"", 0>>])
  /\ pc' = [pc EXCEPT ![r] = "fin"]
  /\ UNCHANGED <<idem, docs, ultimo, candadoClave, candadoSerie, pendiente, num, reintentos, caidas>>

\* Caída del proceso dentro de la transacción (ROLLBACK) o antes de enviar la respuesta: el cliente no recibe
\* nada y reintenta con la misma clave.
Cae(r) ==
  /\ caidas < MaxCaidas
  /\ pc[r] \in PasosEnTx \cup {"responder"}
  /\ SoltarTodo(r)
  /\ pc' = [pc EXCEPT ![r] = IF reintentos[r] < MaxReintentos THEN "previa" ELSE "fin"]
  /\ reintentos' = [reintentos EXCEPT ![r] = IF @ < MaxReintentos THEN @ + 1 ELSE @]
  /\ caidas' = caidas + 1
  /\ UNCHANGED <<idem, docs, ultimo, num, resp>>

Next ==
  \E r \in Solicitudes :
    \/ Previa(r) \/ Candado(r) \/ Buscar(r) \/ Serie(r) \/ Documento(r) \/ Idempotencia(r)
    \/ Confirmar(r) \/ Responder201(r) \/ Conflicto(r) \/ Cae(r)

Spec == Init /\ [][Next]_vars

(******************************* Invariantes *******************************)
Respuestas == UNION {resp[r] : r \in Solicitudes}

\* A lo sumo un documento por clave (todas las solicitudes del modelo usan la misma clave y el mismo ámbito).
AloSumoUnDocumento == Len(docs) <= 1

\* Todas las respuestas 201 de la clave llevan el mismo número, y es el de un documento confirmado.
Respuestas201Coinciden ==
  /\ \A x, y \in Respuestas : (x.codigo = 201 /\ y.codigo = 201) => x.num = y.num
  /\ \A x \in Respuestas : x.codigo = 201 => \E i \in DOMAIN docs : docs[i] = x.num

\* Un 201 solo va a quien mandó el cuerpo guardado; un cuerpo distinto recibe 422 (conflicto).
HuellaRespetada ==
  \A r \in Solicitudes : \A x \in resp[r] :
    /\ x.codigo = 201 => \E f \in idem : f.huella = Huella[r] /\ f.num = x.num
    /\ x.codigo = 422 => \E f \in idem : f.huella # Huella[r]

\* Nunca un 500 por la carrera (el CONFLICTO siempre encuentra la fila ganadora).
SinError500 == \A x \in Respuestas : x.codigo # 500
=============================================================================
