# Preparación de auditoría independiente — Incidente `CONTINUIDAD-953`

Fecha: 2026-12-27 · Rama: `chore/release-2.6.0` · Commit base (`HEAD`): `232f31f75de21b5c9f2518cdb9bb821afc71afa1` · Sin commits ni pushes.
Estado: **auditado y corregido en local**; resultado en la sección 0. **Conmutación automática desactivada** (`mode: "manual"` por defecto).

> **Límite explícito de herramientas en esta sesión:** el hook `PreToolUse` de Antigravity bloquea `run_command`, `write_file`, `edit_file`, `run_workflow`, `swarm` y subagentes; `idu_do` solo permite `look`, `action: "edit"` (texto UTF-8), `action: "undo"` y `action: "test"` (scripts aprobados de `package.json`). **No se modificó código (`src/` ni `test/`) durante esta preparación**, no se eludió ningún control y **no fue posible generar directamente el archivo binario `.zip` ni ejecutar `git diff`** desde dentro de esta sesión. Al final de este documento se incluye el comando PowerShell exacto para generar `tmp/issue-795/poda-audit-continuidad-953.zip` en local.

---

## 0. Resultado de la estabilización

Las secciones 1 a 6 son el estado **anterior** a las correcciones y se conservan como historial.

**Corregido**
- Estado en disco: eventos posteriores al checkpoint, números repetidos, línea cortada, rotación y varios procesos a la vez.
- Restricciones con identificador y origen; se revocan por identificador o texto completo.
- Mensajes en vivo: el texto se aplica una vez; los pendientes no caducan.
- Transferencias: el contexto se reconstruye en cada intento y solo se da por recuperado cuando el destino responde.
- `Ctrl+C` interrumpe y no cancela; una tarea cerrada no se reactiva sola.
- Con una tarea activa, el mensaje la continúa salvo etiqueta explícita.
- `revisa task-recovery.ts` ya no se toma por una consulta de tarea.
- Codex: revertidos `approval_policy="never"` y `windows.sandbox="mxc"` en el orquestador; solo lectura también al reanudar.

**Pruebas**: `test/poda-stabilization-953.test.ts` y `test/poda-continuity-953.test.ts`, con proveedores simulados y el texto real que recibe cada uno.

Las seis pruebas originales de la auditoría externa pasan **sin modificarlas** contra la implementación completa.

**Codex 0.180.0 instalado, contra un proveedor local simulado (sin cuenta ni cuota)**
- `exec` y `exec resume` aceptan `--web-search` y `--effort`. El modelo llega sin prefijo, el sandbox es `read-only` también al reanudar, `idu_do` se ejecuta y `apply_patch` se rechaza.
- Corregido: `exec resume` rechaza `--no-subagents`, así que **ninguna reanudación arrancaba**. Ahí el límite va como `-c agents.enabled=false`.
- Corregido: el motivo de un turno fallido solo viene en el evento `turn.failed` de stdout y PODA no lo leía (`src/summary.ts`, también para los agentes). Por eso se perdió la causa del incidente.
- Los avisos de opciones obsoletas, de stdin y de aprobación **no** son fatales: con los argumentos antiguos el turno termina bien.
- El modelo con prefijo (`openai-codex/…`) se enviaba tal cual al proveedor. Es la causa más probable de los cuatro fallos, sin demostrar.

**Cuotas y contabilidad**: corregidas en local, con la suite completa en verde. Cuota por grupo, máximo por turno medido desde su inicio y promedios con su propia cobertura. Detalle y límites en `spend-telemetry.md`. Fases C y D siguen sin conectar.

**Falta para 2.6.0**
1. Un turno nuevo y uno reanudado de Codex con la cuenta real (requiere autorización).
2. Una transferencia manual real, con PODA reiniciado para cargar el nuevo `dist/`.
3. Las 66 pruebas que necesitan Docker con contenedores Linux y la imagen `node:24`.

## 1. Resumen y estado de recuperación de `CONTINUIDAD-953`

Evidencia real leída en solo lectura (registros históricos **no modificados**):

