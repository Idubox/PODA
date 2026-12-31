# Incidente `CONTINUIDAD-2027`: instrucciones perdidas al cambiar de orquestador

Fecha: 2026-12-27 · Rama `chore/release-2.6.0`, base `232f31f`, sin commits.
Estado: **corregido con proveedores simulados; falta repetir el recorrido con proveedores reales**. La sección 0 dice cómo quedó. Las secciones 1 a 11 son el diagnóstico previo y se conservan como estaban: sus archivos, líneas y resultados son de antes de corregir.

## 0. Implementación (etapas 1, 2 y 3)

### Qué hace ahora

| Tema | Comportamiento | Dónde |
| --- | --- | --- |
| Mensajes | Una sola lista literal y cronológica: encargo, instrucciones, correcciones, cambios de objetivo y mensajes en vivo, con `#evento`, origen y estado. Las revocaciones se leen junto a lo que retiran | `task-context.ts`, `buildRecoveryPacket` |
| Objetivo | Señala el mensaje que lo fija (`#N`). El título recortado solo se usa en pantalla | `task-recovery.ts` |
| Recorrido | Orquestadores en orden, según el modelo que respondió. El elegido y no usado se marca aparte | `readTaskLog` |
| Sesión nativa antigua | Recibe lo que no tiene, sus correcciones recientes (hasta 2.000 caracteres) y la regla de que manda el último mensaje del usuario | `buildRecoveryPacket` |
| No cabe todo | El paquete empieza por `Context: INCOMPLETE`, con los números que faltan y cuántos caracteres. PODA no envía nada hasta que el usuario elige: todo, lo que cabe o volver al editor | `contextReady` |
| Cambio automático o asistido | Con contexto incompleto, el automático se detiene y la propuesta asistida lo dice | `transferOrchestrator`, `routing-policy.ts` |
| Consulta por número | `task <id> messages 3,7-9`. Sin huellas ni otros eventos, y sin cambiar el esquema de `idu_do` | `delegate-server.ts` |
| Turno fallido (R15) | El mensaje vuelve en el siguiente intento, una vez y con lo que se sabe de su entrega | `conversation.ts` |
| «Vamos con la B» | Llega con la parte de la respuesta que explica B, como declaración del modelo | `repliesFor` |

Las expresiones regulares solo dan prioridad cuando no cabe todo. Si fallan, el mensaje se cuenta como omitido.

**Recuperación local.** «Enviar todo» lo resuelve PODA leyendo el registro de la propia tarea, sin llamar a otro modelo ni pedir una herramienta prohibida. El usuario ve antes el tamaño y a qué CLI va.

### Límite efectivo

- **24.000 caracteres para el paquete completo**, con metadatos, revocaciones, recorrido y respuestas citadas. Es un techo: el incidente ocupa 3.978. No incluye el mensaje que se está enviando.
- **Primero, todo entero.** Solo si no cabe se elige: el último mensaje, el encargo, los que no tienen respuesta, los cuatro cortos más recientes, los que corrigen o comparten palabras con el mensaje actual, y el resto del más nuevo al más antiguo. Se muestran siempre en orden cronológico.
- **Un mensaje solo se parte** si no cabe entero, y entonces va hasta 8.000 caracteres entre principio y final.
- **Las demás secciones tienen tope propio solo cuando no cabe todo.** Si dejan fuera algo que puede obligar, el paquete pasa a incompleto.
- **CLI que reciben el mensaje como argumento:** en Windows el techo baja a 28.000 caracteres, mensaje incluido. Es un margen sobre el límite conocido de Windows; no se midió aquí.
- **«Enviar todo»** no usa el techo de 24.000, pero sí el de la CLI.

### Estados de un mensaje sin respuesta

| Se sabe que | El paquete dice |
| --- | --- |
| La CLI no llegó a abrirse | `never delivered` |
| Se abrió y no escribió nada | `maybe delivered, without an answer` |
| Escribió algo y no terminó | `received by the CLI, without an answer` |
| PODA se cerró a mitad del turno | `no record of an answer` |

