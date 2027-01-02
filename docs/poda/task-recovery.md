# Persistencia y recuperación inteligente de tareas en PODA e `idu_do`

Fecha: 2026-12-27 · Rama: `chore/release-2.6.0` (base `232f31f`, sin commits ni pushes).

## 1. Problema original y comportamiento observado

Durante trabajo real con Antigravity (`agy 1.6.4` + Gemini Helium), tras un fallo y volver mediante `/resumen`, parte del encargo original se perdió y hubo que reconstruir el contexto manualmente con un documento Markdown.

El diagnóstico verificado en código y reproducido en `test/poda-canary-regressions.test.ts` mostró cinco causas raíz:

1. `src/poda/terminal/conversation.ts`: `memory.record()` solo se ejecuta tras una respuesta exitosa (`reply.ok && reply.sessionId`); los turnos fallidos o caídos antes de responder quedan fuera de la memoria.
2. `src/poda/terminal/project-memory.ts`: límites de recorte `MAX_TEXT = 40_000`, `MAX_MESSAGES = 20`, `MAX_SESSION_CHARS = 200_000`, `FULL_RECENT_SESSIONS = 5`, `OLDER_TEXT = 1_500`.
3. `src/poda/terminal/info.ts`: `sessionTail` solo lee el historial nativo de `claude`.
4. `/resumen` (`resume()`): solo actualiza la UI y depende de `session/load` y de la compactación interna de Antigravity (`<CONTEXT_SUMMARY>`).
5. No existía una distinción explícita y duradera entre lo visible para el usuario, lo realmente enviado al modelo tras recuperar, lo disponible bajo demanda y lo no recuperable.

## 2. Investigación de referencias externas

> **Límite de acceso honesto**: el hook de Antigravity bloquea `run_command`/`curl` y no hay herramienta de lectura raw de GitHub en esta sesión. Las referencias se consultaron mediante `search_web` sobre documentación/snippets públicos; **no** se pudieron obtener los SHA exactos de `HEAD` ni leer línea por línea archivos no indexados (`docs/limits.md`, `lab/recovery.py`, `crates/borg/src/checkpoint.rs`, `crates/borg/src/executor.rs`, `crates/borg-loop`). No se copió código ni se añadió ningún runtime o dependencia.

- **`danieljvdm/dracula`** (referencia Blood; commit `HEAD` no accesible vía búsqueda pública):
  - Motor de agentes resumibles con herramientas tipadas, aprobaciones humanas persistentes (*human-in-the-loop*) y persistencia SQLite orientada a *"stop, wait and pick up where they left off"*.
  - Principios adaptados: separar encargo original inmutable, registro incremental de eventos y checkpoint compacto; clasificar operaciones en `readonly` / `idempotent` / `never` (default seguro `"never"`); conservar incertidumbre cuando el efecto externo se desconoce; persistir aprobaciones/revocaciones.
- **`joydle/borg`** (Rust 1.88+/Tokio; tag `v1.0.0` visible en snippet de README, SHA de `HEAD` no accesible vía búsqueda pública):
  - `CheckpointStore` (interfaz mínima de 3 métodos), `execute_resumable` (instantáneas por paso que rechazan cambios de forma de pipeline) y `borg-loop` (`run_session_loop` con checkpoint/park/resume entre reinicios), validación/huella estructural, controles `Budget` previos al despacho con precios conscientes de caché y guardrails (`Warn`/`Throttle`/`Halt`).
  - Principios adaptados: huella estructural ligera antes de reanudar (`compatible` / `partial_drift` / `incompatible`), rechazo limpio de `formatVersion` futuro sin sobrescribir, y reevaluación selectiva por archivo/rama/herramienta/cuota sin descartar toda la tarea.
- **`orhun/batatui`** (puerto experimental en Blood de Ratatui; commit `HEAD` no accesible):
  - Referencia visual únicamente: paneles adaptables mediante restricciones (`constraint-explorer`), tablas seleccionables, barras/indicadores de progreso y pestañas. **El rediseño visual completo queda diferido**; aquí se reutilizan el `picker` y `viewer` existentes de PODA.

## 3. Mecanismos existentes reutilizados (sin segunda memoria paralela)

