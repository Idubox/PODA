# Memoria y continuidad: PODA frente a Engram

Fecha: 2026-12-28 · Tarea `CONTINUIDAD-2028` · Rama `chore/release-2.6.0`, base `232f31f`, sin commits.
Estado (2026-12-29): **etapas 1, 2 y 3 implementadas en local (sin commit)** en `task-recovery.ts` y `conversation.ts`; la prueba del incidente ya es normal (sin `todo`) y se añadió una batería de regresión en `test/poda-references-869.test.ts`. Sin Engram, sin dependencias nuevas y sin llamadas extra a modelos. Lo que sigue es el diagnóstico previo, conservado tal cual.

## 1. Conclusión

1. **El incidente es un fallo de selección, no de almacenamiento.** PODA tenía la respuesta #28 entera en el registro de la tarea. No la envió porque solo busca respuestas cuando el usuario nombra una letra o un número ("la B", "opción 2"). "La segunda" no coincide con nada.
2. **Engram no lo habría resuelto** en las condiciones pedidas: sin llamadas extra a modelos, sin herramientas del orquestador y sin resumen manual. Su documentación dice que las respuestas ordinarias del agente principal no se capturan.
3. **`Context: COMPLETE` promete de más.** Solo mide que los mensajes del usuario estén enteros, no que estén las respuestas a las que se refieren.
4. **Se recomienda la variante G de la alternativa E**: usar la relación que el registro ya tiene entre cada mensaje y la respuesta que el usuario tenía delante. No necesita Engram, índice, dependencias, almacenamiento nuevo ni llamadas a modelos.
5. **G no lo recupera todo.** En las pruebas conserva todo en 18 de 21 casos y declara lo que falta en los otros 3. Hoy son 6 de 21, y en 15 calla.

## 2. El incidente

| Mensaje | Contenido | Qué recibió el siguiente orquestador |
| --- | --- | --- |
| #28, modelo | Tres alternativas con encabezado, sin letras ni números (unos 2,2 KB) | Los primeros 180 caracteres |
| #30, usuario | "Vamos con la segunda que me propusiste" | Entero |
| #38, modelo | Dice que no conoce la alternativa elegida | — |

Causa en el código:

- `repliesFor` (`src/poda/terminal/task-context.ts:356`) parte de `labelsIn` (`:323`), que usa `LABEL_RE` (`:321`): palabras como "opción" más una letra o un número. No contempla ordinales, "eso" ni "la anterior".
- Sin etiqueta solo queda una salida: un "sigue" reconocido, o una respuesta con A/B o 1/2 (`:372-377`). #28 usa encabezados.
- Si no se busca ninguna respuesta, no falta ninguna. El estado sigue en `COMPLETE`.

El traspaso de esta misma investigación lo repitió: #28 llegó cortada a 180 caracteres y en su lugar viajaron unos 1.200 de #38, porque el texto del usuario contenía "opción B". Es decir, hay **falsos negativos y falsos positivos**.

## 3. Fuentes y lo que no se pudo comprobar

De Engram se usó Context7, el mecanismo público autorizado (`/gentleman-programming/engram`): `DOCS.md`, `COMPARISON.md`, `docs/PLUGINS.md`, `docs/AGENT-SETUP.md`, `docs/codebase/*` y la skill de Claude Code. Son de la rama `main`; algunas partes se contrastaron con la etiqueta v3.7.0.

**Actualización (2026-12-28, prueba real):** la versión 3.9.0, los PR 2628 y 2629 y parte del complemento de Pi ya se leyeron en GitHub con `look`. Lo comprobado está en la sección 13, y la tabla de abajo dice lo que falta. La conclusión no cambia.

**Corrección:** una versión anterior de este documento llamaba "no accesible" a lo que sigue. Era falso: solo se había comprobado que Context7 no lo contiene. El usuario verificó en GitHub que todo es accesible y que la versión estable es la 3.9.0 (commit `fa4ed0b318abaa13d8002f292297a6e31da1d6ed`). `store.go` tiene 576.621 caracteres, `plugin/pi/index.ts` 175.031 y `plugin/opencode/engram.ts` 63.809. Esta investigación no los leyó; por qué, en `orchestrator-capability-audit.md`.

