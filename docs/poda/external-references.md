# Referencias externas de PODA

Este registro reúne las fuentes que influyen en el diseño y la evaluación de PODA. Cada entrada indica qué se revisó, qué aprendimos y qué decisión queda pendiente. La inclusión de un proyecto en esta lista no implica que PODA use su código.

## Cómo mantener el registro

Al cerrar una investigación o proponer un cambio basado en una fuente externa, actualizar la entrada en el mismo PR. Conservar las conclusiones anteriores con su fecha si cambió la decisión.

- **Por investigar** — enlace y pregunta concreta.
- **Revisado** — fecha, versión o commit, archivos consultados, licencia observada, hallazgo y decisión. Enlazar la prueba o issue que permita contrastar el resultado.
- **Adoptado o descartado** — registrar qué se decidió y por qué. Si se incorpora código, una dependencia o un recurso, identificar el origen exacto, los archivos afectados y dónde se conservan los avisos de licencia y autoría aplicables.

## Memoria, continuidad y eficiencia · 2026-12-28

Seguimiento de [#795](https://github.com/Idubox/PODA/issues/795#issuecomment-8143847768). Las lecturas de código de esta sección son parciales. Las propuestas siguen pendientes de evaluación en PODA.

### Engram · revisado

[Gentleman-Programming/engram · v3.9.0 · fa4ed0b](https://github.com/Gentleman-Programming/engram/blob/fa4ed0b318abaa13d8002f292297a6e31da1d6ed/README.md) · [MIT](https://github.com/Gentleman-Programming/engram/blob/fa4ed0b318abaa13d8002f292297a6e31da1d6ed/LICENSE)

En el [almacén](https://github.com/Gentleman-Programming/engram/blob/fa4ed0b318abaa13d8002f292297a6e31da1d6ed/internal/store/store.go), la línea de tiempo permite recuperar observaciones vecinas de una sesión. El [adaptador de Pi](https://github.com/Gentleman-Programming/engram/blob/fa4ed0b318abaa13d8002f292297a6e31da1d6ed/plugin/pi/index.ts) distingue la captura de mensajes del guardado de observaciones. Las claves temáticas permiten actualizar conocimiento sobre un mismo asunto.

**Aplicación a PODA.** En CONTINUIDAD-2028 llegó la elección «la segunda» (#30) y faltó la parte relevante de la propuesta (#28). Comparar la recuperación por proximidad con un vínculo explícito a la respuesta. Medir si llega la opción correcta, cuánto texto adicional se envía y si se detecta la ausencia de contexto. Conservar la distinción entre propuesta del modelo y autorización del usuario.

### Tokedex · revisado

[ArtificialAnalysis/Tokedex · 4532d43](https://github.com/ArtificialAnalysis/Tokedex/blob/4532d43cc52e55ccde493e216a463722601167b1/README.md) · [MIT](https://github.com/ArtificialAnalysis/Tokedex/blob/4532d43cc52e55ccde493e216a463722601167b1/LICENSE)

El [motor de continuidad](https://github.com/ArtificialAnalysis/Tokedex/blob/4532d43cc52e55ccde493e216a463722601167b1/rust/crates/tokedex-engine/src/continuation.rs) mantiene reservas y estado confirmado con límites de almacenamiento. La documentación de [sesiones](https://tokedex.artificialanalysis.ai/gateway/requests-and-sessions) explica cómo agrupa solicitudes cuando una CLI carece de identificador. Los [presupuestos](https://tokedex.artificialanalysis.ai/gateway/budgets) contemplan el gasto de solicitudes simultáneas.

**Aplicación a PODA.** Comprobar que una tarea que atraviesa varias CLI conserva su identidad y que cada intento se contabiliza una vez. Separar las solicitudes al modelo de los turnos del usuario y el costo equivalente de API de la cuota observada. Evaluar primero los datos que ya recoge PODA.

### Artificial Analysis · metodología revisada

[Coding Agent Index](https://artificialanalysis.ai/agents/coding-agents) · [Metodología v2.1](https://artificialanalysis.ai/methodology/coding-agents-benchmarking)

La comparación con GPT-6 Luna al esfuerzo máximo permite estudiar cómo varían costo y rendimiento entre arneses. El índice pondera tres benchmarks por igual. Para el [experimento de PODA](competition-design.md), fijar modelo, esfuerzo, tareas y juez. Comparar costo por trabajo verificado, tiempo, intentos y calidad. Mantener separados los resultados locales y el índice externo.

### Comparación de arneses · por investigar

[mini-swe-agent](https://github.com/SWE-agent/mini-swe-agent), [Pi](https://github.com/badlogic/pi-mono) y [Codex](https://github.com/openai/codex) aparecen en la frontera de Pareto de la gráfica de Luna consultada. ¿Qué herramientas e instrucciones exponen al modelo y cómo cambia el número de solicitudes por tarea? Fijar versiones antes de atribuir diferencias a una decisión de diseño.

## Exploración de código para idu_do · 2026-12-28

**Propuesta para [#795](https://github.com/Idubox/PODA/issues/795), por investigar.** Ante una pregunta sobre código, entregar el fragmento pertinente con archivo, líneas y revisión. Distinguir un resultado parcial, un índice desactualizado y una búsqueda sin coincidencias. Si faltan datos, indicar qué quedó fuera. Mantener en PODA la autorización por tarea, la revocación y el presupuesto de contexto.

| Referencia | Pregunta para el prototipo |
| --- | --- |
| CodeGraph del entorno local | ¿Cuándo basta el índice de símbolos y cuándo hace falta buscar texto literal como `compact_boundary`? Registrar origen y versión antes de comparar. |
| [Aider](https://aider.chat/docs/repomap.html) | ¿Cómo priorizar definiciones relacionadas dentro del presupuesto de contexto? |
| [ripgrep](https://github.com/BurntSushi/ripgrep) y [ast-grep](https://github.com/ast-grep/ast-grep) | ¿Qué consultas se resuelven con texto y cuáles requieren estructura sintáctica? |
| [Tree-sitter](https://github.com/tree-sitter/tree-sitter) y [Serena](https://github.com/oraios/serena) | ¿Cuándo basta analizar un archivo y cuándo se necesita resolver referencias entre archivos? |
| [Git Trees](https://docs.github.com/en/rest/git/trees) | ¿Cuánto se reduce la descarga al consultar primero el árbol de una revisión autorizada y después solo los archivos pertinentes? |

### Revisión documental del 28 de diciembre de 2026

Según el informe local `docs/poda/code-exploration.md` asociado a [#795](https://github.com/Idubox/PODA/issues/795), Codex consultó los siguientes archivos en HEAD. Las versiones y licencias son las observadas durante esa lectura. Falta fijar los SHA para reproducirla. No se adoptaron dependencias ni se ejecutó código de esos repositorios.

| Proyecto y fuentes | Versión y licencia observadas | Qué aporta y qué omite |
| --- | --- | --- |
| [Aider](https://github.com/Aider-AI/aider/blob/HEAD/aider/repomap.py), [versión](https://github.com/Aider-AI/aider/blob/HEAD/aider/__init__.py), [licencia](https://github.com/Aider-AI/aider/blob/HEAD/LICENSE.txt) | 0.86.3.dev, Apache-2.0 | Prioriza definiciones relacionadas en un presupuesto. Las coincidencias de nombres pueden unir símbolos distintos. |
| [ripgrep](https://github.com/BurntSushi/ripgrep/blob/HEAD/README.md), [manifiesto](https://github.com/BurntSushi/ripgrep/blob/HEAD/Cargo.toml) | 16.0.0, Unlicense o MIT | Recorrido paralelo, filtros, autómatas y optimizaciones de literales con SIMD. Para texto exacto usar semántica de cadena fija. Ignorados, ocultos y binarios pueden quedar fuera. Hay binarios Windows. |
| [Tree-sitter](https://github.com/tree-sitter/tree-sitter/blob/HEAD/README.md), [manifiesto](https://github.com/tree-sitter/tree-sitter/blob/HEAD/Cargo.toml) | 0.28.0, MIT | Árbol sintáctico concreto incremental, tolerante a errores. Requiere gramática por lenguaje y conservar el árbol para aprovechar cambios. No resuelve por sí mismo importaciones ni tipos. |
| [ast-grep](https://github.com/ast-grep/ast-grep/blob/HEAD/README.md), [manifiesto](https://github.com/ast-grep/ast-grep/blob/HEAD/Cargo.toml) | 0.51.4, MIT | Patrones de código con metavariables sobre Tree-sitter. Útil para distinguir llamadas de comentarios. Las formas sintácticas alternativas necesitan otros patrones. Aquí solo interesa lectura. |
| [Serena](https://github.com/oraios/serena/blob/HEAD/src/serena/tools/symbol_tools.py), [descripción](https://github.com/oraios/serena/blob/HEAD/README.md), [manifiesto](https://github.com/oraios/serena/blob/HEAD/pyproject.toml) | 2.1.1.dev0, aplicación GPL-3.0-or-later, SolidLSP MIT, conjunto GPL | Vista general, búsqueda de símbolos, referencias, implementaciones y jerarquía vía servidores de lenguaje. Requiere entorno y servidor adecuados. Un proyecto incompleto reduce la cobertura. No arrancar servidores configurados por un repositorio externo. |

La [documentación de Git Trees](https://docs.github.com/en/rest/git/trees#get-a-tree) confirma los límites de 100.000 entradas y 7 MB en consultas recursivas. Si se indica truncamiento, consultar subárboles por separado antes de concluir que falta un archivo. Queda pendiente medirlo en PODA.

**Decisión provisional.** Mantener TypeScript y comparar primero 15 preguntas de respuesta conocida con lectura directa y selección progresiva de fragmentos. Registrar falsos negativos y coste por respuesta correcta. La comparación de lenguajes es cualitativa. Blood queda pendiente de validación en Windows.

### Elección del lenguaje

Medir antes el flujo actual de TypeScript. Si la búsqueda o la actualización local domina el tiempo, probar un componente pequeño y opcional. Comparar [Rust](https://docs.rs/tree-sitter/latest/tree_sitter/) como primer candidato y [Go](https://github.com/tree-sitter/go-tree-sitter) como alternativa con la misma entrada y salida. Para [Blood](https://github.com/anomalyco/blood), comprobar primero compilación reproducible, distribución en Windows e integración con el analizador. Ninguna adopción decidida.

Usar las mismas revisiones y respuestas esperadas para símbolos exactos, cadenas, consultas amplias, referencias entre archivos, edición de un archivo y resultados truncados. Separar red de CPU y arranque en frío de consultas con índice listo. Medir aciertos, omisiones silenciosas, caracteres entregados, peticiones externas, latencia mediana y p95, memoria máxima, disco y tiempo de actualización. Probar cancelación, cambio de tarea y revocación durante una lectura, también con caché.

Adoptar un componente adicional solo si mejora el trabajo correcto de extremo a extremo frente al flujo actual, mantiene los permisos y justifica su coste de distribución y mantenimiento. Si domina la red, priorizar la selección de archivos y la reutilización autorizada.

## Revisión histórica de Borg, Dracula y Batatui · 2026-12-23

Las comparaciones y recomendaciones siguientes corresponden al estado de PODA en esa fecha.

Lectura estática de tres clones (solo datos; no se ejecutó, compiló ni instaló nada). Fecha de lectura: 2026-12-23.

| Repo | Commit leído | Lenguaje | Licencia | Tamaño | Actividad |
|---|---|---|---|---|---|
| [joydle/borg](https://github.com/joydle/borg/tree/7030d45) | `7030d45` (2026-11-18) | Rust (Tokio) | Apache-2.0 / MIT | ~28.6k líneas (borg + borg-loop) | commits hasta 2026-11 |
| [danieljvdm/dracula](https://github.com/danieljvdm/dracula/tree/8407c63) | `8407c63` (2026-12-23) | Blood + C | MIT | ~6.4k líneas Blood + C nativo | HEAD 2026-12-23 |
| [orhun/batatui](https://github.com/orhun/batatui/tree/148b86c) | `148b86c` (2026-12-23) | Blood | MIT | 37 ficheros `.blood`, 6.6k líneas | HEAD 2026-12-23 |

### borg: supervisión, presupuestos, cancelación, recuperación

Qué es: agentes/orquestación en Rust con superviviencia de hijos, presupuestos de sesión y checkpoints. Aviso: la supervisión es casi toda **en proceso** (tareas Tokio), no de procesos del sistema.

- **Prueba de que un proceso es suyo**: no la hay. No compara hora de inicio ni comprueba dueño. `borg-sandbox` solo agrupa el hijo (`process_group(0)`, `tokio_backend.rs:265`) y en Windows mata solo el hijo directo, sin job object (`tokio_backend.rs:54-67`).
- **Reúso de PID**: única defensa, en `GroupKill` (`tokio_backend.rs:136-170`): tras matar el grupo al salir el líder, desarma el `pgid` para no lanzar `killpg` sobre un grupo ajeno. El comentario afirma que el id del grupo no se reutiliza mientras el líder no se cose (`:155-158`). No hay verificación de arranque. `borg-mcp` no verifica nada: `kill_on_drop(true)` (`client.rs:437`), `start_kill()` al exceder línea (`:478`), cierre ordenado: cierra stdin, espera 3 s (`SHUTDOWN_GRACE`, `:51`) y luego `kill().await` (`:541-548`).
- **Cancelación**: token asíncrono propagado padre->hijos (`supervisor.rs:8-10`, `:34-55`). Orden en ejecución: comprueba cancelación en el límite (`executor.rs:790-800`, `:1143-1148`), emite `BorgEvent::Cancelled` con motivo `parent_cancel` y devuelve `BorgError::Cancelled`; al cancelar un proceso: `group.kill()` (SIGKILL al grupo), `child.kill().await`, aborta los lectores (`tokio_backend.rs:298-304`). Es decir: aviso de evento -> SIGKILL grupo -> matar hijo -> cerrar pipes.
- **Presupuestos**: rasgo `Budget` con `remaining()` y `admit_parallel(branches, min)` antes de lanzar ramas (`budget.rs:86-154`); rechaza o admite parcialmente. `ParallelAdmission` evita abrir ramas que no caben. Además `MeltdownPolicy` por defecto 20 reinicios en 60 s compartido entre hermanos (`meltdown.rs:6-22`, `:60-66`), y poseedor del `MeltdownLedger` en `executor.rs:140-144`.
- **Recuperación tras caída**: solo estado lógico de composición. `CheckpointStore` `save/load/delete` (`checkpoint.rs:142-151`); `Snapshot` guarda `HandoffState`, rutas de composición completadas y huella estructural (`checkpoint.rs:12-31`, `:73-92`); políticas `OnLoopIteration` (por defecto), `OnEveryStep`, `Manual`. **No** guarda eventos por paso ni llamadas LLM en vuelo; al reanudar se re-ejecuta el paso interrumpido. **No** recupera procesos hijos del sistema: si el proceso murió, no hay nada que relanzar. `borg-loop` tiene `ActorStore` con `save/load/delete` (`store.rs:39-47`), checkpoint periódico (`runtime.rs:64-68`) y final solo en salida ordenada, saltado en pánico/terminal/suspendido (`runtime.rs:352-366`; inferencia: sin failover de actor).

### dracula: estado durable en SQLite y recuperación

Qué es: motor experimental (Blood) de agentes que "paran, esperan y siguen"; sin release. **No hay SQLite para estadísticas**: la única SQLite es la de estado durable; `usage` viaja dentro del checkpoint (`agent/store.blood:212-213`). El prototipo `lab/` tiene otra SQLite sencilla (tablas `events`, `history_log`; `lab/sqlite/journal.c:41-43`) usada por `lab/recovery.py` para probar caída y reconciliación (fase `Unknown`, `spent==1`), no para métricas.

- **Almacén** (`agent/store.blood`): `Record{collection,id,group,revision,data,done}`, escrituras optimistas `expected: Option<u64>`, flux `Entry` solo al final del stream (`at == longitud`), `StoreError{NotFound,Stale,Unavailable,Corrupt}`; un solo escritor por store vía `flock` sobre `<db>.lock` (`native/sqlite/bindings.c:94-95`). SQLite WAL + `synchronous=FULL`, `user_version=3` (`:115-133`).
- **Transacción**: `Store.commit` agrupa escrituras y entradas; `ab_write` falla si `changes != 1`; `SET_DONE` solo toca `done` si cambia (`bindings.c:33-39`, `:215-235`). `INSERT`/`APPEND` con condición de posición y clave de conversación inmutable (`:28-36`).
- **Qué se persiste y en qué orden**: aceptación (binding, input, request key) una vez; historia append-only compartida por conversación; checkpoint JSON pequeño con fase, usage, lote de herramientas y hijos (`docs/limits.md` "Storage"; `agent/store.blood:267-290`, `:303-337`).
- **Caída**: al cargar, `recover` convierte `ModelInFlight` en `Ready`; un lote `Tools` se valida contra la respuesta guardada; operaciones despachadas sin resultado pasan a `Unknown` (nunca repetir) o `Pending` si el spec es idempotente/reintentable (`agent/engine.blood:61-87`). `docs/limits.md`: solo `ReadOnly` e `Idempotent` se repiten; un `Never` incierto necesita resolución humana; errores de store nunca asientan el run, se recarga el último checkpoint; sin supervisor de fondo ni failover de lease; un solo hilo escritor; max 64 hilos.
- **Mínimo para recuperar en PODA**: hoy hay registro atómico por run con `sessionId`, `pid`, `pidStartedAt`, `runnerPidStartedAt`, log y worktree (`src/process-manager.ts:795-827`, `:1160-1210`; `src/runner.ts:474-535`). Recuperables: el run y su sesión CLI si el proceso murió, porque `sessionId` y worktree persisten y `resumeHint` ya lo sugiere (`process-manager.ts:1202`). No recuperables sin cambio: el proceso hijo (se mata y se marca `failed`), el paso en curso y el lote de herramientas en vuelo; haría falta un checkpoint por paso con fase, uso, lote y clave de idempotencia, y al cargar decidir repetir solo lecturas/idempotentes y marcar inciertas las demás.

### batatui: interfaz

Qué es: porta experimental de Ratatui a Blood (widgets y apps). No tiene supervisión ni persistencia; no aplica a esos problemas. `REPORT.md` mide encuadre: a 80x24 Rust ganó los seis widgets; a 120x40 Blood ganó tabla 6.5% y gráfico 5.5%, diferencia de lienzo 2.7% con rangos solapados; una vela vacía cuesta ~50% más (`REPORT.md:7`, `:46-63`), y esas cifras incluyen `TestBackend` y copia completa del buffer, sin ANSI ni entrada. Ganancia medible sobre el renderer propio de PODA (~1 ms/fotograma, `src/poda/terminal/render.ts`, 1660 líneas hechas a mano): ninguna; el renderer de PODA no gasta ese milisegundo en el motor de widgets, y migrar a Blood añadiría un lenguaje y toolchain. Solo referencia.

### Comparación con PODA

| Aspecto | borg | dracula | batatui | PODA hoy |
|---|---|---|---|---|
| Proceso es propio | no; solo grupo Unix | no aplica (sin hijos OS) | no | comprueba inicio (`process-kill.ts:149-157`) |
| Reúso de PID | desarma pgid tras cosechar | n/a | n/a | compara hora de arranque |
| Cancelar | token -> evento -> SIGKILL grupo -> hijo | entre llamadas a `drive` | n/a | `run-stop.ts`: espera, `STOP_CONFIRM_MS`, reporta no confirmado |
| Presupuesto | `Budget` + admisión paralela + meltdown 20/60 s | `BudgetReservation` lineal + checkpoint; límites por run | n/a | ledger propio con baseline y topes (`poda-budget-ledger.ts`) |
| Durable | checkpoint por paso + huella | aceptación + historia append + checkpoint JSON | n/a | run atómico + `tree.jsonl` + journal JSONL |
| Caída | reanuda composición; no hijos | recarga checkpoint; `Unknown`/`Pending` | n/a | mata hijos, marca fallo, `resumeHint` de sesión |

### Qué haría y qué no

- **Ahora**: nada. PODA ya limita las delegaciones (4 a la vez y 12 por turno) y no relanza agentes en bucle, así que la admisión de ramas y el contador de reinicios de borg no resolverían un problema que exista.
- **Más adelante, solo si se pide reanudar tareas a medias**: de dracula, separar aceptación, historia y checkpoint pequeño, con una clave por operación y los estados `Pending`/`Unknown`, en TypeScript (~250-400 líneas más un cargador).
- **No**: migrar renderer a Batatui/Blood, meter SQLite para estadísticas (no lo necesita nadie aquí), adoptar Tokio o el modelo de actores de borg-loop. El bloqueo por PID propio, reúso y aviso de parada no confirmada ya es más fuerte en PODA que en borg; no cambiarlo por `killpg`.
- **Referencia**: borg para diseño de checkpoints con huella y políticas; dracula para el contrato de recuperación y `docs/limits.md`; batatui solo como curiosidad.
- **Descartar**: `lab/sqlite` de dracula (prototipo), `borg-sandbox` como "sandbox" (no lo es), y toda la capa de UI.
