---------------------------- MODULE Correlativos ----------------------------
(***************************************************************************)
(* M1. Correlativos de una serie (NNN-NNN-TT) con varias cajas o réplicas  *)
(* de la API que emiten a la vez sobre el mismo AlmacenPostgres.           *)
(*                                                                         *)
(* Grano: el de las transacciones reales de packages/core/src/emision.ts   *)
(* (emitirConOriginal, elegirAutorizacion, anular,                          *)
(* registrarAutorizacionConAvisos) y packages/postgres/src/index.ts:       *)
(*   BEGIN -> SELECT ... FROM fhn_series ... FOR UPDATE (bloquearSerie)    *)
(*   -> reloj() con la serie ya bloqueada                                  *)
(*   -> FECHA_ANTERIOR_AL_ULTIMO -> SELECT fhn_autorizaciones              *)
(*   -> elegirAutorizacion -> INSERT fhn_documentos + UPSERT fhn_series    *)
(*   -> libro contable y alEmitir (pueden esperar a otras transacciones)   *)
(*   -> se relee el reloj: si venció la autorización, ROLLBACK             *)
(*   -> COMMIT.                                                            *)
(* La segunda lectura del reloj y el COMMIT forman un solo paso atómico:   *)
(* la latencia del propio COMMIT (fsync) es el piso físico y no se modela. *)
(* Aislamiento READ COMMITTED (el de BEGIN sin opciones): cada lectura ve  *)
(* lo confirmado en ese momento; las escrituras de una transacción solo se *)
(* ven al confirmar. Una caída del proceso o de la base en cualquier punto *)
(* antes del COMMIT equivale a ROLLBACK y libera el candado.               *)
(*                                                                         *)
(* Los interruptores Con*/Revisar*/... valen TRUE en el modelo fiel; cada  *)
(* archivo .cfg de mutante apaga uno o más para comprobar que TLC sí       *)
(* encuentra el contraejemplo (el modelo no es vacuo).                     *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
  Cajas,             \* procesos que emiten (cajas o réplicas)
  Auts,              \* autorizaciones: secuencia de [ini, fin, limite] ordenada por ini, sin solapes
  RegistradasIni,    \* autorizaciones registradas al empezar; las demás las registra el proceso "adm"
  DiaMax,            \* el reloj avanza de 1 a DiaMax
  MaxIntentos,       \* emisiones que intenta cada caja
  MaxCaidas,         \* caídas en total (de procesos o de la base)
  MaxAnulaciones,    \* anulaciones que hace el proceso "anu"
  ConBloqueo,        \* SELECT ... FOR UPDATE de la serie (bloquearSerie)
  ConUnico,          \* UNIQUE (tenant, identificador, correlativo) de fhn_documentos
  ConDisparador,     \* disparador fhn_serie_solo_avanza
  ReservaEnLaMismaTx,\* el número se reserva en la misma transacción que guarda el documento
  FiltrarVigentes,   \* elegirAutorizacion descarta las autorizaciones vencidas (fecha límite < hoy)
  RevisarFinDeRango, \* elegirAutorizacion exige rangoFinal >= siguiente
  RevisarCronologia, \* FECHA_ANTERIOR_AL_ULTIMO (Art. 43)
  RelojTrasBloqueo,  \* el reloj se lee con la serie ya bloqueada (si no, antes de abrir la transacción)
  RevisarAlConfirmar \* justo antes del COMMIT se relee el reloj y se revierte si venció la autorización

\* Autorizaciones de las corridas (el .cfg las asigna con Auts <- AutsModelo): 1-2 vence el día 1 y 3-4 el día 3.
AutsModelo == << [ini |-> 1, fin |-> 2, limite |-> 1], [ini |-> 3, fin |-> 4, limite |-> 3] >>
AutIni == [i \in DOMAIN Auts |-> Auts[i].ini]
AutFin == [i \in DOMAIN Auts |-> Auts[i].fin]
AutLimite == [i \in DOMAIN Auts |-> Auts[i].limite]

Adm == "adm"
Anu == "anu"
Nadie == "nadie"
Procesos == Cajas \cup {Adm, Anu}
NAuts == Len(AutIni)
Indices == 1..NAuts
MaxN == AutFin[NAuts]

VARIABLES
  reloj,        \* día actual
  serie,        \* fila confirmada de fhn_series: [ultimo, ultimaFecha] (0 = NULL)
  docs,         \* filas confirmadas de fhn_documentos, en orden de confirmación
  registradas,  \* autorizaciones confirmadas en fhn_autorizaciones
  candado,      \* quién tiene el candado FOR UPDATE de la fila de la serie
  pc,           \* paso de cada proceso
  hoy,          \* fecha que cada caja tomó del reloj (con la serie bloqueada o, en el mutante, antes de la transacción)
  leido,        \* estado de la serie que leyó cada proceso
  eleccion,     \* [aut, n] elegido por cada caja
  intentos, caidas, anulaciones

vars == <<reloj, serie, docs, registradas, candado, pc, hoy, leido, eleccion, intentos, caidas, anulaciones>>

Max(a, b) == IF a >= b THEN a ELSE b
MinDe(S) == CHOOSE x \in S : \A y \in S : x <= y
MaxDe(S) == IF S = {} THEN 0 ELSE CHOOSE x \in S : \A y \in S : x >= y
Rango(a) == AutIni[a]..AutFin[a]
Consumidos == {docs[i].n : i \in DOMAIN docs}

PasosEnTx == {"bloquear", "elegir", "insertar", "confirmar", "aparte", "registrar", "anular"}

Init ==
  /\ reloj = 1
  /\ serie = [ultimo |-> 0, ultimaFecha |-> 0]
  /\ docs = << >>
  /\ registradas = RegistradasIni
  /\ candado = Nadie
  /\ pc = [p \in Procesos |-> "listo"]
  /\ hoy = [c \in Cajas |-> 0]
  /\ leido = [p \in Procesos |-> [ultimo |-> 0, ultimaFecha |-> 0]]
  /\ eleccion = [c \in Cajas |-> [aut |-> 0, n |-> 0]]
  /\ intentos = [c \in Cajas |-> 0]
  /\ caidas = 0
  /\ anulaciones = 0

\* El reloj avanza en cualquier momento.
Tic == /\ reloj < DiaMax
       /\ reloj' = reloj + 1
       /\ UNCHANGED <<serie, docs, registradas, candado, pc, hoy, leido, eleccion, intentos, caidas, anulaciones>>

Liberar(p) == IF candado = p THEN Nadie ELSE candado

\* ROLLBACK (error de validación o de la base): se descarta todo lo no confirmado.
Revertir(p) == /\ pc' = [pc EXCEPT ![p] = "listo"]
               /\ candado' = Liberar(p)

(***************************** Emisión (cajas) *****************************)
\* Comienzo de emitir. Con RelojTrasBloqueo = FALSE (el código anterior a la corrección) el reloj se leía aquí,
\* antes de abrir la transacción: const ahora = reloj(); const hoy = hoyHonduras(...).
Empezar(c) ==
  /\ pc[c] = "listo" /\ intentos[c] < MaxIntentos
  /\ hoy' = [hoy EXCEPT ![c] = IF RelojTrasBloqueo THEN 0 ELSE reloj]
  /\ intentos' = [intentos EXCEPT ![c] = @ + 1]
  /\ pc' = [pc EXCEPT ![c] = "bloquear"]
  /\ UNCHANGED <<reloj, serie, docs, registradas, candado, leido, eleccion, caidas, anulaciones>>

\* BEGIN; bloquearSerie: SELECT ultimo, ultima_fecha FROM fhn_series ... FOR UPDATE.
\* Con el candado, la lectura ve lo confirmado por quien lo tuvo antes. Con RelojTrasBloqueo sigue
\* const ahora = reloj() (un Tic entre el bloqueo y esa lectura equivale a leer después el reloj ya avanzado).
Bloquear(c) ==
  /\ pc[c] = "bloquear"
  /\ IF ConBloqueo THEN candado = Nadie ELSE TRUE
  /\ candado' = IF ConBloqueo THEN c ELSE candado
  /\ leido' = [leido EXCEPT ![c] = serie]
  /\ hoy' = IF RelojTrasBloqueo THEN [hoy EXCEPT ![c] = reloj] ELSE hoy
  /\ pc' = [pc EXCEPT ![c] = "elegir"]
  /\ UNCHANGED <<reloj, serie, docs, registradas, eleccion, intentos, caidas, anulaciones>>

\* elegirAutorizacion(autorizaciones, ultimo, hoy).
Siguiente(c) == IF leido[c].ultimo > 0 THEN leido[c].ultimo + 1 ELSE AutIni[MinDe(registradas)]
Vigentes(c) == {a \in registradas : ~FiltrarVigentes \/ AutLimite[a] >= hoy[c]}
Candidatas(c) == {a \in Vigentes(c) : ~RevisarFinDeRango \/ AutFin[a] >= Siguiente(c)}

Elegir(c) ==
  /\ pc[c] = "elegir"
  /\ IF \/ (RevisarCronologia /\ leido[c].ultimaFecha > hoy[c])  \* FECHA_ANTERIOR_AL_ULTIMO
        \/ registradas = {}                                       \* SIN_AUTORIZACION
        \/ Candidatas(c) = {}                                     \* AUTORIZACION_VENCIDA / RANGO_AGOTADO
     THEN /\ Revertir(c)
          /\ UNCHANGED <<serie, eleccion>>
     ELSE LET a == MinDe(Candidatas(c))
              n == Max(Siguiente(c), AutIni[a])
          IN /\ eleccion' = [eleccion EXCEPT ![c] = [aut |-> a, n |-> n]]
             /\ IF ReservaEnLaMismaTx
                THEN /\ pc' = [pc EXCEPT ![c] = "insertar"]
                     /\ UNCHANGED <<serie, candado>>
                \* Mutante: el número se reserva y se confirma en una transacción propia; el documento se
                \* guarda después en otra.
                ELSE /\ serie' = [serie EXCEPT !.ultimo = n]
                     /\ candado' = Liberar(c)
                     /\ pc' = [pc EXCEPT ![c] = "aparte"]
  /\ UNCHANGED <<reloj, docs, registradas, hoy, leido, intentos, caidas, anulaciones>>

\* guardarDocumento: INSERT fhn_documentos y UPSERT fhn_series (aún sin confirmar: nadie más lo ve); luego
\* libroContable y alEmitir (en la API, el contador api_uso), que pueden esperar a otras transacciones: el reloj
\* puede avanzar (Tic) entre este paso y el COMMIT.
Insertar(c) ==
  /\ pc[c] = "insertar"
  /\ pc' = [pc EXCEPT ![c] = "confirmar"]
  /\ UNCHANGED <<reloj, serie, docs, registradas, candado, hoy, leido, eleccion, intentos, caidas, anulaciones>>

NuevoDoc(c) == [n |-> eleccion[c].n, aut |-> eleccion[c].aut, fecha |-> hoy[c], estado |-> "EMITIDO", confirmado |-> reloj]

\* Segunda lectura del reloj y COMMIT, en un solo paso atómico. Con RevisarAlConfirmar, si la fecha de
\* Honduras ya pasó la fecha límite de la autorización elegida, AUTORIZACION_VENCIDA revierte la transacción y el
\* número no se consume. La unicidad y el disparador se comprueban contra lo confirmado (sin el candado, el
\* segundo en confirmar es el que falla, como en Postgres).
Confirmar(c) ==
  /\ pc[c] = "confirmar"
  /\ IF \/ (RevisarAlConfirmar /\ reloj > AutLimite[eleccion[c].aut])
        \/ (ConUnico /\ eleccion[c].n \in Consumidos)
        \/ (ConDisparador /\ eleccion[c].n < serie.ultimo)
     THEN /\ Revertir(c)
          /\ UNCHANGED <<serie, docs>>
     ELSE /\ docs' = Append(docs, NuevoDoc(c))
          /\ serie' = [ultimo |-> eleccion[c].n, ultimaFecha |-> hoy[c]]
          /\ pc' = [pc EXCEPT ![c] = "listo"]
          /\ candado' = Liberar(c)
  /\ UNCHANGED <<reloj, registradas, hoy, leido, eleccion, intentos, caidas, anulaciones>>

\* Mutante ReservaEnLaMismaTx = FALSE: segunda transacción que guarda el documento ya reservado.
GuardarAparte(c) ==
  /\ pc[c] = "aparte"
  /\ IF ConUnico /\ eleccion[c].n \in Consumidos
     THEN /\ Revertir(c)
          /\ UNCHANGED <<serie, docs>>
     ELSE /\ docs' = Append(docs, NuevoDoc(c))
          /\ serie' = [serie EXCEPT !.ultimaFecha = hoy[c]]
          /\ pc' = [pc EXCEPT ![c] = "listo"]
          /\ UNCHANGED candado
  /\ UNCHANGED <<reloj, registradas, hoy, leido, eleccion, intentos, caidas, anulaciones>>

(*********************** Registro de una autorización ***********************)
\* registrarAutorizacionConAvisos: bloquea las series del punto, valida y guarda.
AdmBloquear ==
  /\ pc[Adm] = "listo" /\ (Indices \ registradas) # {}
  /\ IF ConBloqueo THEN candado = Nadie ELSE TRUE
  /\ candado' = IF ConBloqueo THEN Adm ELSE candado
  /\ pc' = [pc EXCEPT ![Adm] = "registrar"]
  /\ UNCHANGED <<reloj, serie, docs, registradas, hoy, leido, eleccion, intentos, caidas, anulaciones>>

\* Lee las autorizaciones, valida (sin duplicado ni solape) y confirma.
AdmRegistrar ==
  /\ pc[Adm] = "registrar"
  /\ LET a == MinDe(Indices \ registradas)
     IN registradas' = registradas \cup {a}
  /\ pc' = [pc EXCEPT ![Adm] = "listo"]
  /\ candado' = Liberar(Adm)
  /\ UNCHANGED <<reloj, serie, docs, hoy, leido, eleccion, intentos, caidas, anulaciones>>

(******************************** Anulación ********************************)
\* anular(numero): bloquea la serie, lee el documento y lo anula; guardarAnulacion recalcula ultima_fecha.
AnuBloquear ==
  /\ pc[Anu] = "listo" /\ anulaciones < MaxAnulaciones
  /\ \E i \in DOMAIN docs : docs[i].estado = "EMITIDO"
  /\ IF ConBloqueo THEN candado = Nadie ELSE TRUE
  /\ candado' = IF ConBloqueo THEN Anu ELSE candado
  /\ pc' = [pc EXCEPT ![Anu] = "anular"]
  /\ UNCHANGED <<reloj, serie, docs, registradas, hoy, leido, eleccion, intentos, caidas, anulaciones>>

FechasEmitidas(d) == {d[i].fecha : i \in {j \in DOMAIN d : d[j].estado = "EMITIDO"}}

AnuAnular ==
  /\ pc[Anu] = "anular"
  /\ \/ /\ \E i \in DOMAIN docs :
              /\ docs[i].estado = "EMITIDO"
              /\ LET d2 == [docs EXCEPT ![i].estado = "ANULADO"]
                 IN /\ docs' = d2
                    /\ serie' = [serie EXCEPT !.ultimaFecha = MaxDe(FechasEmitidas(d2))]
        /\ anulaciones' = anulaciones + 1
     \/ /\ ~\E i \in DOMAIN docs : docs[i].estado = "EMITIDO"   \* DOCUMENTO_NO_ENCONTRADO / YA_ANULADO
        /\ UNCHANGED <<docs, serie, anulaciones>>
  /\ pc' = [pc EXCEPT ![Anu] = "listo"]
  /\ candado' = Liberar(Anu)
  /\ UNCHANGED <<reloj, registradas, hoy, leido, eleccion, intentos, caidas>>

(********************************* Caídas **********************************)
\* El proceso muere dentro de la transacción: la base la revierte y libera el candado.
CaeProceso(p) ==
  /\ caidas < MaxCaidas
  /\ pc[p] \in PasosEnTx
  /\ Revertir(p)
  /\ caidas' = caidas + 1
  /\ UNCHANGED <<reloj, serie, docs, registradas, hoy, leido, eleccion, intentos, anulaciones>>

\* La base se reinicia: toda transacción abierta se revierte; lo confirmado persiste.
CaeBase ==
  /\ caidas < MaxCaidas
  /\ \E p \in Procesos : pc[p] \in PasosEnTx
  /\ pc' = [p \in Procesos |-> IF pc[p] \in PasosEnTx THEN "listo" ELSE pc[p]]
  /\ candado' = Nadie
  /\ caidas' = caidas + 1
  /\ UNCHANGED <<reloj, serie, docs, registradas, hoy, leido, eleccion, intentos, anulaciones>>

Next ==
  \/ Tic
  \/ \E c \in Cajas : Empezar(c) \/ Bloquear(c) \/ Elegir(c) \/ Insertar(c) \/ Confirmar(c) \/ GuardarAparte(c)
  \/ AdmBloquear \/ AdmRegistrar
  \/ AnuBloquear \/ AnuAnular
  \/ \E p \in Procesos : CaeProceso(p)
  \/ CaeBase

Spec == Init /\ [][Next]_vars

\* Vista para TLC (VIEW en el .cfg): las variables locales que ya no se van a leer (hoy, leido, eleccion de un
\* proceso que no está en el paso que las usa) se igualan a 0. Dos estados que solo difieren en valores muertos
\* se comportan igual, así que la exploración sigue siendo completa y tiene muchos menos estados.
Vista ==
  <<reloj, serie, docs, registradas, candado, pc, intentos, caidas, anulaciones,
    [c \in Cajas |-> IF pc[c] = "listo" \/ (RelojTrasBloqueo /\ pc[c] = "bloquear") THEN 0 ELSE hoy[c]],
    [c \in Cajas |-> IF pc[c] = "elegir" THEN leido[c] ELSE 0],
    [c \in Cajas |-> IF pc[c] \in {"insertar", "confirmar", "aparte"} THEN eleccion[c] ELSE 0]>>

(******************************* Invariantes *******************************)
TypeOK ==
  /\ reloj \in 1..DiaMax
  /\ candado \in Procesos \cup {Nadie}
  /\ \A i \in DOMAIN docs : docs[i].n \in 1..MaxN /\ docs[i].aut \in Indices /\ docs[i].estado \in {"EMITIDO", "ANULADO"}

\* Ningún correlativo se emite dos veces.
SinDuplicados == \A i, j \in DOMAIN docs : i # j => docs[i].n # docs[j].n

\* Todo correlativo está dentro del rango de la autorización con la que se emitió.
DentroDelRango == \A i \in DOMAIN docs : docs[i].n \in Rango(docs[i].aut)

\* Ningún documento lleva una fecha de emisión posterior a la fecha límite de su autorización (Art. 62).
FechaDentroDelLimite == \A i \in DOMAIN docs : docs[i].fecha <= AutLimite[docs[i].aut]

\* Más fuerte: ningún documento se CONFIRMA en un día posterior a la fecha límite de su autorización.
ConfirmadoDentroDelLimite == \A i \in DOMAIN docs : docs[i].confirmado <= AutLimite[docs[i].aut]

\* La fila de la serie cubre todo lo emitido (la serie nunca queda por debajo de un número consumido).
SerieCubreLoEmitido == \A i \in DOMAIN docs : docs[i].n <= serie.ultimo

\* Sin huecos: un número sin documento (ni emitido ni anulado) por debajo de otro consumido solo puede ser
\* uno que ninguna autorización registrada cubre, o uno de una autorización ya vencida el día en que se emitió
\* el siguiente documento (se reporta como no utilizado, Art. 42).
FechaDelSiguiente(k) ==
  LET mayores == {i \in DOMAIN docs : docs[i].n > k}
      i0 == CHOOSE i \in mayores : \A j \in mayores : docs[i].n <= docs[j].n
  IN docs[i0].fecha
SinHuecos ==
  \A k \in 1..MaxN :
    (k \notin Consumidos /\ \E i \in DOMAIN docs : docs[i].n > k) =>
      \/ \A a \in registradas : k \notin Rango(a)
      \/ \E a \in registradas : k \in Rango(a) /\ AutLimite[a] < FechaDelSiguiente(k)

\* Orden cronológico entre los documentos válidos (Art. 43).
OrdenCronologico ==
  \A i, j \in DOMAIN docs :
    (docs[i].estado = "EMITIDO" /\ docs[j].estado = "EMITIDO" /\ docs[i].n < docs[j].n) => docs[i].fecha <= docs[j].fecha

\* Propiedad de acción: la serie nunca retrocede (el último correlativo confirmado nunca baja).
SerieNoRetrocede == [][serie'.ultimo >= serie.ultimo]_vars
=============================================================================