- `src/poda/terminal/project-memory.ts`: `podaProjectMemoryRoot()` y `podaProjectMemoryFile()` — los datos de tareas viven junto a la memoria de proyecto en `<projectHash>.tasks/`.
- `src/json-file.ts`: `renameOver` para reemplazo atómico en Windows (con reintento en `EBUSY`/`EPERM`/`EACCES`).
- `src/git-safe.ts`: `safeGitEnv` para lectura Git sin hooks de repositorio.
- `src/security-scan.ts`: `redactSecretsInText` antes de escribir en disco.
- `src/version.ts`: `readPackageVersion` para detectar actualizaciones compatibles de PODA.
- `src/process-start.ts`: `parseStart` y `sameStart` para evitar confundir un PID reutilizado en Windows con el worker original.
- `src/poda/terminal/intent.ts`: `turnLink` para clasificar continuaciones, correcciones y reintentos sin LLM.
- `src/poda/terminal/delegations.ts`: `accountWork` y `waitStats` del canario.
- `src/poda/terminal/render.ts` + `conversation.ts`: `PodaPicker` (nuevo kind `"task-actions"`), `viewer` y flujo `/resumen`.

## 4. Alternativas descartadas y por qué

- **SQLite o runtime externo (Blood/Rust/dependencias npm)**: innecesario; PODA ya opera con archivos JSON/JSONL atómicos sin dependencias extra.
- **Segundo modelo supervisor / llamadas LLM rutinarias para persistir o resumir**: contrario a la filosofía del proyecto; todo el estado, clasificación y compactación es determinista y cuesta 0 tokens LLM.
- **Añadir parámetros nuevos al esquema de `idu_do`**: engordaría cada turno de sesiones normales; la consulta bajo demanda reutiliza `idu_do(need: "task <id> <sección> [offset=N] [limit=N] [query=...]")` interceptada en `answerNeedWithoutAgent` sin crear agente ni cambiar el esquema de la herramienta.
- **Auto-reanudar operaciones inciertas o cambiar automáticamente de cuenta/proveedor de pago**: inseguro y contrario a la autorización del usuario.
- **Transferir razonamientos internos privados entre CLI**: no portátil ni fiable; solo se transfieren objetivo, encargo/correcciones, restricciones, decisiones, operaciones, evidencias y estado confirmado.
- **Rediseño visual estilo Batatui**: fuera del alcance de este bloque.

## 5. Diseño elegido

Módulo central: `src/poda/terminal/task-recovery.ts` (v`TASK_FORMAT_VERSION = 1`).

### Almacenamiento junto a `project-memory.ts`
`<projectHash>.tasks/` por proyecto (aislado por carpeta normalizada):
- `<taskId>.brief.txt`: encargo original **completo** redactado de secretos, escrito una sola vez (write-once, sin tope de 40 000 caracteres).
- `<taskId>.pinned.jsonl`: **ya no se escribe**. Duplicaba eventos que la rotación numerada conserva. Los de versiones anteriores se siguen leyendo.
- `<taskId>.events.jsonl`: historial incremental *append-only*, tolerante a última línea truncada, con rotación **numerada** (`.events.jsonl.1`, `.2`, `.3`, … sin sobrescribir segmentos previos) al superar `2 MB` (`MAX_EVENTS_BYTES`). Al reconstruir se unen los segmentos y el log activo; solo se descarta un evento idéntico entero, nunca dos distintos con el mismo `seq`. Tras una línea cortada, el siguiente evento empieza en una línea nueva.
- `checkpoint.json`: instantánea compacta actualizada atómicamente (`tmp` + `fsync` + `renameOver` con reintento). Si falta o está corrupto, se reconstruye desde `.events.jsonl*`. Si es válido pero va por detrás del log (caída entre las dos escrituras), al leer la tarea se aplican los eventos posteriores y sus números no se reutilizan. Solo se mira el log de la tarea pedida, no el de todas.
- `tasks.lock`: bloqueo cooperativo `pid:uuid` con limpieza de locks obsoletos (`STALE_LOCK_MS = 10_000 ms`).

### Garantías de persistencia
- **Encargo antes del modelo**: `conversation.ts:askOrchestrator()` persiste `task_start`, `correction`, `goal_change` o `instruction` **antes** de llamar a `orchestrator.send()`. Un fallo del primer turno o una caída de red no pierde el encargo.
- **Deduplicación O(1)**: `readLastEvent()` lee solo los últimos 8 KB (con fallback si la línea supera 8 KB) para omitir eventos consecutivos idénticos. Los eventos acumulativos (`spend`, `recovered`, `test`) **nunca** se deduplican (`NON_DEDUP_EVENTS`).
- **Privacidad y retención**: respeta `PODA_DISABLE_MEMORY=1` (no crea carpeta ni escribe), redacta secretos (`sk-...`, etc.), conserva hasta `MAX_STORED_TASKS = 20` tareas cerradas protegiendo siempre tareas `active`, `interrupted`, `suspended` o con operaciones `unknown`/`pending_approval`/`started`.
- **Errores de disco (`EACCES`/`ENOSPC`/`EROFS`)**: devuelven `{ ok: false, error }` y muestran aviso al usuario, pero no bloquean ni rompen el envío del mensaje.
- **Versionado**: si `checkpoint.json` tiene `formatVersion > 1`, se expone `lastFormatError()`, no se carga y **no se sobrescribe**.