| Context7 no lo contiene | Estado |
| --- | --- |
| Versión 3.9.0 | **Leída**: su nota de publicación (sección 13). De la 3.8.0 solo se vio el principio |
| PR 2628 y 2629 | **Leídos**: su descripción. No sus cambios de código archivo por archivo |
| `plugin/pi/index.ts` | **Leído en parte**, en `main`: instrucciones que inyecta, captura de mensajes y compactación |
| `plugin/opencode/engram.ts` | Sin leer |
| `internal/store/store.go` | Sin leer: orden exacto de deduplicación, `topic_key`, transacciones y límites |
| Sus archivos de prueba | Sin leer |

**Salvo la sección 13, lo que sigue sobre Engram es lo que declara su documentación, no código leído.** La conclusión 2 se mantiene en 3.9.0, al menos con Pi: su código dice "Final assistant responses are not automatically captured".

## 4. Qué hace Engram

### Automático o dependiente del modelo

| Qué se conserva | Automático | Depende de que el modelo llame a una herramienta |
| --- | --- | --- |
| Instrucciones del usuario | Sí con los plugins de OpenCode y Pi. En Pi, de más de 10 caracteres. Hasta 3.8.0 se cortaban a 2.000; desde 3.9.0 van enteras, con el límite de 50.000 bytes del almacén | `mem_save_prompt` en el resto |
| **Respuestas ordinarias del modelo** | **No** ("Ordinary responses are not universally captured") | Solo si decide guardarlas con `mem_save` |
| Resultado de subagentes | Captura pasiva en OpenCode y Claude Code | `mem_capture_passive`, con una sección `## Key Learnings:` |
| Observaciones y decisiones | No ("Agent decides what matters") | `mem_save`, `mem_update`, `mem_judge` |
| Resumen de sesión | En Pi, el de la compactación | `mem_session_summary` |
| Recuperación | Contexto inyectado al empezar y tras compactar | `mem_search` → `mem_timeline` → `mem_get_observation` |

En Claude Code, tras compactar, el hook inyecta contexto y **ordena al agente** llamar a `mem_session_summary`. La documentación avisa de que sin ese paso se pierde lo anterior.

### Mecanismos revisados

| Tema | Cómo lo describe |
| --- | --- |
| Almacén | SQLite con FTS5, 27 herramientas. Los plugins usan un proceso local en el puerto 7437 |
| `topic_key` | Mismo proyecto, ámbito y tema: actualiza y suma una revisión |
| Duplicados | Por huella, proyecto, ámbito, tipo y título, dentro de una ventana de tiempo |
| Decisiones sustituidas | Relaciones `supersedes` y `conflicts_with`; las juzga el agente. Los candidatos salen de una heurística de palabras |
| `mem_timeline` | Observaciones vecinas de la misma sesión, no mensajes |
| `mem_context` | 16 KiB por defecto, 64 KiB como máximo |
| Límite por observación | 50.000 bytes por defecto; vista previa de búsqueda de 300 caracteres |
| Sesiones | Reserva de 30 minutos, continuaciones `:resume:N`; ante la duda, no continúa |
| Fallo a mitad de un guardado | Identificador de operación para no guardar dos veces (`replay-safe-observation-saves.md`, en `main`) |
| Privacidad | Quita lo marcado con `<private>`. Dice no ser un detector completo de secretos |
| Relación mensaje → respuesta | No existe. De los mensajes dice: "This is not an observation-ID-to-prompt-ID link" |

### ¿Habría resuelto #28 → #30?

No. #28 es una respuesta ordinaria del agente principal: no se guarda sola. #30 sí se habría guardado con un plugin compatible, pero sin relación con #28. Solo habría funcionado si Helium hubiera llamado a `mem_save` con las tres alternativas y el siguiente las hubiera buscado: dos pasos que dependen del modelo. Además, en esa tarea el uso de herramientas estaba restringido.

