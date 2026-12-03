---------------------------- MODULE CuotaMensual ----------------------------
(***************************************************************************)
(* M4. Cuota de documentos por mes de una llave (packages/api/src/app.ts,  *)
(* alEmitir de POST /v1/documentos):                                       *)
(*   INSERT INTO api_uso (tenant, mes, documentos) VALUES (.., .., 1)      *)
(*   ON CONFLICT (tenant, mes) DO UPDATE                                   *)
(*     SET documentos = api_uso.documentos + 1 RETURNING documentos        *)
(*   si documentos > limite: ErrorApi 429 → ROLLBACK.                      *)
(* En el entorno demo el cupo es de por vida: se suma api_uso de todos los *)
(* meses (usoTotalDemo), y toda transacción de escritura toma antes el     *)
(* candado consultivo 'fhn-api-demo-life:' || tenant                       *)
(* (exigirDemoVigenteParaEscritura).                                       *)
(*                                                                         *)
(* El UPSERT toma el candado de la fila (tenant, mes) hasta el fin de la   *)
(* transacción; otro UPSERT de la misma fila espera y después ve el valor  *)
(* confirmado. Cada solicitud emite en su propia serie (cajas distintas),  *)
(* así que el candado de la serie no las ordena. El mes sale de la fecha   *)
(* de emisión, que emitir toma del reloj con la serie ya bloqueada.        *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Solicitudes,
  Limite,           \* s.limiteMensual
  MesMax,           \* el reloj avanza por los meses 1..MesMax
  MaxIntentos,      \* solicitudes que manda cada cliente
  MaxCaidas,
  Demo,             \* entorno demo: cupo de por vida
  ConCandadoDemo,   \* candado consultivo del entorno demo al abrir la transacción
  ConFilaBloqueada  \* el UPSERT incrementa en la base (FALSE: lee, suma en la aplicación y escribe)

Nadie == "nadie"
Meses == 1..MesMax
PasosEnTx == {"candado", "documento", "uso", "revisar", "confirmar"}

VARIABLES
  mes,        \* mes actual del reloj
  uso,        \* api_uso.documentos confirmado por mes
  docs,       \* documentos confirmados por mes
  fila,       \* quién tiene el candado de la fila api_uso de cada mes
  candadoDemo,
  pc, mesDe, valor, intentos, caidas

vars == <<mes, uso, docs, fila, candadoDemo, pc, mesDe, valor, intentos, caidas>>

RECURSIVE SumaMeses(_, _)
SumaMeses(f, S) == IF S = {} THEN 0 ELSE LET x == CHOOSE x \in S : TRUE IN f[x] + SumaMeses(f, S \ {x})

Init ==
  /\ mes = 1
  /\ uso = [x \in Meses |-> 0]
  /\ docs = [x \in Meses |-> 0]
  /\ fila = [x \in Meses |-> Nadie]
  /\ candadoDemo = Nadie
  /\ pc = [s \in Solicitudes |-> "listo"]
  /\ mesDe = [s \in Solicitudes |-> 0]
  /\ valor = [s \in Solicitudes |-> 0]
  /\ intentos = [s \in Solicitudes |-> 0]
  /\ caidas = 0

PasaMes == /\ mes < MesMax
           /\ mes' = mes + 1
           /\ UNCHANGED <<uso, docs, fila, candadoDemo, pc, mesDe, valor, intentos, caidas>>

Ir(s, p) == pc' = [pc EXCEPT ![s] = p]
Soltar(s) == /\ fila' = [x \in Meses |-> IF fila[x] = s THEN Nadie ELSE fila[x]]
             /\ candadoDemo' = IF candadoDemo = s THEN Nadie ELSE candadoDemo
Revertir(s) == Ir(s, "listo") /\ Soltar(s)

Empezar(s) ==
  /\ pc[s] = "listo" /\ intentos[s] < MaxIntentos
  /\ intentos' = [intentos EXCEPT ![s] = @ + 1]
  /\ Ir(s, "candado")
  /\ UNCHANGED <<mes, uso, docs, fila, candadoDemo, mesDe, valor, caidas>>

\* BEGIN; en demo: pg_advisory_xact_lock('fhn-api-demo-life:' || tenant).
Candado(s) ==
  /\ pc[s] = "candado"
  /\ IF Demo /\ ConCandadoDemo THEN candadoDemo = Nadie /\ candadoDemo' = s ELSE UNCHANGED candadoDemo
  /\ Ir(s, "documento")
  /\ UNCHANGED <<mes, uso, docs, fila, mesDe, valor, intentos, caidas>>

\* emitir: bloqueo de la serie (propia), lectura del reloj (la fecha de emisión fija el mes), INSERT del documento
\* y de api_idempotencia (sin confirmar).
Documento(s) ==
  /\ pc[s] = "documento"
  /\ mesDe' = [mesDe EXCEPT ![s] = mes]
  /\ Ir(s, "uso")
  /\ UNCHANGED <<mes, uso, docs, fila, candadoDemo, valor, intentos, caidas>>

\* UPSERT ... RETURNING documentos.
Uso(s) ==
  /\ pc[s] = "uso"
  /\ IF ConFilaBloqueada
     THEN /\ fila[mesDe[s]] = Nadie
          /\ fila' = [fila EXCEPT ![mesDe[s]] = s]
     ELSE UNCHANGED fila
  /\ valor' = [valor EXCEPT ![s] = uso[mesDe[s]] + 1]
  /\ Ir(s, "revisar")
  /\ UNCHANGED <<mes, uso, docs, candadoDemo, mesDe, intentos, caidas>>

\* usados = demo ? usoTotalDemo(tx) : documentos; si usados > limite → 429 y ROLLBACK.
\* usoTotalDemo ve su propia fila sin confirmar y las demás confirmadas (READ COMMITTED).
Usados(s) == IF Demo
             THEN valor[s] + SumaMeses(uso, Meses \ {mesDe[s]})
             ELSE valor[s]
Revisar(s) ==
  /\ pc[s] = "revisar"
  /\ IF Usados(s) > Limite THEN Revertir(s) ELSE Ir(s, "confirmar") /\ UNCHANGED <<fila, candadoDemo>>
  /\ UNCHANGED <<mes, uso, docs, mesDe, valor, intentos, caidas>>

Confirmar(s) ==
  /\ pc[s] = "confirmar"
  /\ uso' = [uso EXCEPT ![mesDe[s]] = valor[s]]
  /\ docs' = [docs EXCEPT ![mesDe[s]] = @ + 1]
  /\ Revertir(s)
  /\ UNCHANGED <<mes, mesDe, valor, intentos, caidas>>

Cae(s) ==
  /\ caidas < MaxCaidas
  /\ pc[s] \in PasosEnTx
  /\ Revertir(s)
  /\ caidas' = caidas + 1
  /\ UNCHANGED <<mes, uso, docs, mesDe, valor, intentos>>

Next ==
  \/ PasaMes
  \/ \E s \in Solicitudes : Empezar(s) \/ Candado(s) \/ Documento(s) \/ Uso(s) \/ Revisar(s) \/ Confirmar(s) \/ Cae(s)

Spec == Init /\ [][Next]_vars

Vista ==
  <<mes, uso, docs, fila, candadoDemo, pc, intentos, caidas,
    [s \in Solicitudes |-> IF pc[s] \in {"listo", "candado", "documento"} THEN 0 ELSE mesDe[s]],
    [s \in Solicitudes |-> IF pc[s] \in {"revisar", "confirmar"} THEN valor[s] ELSE 0]>>

(******************************* Invariantes *******************************)
\* Nunca más de Limite documentos confirmados en un mes (en demo: en total).
NuncaSobreElLimite ==
  IF Demo THEN SumaMeses(docs, Meses) <= Limite ELSE \A x \in Meses : docs[x] <= Limite

\* El contador de api_uso coincide con los documentos confirmados.
ContadorExacto == \A x \in Meses : uso[x] = docs[x]
=============================================================================