### Integridad del historial y de las operaciones (2026-12-28)

- **Antes de tocar un archivo**, Manos guarda el inicio con `effect { file, before, after }`: hashes, nunca contenido. Si no se puede guardar, no edita, no deshace y no ejecuta la prueba. Después de guardarlo vuelve a leer el archivo.
- **`TaskWriteOutcome.logged`** dice si el evento quedó en el log aunque fallara el checkpoint: en ese caso la edición sigue.
- **`outcome`** separa `rejected` (no llegó a hacer nada) de `failed` (falló y se sabe). Lo demás sigue incierto. Una prueba rechazada o cancelada no cuenta como comprobación fallida.
- **Al recuperar**, el archivo se compara con los dos hashes. Si después hubo otra operación sobre él, según el log entero, decide el usuario. Nunca se repite sola.
- **Checkpoint dañado:** se guarda una copia `checkpoint.json.corrupt-<hash>` antes de sustituirlo. Con varias tareas abiertas no se elige ninguna. `lastWarnings()` da los avisos.
- **Checkpoint ocupado** (`EBUSY`, `EPERM`, `EACCES`): no es daño. No se sustituye, `lastReadFailure()` lo dice y la tarea sigue siendo la misma. Si la CLI aún no tiene su contexto, el mensaje no se envía.
- **Log dañado:** se dice qué eventos faltan y el paquete sale como incompleto. Una línea cortada que no perdió ningún número solo aparece en el detalle.
- **Final del log ilegible:** no se escribe en esa tarea, porque no se sabe el último número.

Pruebas: `test/poda-history-integrity.test.ts` y `test/poda-operation-integrity.test.ts`.

### Garantías nuevas (2026-12-29, #865)

- **Inicio de agentes que escriben:** con memoria activa se registra el inicio antes de `port.send`. Si el log no acepta el evento, el agente no arranca y se liberan hueco, cuenta y contador. Si el checkpoint falla pero el log sí guardó el inicio, arranca. Sin `taskId` guardado se niega, como Manos; con memoria desactivada sigue igual. Los agentes de solo lectura no se bloquean por un fallo de registro. Si `port.send` lanza, la operación queda rechazada (`outcome: "rejected"`). El `runId` tardío se guarda sobre la misma operación; si no se puede guardar, queda abierta e incierta y no se arranca otra. Si falla el cierre de un agente, se avisa de la incertidumbre.
- **`tasks.lock`:** no se quita a un titular vivo aunque pase de 10 s. Se recupera el de un proceso muerto comparando PID y hora de inicio (`parseStart`/`sameStart`; formato nuevo `pid:uuid|inicio`, se acepta el antiguo). Un bloqueo nuevo creado entre la comprobación y el borrado se devuelve sin pisarlo; vacío o ilegible se espera. Al liberar solo se quita el propio. La consulta del proceso solo ocurre con contención y bloqueo antiguo, nunca en el caso normal.
- **Final del log ilegible:** el usuario ve qué pasa, dónde están el historial y el encargo originales (sin contenido) y qué puede hacer. Desde `/resumen` → acciones de la tarea, la acción explícita «Crear tarea nueva de continuación» crea una tarea nueva enlazada (`parentTaskId`) con lo legible: encargo, restricciones activas, restricciones revocadas, permisos (los revocados siguen revocados) y operaciones inciertas siempre como `unknown`; no mueve ni sobrescribe los archivos originales. Si no se pudo leer el encargo o las restricciones, se dice claramente. Nunca es automática ni elige otra tarea.
- **Límites:** la consulta síncrona de la hora de inicio de un proceso en Windows puede tardar hasta 3 s en un bloqueo viejo con contención; el primer bloqueo de un proceso puede no llevar hora de inicio (formato antiguo, se resuelve con mtime y PID). La continuación no repara el log original ni convierte operaciones inciertas en completadas.
- Pruebas: `test/poda-start-persistence.test.ts`, más bloques P02/P11 y extra en `test/poda-history-integrity.test.ts` y `test/poda-operation-integrity.test.ts`.

### Restos de #865 y cierre de #867/#869 (2026-12-29, local)