No se verificó si hay un adaptador de Engram para Antigravity o Command Code, que son las CLI de ese tramo.

**Licencia:** MIT, permite reutilizar código conservando el aviso. Nombre y logotipos son marcas aparte (`TRADEMARKS.md`). Aquí no se recomienda copiar código.

## 5. Inventario de PODA

| Componente | Qué hace | Estado |
| --- | --- | --- |
| `task-recovery.ts`, `task-context.ts` | Registro por tarea, mensajes enteros y en orden, respuestas sin secretos hasta 40.000 caracteres, número de evento estable (`#N`) | Implementado. **Falta** elegir bien las respuestas |
| `UserMessage.after` (`task-context.ts:48`) | Respuesta que el usuario tenía delante al escribir: es el `replyTo` buscado | Implementado; solo se usa si hay etiqueta |
| `delegate-server.ts`, `task <id> messages N` | Lee mensajes y respuestas enteros por número | Implementado. Requiere que el orquestador pueda usar herramientas |
| `user-inbox.ts` | Mensajes en vivo, con estados y recibos | Implementado, sin duplicar |
| `memory/memoria.ts` y su servidor | Memoria propia con el modelo de Engram: SQLite, FTS5, `topic_key`, revisiones, borrado lógico, importación en solo lectura. Usa `node:sqlite`, sin dependencia | **Parcialmente conectado**: solo para agentes, por el armario. Ni la conversación ni la recuperación la usan |
| `project-memory.ts` | 40 sesiones, 20 mensajes, 40.000 caracteres por mensaje y 200.000 por sesión; 5 recientes enteras (`:73-79`) | **Duplica en parte** las respuestas del registro de la tarea. Sin número de evento ni turnos fallidos |
| `recall.ts` | 3 sesiones, 8 mensajes de 700 caracteres (`:57-60`), con listas de expresiones | Solo actúa si el orquestador consulta |
| `need-prediction.ts` | Predice archivos por palabras poco comunes, ruta e historial | Implementado para archivos |
| `armario.ts`, `armario-broker.ts` | Predicen y entregan servidores y skills con una estimación por palabra | Implementado para herramientas |
| `routing-policy.ts` | Juez del paquete y bloqueo por contexto incompleto | Implementado, congelado. Hereda el `COMPLETE` incorrecto |
| `conversation.ts` | Pregunta antes de enviar si no cabe todo | Implementado. En el incidente no actúa porque nada le dice que falta |
| `orchestrator.ts:475` | Ve cuándo compacta Claude | **Solo lo muestra**. No reenvía nada |
| `worker-memory.ts`, `runner.ts:167-217` | Protección de Engram para trabajadores | Vigente aunque Engram ya no esté instalado |
| `extractMemoryCandidates` (`process-manager.ts:1220`) | Extrae hallazgos que propone un agente | Se devuelven; no encontré dónde se guardan |

### Por qué se dejó Engram

- Se quitó del PC con Gentle AI (`cierre-795.md`); la continuidad se probó sin él (`continuity.md`). `guia-de-uso.md` recoge que su exportación JSON no se pudo volver a importar y que Windows no mueve un programa en uso.
- `readonly-engram-bin` **se lanzaba a sí mismo hasta agotar el tiempo** dentro de un trabajador (`known-test-failures.md`).
- Un acceso que apunta a un Engram ausente puede bloquear Windows con un aviso modal (comentario en `runner.ts:167-172`). Por eso hoy se quita de la ruta si no hay un Engram real.

No encontré un documento único que explique la decisión; esto reúne lo escrito en varios.

## 6. Diferencias útiles

| Engram tiene y PODA no | ¿Conviene? |
| --- | --- |
| Relaciones de sustitución y conflicto servidas al agente (PODA las copia y no las sirve) | Más adelante, para memoria entre tareas |
| Vecinos en el tiempo de una observación | No hace falta: el registro de la tarea ya está ordenado |
| Captura pasiva de subagentes | No: PODA ya guarda el resultado de cada ejecución |
| Duplicados por huella y fechas de revisión | Investigar solo si `memoria` crece |
| Contexto inyectado tras compactar | **Sí, el principio**: el aviso ya llega a PODA |
| Sincronización y nube | No |

