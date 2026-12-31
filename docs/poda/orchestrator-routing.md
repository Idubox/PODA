# Continuidad automática, gestión de cuotas y enrutamiento por capacidades

Fecha: 2026-12-27 · Rama: `chore/release-2.6.0` (base `232f31f`, sin commits ni pushes).
Base de persistencia y recuperación: [task-recovery.md](task-recovery.md) (`src/poda/terminal/task-recovery.ts`).
Contratos puros de compatibilidad (sin activación automática real todavía): `src/poda/terminal/routing-policy.ts`.

> **Estado real**: la conmutación automática real de orquestadores **NO está activada** y no se modificó ninguna configuración personal, cuenta, flota ni proveedor del usuario. Todo el enrutamiento nuevo vive como evaluadores puros, deterministas y sin LLM, listos para extender IDU-PI de forma incremental.

---

## 1. Investigación de lo que ya existe en IDU-PI y PODA

No se construyó un segundo sistema de enrutamiento ni un gestor paralelo al armario. El mapa real verificado en código es:

| Capacidad | Dónde existe hoy | Qué hace realmente | Qué falta para la arquitectura objetivo |
| --- | --- | --- | --- |
| Grupos de cuota compartidos | `src/remediations.ts` (`resolveAccountKey`, `resolveModelKey`), `src/poda/terminal/spend.ts` (`GROUP_OF_KEY`) | Agrupa suscripciones compartidas (`anthropic:claude-subscription`, `openai:default`, `commandcode:plan`, `antigravity:gemini-models` vs `antigravity:claude-and-gpt-models`, `opencode-go:default`, `opencode:default`, `opencode/<provider>:default`, `nan:default`). | Pasar siempre `group` al selector de alternativas para no sugerir un hermano cuyo `readQuota` devolvió `null`. |
| Breakers y cuarentenas | `src/remediations.ts` (`openAccountBreaker`, `openVersionQuarantine`) | Backoff acotado `15 m → 1 h → 4 h` (tope `6 h`), respeta `retryAfterMs`/`resetsAt`; separa `QUOTA_EXHAUSTED`/`AUTH_EXPIRED` de cuarentena de versión CLI. | Conectar el mismo breaker al selector de perfiles del orquestador (no solo a agentes). |
| Reenrutamiento de agentes | `src/slot-availability.ts` (`chooseAvailableSlot`, `LOW_QUOTA_PERCENT = 5`), `src/poda/terminal/role-pick.ts` (`pickForRole`) | Mantiene rol, permisos (`read-only`/`workspace`), regla pago/gratis, `DataTier` y excluye `claude`; `pickForRole` evita bloqueados/ocupados y rota LRU. | Umbrales configurables `>20%` silencio / `<=20%` recomendación / `<=10%` priorizar / `<=0%` reemplazar; deduplicación por episodio + grupo. |
| Enrutamiento por nivel de datos | `src/tier-routing.ts` (`routeFleetByTier`) | Eleva la flota a `critico`/`normal`/`libre` si hace falta y rechaza bajar de nivel cuando la flota fue nombrada explícitamente. | Reutilizarlo sin cambios para el futuro selector de orquestador. |
| Lectura de cuotas | `src/quota.ts` (4 CLI), `src/provider-quota.ts` (HTTPS libre por proveedor con `windows`, `balance`, `spend`, `stale`, `unknownReason`) | Lee caché o HTTPS gratuito (nunca llama a modelos; `opendesign` queda fuera de `hasUsageReader`). | Usar `balance`, `week`, `month`, `5h`, `resetsAt` y `stale` en la política unificada (`>20 / <=20 / <=10 / <=0 / unknown`). |
| Límites por turno y gasto | `src/poda/terminal/limits.ts` (`limits.json`, `quota-samples.json`, `quotaAccountLines`), `src/poda/terminal/spend.ts` (`accountUse`, `quotaUseOf`) | Techos `%/turno` por cuenta; atribución sin doble conteo para ejecuciones solapadas (`observed`/`estimated`/`shared`/`below`/`unknown`). | Silenciar cuotas sanas (`>20%`) en lugar de inyectar todas en cada llamada de `idu_do`. |
| Clasificación de errores | `src/types.ts` (`StructuredErrorClass`) | Cubre `QUOTA_EXHAUSTED`, `AUTH_EXPIRED`, `MODEL_NOT_IN_PLAN`, `PROVIDER_UNAVAILABLE`, timeouts y anomalías de protocolo. | Separar explícitamente `network_transient`, `permission_denied`, `tool_error`, `user_cancelled`, `context_exhausted`, `incompatible_request` y `provider_restriction` (implementado en `classifyOrchestratorFailure`). |
| Perfiles de orquestador | `src/poda/terminal/orchestrator.ts` (`PodaOrchestratorConfig`), `src/poda/terminal/project-memory.ts` | Guarda **un único** perfil `{ cli, profile, model, effort }` por proyecto. | Lista ordenada de perfiles **autorizados** (distinta de CLI/modelos meramente detectados), modo `manual` / `assisted` / `automatic`, presupuesto por perfil e historial de cambios anti-ciclos. |
| Capacidades, armario y predicción | `src/capability-catalog.ts`, `src/capability-pool.ts`, `src/cli-capabilities.ts`, `src/poda/terminal/armario.ts`, `src/poda/terminal/armario-broker.ts`, `src/poda/terminal/need-prediction.ts`, `src/routing-advisor.ts` | Catálogo pasivo offline, pool perezoso con entorno allowlist, sondas sin modelo por CLI, predictor Beta(1,3) del armario, predicción de archivos sin LLM y contratos `R0–R3`. | Conectar la evaluación en 5 pasos (`resolveCapabilityRoute`) para emitir recomendaciones breves sin precargar todos los MCP ni eludir hooks. |