El paquete añade que es la petición ya hecha y no una autorización nueva. Las operaciones usan los estados que ya existían: las de resultado desconocido van con `canRetry=false`, y las terminadas desde entonces, como «do NOT repeat».

### Respuestas anteriores del modelo

`project-memory.ts` no sirve para esta relación:

- recorta a 40.000 caracteres por mensaje, 20 mensajes por conversación y 200.000 por sesión;
- solo las 5 sesiones más recientes van completas (las demás, a 1.500 por mensaje), y guarda 40;
- no anota número de turno ni de evento, y omite los turnos fallidos.

Por eso la respuesta se guarda en el registro de la tarea, sin secretos y hasta 40.000 caracteres. Solo viaja si un mensaje nombra una de sus opciones: entera hasta 2.000 caracteres, y si es mayor solo la parte de esa opción. Si la opción no está en nada guardado, el contexto se declara incompleto. PODA no interpreta qué se aceptó.

### Antes y después

Caracteres del paquete completo y datos vigentes conservados. Tokens = caracteres / 4; en español suelen ser más.

| Escenario | Antes | Después | Tokens est. | Omitido ahora | Con «Enviar todo» |
| --- | --- | --- | --- | --- | --- |
| Incidente | 3.601 · 8/12 | 3.978 · **12/12** | 995 | nada | — |
| Decisión y 20 cortos | 1.845 · 0/1 | 3.008 · **1/1** | 752 | nada | — |
| Decisión y 50 cortos | 1.847 · 0/1 | 5.258 · **1/1** | 1.315 | nada | — |
| Decisión y 150 cortos | 1.872 · 0/1 | 12.921 · **1/1** | 3.231 | nada | — |
| Decisión y 150 de 600 | 2.175 · 0/1, sin avisar | 22.268 · 0/1, **avisa** | 5.567 | 114 de 152 mensajes, 68.197 caracteres | 92.506 |
| Lo mismo, con restricción reconocible | 2.249 · 0/1 | 23.476 · **1/1**, avisa | 5.869 | 114 mensajes, 68.196 caracteres | — |
| Mensaje de 8.000, final | 1.501 · 0/1 | 9.261 · **1/1** | 2.316 | nada | — |
| Mensaje de 9.000, centro | sin medir | 10.261 · **1/1** | 2.566 | nada | — |
| Mensaje de 40.000, centro | 1.502 · 0/1, sin avisar | 9.524 · 0/1, **avisa** | 2.381 | 32.000 caracteres | 41.147 |
| Mensaje de 40.000, final | 1.502 · 0/1 | 9.524 · **1/1**, avisa | 2.381 | 31.999 caracteres | — |
| Diez cambios de CLI | 1.305 · 1/1 | 1.906 · 1/1 | 477 | nada | — |

| Medida | Antes | Después |
| --- | --- | --- |
| Decisiones perdidas en el incidente | 4 | 0 |
| Restricciones anteriores perdidas en el incidente | 0 de 8 | 0 de 8 |
| Decisión sustituida que se lee como vigente (R08) | sí | no |
| Construir el paquete | 1,4–1,7 ms | 4–21 ms si cabe todo; hasta 62 ms si hay que elegir |
| Huella de Git y archivos, aparte | unos 200 ms | 252 ms (varía con la carga del equipo) |
| Contexto añadido al siguiente turno normal | 0 | 0 |
| Contexto añadido tras un turno fallido, misma sesión | 0, y se perdía el mensaje | 2.156 caracteres en el caso medido |
| Consultas necesarias en el incidente | al menos una, prohibida | ninguna |
| Leer un mensaje bajo demanda | 11.564 caracteres (todos los eventos) | 1.069 |
| Eventos por turno | 4 | 4 |
| Llamadas a modelos | 0 | 0 |