- **Bloqueo (`R1`):** liberar el bloqueo reintenta el `rename` ante `EPERM`/`EBUSY`/`EACCES`. Como `withLock` es síncrono, un bloqueo fresco del propio proceso (mismo `pid` y token/hora de inicio) se trata como abandonado al volver a pedirlo; un bloqueo ajeno vivo nunca se quita.
- **Chat directo `@agente` (`R2`):** con memoria activa, un agente que escribe registra su operación `kind: "agent"` **antes** de arrancar; si el log no la acepta, no arranca; se cierra al terminar, fallar o cancelar y, si el cierre no se guarda, la recuperación la deja incierta (`unknown`, no repetible). Los de solo lectura no se bloquean. Sin tarea activa no arranca un escritor y se explica; con memoria desactivada todo sigue igual.
- **Caídas en cadena (#867):** el paquete reconstruye las operaciones del log completo, no solo del checkpoint: la evidencia del escritor terminado (operación, archivos, resultado y «no repetir») sobrevive a 45 lecturas; las abiertas/inciertas viajan todas o el paquete pasa a `INCOMPLETE` con el número omitido y pide antes de enviar. Más de 60 archivos se declaran con total y omitidos; la huella hashea todos los archivos de la tarea y declara si la lista de Git está limitada, nunca deduce borrados. Los paquetes de B, C y D conservan los tres archivos y sus operaciones tras A→B→C→reinicio→D. Entrega de contexto, confirmación de sesión (`recovered`) y permiso de ejecución quedan separados cuando hay mensajes en cola, un agente activo y una operación incierta.
- **Referencias conversacionales (#869):** las respuestas se eligen por la relación de eventos del log (`after`), etiquetas de opción, ordinales/«anterior» y el bloque que corresponde, sin parecido de texto. La respuesta citada se marca como declarada por el modelo, **no verificada**, con su `#evento`; las largas se reparten por partes (pequeñas enteras). Una referencia ambigua («la B» en dos respuestas) abre el selector `context-choice` antes de gastar modelo; una de otra tarea no se mezcla y se avisa; `COMPLETE` no sale si falta una referencia necesaria. Se distingue mensajes íntegros, referencias resueltas y evidencia operativa dentro del techo de 24.000 caracteres, señalando lo omitido. La prueba `todo` de CONTINUIDAD-2028 es ahora normal y hay 14 frases de control que no disparan nada.
- Pruebas nuevas: `test/poda-relay-867.test.ts`, `test/poda-references-869.test.ts`; R1/R2 en `test/poda-history-integrity.test.ts`; `test/poda-memory-references.test.ts` sin `todo`.

## 6. Estados y transiciones

- **Ciclo de vida de tarea**: `active`, `interrupted`, `suspended`, `cancelled`, `completed`.
- **Nivel de evidencia (separado de lo declarado por el modelo)**: `verified`, `partial`, `declared_only`, `failed_checks`, `none`.
- **Clasificación de turno sin LLM (`classifyTaskTurn`)**: con una tarea activa, el mensaje **continúa esa tarea**. Solo abre otra `/nueva` o una etiqueta al principio (`Nueva tarea:`, `New task:`, `Otro tema:`, `Empecemos de cero`), y una subtarea `Subtarea:`. `correction`, `goal_change` y `retry` solo dicen cómo se guarda el mensaje. Una tarea nueva no hereda restricciones; una subtarea sí.
- **Cierre**: `Ctrl+C` detiene el turno y deja la tarea `interrupted`. Terminarla o descartarla son acciones de `/resumen`; una tarea cerrada solo se reabre con *Continuar*, no por el final de un turno ni por una transferencia diferida.
- **Restricciones (`TaskConstraint`)**: `{ id, text, origins, state, scope }`. Las expresiones regulares solo proponen candidatas. Se revoca por identificador o por texto completo; una frase inexacta la deja vigente y la marca para confirmar. Un recibo tardío cambia la entrega y no vuelve a aplicar el texto. Cancelar un mensaje retira solo lo que únicamente él había dicho. Los checkpoints anteriores se leen sin migración.
- **Estados de operación (7)**: `not_started`, `started`, `completed`, `failed`, `unknown`, `pending_approval`, `cancelled`.
- **Seguridad al repetir (`classifyOperationSafety`)**:
  - `readonly`: lecturas verificadas (`look`, `list`, `check`, `armario_read`, `readonly_agent`, `agent` con `writes: false`).
  - `idempotent`: únicamente `test` o `idempotent_op` con `idempotent: true` explícito y verificación post-estado (`done` / `missing` / `unknown`).
  - `never`: default seguro para comandos arbitrarios, shell/bash/exec, publicaciones, envíos, compras, commits, pushes, borrados, instalaciones, ediciones y agentes escritores.

## 7. Reconciliación de operaciones y protección contra PID reutilizado

`reconcileOperation(op, authorizations, probe)`:
1. Si ya está `completed`: `already_completed` (`canRetry: false`).
2. Si está `cancelled`: `needs_decision` (`canRetry: false`).
3. Si su `authorizationId` falta o tiene `revokedAt`: `revoked` (`canRetry: false`, bloquea incluso `readonly`).
4. Si está `pending_approval`: `needs_decision`.
5. Si existe `runId`:
   - `completed` en disco: `already_completed` (pendiente de recoger, no repetir).
   - `failed`/`timeout`: solo reintentable si es `readonly` o `idempotent` con efecto ausente.
   - `running`/`pending`: verifica identidad con `parseStart` + `sameStart` (`src/process-start.ts`). Si el PID vive pero su fecha de inicio no coincide, marca `pid_reused` (`resolvedState: "unknown"`, `canRetry: false`) y nunca mata procesos ajenos.
   - Agente `started` cuya ejecución nadie puede leer: `needs_decision` (`canRetry: false`), aunque sea de solo lectura.
6. En ausencia de certeza, las operaciones `never` quedan en `needs_decision` (`canRetry: false`) y jamás se duplican efectos externos.

## 8. Compatibilidad y huella estructural (`buildTaskFingerprint` / `checkTaskCompatibility`)

Comprobación dirigida y ligera (sin hashear todo el repositorio en cada turno):
- `workingDir` normalizado (incompatible si cambia de proyecto) y `formatVersion`.
- Rama Git, `HEAD` y archivos sucios mediante `readLightGitFingerprint()` (`safeGitEnv`, timeout `3 s`).
- Hash SHA-256 completo en streaming (`64 KB` chunks, sin recorte a 1 MB ni a 64 MB; las huellas antiguas `:truncated64m` se siguen reconociendo como no probatorias) sobre los archivos de la tarea + archivos cambiados (`hashTaskFiles`) y sobre el inventario completo de `file-evidence.ts`. Detecta ediciones externas incluso después de 64 MB (con igual tamaño y fechas restauradas), archivos nuevos sin commit, ignorados no sensibles y eliminaciones externas (`"missing"`), marcándolos en `neverOverwrite`. Ver [file-evidence.md](file-evidence.md).
- La huella se toma al final de cada turno, también si falló o se canceló: los cambios del propio turno no se avisan como externos. No se sabe quién cambió un archivo entre turnos.
- Restricciones del encargo (`extractCriticalConstraints`): se extraen una vez, al guardarlo entero, sin tope de cantidad. El paquete las dice dentro de su mensaje literal; con su identificador solo van las dudosas y las de un mensaje que no va entero. Las revocadas se nombran como tales, porque el encargo se envía como se escribió. Ver el diseño de continuidad y enrutamiento por capacidades en [orchestrator-routing.md](orchestrator-routing.md).
- Versión de PODA (aviso compatible dentro de v1), CLI/modelo orquestador, herramientas, agentes, permisos y cuota agotada (`quotaAlternatives` sin auto-cambiar de cuenta ni elegir modelos gratis sin permiso).

## 9. Recuperación nativa vs entre proveedores/CLI y paquete compacto

- **Cuándo se envía**: `conversation.ts` guarda el `taskId` pendiente, no el texto del paquete, y lo reconstruye con el estado vigente en **cada intento** hasta que el destino responde con una sesión. Solo entonces se anota `recovered`.
- **Modo `native`**: misma CLI con `sessionRef` existente. Omite el encargo solo si esa sesión ya había respondido alguna vez. Si la reanudación falla, el siguiente intento abre una sesión nueva con el paquete completo.
- **Modo `poda`**: sesión perdida, compactación fallida o cambio de CLI/modelo elegido por el usuario (`Antigravity → Claude → Codex`, etc.); limpia `orchestratorSession` y envía el paquete: los mensajes del usuario literales y en orden, el recorrido de orquestadores, lo revocado, autorizaciones, operaciones reconciliadas, decisiones pendientes, archivos, compatibilidad/`neverOverwrite`, `nextAction` y gasto conocido.
- **Límite**: `PACKET_LIMIT_CHARS = 24 000` para el paquete completo. Es un techo, no un tamaño que llenar. `task-context.ts` elige los mensajes solo cuando no caben todos.
- **Completo o incompleto**: la segunda línea del paquete dice `Context: COMPLETE` o `Context: INCOMPLETE`, con los números y caracteres que faltan. Si falta algo, la conversación no envía el mensaje hasta que el usuario elige (`context-choice`), y un cambio automático se detiene.
- **Turno sin respuesta**: el evento `state` guarda qué se sabe de la entrega (`answered`, `received`, `uncertain`, `undelivered`). El siguiente intento repite el mensaje como la petición ya hecha, no como otra autorización.
- **Respuestas del modelo**: `declared` guarda la respuesta (hasta 40 000 caracteres). El paquete cita solo la opción que un mensaje del usuario nombra, como declaración del modelo.
- **Mensajes en vivo confirmados (`cli_received`) y pendientes**: la confirmación de entrega no expira una corrección o prohibición del usuario. Van en la misma lista, con su estado. Los no confirmados se nombran además en `Pending / unconfirmed user messages`; los cancelados, solo por su número. `extractCriticalConstraints()` inspecciona también cláusulas dentro de una oración (p. ej. `"El nombre definitivo es PATO VERDE. No realices commits ni avances con la Fase B."`). Verificado con pérdida total de sesión nativa hacia Claude y Codex falsos en `test/poda-continuity-phaseb.test.ts`.
- **Integración con `idu_do` / canario**:
  - `src/poda/terminal/orchestrator.ts` reenvía `PODA_DO_TASK_ID` por entorno (sin inyectar prompt extra).
  - `src/poda/terminal/delegate-server.ts` extrae y elimina `PODA_DO_TASK_ID` del entorno; registra `op_update` (`started`/terminal), `spend` (sin mezclar `apiEquivUsd` con `billedUsd`), `verified` (solo auditoría `clean === true`), resultados de `test`, `decision` y `anomaly` del canario.
  - Consulta bajo demanda en `answerNeedWithoutAgent`: `task <id> [brief|events|operations|files|tests|decisions|spend|messages|summary] [offset=N] [limit=N] [query=...]`. `messages 3,7-9` da solo esos mensajes, por número de evento. Tiene que ser el `need` **entero**: `revisa task-recovery.ts`, una ruta o un identificador dentro de una frase siguen el camino normal de predicción. En Pi funciona igual.

## 10. Experiencia en `/resumen`

- `initialChat()` muestra un aviso solo si existen tareas recuperables (0 tokens extra en sesiones limpias).
- `/resumen` lista tareas recuperables antes de las sesiones de CLI.
- Al seleccionar una tarea se abre el picker `task-actions`:
  - **Continuar tarea**: prepara el paquete (no auto-ejecuta operaciones pendientes). Si no cabe entero, pregunta qué enviar al escribir el siguiente mensaje.
  - **Revisar estado y evidencias**: abre el viewer separando `VISIBLE AL USUARIO`, `COMPATIBILIDAD`, `SE ENVIARÁ AL MODELO` (con estimación de tokens y caracteres omitidos) y `NO RECUPERABLE`.
  - **Cambiar modelo o CLI**: abre el selector de CLI preservando la tarea para modo `poda` entre CLI.
  - **Marcar como terminada**: la cierra como `completed`.
  - **Descartar tarea**: la marca `cancelled` sin borrar historial ni archivos. Si no se puede guardar, lo dice.

## 11. Pruebas aisladas (35 escenarios + integración + lotes de regresión)

Archivo: `test/poda-task-recovery.test.ts` (10 bloques, aislados en `os.tmpdir()` con proveedores falsos, procesos controlados y repos Git temporales; sin tocar `HOME`/`IDU_HOME` reales ni `engram.exe`).

Cobertura de los 35 casos solicitados: fallo antes de 1.ª respuesta (1), fallo en respuesta (2), cierre inesperado (3), proceso hijo terminado real (4), caída a mitad de escritura con `.tmp` huérfano y línea truncada (5), encargo >40k (6), >20 mensajes (7), historial >200k (8), sesión simulada de 17 h (9), compactación (10), `/resumen` revisar/continuar (11), cambio Agy→Claude verificando prompt real recibido por proveedor falso (12), cambio Claude→Codex (13), cuota agotada sin auto-cambio (14), agente activo tras reinicio (15), agente terminado pendiente de recoger (16), lectura interrumpida (17), idempotente interrumpida done/missing/unknown (18), efecto externo desconocido (19), aprobación pendiente (20), autorización revocada (21), edición externa/archivo nuevo (22), cambio de rama (23), actualización compatible v2.9.0 (24), checkpoint incompatible sin sobrescribir (25), checkpoint corrupto reconstruido (26), dos sesiones mismo proyecto (27), dos proyectos separados (28), cancelación explícita (29), recuperación repetida `recoveredCount` (30), `EACCES` (31), `ENOSPC` (32), cambio de objetivo sin contaminar tarea nueva (33), recuperación compacta sin historial innecesario y 0 overhead en sesión limpia (34), no duplicación de efectos externos (35). Además: PID reutilizado en Windows, redacción de secretos, `PODA_DISABLE_MEMORY=1`, no-deduplicación de `spend`/`recovered`, hooks de `delegate-server`, eliminación externa de archivo, rotación `> 2 MB`, fallback `> 8 KB` en `readLastEvent` y `/resumen` `discard`.

### Resultados de los 4 lotes no solapados sobre el código final (`tsc -p tsconfig.json` + `run-tests-isolated.mjs`)

| Lote | Archivos | Ejecutadas | Aprobadas | Fallos | Omitidas | Duración |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A (`poda-task-recovery`, `poda-canary-regressions`, `poda-canary-wait`, `poda-agent-control`, `poda-terminal`, `agy-bridge`) | 6 | 204 | 204 | 0 | 0 | 81.12 s |
| B (`live-messages`, `native-messages`, `orchestrator-visibility`, `turn-usage`, `run-outcome`, `learning`, `limits`, `spend`, `advice`, `local-replay`) | 10 | 215 | 215 | 0 | 0 | 34.91 s |
| C (`armario-broker`, `armario`, `audit-evidence`, `foresight`, `manos`, `mochila`, `need-prediction`, `recall`, `role-pick`, `run-tmp-roles`) | 10 | 132 | 131 | 0 | 1 | 33.42 s |
| D (`worker-capsule`, `runner-opencode-finish`, `process-ownership`, `parent-env`, `stores`, `token-accounting`, `results`, `task-view`, `turn-compare`, `context-quotas`, `progress`, `costs`, `fleet-editing`) | 13 | 111 | 111 | 0 | 0 | 93.10 s |
| **Total no solapado** | **39** | **662** | **661** | **0** | **1** | **242.55 s** |

## 12. Mediciones reales antes y después

Medición capturada de forma aislada (`win32`, Node `v26.14.0`, 5 repeticiones, mediana) en `tmp/issue-795/recovery-bench.json` antes de retirar la escritura a `tmp/` del test final. Comparación entre `filePodaProjectMemory` solo (**antes**) y `filePodaProjectMemory + filePodaTaskStore` (**después**):

| Métrica | Antes (base) | Después (con tareas) | Nota |
| --- | ---: | ---: | --- |
| Arranque de store | `0.026 ms` | `0.047 ms` | `+0.021 ms` |
| Aceptar encargo de 60 KB | `2.270 ms` (recorta a 40 KB) | `4.782 ms` (guarda 60 KB íntegro) | Sin pérdida |
| Persistir 50 eventos | n/a | `182.243 ms` (`3.645 ms/ev`) | `52` escrituras atómicas, `51` appends |
| Construir paquete de recuperación | n/a | `1.933 ms` | Incluye lectura de estado |
| Lectura bajo demanda (slice 2 KB) | n/a | `0.906 ms` | `2 063` chars (`~516` tok est.) |
| Delta RSS mediana (50 eventos) | `+16 384 B` | `+122 880 B` | `+106 KB` aprox. |
| CPU mediana (50 eventos) | `0 ms` (< granularidad OS) | `141 ms` | fsync/rename + sha256 NTFS |
| Tamaño en disco (50 ev + 60 KB) | `40 444 B` (pierde 20 KB) | `89 406 B` (íntegro + log) | `.tasks/` completo |
| Tokens extra en sesión normal | `0` | `0` | Sin aviso si no hay tarea |
| Llamadas LLM extra | `0` | `0` | 100% determinista |
| Recuperación 17 h (100 ev × 3 KB + 60 KB) | `360 000` chars (`~90 000` tok est.) | **`8 769` chars (`~2 193` tok est.)** | `51 998` chars bajo demanda (`97.6%` menos envío inicial) |
| Tamaño en disco 17 h (100 ev × 3 KB) | — | `468 070 B` | `checkpoint.json` `92 436 B` · `brief.txt` `59 998 B` · `events.jsonl` `315 636 B` |

Observación honesta: `checkpoint.json` llegó a `92 436 B` en la prueba sintética de 100 instrucciones de 3 KB porque retiene las últimas 30 instrucciones completas; el paquete enviado al modelo no vuelca `instructions` en bloque y se mantuvo en `8 769` chars. Además, `persist50Events` hace una escritura atómica de `checkpoint.json` por evento (`3.645 ms/ev` en NTFS). Si en uso real creciera la frecuencia de eventos, puede agruparse el flush del checkpoint sin perder durabilidad del `.events.jsonl`.

**Después de la estabilización** (100 tareas guardadas, medición puntual): guardar un evento `52 → 8 ms`, leer una tarea `45 → 2,4 ms` (los valores altos son de una versión intermedia de esta misma corrección, no de la base), listar todas `58 ms` (solo en `/resumen`), paquete de unos `1 960` caracteres, `checkpoint.json` de `327 KB`. La tabla de arriba es anterior a estos cambios.

## 13. Reconciliación de pendientes de la sesión anterior (15.A y 15.B)

- **15.A (Conteo de pruebas anterior)**: la suma correcta de los lotes previos (`194 + 215 + 132 + 111`) es **`652` ejecutadas · `651` aprobadas · `0` fallos · `1` omitida** (el resumen previo erró con `650 aprobadas`). Corregido en las notas locales del experimento, sin publicar.
- **15.B (Consumo del agente previo `52 391 in / 30 848 cache / 6 554 out`)**: verificado en `%USERPROFILE%\.idu\sessions\work-3.json`. Correspondió a **`work-3`** (`opencode · vercel/deepseek/deepseek-v4.1-flash-1214`, `parentOrchestrator: "poda-terminal:aaaaaaaa:1"`, lectura de `<archivo externo>.md`): `21 543` nuevos + `30 848` caché = `52 391` entrada, `6 554` salida, `31 040 ms`. Fue una delegación interactiva en `aaaaaaaa:1`, **no** provocada por pruebas.

## 14. Limitaciones reales y trabajo pendiente

- **Suite completa (`pnpm test`)**: tarda unos `240 s`. Desde Claude se puede ejecutar con `idu_do`; en `agy 1.6.4` no cabe en su límite MCP de `180 s`.
- **Continuidad entre orquestadores**: problemas abiertos en la sección 0 de [continuidad-2027-audit.md](continuidad-2027-audit.md).
- **Tareas abiertas**: las `active`, `interrupted` y `suspended` no se borran nunca solas; crecen hasta que el usuario las cierra.
- **Restricciones sin origen**: una provisional guardada por una versión anterior no se retira al cancelar su mensaje; hay que revocarla.
- **Sondas reales de `action="wait"` por CLI**: siguen pendientes `60 / 300 / 600 / 900 s`; superar `125 s` no demuestra compatibilidad con `300 s`.
- **Recuperación entre CLI con sesiones reales**: probada con proveedores simulados en `test/poda-task-recovery.test.ts`; falta una prueba interactiva real controlada (sin gastar ahora).
- **Reinicio de PODA**: necesario para cargar el nuevo `dist/` compilado en una terminal viva.
- **Competencia con Opus**: sigue en fase de diseño, en esas mismas notas (juez determinista y dobles pendientes; no ejecutada).
- **Acciones externas pendientes**: inspección pasiva de dos procesos, `finish-updates.ps1 -Group windows [-Apply]` con PODA cerrado, y rediseño visual inspirado en Batatui.
- **Sin commits ni pushes** por indicación explícita.

## 15. Incidente `CONTINUIDAD-953` (texto previo a la auditoría)

**Superado**: las auditorías y las correcciones están hechas; el resultado está en la sección 0 de [continuidad-953-audit-prep.md](continuidad-953-audit-prep.md). Lo que sigue es el estado anterior y se conserva como historial. Ver el informe completo (línea temporal exacta, revisión crítica de `-c approval_policy="never"` y `-c windows.sandbox="mxc"` en Codex, auditoría de dependencia de expresiones regulares, inventario 31 previos + cambios de esta sesión, matriz de pruebas antes/después y comando de empaquetado ZIP) en [continuidad-953-audit-prep.md](continuidad-953-audit-prep.md).

Resumen honesto:
- **Identidad y restricciones:** `tarea-D` se partió en `tarea-E` a las `T+0 s UTC` dentro del 2.º turno en Claude; ambas tenían `constraints: []`. Corregido con extracción/revocación duradera en `task_start`/`instruction`/`correction`, `parentTaskId` para subtareas y restauración de perfil por CLI (`lastProfileByCli`/`previousProfileFor`).
- **Pendiente crítico de auditoría (Codex):** se añadió `-c approval_policy="never"` y `-c windows.sandbox="mxc"` en `codexCleanLaunch` (copiados de `src/cmdline.ts:411-415`) **sin prueba** de que los warnings de deprecación o aprobación fueran la causa fatal real (stderr estaba truncado). El usuario había indicado expresamente no cambiar políticas de aprobación.
- **Dependencia de regex:** la clasificación de turnos y extracción/revocación en `task-recovery.ts` depende excesivamente de regexes; no se añadieron nuevas en esta etapa.
- **Pruebas:** `120/122` aprobadas (`2` omitidas por Docker) sobre el código final; `poda-terminal.test.ts` (`164` en lote previo) no se re-ejecutó tras los últimos 2 ajustes.
- **Conmutación automática:** permanece desactivada (`mode: "manual"` por defecto).