---

## 2. Investigación de los dos casos reales (capacidades vs delegación)

### Caso 1: `work-3` leyendo `<archivo externo>.md`
Evidencia verificada en `%USERPROFILE%\.idu\sessions\work-3.json`:
- Costo histórico real: `21 543` entrada nueva + `30 848` caché = **`52 391` tokens de entrada**, **`6 554` tokens de salida**, `31 040 ms` (`opencode · vercel/deepseek/deepseek-v4.1-flash-1214`, `parentOrchestrator: "poda-terminal:aaaaaaaa:1"`).
- Comprobación en código:
  - `idu_do(look)` **está intencionalmente confinado** a `workingDir` mediante `containedPath()` (`src/poda/terminal/delegate-server.ts:1100-1102`: `"is not inside the project"`). **No debe debilitarse esa frontera.**
  - Sin embargo, en Antigravity (`src/poda/terminal/clean-clis.ts:380`), `read_file` **sí está en `allowedTools`** y **no** está bloqueado por `AGY_OWN_TOOLS`. Se comprobó empíricamente en esta sesión leyendo líneas 1–5 de `<archivo externo>.md` directamente con `read_file`.
- **Conclusión**: en Antigravity, delegar `work-3` para leer ese Markdown **no era técnicamente imprescindible**. Usar la capacidad nativa `read_file` habría evitado **1 delegación, `52 391` tokens de entrada, `6 554` de salida y `31 s`**.
- **Para otras CLI** donde PODA retira todas las herramientas de archivo (`claude`, `opencode`, `codex`, `pi`, `commandcode`, `kimi`, `qwen`, `mcode`): hoy no existe lectura directa fuera de `workingDir`; la ruta limpia futura (sin debilitar `containedPath`) es un canal explícito de adjunto o ruta autorizada por el usuario en `conversation.ts`, análogo a `PODA_DO_SOURCES` para URLs HTTPS.

### Caso 2: Antigravity sin acceso raw directo a archivos de Dracula y Borg en GitHub
- En esta sesión, el hook de Antigravity bloquea `run_command`/`curl` y no existe herramienta raw de GitHub para leer `docs/limits.md`, `lab/recovery.py`, `crates/borg/src/checkpoint.rs`, `crates/borg/src/executor.rs` o `crates/borg-loop`.
- **Por qué no se envió un agente**: las instrucciones vigentes prohibían lanzar agentes/modelos reales con gasto de cuota sin autorización expresa (y no se usan modelos gratuitos como `eco-1` sin petición explícita). El enrutador de capacidades ahora clasifica este caso como `gap: "available_on_agent"` y devuelve una recomendación breve sin delegar automáticamente:
  `GitHub no disponible directamente. explore-2 dispone de acceso autorizado (commandcode · deepseek).`