El registro crece ahora con cada respuesta: 2.084, 4.584 y 41.584 bytes por turno con respuestas de 500, 3.000 y 40.000 caracteres.

### Pruebas

`test/poda-continuity-2027.test.ts` ya no tiene `todo`. G1–G3 se mantienen, R01–R16 son obligatorias y N01–N16 son nuevas. El nombre de cada una dice qué comprueba: `complete recovery`, `detects what is missing`, `blocks`, `no duplicates`, `order and validity` o `isolation`. Inspeccionan el texto que recibe el proveedor simulado y, en los casos de aviso, la pantalla.

`test/poda-continuity-2027-alternatives.test.ts` conserva el nombre, pero ya no contiene prototipos: mide el paquete real.

Pruebas anteriores que cambiaron:

| Archivo | Cambio |
| --- | --- |
| `poda-continuity-953`, `poda-continuity-phaseb` | Buscaban la línea «Constraints (active & binding…)», que ya no existe. Ahora exigen el mensaje entero con sus restricciones y las revocadas a la vista |
| `poda-task-recovery` | **El tope de dos comprobaciones sube de 12.000 a 24.000 caracteres**, el nuevo límite. A cambio exigen que el paquete se declare incompleto |
| `poda-routing-policy` | El paquete de prueba incluye el campo nuevo `completeness` |

### Problemas abiertos

1. **Sin probar con modelos reales.** Está demostrado qué texto reciben, no que lo interpreten bien.
2. **La vigencia la interpreta el modelo.** PODA conserva palabras, orden y revocaciones explícitas; no decide qué quiso decir el usuario.
3. **Lo que una sesión nativa compactó no se puede saber.** Se repite lo reciente y se señala el resto.
4. **«Enviar lo que cabe» puede dejar fuera un dato vigente**, declarado. Pasa en el centro de un mensaje de 40.000 y en historiales largos sin marcas.
5. **«Enviar todo» no siempre es posible** en CLI que reciben el mensaje como argumento. La opción aparece desactivada y con el motivo.
6. **Referencias sin etiqueta.** «La segunda que dijiste» o «esa opción» no se detectan. De esa respuesta solo llegan los primeros 180 caracteres, sin aviso.
7. **Registros anteriores** guardan solo 180 caracteres de cada respuesta. Si se nombra una de sus opciones, se avisa.
8. **Disco.** `checkpoint.json` sigue copiando los mensajes largos (1,2 MB con 40 de 40.000) y cada `state` lleva la huella completa, unos 5,6 KB. No se tocó por no ser parte del incidente.
9. **El límite de argumentos de Windows** no se midió con cada CLI.

## 1. Resumen

- **Causa.** El paquete corta cada mensaje posterior al encargo a sus primeros 600 caracteres (`task-recovery.ts:53` y `:1905`). El mensaje a Helium tenía 1.031 y las decisiones iban al final: 1.031 − 600 = los 431 que faltaron.
- **No se perdió nada en disco.** El mensaje está entero en el evento #16.
- **Claude no podía recuperarlo.** El usuario había prohibido las herramientas y lo que falta solo se lee con una.
- **No es un caso aislado.** De 20 casos reproducidos, 19 fallan. Con 20 mensajes cortos detrás, una decisión desaparece aunque sea breve.
- **Propuesta.** Enviar los mensajes del usuario literales, en una sola lista ordenada y con un presupuesto común. Cuando no quepan, decirlo al modelo y al usuario. En el incidente ocupa menos que hoy (3.341 caracteres frente a 3.601) y conserva 12 de 12 datos frente a 8.

## 2. Evidencia

| Origen | Qué aporta |
| --- | --- |
| Registro real | Leído con `idu_do(need: "task tarea-C …")`, solo esta tarea y sin modificarla. 27 eventos |
| Reproducción | `test/poda-continuity-2027.test.ts`: pegado, Enter, `/terminal`, `/modelo` y `/resumen` reales, con proveedores simulados. Se inspecciona el texto que recibe cada uno |
| Código | Leído; las afirmaciones llevan archivo y línea |