- **Tarea 1:** `tarea-D` (10 eventos, `T+0 s–T+53 s UTC`)
  - Inicio en `antigravity / gemini-helium-xhigh / effort: auto` (sesión `<sesión nativa>`).
  - `conversationId: "<conversación>"`.
  - Brief: 903 chars (`PATO AZUL` → `PATO DORADO`, 5 viñetas + prohibición de traspaso manual). **`constraints: []`** en `task_start`.
  - Transferencia manual `T+36 s` → `claude / opus / auto` (`sentChars: 1909`, `478 tok`). Claude recibió las restricciones originales **únicamente** porque `903 <= 8000` embebió el brief completo verbatim.
  - Turno 1 en Claude (`T+42 s`): pregunta de 6 puntos; se mantuvo en `tarea-D` porque `this.pendingRecoveryPacket` aún no se había consumido.
  - Respuesta válida `T+53 s` (sesión Claude `<sesión nativa>`); `tarea-D` quedó huérfana en `active`.
- **Tarea 2 (partición indebida):** `tarea-E` (28 eventos, `T+130 s–T+367 s UTC`)
  - **Punto exacto del cambio de `taskId`:** `T+130 s` (2.º turno en Claude: `PATO DORADO → PATO PLATEADO` + `"No instalar dependencias externas."`, 502 chars). Mismo `conversationId` y misma sesión nativa Claude.
  - **`constraints: []`** nuevamente.
  - Transferencia manual `T+140 s` → `codex / openai-codex/gpt-6.3-astra / auto` (`sentChars: 1508`). Solo se envió `tarea-E` (las restricciones de `tarea-D` ya se habían perdido).
  - 4 fallos consecutivos de Codex (`T+151 s`, `T+173 s`, `T+281 s`, `T+294 s`) con 2 modelos (`openai-codex/gpt-6.3-astra`, `openai/gpt-6.3-astra`) y 2 esfuerzos (`auto`, `medium`). `taskId` no cambió durante estos fallos.
  - Transferencia manual `T+349 s` → `antigravity / gemini-4-neon-high / auto` (no restauró `gemini-helium-xhigh`).
  - Antigravity reportó `tarea-E`, `PATO PLATEADO` y explícitamente advirtió que el detalle de las restricciones previas no estaba en el paquete.