- Nota: si el acceso estuviera **denegado explícitamente** (hook, frontera sandbox o decisión del usuario), `resolveCapabilityRoute` devuelve `gap: "explicitly_denied"` (`deniedBypassPrevented: true`) y **jamás** delega a otro agente para esquivar la restricción.

---

## 3. Diseño de continuidad automática gestionada localmente por PODA

### A. Política de cuotas para agentes (`evaluateQuotaAdvisory`)
Política inicial configurable (`DEFAULT_QUOTA_POLICY`), evaluando simultáneamente ventanas cortas (`5h`), semanales, mensuales, saldo (`balanceRemaining`), reinicio (`resetsAt`), antigüedad (`staleAfterMs = 5 min`), grupo compartido (`resolveAccountKey`), concurrencia y permisos:
- **`> 20%`**: silencio (`notify: false`). No se inyecta ruido al contexto.
- **`<= 20%`**: aviso breve deduplicado por `episodeId:group:level` cuando sea relevante para delegar:
  `work-1: 19% restante (5h). Alternativa compatible: work-2, 98%.`
- **`<= 10%`**: prioriza alternativa compatible de **otro grupo de cuota** para trabajo nuevo.
- **`<= 0%` (o saldo `<= 0`)**: nivel `exhausted`; habilita reemplazo autorizado.
- **Sin lectura, ventana ya renovada o lectura obsoleta sin `resetsAt`**: `unknown`, también si marcaba 0 % (nunca se trata como `0` ni como `100`).
- **Grupo**: cada modelo de Antigravity usa solo su contador (Gemini o Claude/GPT). Si el modelo no dice cuál, es `unknown` y no se recomienda.
- **Nunca** despierta al orquestador por bajadas rutinarias ni detiene un agente activo que sigue avanzando (`stopActiveAgent: false`).

### B. Modalidades y cambio de orquestador (`planOrchestratorSwitch`)
Perfiles de orquestación completos `{ id, config: { cli, profile, model, effort }, accountKey?, authorized, free?, budgetRemainingUsd?, maxBudgetUsd?, allowedTools? }`, estrictamente separados de perfiles meramente detectados.
- **`manual`**: conserva el estado y suspende pidiendo elección del usuario.
- **`assisted`**: propone el siguiente perfil autorizado sin cambiar ni persistir nada solo.
- **`automatic`** (no activado aún en vivo):
  1. Clasifica el fallo (`classifyOrchestratorFailure`). **Solo** `quota_exhausted` es elegible; nunca `network_transient`, `auth_error`, `permission_denied`, `tool_error`, `user_cancelled`, `context_exhausted`, `incompatible_request` ni `provider_restriction`.
  2. Excluye perfiles no autorizados (`authorized !== true`), del mismo grupo agotado (sí permite el **mismo modelo** en otra cuenta autorizada distinta), ya visitados (`visitedProfileIds` / `maxSwitches` anti-ciclos), gratuitos sin `allowFree === true`, sin presupuesto restante o indisponibles.
  3. **Compuerta de restricciones (Check 7)**: exige `RecoveryPacket` y verifica que todas las `criticalConstraints` (incluyendo las extraídas del centro de encargos `> 8 000` chars) estén presentes en `packet.text` antes de permitir el cambio. Además, si el paquete se declara incompleto (`completeness.status`), suspende con `reason: "incomplete_context"`.
  4. **Compuerta fail-closed de persistencia (Check 4)**: exige `persistBeforeSwitch(...) === { ok: true }`. Si falla (`ENOSPC`/`EACCES`), aborta el cambio (`action: "suspend"`, `reason: "persistence_failed"`).
  5. Conserva `preservedRunIds` (agentes activos sin duplicarlos ni doble conteo) y `uncertainOpIds` (`unknown`/`needs_decision`/`pid_reused`/`revoked`, nunca auto-reintentados).
  6. Si no queda ningún perfil autorizado: suspende la tarea ofreciendo esperar al reinicio o elegir otra configuración.
  7. Mensaje breve al usuario:
     `gemini-helium-xhigh agotó su cuota de 5h. Estado conservado. Continuando con claude · opus · high.`