Diferencias: la última pregunta está abreviada en la reproducción, y su paquete mide 3.601 caracteres frente a los 4.145 anotados en el real. El corte de 431 es idéntico. PODA no guarda el paquete enviado: del real solo quedan su tamaño y la cita de Claude.

## 3. Recorrido de los datos

```text
pegar            chat.ts, podaTypedText            los saltos de línea pasan a ser espacios
  → clasificar   classifyTaskTurn                  instruction | correction | goal_change | …
  → guardar      appendEvent → .events.jsonl       ENTERO, antes de llamar al modelo
                 applyEvent  → checkpoint.json     últimas 30 instrucciones y 30 correcciones, enteras
                 extractCriticalConstraints        copia las frases que reconoce una expresión regular
  → cambiar      transferOrchestrator              sesión nueva siempre; anota `transfer`
  → empaquetar   buildRecoveryPacket               AQUÍ SE PIERDE
  → enviar       paquete + "[User message]" + mensaje actual
```

Ni `orchestrator.ts` ni el puente de Antigravity recortan el texto al enviarlo.

### Límites del paquete

| Contenido | Límite | Al pasarse |
| --- | --- | --- |
| Encargo | 8.000 | Principio y final; el centro se omite con aviso |
| Cada instrucción o corrección | 600 | Solo el principio |
| Todas las de un tipo | 1.500 y 12 mensajes | Se detiene en la primera que no cabe y descarta las anteriores |
| Mensaje durante un turno | 400, los últimos 16 | Solo el principio |
| Objetivo | 90 | Se corta |
| Respuesta del modelo | 180, las últimas 4 | Se corta |

## 4. Respuestas al diagnóstico

| Pregunta | Respuesta |
| --- | --- |
| ¿Dónde están íntegros los mensajes? | En `<proyecto>.tasks/<tarea>.brief.txt` y `.events.jsonl`, sin recorte y con los secretos ocultos. `project-memory.ts` guarda otra copia, hasta 40.000 por mensaje y 20 mensajes, que el paquete no usa |
| ¿Se recupera el mensaje de Helium? | Sí, evento #16. Pero `task <id> events` devuelve también la huella de archivos de cada turno, unos 5,4 KB por evento, y el paquete no dice qué número pedir |
| ¿Las decisiones se guardan aparte del texto? | No. `decisions` solo recibe permisos de agentes. En el incidente hay 0 |
| ¿Qué pasa con las instrucciones antiguas? | Salen del paquete. Quedan en disco, y el paquete afirma «their constraints are all above», que **es falso** si la expresión regular no las reconoció |
| ¿Por qué faltan restricciones estructuradas? | Tres causas, abajo |
| ¿Por qué se repiten? | Solo se unen si el texto es idéntico. «No consultes herramientas, archivos ni agentes» y la misma con «historiales» son dos |
| ¿Por qué Goal corta el identificador? | Es el título de la lista: los primeros 90 caracteres del encargo (`:1667` y `:1703`) |
| ¿Se conserva el historial de cambios? | En disco sí. En el paquete solo llega el último. Además, `transfer` anota el modelo previsto: el segundo dice `gemini-4-neon-high` y contestó `gemini-helium-xhigh` |
| ¿Protegía la corrección de 953? | No este caso. Sus pruebas pasan hoy con el fallo presente: ningún mensaje posterior al encargo llega a 600 caracteres, y la de 52 mensajes solo mira la línea de restricciones |

**Restricciones que faltan en el registro estructurado**

- «No instalar dependencias»: el pegado une las líneas, queda detrás de «Restricciones permanentes:» y la expresión exige que abra la frase.
- «No utilizar agentes adicionales»: `utilizar` no está en la lista de verbos.
- «queda prohibido utilizar servicios externos» y «prohíba eliminar registros»: van en mitad de la frase.