| PODA tiene y Engram no cubre, según su documentación |
| --- |
| Respuestas ordinarias del modelo, guardadas sin que nadie llame a una herramienta |
| Relación entre cada mensaje y la respuesta que había delante |
| Estado de entrega de cada mensaje, y los escritos durante un turno. Que lleguen enteros ya no es una diferencia desde 3.9.0 |
| Traspaso entre proveedores con el recorrido y aviso si falta algo |
| Consulta al usuario antes de enviar un contexto incompleto |
| Ocultación automática de secretos en el registro. `memoria` no la tenía al escribir esto; desde la etapa 3 de `orchestrator-capability-audit.md` usa la misma |

**Merece reutilizarse** (como idea): ir de la lista de títulos al texto entero, un identificador estable por elemento, declarar qué es del usuario y qué del modelo, y reponer el contexto tras compactar.
**Conviene descartar:** Engram como dependencia o adaptador para este problema, que la memoria dependa de que el modelo se acuerde de guardar, un proceso residente y un índice sobre el registro.

## 7. Alternativas y mediciones

### Qué se probó

`test/poda-memory-references.test.ts` y `test/memory-references-lab.ts`: 25 casos con proveedores simulados. El paquete de hoy es el código real; las alternativas son prototipos que PODA no usa.

| Forma | Qué hace |
| --- | --- |
| HOY | `repliesFor` actual |
| A | Más expresiones: ordinales, "eso", "anterior", "etapas" |
| B | Principios de Engram sobre PODA. No es otro algoritmo: son la entrega por títulos y los avisos que ya incluyen E, F y G |
| C | Lo que Engram conserva solo, según su documentación. **Es un modelo, Engram no se ejecutó** |
| D | Índice FTS5 de `memoria` sobre las respuestas |
| E | Relación mensaje → respuesta, cronología y palabras en común; llena el espacio con lo más reciente |
| F | Como E, pero solo las dos últimas respuestas y aquellas en las que un mensaje se apoya |
| **G** | Como F, pero de las últimas solo la que el usuario tiene delante |

En F y G, un mensaje "se apoya" en la respuesta que tenía delante si trae tres palabras largas o menos. También cuenta si comparte con ella dos palabras poco comunes. Las demás respuestas van como número y títulos.

### Resultados

En 21 casos hace falta una respuesta anterior de la misma tarea; reúnen 47 datos comprobables. Los otros cuatro son tres controles y "lo mismo que ayer", que no está en la tarea.

| | HOY | A | C | D | E | F | **G** |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Casos con todo, de 21 | 6 | 14 | 0 | 13 | 18 | 18 | **18** |
| Datos conservados, de 47 | 15 | 38 | 0 | 28 | 43 | 43 | **43** |
| Falta algo **y no se dice** | 15 | 7 | 21 | 8 | 0 | 0 | **0** |
| Falta algo y se dice | 0 | 0 | 0 | 0 | 3 | 3 | **3** |
| Respuestas ajenas enviadas | 0 | 1 | 0 | 21 | 63 | 15 | **8** |
| Caracteres ajenos, 25 casos | 0 | 900 | 0 | 37.424 | 83.814 | 37.732 | **19.020** |
| Avisos sin que falte nada | 0 | 0 | 0 | 0 | 7 | 1 | **1** |
| Caracteres añadidos, media | 264 | 1.043 | 0 | 2.262 | 5.069 | 3.178 | **2.408** |
| Caracteres añadidos, máximo | 2.063 | 2.033 | 0 | 6.203 | 11.339 | 9.440 | **6.410** |
| Tokens estimados, media (caracteres / 4) | 66 | 261 | 0 | 566 | 1.267 | 795 | **602** |
| Tiempo de selección, mediana y máximo | — | < 0,1 · 0,2 ms | — | 1,9 · 6,1 ms | < 0,1 · 2,4 ms | < 0,1 · 1,6 ms | **< 0,1 · 1,7 ms** |