### C. Enrutamiento por capacidades en 5 pasos (`resolveCapabilityRoute`)
Sin LLM, sin precargar MCPs, respetando `CAPACIDAD + PERMISOS + DISPONIBILIDAD + CUOTA + COSTO + CALIDAD`:
1. `orchestrator_native`: herramienta nativa del orquestador (p. ej. `read_file` en Antigravity).
2. `idu_do_local`: herramienta determinista local (`look`, `task-<id>`, `recall`, `/manos`).
3. `armario_lazy`: skill o MCP autorizado cargable bajo demanda (`gap: "not_loaded"`). Un servidor con muchas herramientas se lista en corto: una línea por herramienta con sus argumentos. La definición completa de una llega al nombrarla sin argumentos, y en ese caso no se la llama (`tool-list.ts`, #885). Hasta 8.000 caracteres, la lista va entera como siempre.
4. `authorized_agent`: agente autorizado compatible (privilegio mínimo read-only si no se requiere escritura, calidad verificada, menor costo estimado, mayor cuota libre, fuera de `exhaustedGroup`).
5. `unavailable`: informe explícito con brecha exacta (`not_loaded`, `not_installed`, `incompatible`, `temporarily_unavailable`, `explicitly_denied`, `available_on_agent`, `outside_default_limit`, `not_checked`, `not_configured`, `insufficient_source`, `not_in_cli`). Sin más datos es `not_checked`, no `not_installed`.

Desde el 28 de diciembre, `need` reconoce la clase de acceso que se pide y usa los pasos 1, 3 y 5 (`adviseCapability`); el 4 sigue sin conectar, porque PODA no sabe qué puede leer cada agente. Ver la sección 0 de [orchestrator-capability-audit.md](orchestrator-capability-audit.md).

---

## 4. Endurecimiento incorporado a `task-recovery.ts` (8 comprobaciones)

| # | Comprobación | Corrección / contrato real | Estado |
| --- | --- | --- | --- |
| 1 | Restricciones críticas en el centro de un encargo `> 8 000` chars | Se extraen del encargo entero al guardarlo y pasan a ser restricciones de la tarea, con identificador; el paquete muestra las vigentes y no vuelve a leer el centro. | Implementado y probado |
| 2 | Autorización revocada tras múltiples rotaciones y corrupción de `checkpoint.json` | **Bug real corregido**: rotación numerada (`.events.jsonl.1`, `.2`, `.3`, … sin sobrescribir `.1`), unida entera al reconstruir. La copia `<taskId>.pinned.jsonl` ya no se escribe (era un duplicado) y la de versiones anteriores se sigue leyendo. | Implementado y probado |
| 3 | Modificación externa después del primer MB | **Bug real corregido**: `hashTaskFiles()` ahora hace SHA-256 por streaming (`64 KB` chunks) hasta `64 MB` (`:truncated64m` explícito si supera `64 MB`), detectando 1 byte alterado en `1.4 MB` con igual tamaño. | Implementado y probado |
| 4 | Fallo de persistencia (`ENOSPC`/`EACCES`) durante cambio de proveedor | Compuerta fail-closed en `planOrchestratorSwitch`: devuelve `action: "suspend"`, `reason: "persistence_failed"`, sin cambio no registrado. | Implementado y probado |
| 5 | Cambio con agente aún trabajando | Conserva `preservedRunIds` deduplicados sin duplicar el agente ni su consumo. | Implementado y probado |
| 6 | Cambio durante operación `unknown` | Permanece en `uncertainOpIds` con `canRetry: false`. | Implementado y probado |
| 7 | Nuevo orquestador recibe restricciones antes de actuar | Compuerta `missing_critical_constraints` bloquea el cambio si falta alguna restricción crítica en `packet.text`. | Implementado y probado |
| 8 | Juez determinista paquete compacto vs historial completo | `judgeRecoveryPacket()` (0 LLM) verifica marcadores, restricciones, correcciones, autorizaciones revocadas, ops inciertas, gasto, agentes activos, separación declarado/comprobado y `tokenRatio`. | Implementado y probado |

---

## 5. Qué está simulado, qué está probado en local real y qué requiere proveedores reales

| Escenario | Nivel de verificación | Evidencia |
| --- | --- | --- |
| Endurecimiento 1–3 (centro de brief >8k, 3 rotaciones + checkpoint corrupto, 1 byte en 1.6 MB) | **Proceso local real en `os.tmpdir()`** | `test/poda-routing-policy.test.ts` |
| Endurecimiento 4–8 + 14 escenarios de cuota/cambio + clasificación de errores + 5 pasos de capacidades | **Simulado con proveedores/estados falsos (0 cuota)** | `test/poda-routing-policy.test.ts` |
| `read_file` en Antigravity sobre `<archivo externo>.md` vs `containedPath` de `look` | **Comprobado empíricamente en vivo en esta sesión** | `clean-clis.ts:380`, `delegate-server.ts:1100-1102` |
| Delegación previa `work-3` (`52 391` in / `6 554` out) | **Registro real histórico (`work-3.json`)** | Sesión `aaaaaaaa:1` |
| Cambio real automático de orquestador (Antigravity → Claude → Codex) ante cuota 0% en vivo | **Requiere proveedores reales y autorización** | No activado aún |
| Sondas reales `action="wait"` de `60 / 300 / 600 / 900 s` por CLI | **Requiere pruebas por CLI / externas** | Pendiente |
| Predicción de consumo basada en resultados históricos | **Fase posterior** (espera juez y datos verificados) | No implementado |

---

## 6. Propuesta de implementación incremental (estado actual)

1. **Fase A (implementada, solo informativa/lectura)**: `src/poda/terminal/delegate-server.ts` ya conecta:
   - `evaluateQuotaAdvisory()` en `answerNeedWithoutAgent()` usando únicamente lecturas en caché (`readAccountQuota(..., false, options.limits)`, omitida en tests salvo `options.limits.readQuota` inyectado): silencio `>20%`, 1 aviso breve deduplicado por episodio/grupo/nivel cuando `<=20%`/`<=10%`/`exhausted` con alternativa compatible de otro grupo, sin despertar al orquestador ni detener agentes activos.
   - `resolveCapabilityRoute()` en `lookAt()` (clasifica rutas fuera de `workingDir` como `outside_default_limit`, antes `explicitly_denied`, preservando `"is not inside the project."` sin eludir `containedPath`) y en `answerNeedWithoutAgent()` (sugerencia `armario_lazy` breve solo si `need` nombra un servidor/skill autorizado no listado aún, sin precargar nada).
   - **Continuidad de mensajes en vivo ante futura transición automática**: cada mensaje enviado a mitad de turno se persiste inmediatamente como evento `live_msg` en el log de la tarea (`queued | dispatching | mcp_returned | cli_received | uncertain | recovered | cancelled`, con `receiptHash` SHA-256 truncado y sin regresión de rango). Ante un cambio de proveedor (`planOrchestratorSwitch`), `buildRecoveryPacket()` incluye los mensajes abiertos/sin confirmar y extrae sus prohibiciones/correcciones en `criticalConstraints` para que el nuevo orquestador las reciba antes de actuar y sin repetir efectos secundarios. Ver detalles en [live-messages.md](live-messages.md).
2. **Fase B (configuración opt-in preparada, sin conmutación automática activa)**: `src/poda/terminal/routing-policy.ts` + comando `/enrutamiento` en `src/poda/terminal/conversation.ts`:
   - Esquema v1 en `<IDU_HOME>/poda/orchestrator-routing.json` (`OrchestratorRoutingConfig`: `mode`, lista ordenada `profiles` con `id`, `cli`, `provider`, `model`, `effort`, `accountKey` calculado vía `resolveAccountKey`, `authorized`, `free`, presupuesto y `allowedTools`).
   - Valor por defecto: **`manual`** y lista vacía; no modifica archivos personales hasta que el usuario ejecute `/enrutamiento manual|asistido|automatico` (y rechaza sobrescribir si el archivo está dañado).
   - `detectAvailableOrchestratorProfiles()` lista CLI/modelos instalados y su grupo de cuota con `authorized: false` salvo autorización explícita previa (nunca auto-autoriza perfiles detectados).
   - La ejecución automática real en runtime **sigue desactivada** incluso si se guarda `mode: "automatic"`.
   - **Independencia de memoria cerrada (`task-recovery.ts`)**: se detectó y corrigió que `buildRecoveryPacket()` descartaba los mensajes `live_msg` ya confirmados (`cli_received`). Ahora conserva tanto mensajes confirmados vigentes (últimos 16 en orden, con extracción por cláusula de prohibiciones como `No realices commits ni avances con la Fase B.`) como pendientes/sin confirmar, en secciones separadas y excluyendo `cancelled`/`recovered`. Probado de extremo a extremo contra Claude y Codex falsos tras perder la sesión nativa (`test/poda-continuity-phaseb.test.ts`).
3. **Fase C (no implementada en uso: ningún código de producción llama todavía a estas funciones, solo las pruebas)**: `buildAssistedQuotaProposal()` en `src/poda/terminal/routing-policy.ts` + `openAssistedQuotaProposal()` y selector `routing-proposal` en `src/poda/terminal/conversation.ts`. Se construye localmente sin depender del modelo agotado, respeta permisos, restricciones, presupuesto, disponibilidad y grupos de cuota, e incluye las 4 acciones `[Continuar con <CLI>]`, `[Elegir otro]`, `[Esperar]` y `[Suspender]`.
4. **Cambio manual voluntario unificado en `/terminal` (`transferOrchestrator`)**: el cambio manual, asistido y futuro automático comparten el mismo método interno en `src/poda/terminal/conversation.ts`. Si existe tarea activa y se elige otra CLI en `/terminal`, abre el selector `terminal-transfer` (*Continuar trabajo actual*, *Iniciar conversación nueva*, *Revisar contexto*, *Cancelar*); si no hay tarea activa, mantiene el cambio directo. Incluye transferencia diferida en punto seguro si el orquestador está trabajando (evita doble control concurrente), telemetría `transfer` en `task-recovery.ts` sin duplicar `spend`, conservación de `logicalConversationId`/`linkedSessions` en `project-memory.ts` (1 conversación lógica en `/resumen`, sin duplicados por proveedor) y **no** autoriza automáticamente el destino en `/enrutamiento`.
5. **Vigencia de restricciones fuera de la ventana de 16 mensajes**: el texto de un mensaje se aplica una sola vez, al recibirlo; sus restricciones quedan en la tarea con identificador y origen, y los cambios de entrega no lo vuelven a aplicar. Los mensajes pendientes se conservan siempre; de los ya resueltos, los últimos 40; los mensajes en vivo se ordenan por `(at, turnId, seq)` para resistir reinicios de `seq` entre turnos y excluyen `cancelled` y `note === "completed"`. *Límite honesto*: la detección por palabras es defensa en profundidad y **no** sustituye los controles de permisos/hooks.
6. **Experiencia de `/resumen`**: pestañas `Mis sesiones (N)` (vista inicial predeterminada, solo sesiones personales del usuario, filtrando transcripciones puras `isSidechain` en Claude) y `Recuperación (M)` (`Tab`/`←`/`→`), agrupando interrumpidas, suspendidas, decisiones pendientes, activas e historial completado plegado.
7. **Fase D (modo `automatic` opt-in)**: sigue **desactivada** hasta validar Fase C y el cambio manual en uso real y completar el harness de competencia con Opus.
8. **Fase E (adjuntos externos autorizados)**: **hecha, sin commit**. El usuario pide el archivo por su ruta o usa `/fuentes`, y `look` lee solo ese; `containedPath` no cambia. Detalle en la sección 10 de `orchestrator-capability-audit.md`.

## 7. Nota sobre `idu_do {}` en PowerShell

`idu_do` es una herramienta MCP interna del chat de PODA, **no** un cmdlet ejecutable de PowerShell. La línea de reanudación `ejecuta idu_do {}` debe pegarse dentro de una conversación abierta en PODA, no en la terminal de Windows.

## 8. Después de la auditoría (`CONTINUIDAD-953`)

La auditoría y sus correcciones están hechas. No se han añadido funciones: la Fase C sigue sin conectar y la conmutación automática (Fase D) sigue desactivada. Ver la sección 0 de [continuidad-953-audit-prep.md](continuidad-953-audit-prep.md).