Las originales sí llegaron a Claude, porque el encargo y el mensaje a Codex cabían enteros. Lo que se perdió fue lo último que decidió el usuario.

### Hallazgos que no estaban en el informe

1. **Orden.** Las correcciones se muestran después de las instrucciones, sin número. Una corrección antigua se lee como la más reciente (R08).
2. **Revocadas.** El encargo se envía literal, con la restricción ya revocada. Si el mensaje que la revocó salió del paquete, nada lo dice (R10).
3. **Temporal y permanente.** «No consultes herramientas», pedido para una respuesta, queda como «active & binding» para toda la tarea. Lo mismo pasa con un requisito del producto (R11).
4. **Turno fallido.** Si falla un turno en una sesión que sigue abierta, el siguiente mensaje sale solo y no se repite el que falló (R15). Que la CLI lo conservara depende de cada una; no se ha comprobado.
5. **Barrera de enrutamiento.** `routing-policy.ts:411` compara el paquete con las restricciones que declara el propio paquete. Salvo que quien llama añada otras, no habría detectado este incidente.
6. **Propuestas del modelo.** «Elige la opción B» llega, pero qué era la opción B no: la respuesta se guarda cortada a 180 caracteres.

## 5. Reproducción: resultados antes de corregir

| Caso | Resultado | Qué se pierde |
| --- | --- | --- |
| R01 Recorrido real, decisiones | ✗ | Las cuatro |
| R02 Recorrido real, ocho restricciones anteriores | ✓ | Llegan en el texto literal |
| R03 Identificador en el objetivo | ✗ | `CONTINUIDAD` |
| R04 Orden de orquestadores | ✗ | Solo llega el último cambio |
| R05 Mensaje de 1.000 | ✗ | El final |
| R05 Mensaje de 8.000 y de 40.000 | ✗ ✗ | El centro y el final |
| R06 Decisión y 20, 50 o 150 mensajes cortos | ✗ ✗ ✗ | La decisión |
| R07 Mensaje de 700 durante un turno | ✗ | El final |
| R08 Cambios sucesivos | ✗ | El nombre sustituido se lee el último |
| R09 Restricciones que la expresión no reconoce, y 20 mensajes | ✗ | Las tres |
| R10 Revocación explícita | ✗ | Nada dice que se retiró |
| R11 Temporales y de producto | ✗ | Se presentan como permanentes |
| R12 Reinicio y sin memoria nativa | ✗ | Las cuatro decisiones |
| R13 Sesión antigua con otra información | ✗ | Las decisiones, y qué fuente prevalece |
| R14 Fallo del destino y dos reintentos | ✗ | Las decisiones, ya en el primer intento |
| R15 Mensaje de un turno fallido | ✗ | El mensaje |
| R16 No cabe todo | ✗ | No avisa a nadie y afirma algo falso |

De 40.000 no se exige que quepa: basta con que el paquete se declare incompleto y nombre el mensaje. G1, G2 y G3 (disco íntegro, aislamiento e identidad) pasan y deben seguir pasando.

Los casos abiertos usan `todo`: se ejecutan y muestran su fallo sin romper la suite. **Una suite en verde no significa que el incidente esté resuelto.** Al corregir cada uno, `open` pasa a `test`.

## 6. Alternativas

Prototipos solo de prueba, en `test/poda-continuity-2027-alternatives.test.ts`, sobre el mismo registro en disco. Presupuesto de A y D: 24.000 caracteres. Cada celda: caracteres y datos vigentes conservados.