Todo cabe en el techo actual de 24.000 caracteres del paquete. No hay ninguna llamada adicional a modelos.

### Los demás criterios

| Criterio | A | B y E/F/**G** | C | D |
| --- | --- | --- | --- | --- |
| Disco | Nada | Nada: ya está en el registro | Base y programa propios | Además del registro: 288 KB con 20 respuestas de 3.000 y 1.276 KB con 150 |
| Memoria | No medida | No medida en F/G; nada persistente | No medida | +1 y +3 MB |
| Latencia fija | Ninguna | Leer el registro, que ya se hace: 1,2 ms con 20 respuestas y 2,5 ms con 150 | No medida; arranca otro proceso | Abrir 15-18 ms, 0,8-1,2 ms por respuesta al guardar |
| Mantenimiento | Crece con cada expresión e idioma | Unas 100 líneas en el prototipo, sin listas de frases | Adaptador, versiones, instalación por CLI | Segundo almacén que sincronizar y borrar |
| Dependencias | Ninguna | Ninguna | Engram, opcional | Ninguna (`node:sqlite`) |
| CLI compatibles | Todas: es texto del paquete | Todas | Las que tengan adaptador | Todas |
| Sin conexión | Sí | Sí | Sí, si está instalado | Sí |
| Si Engram falta o falla | Igual | Igual | Se vuelve al fallo actual | Igual |

### Por qué G

- **A** arregla el incidente, pero falla en silencio con la siguiente frase no prevista (03, 08, 10a, 10b, 12, 16, 21) y es la lista creciente que se quiere evitar.
- **C** no aporta el dato que falta.
- **D** busca palabras y "la segunda" no tiene ninguna. Acierta en conversaciones cortas y falla cuando hay más respuestas (17, 21-24). Peor que G con más costo.
- **E** conserva lo mismo que G con cuatro veces más texto ajeno.
- **F** conserva lo mismo que G con el doble.

**No hubo un ganador en todo.** A resuelve los casos 22 y 24, que G solo declara. E y D resuelven el 10b.

## 8. Escenarios

`x`: falta algo y no se dice. `!`: falta y se dice.

| Caso | HOY | A | D | E | **G** | Quién lo resuelve |
| --- | --- | --- | --- | --- | --- | --- |
| 01 "Vamos con la opción B" | sí | sí | sí | sí | sí | Reglas |
| 02 "Vamos con la segunda", el incidente | x | sí | sí | sí | sí | Reglas |
| 03 "Perfecto, hagamos eso" | x | x | sí | sí | sí | Reglas |
| 04 "La anterior me gustaba más" | sí | sí | sí | sí | sí | El modelo, con las dos delante |
| 05 "Combina la primera con la última" | x | sí | sí | sí | sí | El modelo |
| 06 "Mantén todo excepto el segundo punto" | sí | sí | sí | sí | sí | Reglas |
| 07 "Lo mismo que hicimos ayer" | x | x | x | x | x | **El usuario**, o una consulta a otras tareas |
| 08 "Autorizo las etapas 1 y 2" | x | x | x | sí | sí | Reglas |
| 09 "Esa alternativa queda descartada" | sí | sí | sí | sí | sí | Reglas |
| 10a De hace 20 turnos, con sus palabras | x | x | sí | sí | sí | El modelo |
| 10b De hace 20 turnos, sin sus palabras | x | x | sí | sí | ! | El modelo, si la pide por número |
| 11 Después de compactar | x | sí | sí | sí | sí | Reglas, **si PODA reenvía; hoy no lo hace** |
| 12 Dos propuestas con opción B | sí | x | x | sí | sí | **El usuario**: llegan las dos y no se sabe cuál |
| 13 Sesión nativa perdida | x | sí | sí | sí | sí | Reglas |
| 14 Cambio de proveedor tras un fallo | sí | sí | sí | sí | sí | Reglas |
| 15 Encargo que prohíbe herramientas | x | sí | sí | sí | sí | Reglas |
| 16 Respuesta de 40.000 caracteres | x | x | x | sí | sí | Reglas: va por partes y avisa |
| 17 Historial de 150 mensajes | x | sí | x | sí | sí | Reglas |
| 21 "Hagamos eso" y cinco informes detrás | x | x | x | ! | sí | Reglas |
| 22 Elección larga sin palabras comunes, cinco informes | x | sí | x | ! | ! | El modelo, si la pide por número |
| 23 Elección entre diez informes | x | sí | x | sí | sí | Reglas |
| 24 "La anterior", con petición larga en medio | x | sí | x | ! | ! | El modelo, si la pide por número |

C no conserva ninguno de los 21. F coincide con G en todos. En los controles 18, 19 y 20 no hacía falta nada: G añade 3.776, 199 y 3.883 caracteres, sobre todo el último informe.

"Reglas" quiere decir que se entrega el texto necesario sin interpretar la frase. **PODA nunca debe afirmar cuál es "la segunda"**: en #3 de la misma tarea, la primera línea en negrita es un título y la segunda es la opción A. Por posición se elegiría mal.

### Límites de esta evidencia

- Suite completa aislada con estas pruebas: 2.263 correctas, 0 fallos, 73 omitidas y 1 `todo`, que es el incidente y falla a propósito con el código de hoy.
- Los casos y sus frases los escribí yo; pueden favorecer a los prototipos.
- Se mide si el texto llega, no si un modelo lo interpreta bien. Falta con proveedores reales.
- Los umbrales de G (tres palabras largas, dos en común) no están calibrados con conversaciones reales.
- El caso 11 supone un reenvío tras compactar que PODA no hace.

## 9. Predicción de memoria

**Se puede reutilizar la idea, no el aprendizaje.**

| Pieza existente | ¿Sirve para mensajes? |
| --- | --- |
| `needWords` (`armario.ts:94`) | Sí: normaliza palabras y descarta lo que parece un secreto |
| Peso de las palabras poco comunes (`need-prediction.ts`) | Sí, el criterio. `task-context.ts` ya ordena mensajes de forma parecida |
| Estimación por uso (`predictArmario`, `DELIVER_AT`) | Todavía no: no hay registro de qué respuesta hizo falta de verdad |
| Búsqueda en git | No |

| Señal pedida | Cómo queda |
| --- | --- |
| Relación `replyTo` | Ya existe: `UserMessage.after`. No hay que guardar nada nuevo |
| Identificadores estables | Ya existen: número de evento de la tarea |
| Acontecimientos cercanos | La respuesta que el usuario tiene delante va siempre |
| Respuestas ligadas a una elección posterior | Mensaje corto o con palabras de esa respuesta |
| Referencias a varios turnos | Cada mensaje arrastra la suya. Límite conocido: caso 24 |
| Decisiones sustituidas y restricciones revocadas | Se envían todos los mensajes en orden y manda el último. PODA no decide qué queda anulado |
| Información bajo demanda | Número y títulos de lo que no va; `task <id> messages N` lo trae entero |

**Dos integridades separadas:**

- **Textual:** los mensajes del usuario están enteros. PODA puede demostrarlo.
- **Contextual:** están las respuestas en las que se apoyan. PODA solo puede decir cuáles envía y cuáles no; no puede demostrar que basten.

En lugar de un único `COMPLETE`, por ejemplo:

```
User messages: COMPLETE — 7 of 7, whole and in order.
Answers they may refer to: 2 whole (#28, #38). Not here: #12 "Etapa 1 / Etapa 2 / Etapa 3".
```

## 10. Arquitectura mínima recomendada

Cambia `repliesFor` y la línea de estado. Nada más es imprescindible.

1. **Relación:** cada mensaje con la respuesta que tenía delante, del registro actual.
2. **Selección:** la respuesta actual, y las que tienen un mensaje que se apoya en ellas. `labelsIn` queda como prioridad, nunca como condición para enviar.
3. **Respuestas largas:** se reparten por sus partes (encabezados, negritas o lista), con lo que falta escrito. Así no se pierde el centro.
4. **Estado:** integridad textual y contextual por separado, con números y títulos.
5. **Pregunta al usuario** solo si no va entera una respuesta en la que un mensaje se apoya. Usa la pantalla que ya existe.
6. **Procedencia:** toda respuesta va marcada como declaración del modelo, no como instrucción.

`memoria` sigue para lo que sirve: conocimiento entre tareas. No entra en este camino.

### Qué se puede simplificar

| Componente | Propuesta | Antes hay que comprobar |
| --- | --- | --- |
| `LABEL_RE`, `placeOf`, `offers`, `partOf` | Dejar de decidir con ellos; quizá retirar parte | Que las pruebas actuales de "la B" sigan pasando |
| Respuestas en `project-memory.ts` | Guardar la referencia a la tarea en vez de otra copia | Sesiones sin tarea y antiguas |
| Protección de Engram en trabajadores | No enviar la directiva ni preparar el acceso si no hay Engram. Hoy se añade a cada encargo que no puede escribir memoria | Instalaciones de otros usuarios que sí lo tengan |
| `README.md:619` | Presenta Engram como "el pegamento de la flota" y `:922` dice "sin depender de Engram" | Nada: es documentación |

## 11. Plan progresivo

Cada etapa necesita autorización y puede detenerse ahí. Las Fases C y D del enrutamiento, el juez y el aprendizaje siguen congelados.

| Etapa | Cambio | Se acepta si |
| --- | --- | --- |
| 1. No prometer de más | Estado textual y contextual separados, con números y títulos. No cambia qué se envía | Ningún caso de la sección 8 calla, salvo el 07 |
| 2. Seleccionar por relación | G en `repliesFor`, con respuestas por partes | Pasa la prueba del incidente, hoy marcada `todo`, y no empeora ninguna de `CONTINUIDAD-2027` |
| 3. Preguntar cuando toca | Contexto incompleto si no cabe una respuesta en la que un mensaje se apoya | No pregunta en los controles 18, 19 y 20 |
| 4. Prueba real | Repetir `CONTINUIDAD-2028` con los mismos proveedores | El último nombra la alternativa elegida y sus datos. La haces tú |
| 5. Tras compactar | Usar el aviso de Claude para reenviar en el turno siguiente | Medir antes el costo; comprobar si las demás CLI avisan |
| 6. Simplificar | La tabla anterior, un componente cada vez | Suite completa |

Recomiendo autorizar juntas las etapas 1, 2 y 3: tocan los mismos dos archivos y la 1 sola avisaría mucho sin remediar nada.

## 12. Investigación pendiente

- Lo que sigue sin leerse de la sección 3: `store.go`, el complemento de OpenCode y las pruebas de Engram.
- Calibrar los umbrales de G con conversaciones reales, con permiso para leerlas.
- "Lo mismo que ayer": hoy `recall.ts` reconoce la frase solo si el orquestador consulta. Falta decidir si PODA pregunta al usuario.
- La lista de restricciones destacadas no reconoce "No utilizar agentes adicionales" ni "no servicios externos". Los mensajes enteros sí las llevan.
- Resuelto: `memoria` usa la misma protección de secretos que el registro de la tarea. Lo guardado antes se oculta al leerlo, sin modificar las filas.
- Dónde terminan los `memoryCandidates`.
- Qué requisitos se pierden al compactar: en las 19 compactaciones de `context-compactions.md` no se sabe.

## 13. Engram 3.9.0, leído en GitHub

Publicada el 2026-12-22. Fuentes: su nota de publicación, la del complemento de Pi 0.10.0, los PR 2628 y 2629 (ambos fusionados), el README del complemento y partes de su `index.ts` en `main`. **Las cifras son de Engram y de sus usuarios: aquí no se han reproducido.**

### Qué cambia

| Cambio | Detalle |
| --- | --- |
| Búsqueda (#2629) | Ya no hace falta que coincidan todas las palabras. La primera mitad de los resultados se reserva a las coincidencias completas y el resto va por relevancia. `match_mode: "all"` sigue siendo estricta |
| Texto de la herramienta (#2629) | Pide 2 o 3 palabras clave en el idioma de las memorias, en vez de "natural language or keywords" |
| Mensajes enteros (#2628) | Pi y OpenCode dejan de cortar a 2.000 caracteres. Los bloques `<private>` anidados se ocultan enteros |
| Windows (#2634) | `ENGRAM_DATA_DIR` vuelve a aceptar `/`, separadores mezclados y `..` |
| Costo | La búsqueda tarda cerca del doble, y un resultado ya no prueba que el tema exista |

### Cuánto mejora la búsqueda, y por qué

Cien preguntas en español sobre un almacén real con memorias casi todas en inglés. Se mide si la memoria buscada está entre los 10 primeros resultados:

| Qué se mide | Acierto |
| --- | --- |
| 3.8.0, primera búsqueda | 1 % |
| 3.8.0, contando la segunda búsqueda que sugería el complemento de Pi | 18 % |
| 3.8.0, cambiando **solo el texto de las instrucciones** de búsqueda | 57 % |
| 3.9.0: texto nuevo e implementación nueva | **82 %** |

- **No son cuatro versiones.** Las tres primeras filas usan el mismo motor. La segunda cuenta dos búsquedas; las demás, una.
- El texto solo explica 56 puntos (de 1 a 57). La implementación añade 25 más, medida ya con el texto nuevo. No se midió la implementación nueva con el texto antiguo.
- **Es un almacén y un usuario.** En otro, con 157 memorias y 70 preguntas, escribir la pregunta en español pasó de 0 a 51 aciertos. Con palabras clave en inglés pasó de 43 a 54, pero el modo `any` de 3.8.0 ya daba 58. La mejora del motor no es general.

### El complemento de Pi frente a PODA

| | Engram | PODA |
| --- | --- | --- |
| Integración | 23 herramientas (6 con el perfil `core`) e instrucciones añadidas al prompt | Solo `idu_do`; `pi-idu-do.ts` rechaza cualquier añadido, así que los dos no conviven en el mismo Pi |
| Mensajes escritos durante un turno | No se capturan | En el registro de la tarea |
| Respuestas finales del modelo | No se capturan solas | Se guardan, hasta 40.000 caracteres |
| Tras compactar | Archiva el resumen y repone contexto en el turno siguiente | Con Claude solo muestra el aviso (etapa 5 de la sección 11) |
| Búsqueda | Mezcla coincidencias completas y parciales | `memoria.ts` busca primero todas las palabras y solo prueba con alguna si no hubo **ningún** resultado: una coincidencia completa irrelevante tapa las parciales |
| Texto de `mem_search` | Pide pocas palabras y en qué idioma | "Search this project's memories by words": no dice cuántas ni en qué idioma |

### Experimento propuesto: solo el texto de `idu_do`

**Sin implementar. La descripción de `idu_do` no se ha cambiado.**

En Engram, la mayor parte de la mejora medida vino de cambiar una frase. Antes de añadir arquitectura conviene saber cuánto puede dar lo mismo aquí. Hay un indicio: en la investigación real, el orquestador hizo 25 `look` y ningún `need`, así que el predictor de PODA no llegó a intervenir (`orchestrator-capability-audit.md`). Puede que `look` fuera lo mejor en ese caso; un turno no lo decide.

1. **Qué varía:** solo la descripción de `idu_do` y de sus campos. Mismo código, orquestador, modelo y esfuerzo.
2. **Con qué:** un conjunto fijo de encargos con respuesta comprobable, sobre un proyecto y un GitHub ficticios. Los escribe alguien que no redacta las variantes, y una parte se reserva para el final.
3. **Qué se mide:** encargos bien resueltos, llamadas, `need` frente a `look`, archivos enteros frente a rangos, lecturas repetidas, caracteres recibidos y tokens de entrada.
4. **Comparación:** el texto actual frente a una o dos variantes, varias repeticiones por encargo y el criterio de éxito escrito antes. Una variante más larga paga su texto en cada petición: eso cuenta en contra.
5. **Se adopta si** resuelve al menos lo mismo con menos tokens, también en los encargos reservados y con más de un orquestador.

Ejecutarlo gasta turnos de un modelo real: necesita otra autorización.