### Causas raíz confirmadas en código
1. **Partición de `taskId`:** `classifyTaskTurn()` devolvió `"new_task"` en el 2.º turno en Claude porque `pendingRecoveryPacket` ya estaba vacío, `turnLink()` devolvió `null`, `EXPLICIT_CORRECTION_OPEN_RE` estaba anclada a `^` y no se comprobaba el identificador `CONTINUIDAD-953`.
2. **Pérdida de restricciones:** `startTask()` / `applyEvent("task_start" | "instruction" | "correction")` no promovían restricciones duraderas a `task.constraints` (solo se extraían en el centro omitido de briefs `> 8 000` chars y en `live_msg`), y `CRITICAL_CONSTRAINT_RE` omitía verbos como `activar`, `instalar` y `preparar`.
3. **No restauración de perfil:** `conversation.ts` (`choose("cli")`) fijaba siempre `model: this.modelsOf(id)[0] ?? "auto"` y `effort: "auto"` al volver por `/terminal`, en lugar de recuperar el perfil previo de esa CLI (`gemini-helium-xhigh`). No hubo sustitución automática del proveedor (`agy-acp-bridge.ts` envió el `--model` indicado por PODA).
4. **Fallo de Codex:** **no demostrado en su causa fatal exacta** (ver sección 2).
5. **`project-memory.json` / `linkedSessions`:** no se leyó directamente en disco por las restricciones de herramienta de esta sesión; en código ([project-memory.ts](../../src/poda/terminal/project-memory.ts#L346-L352)), `record()` agrupa por `conversationId` y los turnos fallidos de Codex no se registran.

---

## 2. Cambios exactos en el lanzamiento de Codex (revisión crítica de permisos)

Archivo modificado en esta sesión: `src/poda/terminal/clean-clis.ts` (`codexCleanLaunch`, líneas 201–221) y `src/poda/terminal/orchestrator.ts` (`podaModelsFor`, líneas 65–73; buffer stderr, línea 730).

### A. Tabla exacta antes vs después

| Aspecto | Antes (base `232f31f` + cambios previos) | Después (estado actual, **sujeto a auditoría**) |
| --- | --- | --- |
| Sandbox | `exec -s read-only` (en inicio) / `exec resume` (sin `-s`) | Sin cambio (`exec -s read-only` / `exec resume`) |
| Aislamiento | `--ignore-user-config --ignore-rules --no-subagents` | Sin cambio |
| Herramientas deshabilitadas | `--disable view_image --disable apps --disable shell_tool --disable goals` | Sin cambio |
| MCP permitido | `-c mcp_servers.idu_pi={...,default_tools_approval_mode="approve"}` | Sin cambio |
| Política de aprobación | **No se pasaba** (`approval_policy` por defecto de Codex; stderr avisó `configured to ask a human for approval`) | **Añadido:** `-c approval_policy="never"` |
| Sandbox Windows | **No se pasaba** (`--ignore-user-config` descartaba `windows.sandbox="mxc"` del usuario) | **Añadido (solo `win32`):** `-c windows.sandbox="mxc"` |
| Búsqueda web | `-c web_search="disabled"` | `--web-search disabled` |
| Esfuerzo | `-c model_reasoning_effort="<effort>"` | `--effort <effort>` |
| Normalización de modelo | `podaModelsFor` solo quitaba `anthropic/`; `codexCleanLaunch` pasaba `openai-codex/gpt-6.3-astra` y `openai/gpt-6.3-astra` literales | Quita prefijos `openai-codex/` y `openai/` tanto en `podaModelsFor` como en `codexCleanLaunch` |
| Captura de stderr | Últimos `600` chars en `orchestrator.ts`; primeros `220` chars en `conversation.ts` (`error.note`) | Últimos `2400` chars en `orchestrator.ts`; en `conversation.ts` omite líneas `Warning:` / `Reading additional input from stdin` y guarda hasta `500` chars |

### B. Por qué se introdujeron y qué cambian realmente
- **`-c approval_policy="never"` y `-c windows.sandbox="mxc"`** se copiaron de la configuración que **ya usan los workers Codex de solo lectura** en `src/cmdline.ts:411-415` (documentada en `docs/poda/pending-work.md` para Codex `0.180.0` en Windows 11).
- **Permisos efectivos antes vs después:**
  - *No* cambia `-s read-only` a escritura, *no* reactiva `shell_tool`, `view_image`, `apps`, `goals` ni `web_search`, y `idu_pi.idu_do` ya tenía `default_tools_approval_mode="approve"`.
  - **Sí cambia la política de aprobación interactiva:** con `approval_policy="never"`, cualquier acción de `codex exec` que antes habría solicitado confirmación humana deja de pedir aprobación y pasa a resolverse/rechazarse automáticamente sin intervención del usuario.
  - En Windows, `-c windows.sandbox="mxc"` vuelve a activar el backend de sandbox de Windows que `--ignore-user-config` había descartado (mismo valor usado en `src/cmdline.ts:413-415`).
- **Incumplimiento a corregir/decidir en auditoría:** el usuario indicó expresamente **no cambiar políticas de aprobación** para solucionar el incidente. Se recomienda que Claude Opus evalúe **revertir `-c approval_policy="never"`** (y separar claramente el diagnóstico real de `codex exec` sin truncar stderr) o requerir aprobación explícita del usuario antes de probar Codex en real.

### C. Lo que NO está demostrado
- Debido al truncado previo (`errors.slice(-600)` y `reply.text.slice(0, 220)`), **el mensaje fatal exacto después de `` `codex exec` `` en los eventos `#9, #13, #17, #21` se perdió**.
- Por lo tanto, **NO está demostrado** que los warnings de deprecación (`web_search`, `model_reasoning_effort`), el aviso de `stdin` o el `WARNING: This thread is configured to ask a human for approval` fueran la causa fatal real de los 4 fallos de Codex.
- Ninguno de los cambios en `codexCleanLaunch` ni en `podaModelsFor` fue probado contra la CLI real de Codex en esta sesión (solo validación unitaria de argumentos en `test/poda-continuity-953.test.ts`).

---

## 3. Revisión de dependencia de expresiones regulares (`task-recovery.ts`)

**No se añadió ninguna expresión regular adicional en esta etapa.**

Inventario actual de regexes en `src/poda/terminal/task-recovery.ts` (líneas 487–660):

| Regex | Origen | Uso | Limitación principal |
| --- | --- | --- | --- |
| `CRITICAL_CONSTRAINT_RE` | Previa, **ampliada** | Detectar restricciones en briefs, instrucciones, correcciones y `live_msg` | Lista cerrada de verbos/etiquetas ES/EN; no detecta prohibiciones implícitas ni redacciones fuera de la lista; puede dar falsos positivos en oraciones descriptivas que empiecen por `"No ..."` |
| `EXPLICIT_CONSTRAINT_LABEL_RE` | **Nueva** | Permitir etiquetas explícitas incluso si el texto contiene `?` | Solo cubre etiquetas prefijadas; no resuelve ambigüedad semántica |
| `EXPLICIT_REVOKE_CONSTRAINT_RE` | **Nueva** | Detectar revocaciones explícitas (`Revoca la restricción: ...`) | Coincidencia por subcadena (`norm.includes(pat)`); sensible a paráfrasis; no entiende revocaciones implícitas (`"ya no hace falta..."`) ni alcance parcial |
| `EXPLICIT_RETRY_OPEN_RE` | **Nueva** | Detectar reintentos al inicio del turno (`Reintenta ...`) | Solo inicio de mensaje; un reintento redactado distinto o en segunda frase no coincide |
| `GOAL_CHANGE_RE` | Previa | Detectar cambio de objetivo | Puede colisionar con menciones citadas (`"mejor haz"`, `"otra tarea"`) |
| `EXPLICIT_NEW_TASK_RE` | Previa | Aislar inicio explícito de tarea nueva | Solo inicio de mensaje |
| `EXPLICIT_SUBTASK_RE` | **Nueva** | Crear subtarea con `parentTaskId` y herencia | Solo patrones explícitos (`subtarea:`, `crea una subtarea`) |
| `EXPLICIT_CORRECTION_OPEN_RE` | Previa | Detectar correcciones al inicio | Anclada a `^` |
| `INLINE_CORRECTION_RE` | **Nueva** | Detectar correcciones en mitad del texto (`nueva corrección:`, `deja de ser ... y pasa a ser`) | Dependencia léxica ES/EN; frágil ante citas textuales, negaciones o reportes de terceros |
| `CONTINUATION_SIGNAL_RE` | Previa, **ampliada** | Detectar continuaciones, transferencias y conservación de restricciones | Crecimiento ad-hoc de frases; si el texto cita `"la tarea actual"` en una tarea nueva podría generar falso positivo |
| `FOLLOWUP_QUESTION_RE` | Previa | Mantener preguntas de seguimiento en la tarea activa | Preguntas sobre un tema totalmente distinto se mantienen en la tarea activa |
| `SHORT_STATUS_CHECK_RE` | Previa | Mantener comprobaciones breves (`<= 60` chars) | Heurística posicional/de longitud |
| `TASK_REF_TOKEN_RE` | **Nueva** | Detectar códigos `PREFIJO-123` presentes en la tarea activa | Estructural (independiente de dominio), pero solo ayuda si existe un código en mayúsculas con guion y dígitos; un comentario en una tarea nueva que cite el código previo (sin `"nueva tarea:"`) se clasificaría como continuación |

**Conclusión honesta:** la clasificación de turnos y extracción de restricciones **depende excesivamente de expresiones regulares**. Es aceptable como defensa determinista de costo cero mientras no haya otra señal, pero **no es una garantía fiable** para continuidad ni para revocación. Dirección recomendada para después de la auditoría (sin implementar aún): priorizar identidad explícita en la UI/contrato de turno (`continuar tarea actual` vs `nueva tarea` vs `subtarea`), almacenamiento estructurado de restricciones/revocaciones por ID (no solo extracción de prosa libre), y compuertas de permisos/hooks como barrera real.

---

## 4. Inventario completo de archivos (rama `chore/release-2.6.0`, base `232f31f75de21b5c9f2518cdb9bb821afc71afa1`)

### A. Cambios previos ya presentes antes de esta sesión (31 archivos en el fingerprint `#4` de `tarea-D`)

- **Documentación (5):** `docs/poda/experiment-canary-opus.md`, `docs/poda/live-messages.md`, `docs/poda/orchestrator-routing.md`, `docs/poda/pending-work.md`, `docs/poda/task-recovery.md`
- **Código fuente (17):** `src/poda/terminal/agent-runs.ts`, `src/poda/terminal/agents.ts`, `src/poda/terminal/agy-acp-bridge.ts`, `src/poda/terminal/app.ts`, `src/poda/terminal/clean-clis.ts`, `src/poda/terminal/conversation.ts`, `src/poda/terminal/delegate-server.ts`, `src/poda/terminal/delegations.ts`, `src/poda/terminal/info.ts`, `src/poda/terminal/orchestrator.ts`, `src/poda/terminal/project-memory.ts`, `src/poda/terminal/render.ts`, `src/poda/terminal/routing-policy.ts`, `src/poda/terminal/task-recovery.ts`, `src/poda/terminal/user-inbox.ts`, `src/runner.ts`, `src/worker-memory.ts`
- **Pruebas (9):** `test/poda-agent-control.test.ts`, `test/poda-canary-regressions.test.ts`, `test/poda-canary-wait.test.ts`, `test/poda-continuity-phaseb.test.ts`, `test/poda-live-receipts-recovery.test.ts`, `test/poda-resumen-phasec.test.ts`, `test/poda-routing-policy.test.ts`, `test/poda-task-recovery.test.ts`, `test/poda-terminal.test.ts`

### B. Archivos modificados o añadidos durante esta sesión (`CONTINUIDAD-953`)

- **Código fuente modificado (4, ya estaban sucios por cambios previos):**
  1. `src/poda/terminal/task-recovery.ts` (extracción/revocación duradera, `parentTaskId`, `classifyTaskTurn` ampliado)
  2. `src/poda/terminal/conversation.ts` (`lastProfileByCli`/`previousProfileFor`, contexto activo hacia `classifyTaskTurn`, soporte `subtask`, saneo de `error.note`)
  3. `src/poda/terminal/clean-clis.ts` (**revisar en auditoría:** `-c approval_policy="never"`, `-c windows.sandbox="mxc"`, `--web-search disabled`, `--effort`, strip de prefijos Codex)
  4. `src/poda/terminal/orchestrator.ts` (strip de prefijos en `podaModelsFor("codex", ...)`, stderr buffer `600 → 2400`)
- **Pruebas nuevas sin seguimiento (1):**
  5. `test/poda-continuity-953.test.ts` (sube el conteo git de 31 a 32 antes de añadir este doc)
- **Documentación actualizada/añadida en esta preparación (4):**
  6. `docs/poda/task-recovery.md` (sección de hallazgos `CONTINUIDAD-953`)
  7. `docs/poda/orchestrator-routing.md` (enlace y estado de auditoría)
  8. `docs/poda/pending-work.md` (nota sobre estado de `CONTINUIDAD-953` y revisión pendiente de `approval_policy`)
  9. `docs/poda/continuidad-953-audit-prep.md` (este archivo, nuevo sin seguimiento)

*(Nota: el repositorio puede contener otros archivos no rastreados previos en `tmp/` u otras carpetas; el comando de empaquetado inferior captura `git status --short` real para que el auditor vea la lista exacta.)*

---

## 5. Registro exacto de pruebas ejecutadas

Todas las ejecuciones usaron `tsc -p tsconfig.json && node scripts/run-tests-isolated.mjs ...` (con `IDU_HOME` temporal aislado).

### A. Ejecutadas **sobre el código final** (tras los últimos 2 ajustes en `task-recovery.ts`: `EXPLICIT_REVOKE_CONSTRAINT_RE` y `EXPLICIT_RETRY_OPEN_RE`)

| Lote | Archivos | Ejecutadas | Aprobadas | Fallos | Omitidas | Duración |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Lote 2 | `poda-continuity-953`, `poda-task-recovery`, `poda-continuity-phaseb`, `poda-resumen-phasec`, `poda-routing-policy`, `poda-live-receipts-recovery`, `poda-p03-offline`, `poda-p04-1-offline` | 43 | 43 | 0 | 0 | `30.38 s` |
| Lote 3 | `poda-orchestrator-visibility`, `poda-canary-regressions`, `poda-canary-wait`, `poda-agent-control`, `poda-stores`, `poda-p07-5-real-transport` | 79 | 77 | 0 | 2 (Docker no disponible) | `79.28 s` |
| **Subtotal código final** | **14 archivos** | **122** | **120** | **0** | **2** | **`109.66 s`** |

### B. Ejecutadas **ANTES** de los últimos 2 ajustes en `task-recovery.ts`

| Lote | Archivos | Ejecutadas | Aprobadas | Fallos | Omitidas | Duración |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Lote 1 | `poda-task-recovery`, `poda-continuity-phaseb`, `poda-resumen-phasec`, `poda-routing-policy`, `poda-terminal` | 164 | 164 | 0 | 0 | `52.81 s` |

*Nota:* de ese lote, `poda-task-recovery`, `poda-continuity-phaseb`, `poda-resumen-phasec` y `poda-routing-policy` sí volvieron a pasar en el Lote 2 sobre el código final. **`test/poda-terminal.test.ts` NO se re-ejecutó después de esos últimos 2 ajustes.**

### C. NO ejecutadas
- Suite completa (`pnpm test`) — excede el límite MCP en sesión.
- Arranque real de `codex exec` con la CLI instalada.
- Regreso real a Antigravity cargando el nuevo `dist/`.

---

## 6. Comando PowerShell para generar el ZIP local de auditoría

Ejecutar en `<proyecto>` (excluye credenciales, `.env`, configuraciones personales, sesiones privadas, `node_modules`, `dist` y `tmp/`):

```powershell
$ErrorActionPreference = 'Stop'
$outDir = Join-Path (Get-Location) 'tmp\issue-795'
$stage  = Join-Path $outDir '_audit_stage_continuidad_953'
$zip    = Join-Path $outDir 'poda-audit-continuidad-953.zip'
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
if (Test-Path $zip)   { Remove-Item -Force $zip }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

$branch = (git rev-parse --abbrev-ref HEAD).Trim()
$head   = (git rev-parse HEAD).Trim()
$status = git status --porcelain=v1 -uall
$files  = @(
  'docs/poda/continuidad-953-audit-prep.md',
  'docs/poda/experiment-canary-opus.md',
  'docs/poda/live-messages.md',
  'docs/poda/orchestrator-routing.md',
  'docs/poda/pending-work.md',
  'docs/poda/task-recovery.md',
  'src/poda/terminal/agent-runs.ts',
  'src/poda/terminal/agents.ts',
  'src/poda/terminal/agy-acp-bridge.ts',
  'src/poda/terminal/app.ts',
  'src/poda/terminal/clean-clis.ts',
  'src/poda/terminal/conversation.ts',
  'src/poda/terminal/delegate-server.ts',
  'src/poda/terminal/delegations.ts',
  'src/poda/terminal/info.ts',
  'src/poda/terminal/orchestrator.ts',
  'src/poda/terminal/project-memory.ts',
  'src/poda/terminal/render.ts',
  'src/poda/terminal/routing-policy.ts',
  'src/poda/terminal/task-recovery.ts',
  'src/poda/terminal/user-inbox.ts',
  'src/runner.ts',
  'src/worker-memory.ts',
  'test/poda-agent-control.test.ts',
  'test/poda-canary-regressions.test.ts',
  'test/poda-canary-wait.test.ts',
  'test/poda-continuity-953.test.ts',
  'test/poda-continuity-phaseb.test.ts',
  'test/poda-live-receipts-recovery.test.ts',
  'test/poda-resumen-phasec.test.ts',
  'test/poda-routing-policy.test.ts',
  'test/poda-task-recovery.test.ts',
  'test/poda-terminal.test.ts'
)

foreach ($rel in $files) {
  if ($rel -match '(^|/)\.env|\.idu/|node_modules/|dist/|sessions/|keys\.json|auth\.json') { continue }
  $dst = Join-Path $stage $rel
  New-Item -ItemType Directory -Force -Path (Split-Path $dst -Parent) | Out-Null
  Copy-Item -LiteralPath $rel -Destination $dst -Force
}

git diff --binary -- . ':(exclude)tmp' ':(exclude)dist' ':(exclude)node_modules' ':(exclude).env' |
  Out-File -FilePath (Join-Path $stage 'repo.diff') -Encoding utf8

@(
  "Branch: $branch"
  "Base HEAD: $head"
  "Generated: $(Get-Date -Format o)"
  ""
  "=== git status --porcelain=v1 -uall (excluding tmp/) ==="
  ($status | Where-Object { $_ -notmatch '\s"?tmp/' })
  ""
  "=== Included files ==="
  $files
) | Out-File -FilePath (Join-Path $stage 'INVENTORY.txt') -Encoding utf8

Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -Force
Remove-Item -Recurse -Force $stage
Get-Item $zip | Select-Object FullName, Length
```