| Escenario | Hoy | B. Solo estructurado | A. Literal | D. Literal con prioridad | Historial entero |
| --- | --- | --- | --- | --- | --- |
| Incidente | 3.601 · 8/12 | 967 · 5/12 | 3.265 · 12/12 | **3.341 · 12/12** | 2.575 |
| Decisión y 20 cortos | 1.845 · 0/1 | 531 · 0/1 | 2.260 · 1/1 | **2.260 · 1/1** | 1.500 |
| Decisión y 50 cortos | 1.847 · 0/1 | 531 · 0/1 | 4.510 · 1/1 | **4.510 · 1/1** | 3.630 |
| Decisión y 150 cortos | 1.872 · 0/1 | 532 · 0/1 | 12.172 · 1/1 | **12.172 · 1/1** | 10.832 |
| Decisión y 150 de 600 | 2.175 · 0/1 | 532 · 0/1 | 24.534 · avisa | **24.534 · avisa** | 90.532 |
| Lo mismo, con una restricción reconocible | 2.249 · 0/1 | 549 · 0/1 | 24.534 · avisa | **24.533 · 1/1** | 90.531 |
| Mensaje de 8.000, final | 1.501 · 0/1 | 530 · 0/1 | 8.701 · 1/1 | **8.701 · 1/1** | 8.021 |
| Mensaje de 40.000, centro | 1.502 · 0/1 | 530 · 0/1 | 8.917 · avisa | **8.917 · avisa** | 40.022 |
| Diez cambios de CLI | 1.305 · 1/1 | 532 · 0/1 | 1.145 · 1/1 | **1.345 · 1/1** | 423 |

«Avisa»: el dato no cabe, y el paquete lo dice y nombra el mensaje. «Historial entero» son solo los mensajes, sin el resto del paquete.

- **Tokens estimados** (caracteres / 4, la cuenta de PODA; en español suelen ser más): incidente 901 → 836. Máximo de D, unos 6.100.
- **Preparación:** 1,4–1,7 ms hoy y 3,5–5,5 ms en D. Los 190 ms del incidente son la huella de Git y archivos: 200 ms medidos en este repositorio.
- **Restricciones perdidas en el incidente:** B pierde 3 de las 8 anteriores y la de movimientos. A y D, ninguna.
- **Decisiones obsoletas:** hoy el orden puede invertirlas (R08). A y D las muestran en orden y con número.
- **Consultas extra:** hoy hace falta al menos una en el incidente, y estaba prohibida. A y D, ninguna mientras quepa.
- **Crecimiento:** A y D crecen con lo que escribe el usuario hasta el presupuesto y ahí paran. Cada cambio de CLI añade una entrada corta.

### C. Que el orquestador anote las decisiones

No se midió: su calidad depende del modelo y no se podían usar proveedores reales. No sirve como garantía:

- En el incidente todos los mensajes prohibían herramientas, así que no habría podido anotar nada.
- Si se queda sin cuota, lo último es justo lo que falta.
- Puede anotar mal, y parecería una instrucción del usuario.

Sirve más adelante como ayuda para tareas que no quepan, siempre como «declarado por el modelo» y con el número del mensaje original.

## 7. Arquitectura recomendada: D, sin C por ahora

No se intenta entender qué está vigente. PODA conserva las palabras, su orden y su origen, y comprueba si van todas.

| Capa | Qué es | Dónde |
| --- | --- | --- |
| Historial original | Lo que dijo el usuario, entero | `brief.txt` y `events.jsonl`, como hoy |
| Estado vigente | Lo que PODA sabe con certeza: revocaciones explícitas, cancelados, operaciones, orquestadores | `checkpoint.json`, como hoy |
| Paquete | Vista de los dos anteriores para un destino | Se construye en cada intento |

