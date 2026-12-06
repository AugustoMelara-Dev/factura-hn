--------------------------- MODULE NotasAnulacion ---------------------------
(***************************************************************************)
(* M3. Notas de crédito sobre un mismo documento original, emitidas desde  *)
(* cajas distintas, con anulaciones concurrentes de las notas y del        *)
(* original (packages/core/src/emision.ts: emitirConOriginal,              *)
(* bloquearSeries, problemasDeReferencia, problemasDeNotaCredito, anular,  *)
(* anularEnTransaccion, notasVigentes; packages/postgres/src/index.ts y el *)
(* disparador fhn_solo_anular).                                            *)
(*                                                                         *)
(* El original O (factura, serie F) tiene total TotalOriginal. Cada caja   *)
(* emite notas en su propia serie de notas (N1, N2). Emitir una nota       *)
(* bloquea, en el orden total de bloquearSeries (notas primero), la serie  *)
(* de la nota y la del original; luego lee el original y las notas         *)
(* vigentes que ya lo modifican (READ COMMITTED), valida el saldo, inserta *)
(* y confirma. Anular bloquea solo la serie del documento que se anula,    *)
(* lo relee, revisa que no tenga notas vigentes y lo actualiza.            *)
(* Las caídas revierten la transacción en cualquier punto.                 *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
  Cajas,              \* cajas que emiten notas; cada una tiene su serie de notas
  TotalOriginal,      \* total del original, en unidades
  Montos,             \* montos posibles de una nota
  MaxNotas,           \* notas que intenta cada caja
  MaxAnulaciones,     \* anulaciones que intenta cada anulador
  MaxCaidas,
  ConBloqueoOriginal, \* la emisión de la nota bloquea también la serie del original (bloquearSeries(tx, ids))
  RevisarSaldo,       \* NOTA_SUPERA_ORIGINAL
  RevisarNotas,       \* DOCUMENTO_CON_NOTAS al anular
  RevisarYaAnulado,   \* YA_ANULADO de anularDocumento
  ConDisparador       \* fhn_solo_anular: un documento solo pasa de EMITIDO a ANULADO

CajasModelo == {"c1", "c2"}
MontosModelo == {1, 2}

Nadie == "nadie"
F == "F"                                  \* serie del original
SerieDe(c) == "N" \o c                    \* serie de notas de la caja c
Series == {F} \cup {SerieDe(c) : c \in Cajas}
O == <<F, 1>>                             \* número del original
NotaIds == {<<SerieDe(c), k>> : c \in Cajas, k \in 1..MaxNotas}
Ids == {O} \cup NotaIds
Anuladores == {"an", "ao"}                \* "an" anula notas, "ao" anula el original
Procesos == Cajas \cup Anuladores
PasosEnTx == {"bloquearNota", "bloquearOriginal", "leerOriginal", "leerNotas", "insertar", "confirmar",
              "bloquear", "leer", "revisarNotas", "actualizar", "confirmarAnulacion"}

VARIABLES
  estado,     \* estado confirmado de cada documento: "NADA" (no existe), "EMITIDO" o "ANULADO"
  monto,      \* monto confirmado de cada nota
  motivo,     \* sello de la anulación confirmada (0 si no está anulado)
  ultimo,     \* último correlativo confirmado de cada serie de notas
  candado,    \* candado FOR UPDATE de cada serie
  pc, m, suma, objetivo, notas, anulaciones, sello, caidas

vars == <<estado, monto, motivo, ultimo, candado, pc, m, suma, objetivo, notas, anulaciones, sello, caidas>>

RECURSIVE Sumar(_)
Sumar(S) == IF S = {} THEN 0 ELSE LET x == CHOOSE x \in S : TRUE IN monto[x] + Sumar(S \ {x})

NotasVigentes == {n \in NotaIds : estado[n] = "EMITIDO"}

Init ==
  /\ estado = [d \in Ids |-> IF d = O THEN "EMITIDO" ELSE "NADA"]
  /\ monto = [d \in Ids |-> IF d = O THEN TotalOriginal ELSE 0]
  /\ motivo = [d \in Ids |-> 0]
  /\ ultimo = [c \in Cajas |-> 0]
  /\ candado = [s \in Series |-> Nadie]
  /\ pc = [p \in Procesos |-> "listo"]
  /\ m = [c \in Cajas |-> 0]
  /\ suma = [c \in Cajas |-> 0]
  /\ objetivo = [p \in Anuladores |-> O]
  /\ notas = [c \in Cajas |-> 0]
  /\ anulaciones = [p \in Anuladores |-> 0]
  /\ sello = 0
  /\ caidas = 0

Tomar(p, s) == /\ candado[s] = Nadie
               /\ candado' = [candado EXCEPT ![s] = p]
Soltar(p) == candado' = [s \in Series |-> IF candado[s] = p THEN Nadie ELSE candado[s]]
Ir(p, paso) == pc' = [pc EXCEPT ![p] = paso]
\* ROLLBACK: nada de lo no confirmado queda; se sueltan los candados.
Revertir(p) == Ir(p, "listo") /\ Soltar(p)

(******************************** Emitir nota ********************************)
Empezar(c) ==
  /\ pc[c] = "listo" /\ notas[c] < MaxNotas
  /\ \E x \in Montos : m' = [m EXCEPT ![c] = x]
  /\ notas' = [notas EXCEPT ![c] = @ + 1]
  /\ Ir(c, "bloquearNota")
  /\ UNCHANGED <<estado, monto, motivo, ultimo, candado, suma, objetivo, anulaciones, sello, caidas>>

\* bloquearSeries: primero las series de notas, luego las demás.
BloquearNota(c) ==
  /\ pc[c] = "bloquearNota"
  /\ Tomar(c, SerieDe(c))
  /\ Ir(c, "bloquearOriginal")
  /\ UNCHANGED <<estado, monto, motivo, ultimo, m, suma, objetivo, notas, anulaciones, sello, caidas>>

BloquearOriginal(c) ==
  /\ pc[c] = "bloquearOriginal"
  /\ IF ConBloqueoOriginal THEN Tomar(c, F) ELSE UNCHANGED candado
  /\ Ir(c, "leerOriginal")
  /\ UNCHANGED <<estado, monto, motivo, ultimo, m, suma, objetivo, notas, anulaciones, sello, caidas>>

\* const original = await tx.buscarDocumento(numeroOriginal); REFERENCIA_ANULADA si está anulado.
LeerOriginal(c) ==
  /\ pc[c] = "leerOriginal"
  /\ IF estado[O] = "ANULADO" THEN Revertir(c) ELSE Ir(c, "leerNotas") /\ UNCHANGED candado
  /\ UNCHANGED <<estado, monto, motivo, ultimo, m, suma, objetivo, notas, anulaciones, sello, caidas>>

\* problemasDeNotaCredito: suma de las notas de crédito vigentes sobre el original (lo confirmado ahora).
LeerNotas(c) ==
  /\ pc[c] = "leerNotas"
  /\ LET s == Sumar(NotasVigentes) IN
       IF RevisarSaldo /\ s + m[c] > TotalOriginal
       THEN Revertir(c) /\ UNCHANGED suma
       ELSE suma' = [suma EXCEPT ![c] = s] /\ Ir(c, "insertar") /\ UNCHANGED candado
  /\ UNCHANGED <<estado, monto, motivo, ultimo, m, objetivo, notas, anulaciones, sello, caidas>>

Insertar(c) ==
  /\ pc[c] = "insertar"
  /\ Ir(c, "confirmar")
  /\ UNCHANGED <<estado, monto, motivo, ultimo, candado, m, suma, objetivo, notas, anulaciones, sello, caidas>>

Confirmar(c) ==
  /\ pc[c] = "confirmar"
  /\ LET id == <<SerieDe(c), ultimo[c] + 1>> IN
       /\ estado' = [estado EXCEPT ![id] = "EMITIDO"]
       /\ monto' = [monto EXCEPT ![id] = m[c]]
  /\ ultimo' = [ultimo EXCEPT ![c] = @ + 1]
  /\ Revertir(c)   \* fin de la transacción: vuelve a "listo" y suelta los candados (lo de arriba ya quedó confirmado)
  /\ UNCHANGED <<motivo, m, suma, objetivo, notas, anulaciones, sello, caidas>>

(********************************* Anular **********************************)
\* "an" elige una nota existente (vigente o ya anulada: el usuario puede pedir anular cualquiera);
\* "ao" anula el original.
EmpezarAnulacion(p) ==
  /\ pc[p] = "listo" /\ anulaciones[p] < MaxAnulaciones
  /\ IF p = "ao"
     THEN objetivo' = [objetivo EXCEPT ![p] = O]
     ELSE \E n \in NotaIds : estado[n] # "NADA" /\ objetivo' = [objetivo EXCEPT ![p] = n]
  /\ anulaciones' = [anulaciones EXCEPT ![p] = @ + 1]
  /\ Ir(p, "bloquear")
  /\ UNCHANGED <<estado, monto, motivo, ultimo, candado, m, suma, notas, sello, caidas>>

\* await tx.bloquearSerie(identificadorDeNumero(numero))
BloquearAnulacion(p) ==
  /\ pc[p] = "bloquear"
  /\ Tomar(p, objetivo[p][1])
  /\ Ir(p, "leer")
  /\ UNCHANGED <<estado, monto, motivo, ultimo, m, suma, objetivo, notas, anulaciones, sello, caidas>>

\* const doc = await tx.buscarDocumento(numero); anularDocumento lanza YA_ANULADO.
LeerAnulacion(p) ==
  /\ pc[p] = "leer"
  /\ IF RevisarYaAnulado /\ estado[objetivo[p]] = "ANULADO" THEN Revertir(p) ELSE Ir(p, "revisarNotas") /\ UNCHANGED candado
  /\ UNCHANGED <<estado, monto, motivo, ultimo, m, suma, objetivo, notas, anulaciones, sello, caidas>>

\* notasVigentes(tx, doc): DOCUMENTO_CON_NOTAS. En el modelo solo el original tiene notas.
RevisarNotasVigentes(p) ==
  /\ pc[p] = "revisarNotas"
  /\ IF RevisarNotas /\ objetivo[p] = O /\ NotasVigentes # {} THEN Revertir(p) ELSE Ir(p, "actualizar") /\ UNCHANGED candado
  /\ UNCHANGED <<estado, monto, motivo, ultimo, m, suma, objetivo, notas, anulaciones, sello, caidas>>

\* UPDATE fhn_documentos SET estado = 'ANULADO' ...: el disparador revisa OLD.estado = 'EMITIDO'.
Actualizar(p) ==
  /\ pc[p] = "actualizar"
  /\ IF ConDisparador /\ estado[objetivo[p]] # "EMITIDO" THEN Revertir(p) ELSE Ir(p, "confirmarAnulacion") /\ UNCHANGED candado
  /\ UNCHANGED <<estado, monto, motivo, ultimo, m, suma, objetivo, notas, anulaciones, sello, caidas>>

ConfirmarAnulacion(p) ==
  /\ pc[p] = "confirmarAnulacion"
  /\ estado' = [estado EXCEPT ![objetivo[p]] = "ANULADO"]
  /\ sello' = sello + 1
  /\ motivo' = [motivo EXCEPT ![objetivo[p]] = sello + 1]
  /\ Revertir(p)
  /\ UNCHANGED <<monto, ultimo, m, suma, objetivo, notas, anulaciones, caidas>>

(********************************* Caídas **********************************)
Cae(p) ==
  /\ caidas < MaxCaidas
  /\ pc[p] \in PasosEnTx
  /\ Revertir(p)
  /\ caidas' = caidas + 1
  /\ UNCHANGED <<estado, monto, motivo, ultimo, m, suma, objetivo, notas, anulaciones, sello>>

Next ==
  \/ \E c \in Cajas : Empezar(c) \/ BloquearNota(c) \/ BloquearOriginal(c) \/ LeerOriginal(c) \/ LeerNotas(c)
                      \/ Insertar(c) \/ Confirmar(c)
  \/ \E p \in Anuladores : EmpezarAnulacion(p) \/ BloquearAnulacion(p) \/ LeerAnulacion(p) \/ RevisarNotasVigentes(p)
                           \/ Actualizar(p) \/ ConfirmarAnulacion(p)
  \/ \E p \in Procesos : Cae(p)

Spec == Init /\ [][Next]_vars

\* Variables locales muertas fuera del paso que las usa (ver Correlativos.tla).
Vista ==
  <<estado, monto, motivo, ultimo, candado, pc, notas, anulaciones, sello, caidas,
    [c \in Cajas |-> IF pc[c] = "listo" THEN 0 ELSE m[c]],
    [p \in Anuladores |-> IF pc[p] = "listo" THEN O ELSE objetivo[p]]>>

(******************************* Invariantes *******************************)
TypeOK ==
  /\ estado \in [Ids -> {"NADA", "EMITIDO", "ANULADO"}]
  /\ estado[O] # "NADA"

\* La suma de las notas de crédito vigentes nunca supera el total del original.
SaldoRespetado == Sumar(NotasVigentes) <= TotalOriginal

\* Un original anulado no tiene notas vigentes.
OriginalAnuladoSinNotas == estado[O] = "ANULADO" => NotasVigentes = {}

\* Un documento ANULADO nunca cambia: ni de estado ni de anulación.
AnuladoInmutable ==
  [][\A d \in Ids : estado[d] = "ANULADO" => (estado'[d] = "ANULADO" /\ motivo'[d] = motivo[d])]_vars
=============================================================================