1. **Una sola lista** con el encargo, instrucciones, correcciones, cambios de objetivo y mensajes en vivo, en orden y con `#número`. Los no confirmados lo indican.
2. **Un presupuesto común.** Primero el encargo y el último mensaje, hasta 8.000 cada uno; después los recientes, los que parecen corregir o prohibir, y el resto. Se muestran siempre en orden cronológico.
3. **Las expresiones regulares solo dan prioridad.** Si se equivocan, un mensaje pierde el turno; nunca se afirma algo falso. No hace falta añadir ninguna.
4. **Restricciones sueltas solo si su mensaje no va entero**, como «posible restricción, del mensaje #N». Así desaparecen los duplicados, y lo temporal y lo del producto se leen en su contexto.
5. **Revocadas a la vista**, con el mensaje que las retiró.
6. **Paquete incompleto declarado.** El modelo lo lee al principio, con los números que faltan y la orden de no seguir si no puede leerlos. El usuario lo ve antes de enviar. Un cambio automático o asistido se detiene.
7. **Consulta barata:** `task <id> messages` devuelve los mensajes del usuario por número, sin huellas. La sección ya existe; no cambia el esquema de `idu_do`.
8. **Qué prevalece:** el paquete dice que manda sobre lo que recuerde la sesión.

Si las herramientas están prohibidas y no cabe todo, PODA no se salta la prohibición. Ofrece al usuario enviar el historial completo, con su tamaño estimado.

## 8. Costos y riesgos

- **Más tokens en tareas largas:** hasta unos 6.100 estimados por cambio de CLI. Se paga al abrir la sesión, no en cada turno, aunque queda en su contexto.
- **Interpretar sigue siendo del modelo.** Recibe las palabras en orden; PODA no puede garantizar que las entienda.
- **Un dato antiguo, sin marca y en una tarea enorme** puede quedar fuera. La diferencia es que se dice.
- **«Elige la opción B»** sigue abierto. La respuesta completa está en `project-memory.ts`; incluir la última es una decisión aparte.
- **Repetir un mensaje de un turno fallido** (R15) puede duplicarlo. Debe ir marcado como posiblemente recibido.
- **Pruebas actuales** que comprueban las palabras del paquete, como `Constraints (active & binding…)`, habrá que adaptarlas sin rebajar lo que exigen.

## 9. Plan

| Etapa | Cambio | Casos que debe cerrar |
| --- | --- | --- |
| 1 | Lista única literal, presupuesto común, objetivo sin cortar, ruta de orquestadores, revocadas, qué prevalece | R01, R03–R14 (de R05, el de 40.000 necesita la 2) |
| 2 | Paquete incompleto declarado, aviso al usuario, barrera de enrutamiento, `task <id> messages` completo | R05 de 40.000, R16 |
| 3 | Mensaje de un turno fallido; opción de enviar todo | R15 |
| 4 | Simplificar lo que queda sin uso | Sin cambios de comportamiento |
| 5 | Repetir el recorrido real, con autorización | El incidente |

Las etapas 1 y 2 deben ir juntas en la misma versión: más texto sin aviso repetiría el problema en tareas más largas.

## 10. Qué se puede simplificar

- `inlineTurns`, sus tres límites y el recorte propio de los mensajes en vivo: los sustituye la lista única.
- La línea «active & binding» y la frase «their constraints are all above».
- `Goal` en el paquete, salvo cambio de objetivo explícito.
- Las copias de instrucciones y correcciones en `checkpoint.json`: repiten el registro. Con 40 mensajes de 40.000, el archivo llega a 1,2 MB y se reescribe en cada evento.
- La huella completa en cada evento `state`: bastaría guardarla cuando cambia.

Conservar los saltos de línea al pegar ayudaría al modelo y a las expresiones, pero cambia el editor y no hace falta para corregir esto.

## 11. Cómo repetirlo

```text
idu_do(action: "test", run: "test", files: ["test/poda-continuity-2027.test.ts"])
idu_do(action: "test", run: "test", files: ["test/poda-continuity-2027-alternatives.test.ts"])
```

En los casos de 20 mensajes o más, los intermedios se guardan con la misma llamada que usa la conversación, sin pasar por la pantalla. La decisión, el cambio de CLI y la entrega sí recorren la ruta completa. En R07 el mensaje en vivo se escribe directamente en el registro.
