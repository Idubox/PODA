# Observación de archivos por contenido (#872)

PODA comprueba qué cambió en el proyecto mediante su propio inventario asíncrono (`src/poda/terminal/file-evidence.ts`), sin depender de `git status` ni interpretar órdenes de consola. Se toma una foto completa «antes» justo antes de enviar el encargo (tras esperar cuota y revalidar cancelación, permisos y perfil) y otra foto completa «después» al terminar (tras las esperas auxiliares de cuota/gasto), tanto para agentes que escriben como para los de solo lectura y las pruebas directas.

## Qué se mira y qué no

| Clase | Alcance | Qué se comprueba | Efecto al cambiar |
| --- | --- | --- | --- |
| **(a) Código y resto** | Versionados, sin seguimiento e ignorados por Git (incluido `tmp/`). | SHA-256 completo por trozos (sin recorte a 1 MB ni a 64 MB) mediante el lector seguro único (`src/poda/terminal/safe-read.ts`: contención en el proyecto, `lstat` antes de abrir con `O_NOFOLLOW`, `fstat` antes y después verificando tipo regular e identidad `dev+ino`, 1 reintento si cambia al leer). Enlaces y *junctions*: nunca se siguen; se guarda el hash del destino (`readlink`). | Debe quedar cubierto por auditoría limpia vigente (o prueba válida con dos fotos completas) con la misma huella y el mismo `treeDigest` actual en disco. |
| **(b) Generado y dependencias** | `node_modules`, `dist`, `build`, `out`, `coverage`, `target`, `.next`, `.turbo`, `.cache`, `__pycache__`, `.pytest_cache`, `.venv`, `*.tsbuildinfo`… **solo si Git los ignora con las reglas de antes Y las de después** y no contienen archivos versionados. | Comprobación barata y acotada por metadatos (`lstat`), sin abrir los archivos. Si cambia `.gitignore`, `.git/info/exclude` o `core.excludesFile` habiendo excluidos (o solapando con código), el resultado es `sin evidencia`. | No bloquea verificar el código, pero se declara el alcance: `verificado el código; fuera quedó dist/ (cambió)`. |
| **(c) `.git`, `.idu` protegido y repos anidados** | `HEAD`, ramas (`refs/heads/*`), archivos protegidos de `.git` (`.git/config`, `.git/config.worktree`, `.git/hooks/**`, `.git/info/attributes`, `.git/info/exclude`, `core.excludesFile`, también en *worktrees*) y configuración protegida de `.idu` (`.idu/profiles`, `.idu/config`, `.idu/fleets`, `.idu/hooks`, `.idu/skills`, también fuera de repos Git). Repos `.git` anidados y submódulos se declaran fuera de alcance. | SHA-256 completo de los archivos protegidos (sin guardar nunca el contenido de `.git/config`, ni abrir ni nombrar sensibles dentro de `.git/hooks`). Los repositorios anidados/submódulos se resumen por metadatos + gitlink SHA; si un submódulo se trunca (`submodule_incomplete`), la foto queda incompleta (`complete: false`). | Un cambio en `.git` protegido, en configuración `.idu` o en un repositorio anidado/submódulo impide verificar (`git_protected_changed` / `nested_repo_changed`). Un submódulo truncado llega a la decisión como «no se pudo comprobar», nunca como caducado ni sin cambios. Un commit normal en la rama actual es una anotación (`HEAD-antes..HEAD-después`); lo que cambió sale del inventario. |
| **(d) Sensibles** | `.env*`, `KEY_FILE` / `KEY_FILE_RE` (`src/lab-project.ts`), `PRIVATE_FILE` (`src/poda/terminal/task-sources.ts`), `settings.local*`, `.yarnrc.yml`, `*.p8`, `*.tfvars`, volcados SQL, `.ssh`, `.gnupg`, `.aws`, `.kube` y cualquier enlace duro que comparta `(dev, ino)` con un sensible (comprobación obligatoria en `safe-read` cuando `nlink > 1`). Las carpetas con nombre sensible pero versionadas en Git (p. ej. `src/api-keys/`) sí se recorren; un archivo versionado cuyo nombre sea sensible se huella de forma opaca sin exponer ruta ni contenido. | Los sensibles no versionados nunca se abren ni se guarda su nombre: token opaco `HMAC-SHA256` con sal local de la instalación + metadatos (`dev`, `ino`, `size`, `mtimeNs`, `ctimeNs`). Los `(dev, ino)` sensibles se recogen antes de abrir ningún archivo de código. | Si siguen iguales: no bloquean y el registro indica «comprobado solo por metadatos». Si cambian, aparecen o se borran: «cambió un archivo sensible (N)» e impide verificar. |
| **(h) Operativo declarado** | Lista fija PODA: `.codegraph/`, `.idu/runtime/` y `*.log`, **solo si Git los ignora**, no tienen archivos versionados dentro, no contienen enlaces, no tienen extensiones de código/ejecutables y (en `*.log`) su prefijo no incluye código ni *shebang*. La configuración `.idu` nunca entra aquí (se protege en clase c). | Huella acotada fuera de `treeDigest`, pero **siempre listada** en `FileSnapshot.operative`, `FileEvidenceDiff.operative`/`operativeChanged`, `VerificationVerdict.scope` (`operative`, `operativeChanged`, `note`) y visible en las seis vistas. | No altera `treeDigest` ni invalida «verificado» cuando cambia, pero se muestra explícitamente (`operativo fuera del código: …`). Cualquier abuso (código en `.codegraph/`, `.log` con código, enlace interno) lo saca de clase (h) y lo somete a clase (a). |

- **No se abren nunca:** enlaces simbólicos, *junctions*, FIFOs, *sockets*, dispositivos de bloque/carácter, archivos en la nube sin descargar (`cloud_dehydrated`, detalle explícito «no leído»), sensibles ni enlaces duros a sensibles. Si aparece un archivo especial, en la nube sin descargar, un submódulo truncado (`submodule_incomplete`) o un recorrido queda a medias (incluidos errores de hooks o `git rev-parse`), queda `sin evidencia` y llega a la decisión como «no se pudo comprobar», nunca como «caducado» ni «sin cambios».
- **Lector seguro único sin exenciones generales:** toda lectura de archivos del proyecto en evidencia, auditoría, manos, vistas y `lab-project` pasa por `src/poda/terminal/safe-read.ts` (validación por carpeta antes/después + identidad `lstat`/`fstat` + búferes de 64 KB reutilizables + comprobación de inodos sensibles obligatoria cuando `nlink > 1`). Las únicas lecturas directas permitidas son 4 sitios concretos y auditados por prueba fuera del proyecto (`IDU_HOME` para sal, estado `/manos`, cola de log y archivo externo autorizado por el usuario con `fstat` + marca).
- **Sin caché de huellas en memoria:** tanto la foto «antes» como la foto «después» releen siempre los archivos desde disco (más simple y sin dudas sobre ventanas *racy*). En Windows `evidence-now.ts` consulta las huellas mediante `fileKey` para evitar falsos «falta» por diferencias de mayúsculas.

## Cuatro estados

Cada archivo cambiado y cada ejecución se clasifican en uno de estos cuatro estados:

1. **`changed_attributed` — cambió y consta que fue el agente:** solo cuando el registro estructurado de la CLI del agente contiene una herramienta de edición/escritura/parche con esa ruta exacta **y confirmación de cierre sin error** (nunca comandos de consola ni llamadas fallidas o sin resultado).
2. **`changed_observed` — cambió (observado):** el inventario detectó el cambio, pero no hay edición estructurada confirmada de la CLI para esa ruta. Si no hubo otro escritor conocido en todo el proyecto se muestra «sin otro escritor conocido» (nunca «consta»).
3. **`unchanged` — no cambió:** ambas fotos están completas y son idénticas en todo el alcance (a), (c) protegido/anidado y (d).
4. **`no_evidence` — sin evidencia:** faltó una foto, se agotó un presupuesto (tiempo, bytes, entradas), falló un permiso, un archivo cambió mientras se leía tras reintento, falló o agotó tiempo Git, cambiaron las reglas de exclusión con excluidos activos, hay un archivo especial/en la nube o la parada quedó sin confirmar. **Agotar cualquier presupuesto o dejar un recorrido a medias es siempre `sin evidencia`, nunca `no cambió`.**

## Qué exige «verificado» ahora y duda antigua

- **Una sola decisión autoritativa (`src/poda/terminal/verification-decision.ts`):** `decideVerification(input)` es un módulo puro sin E/S que devuelve un veredicto opaco (marcado con un `unique symbol` no enumerable y registrado en un `WeakSet`, verificable con `isVerificationVerdict()`). Todas las vistas (`/resultados`, `/aprendizaje`, `task-view`, el paquete de recuperación, `reconcileTaskEvidence` e `idu_do list`/`check`) consumen este veredicto sin recalcular reglas ni comparar digests por su cuenta.
- **En disco solo hechos (B5, B7):** PODA dejó de persistir `"verified"` como estado del checkpoint o como evento nuevo; los registros antiguos con `"verified"` se leen únicamente como hechos históricos y el estado vigente se recalcula siempre en vivo mediante `decideVerification`.
- **Guardia automática en `verify`:** `scripts/check-verification-single-decision.mjs` (`pnpm run test:verification-single-decision`) falla si cualquier otro archivo bajo `src/` compara `treeDigest`/`pathsDigest`, redeclara un decisor retirado, persiste `"verified"` en disco o construye etiquetas de veredicto por fuera de `verification-decision.ts`.

### Precedencia estricta de `decideVerification`

| Orden | Nivel | Qué decide |
| ---: | --- | --- |
| 1 | **Fallido** (`failed`) | Ejecución no iniciada/incompleta/fallida/detenida/desconocida, fallos activos de pruebas, defectos de auditoría sin corrección posterior demostrada o corrección del usuario. |
| 2 | **Bloqueado** (`blocked`) | Inventario incompleto, sensibles cambiados, `.git` protegido cambiado, repos anidados cambiados, reglas de exclusión modificadas, parada sin confirmar, archivos inciertos, base inicial faltante o posterior a la primera escritura (incluyendo `/manos`, B2), escritores abiertos antes/durante/después de la foto o no legibles (B8/B9), o historial incompleto. |
| 3 | **Sin cambios** (`unchanged`) | No hubo archivos cambiados dentro del alcance observado. |
| 4 | **Insuficiente** (`insufficient`) | No hay evidencia completa propia que cubra los cambios (o fue rechazada por B6: faltó foto completa/`treeDigest`, cambió el árbol durante la comprobación o hubo escritores activos durante ella). |
| 5 | **Regla anterior** (`legacy`) | Registros antiguos sin `fileEvidence` que cumplían la regla anterior: conservan `(regla anterior)` en todas las vistas (B19), no ganan nada y nunca cuentan como verificados con la regla nueva. |
| 6 | **Cobertura** (`stale` / `insufficient`) | Unión de auditorías **únicamente sobre el mismo `treeDigest`** (B1; si se mezclan árboles distintos, caducado con `audit_tree_digest_mismatch`) o pruebas válidas que cubran todos los cambios. |
| 7 | **Vigencia** (`verified` / `stale` / `unverified_now`) | Foto completa actual con el mismo `treeDigest` → `verified`; deriva de árbol, rutas, huella o cambio posterior → `stale` nombrando exactamente qué archivo caducó; foto pendiente, de otro proyecto o no legible → `unverified_now` (B15: no legible nunca es caducado ni verificado). |

### Estados cerrados (`VerificationState`)

| Estado | Significado |
| --- | --- |
| `failed` | Falló la ejecución, una prueba o una auditoría (o hubo corrección del usuario). |
| `blocked` | Existe un bloqueo de inventario, base, historial o escritor abierto/no legible; nunca se verifica. |
| `unchanged` | No se detectaron cambios en el alcance. |
| `insufficient` | Evidencia ausente, parcial o rechazada por falta de foto completa/exclusividad (B6). |
| `legacy` | Registro previo sin `fileEvidence`; siempre etiquetado con `(regla anterior)` (B19). |
| `stale` | Hubo cobertura pero caducó por deriva posterior, mezcla de `treeDigest` distintos (B1) o cambio registrado después; informa `staleFiles[]`. |
| `unverified_now` | Verificado al terminar, pero sin comprobar ahora (foto pendiente, otro proyecto o lectura fallida — B15). |
| `verified` | Verificado ahora por auditoría limpia (`provedBy: "audit"`) o prueba válida (`provedBy: "tests"`) sobre el mismo `treeDigest` completo actual en disco. |

### Motivos cerrados (`VerificationReasonCode`)

- **Fallido:** `run_not_started`, `run_incomplete`, `run_failed`, `run_stopped`, `run_unknown_outcome`, `audit_defects`, `user_corrected`, `test_failed`.
- **Bloqueado:** `inventory_incomplete`, `cloud_dehydrated`, `submodule_incomplete`, `sensitive_changed`, `git_protected_changed`, `nested_repo_changed`, `ignore_rules_changed`, `unconfirmed_stop`, `files_uncertain`, `missing_baseline`, `baseline_after_first_write`, `open_writers`, `open_writers_during_snapshot`, `open_writers_unreadable`, `history_incomplete`.
- **Sin cambios:** `no_changes` (nunca se devuelve cuando la observación actual es `unreadable`, como `cloud_dehydrated` o `submodule_incomplete`: en ese caso devuelve `unverified_now`).
- **Insuficiente:** `no_evidence`, `partial_coverage`, `audit_incomplete_evidence`, `audit_unproved_hash`, `audit_tree_changed_during`, `audit_writers_during`, `test_incomplete_evidence`, `test_unproved_hash`, `test_tree_changed_during`, `test_writers_during`.
- **Regla anterior:** `legacy_rule`.
- **Caducado:** `audit_tree_digest_mismatch`, `tree_drifted`, `paths_drifted`, `file_hash_drifted`, `later_change_recorded`.
- **Sin comprobar ahora:** `current_snapshot_pending`, `current_snapshot_unreadable`, `other_project_not_observed`.
- **Verificado:** `verified_by_audit`, `verified_by_tests`.

### Reglas operativas adicionales

- **Escritores abiertos y abandonados (B8, B9):** se miden escritores abiertos **antes** y **después** de cada foto, más los que abrieron y cerraron **durante** su intervalo (`writersOpenedInWindow`). Un escritor abandonado de otra tarea se libera solo con muerte comprobada por PID y hora de arranque (`writerClosure`); mientras siga vivo o no sea verificable, bloquea indicando exactamente quién bloquea (`tarea:slot (runId)`). Si no se puede leer el estado del proyecto, queda bloqueado (`open_writers_unreadable`).
- **Escritores simultáneos:** cuando hay escritores concurrentes (`exclusive === false`), ningún cambio se atribuye a un agente ni afecta a su reputación; la tarea sí puede verificarse cuando todos cierran y se audita o prueba el árbol completo resultante.
- **Atribución y citas exactas (B16):** `activity.ts` rechaza rutas glob y ediciones sin ID ambiguas; `learning.ts` (`changesCited`) exige coincidencia exacta de ruta normalizada, nunca por sufijo.
- **Revalidación previa al envío (B17):** en `delegate-server.ts`, toda preparación asíncrona concluye antes de la revalidación síncrona final previa a `port.send`, sin esperas intermedias.
- **Consulta consolidada (`idu_do list` y `check`):** muestra el veredicto de `decideVerification`, comprueba pertenencia por proyecto y tarea aunque coincida `parent`, informa explícitamente si el registro no llegó a disco, lista las acabadas del turno incluso con ejecuciones pendientes, nunca anuncia como «terminado» una ejecución con error y conserva la reserva de entrega en `check`. `idu_do({})` (`statusOf`) no lanza foto completa en disco.
- **Duda antigua (`reconcileTaskEvidence`):** sin reescribir el historial, se conecta al cierre de una auditoría limpia cuando hay dudas previas. Evalúa también cambios de reglas de exclusión y repos anidados (B10), ancla en la última base de verdad o la base inicial anterior a la primera escritura (incluyendo `/manos`, B2), consulta `decideVerification` y solo declara éxito tras confirmar que `appendEvent` persistió `evidence_reconciled`.
- **Auditoría (`audit-evidence.ts`):** usa `git ls-files --cached -z` y `git check-ignore --stdin -z` para distinguir versionados reales de ignorados antes de abrir, con lista de PERMITIDOS para ignorados (incluidos `.sh`, `.ps1`, `.bash`, `.zsh`, `.psm1`) y escaneo previo de secretos con `scanFileContent(relPath, utf8)` (la redacción es segunda barrera, no la primera). `auditContextFiles` filtra `contextFiles` antes de enviárselos a un auditor (nunca sensibles, enlaces externos, ignorados no permitidos ni ignorados >1 MB); un ignorado grande queda como `no cubierto: ignorado por Git, no se envía` y nunca vuelve por lectura completa ni por `contextFiles`. Los enlaces simbólicos externos se auditan por su destino como texto sin seguirlos, y las rutas largas (>500 caracteres) son auditables. El material de auditoría y las fotos `before`/`after` se validan para referirse al mismo contenido exacto.

## Presupuestos por defecto y coste medido

Medido en Windows (Node 26, `UV_THREADPOOL_SIZE` por defecto = 4, sin caché entre fotos) con `scripts/poda-bench/file-evidence-bench.mjs` tras unir captura y decisión:

### Coste por foto aislada y concurrencia (tiempo real de espera vs. rendimiento amortizado)

> **Corrección importante sobre concurrencia:** dividir el muro total de un lote concurrente entre el número de fotos (`muro / N`) mide el **rendimiento amortizado** del lote, **no** el tiempo real que espera cada agente. En concurrencia, **cada agente espera prácticamente el muro completo del lote** porque todas las capturas compiten por el mismo pool de E/S (`UV_THREADPOOL_SIZE = 4`) y el mismo disco.

| Conjunto (Windows) | 1 foto: espera real p50 / p95 | 4 a la vez: espera real por agente p50 / p95 (muro lote; `muro/4`) | 8 a la vez: espera real por agente p50 / p95 (muro lote; `muro/8`) |
| --- | ---: | ---: | ---: |
| Copia de este repo (+400 `dist/`, +2k `node_modules/`) | 667 / 769 ms | **1.432 / 1.500 ms** (lote 1.433 ms; amortizado 358 ms) | **2.668 / 2.772 ms** (lote 2.669 ms; amortizado 334 ms) |
| 20.000 archivos (+2k `dist/`) | 3.401 / 3.571 ms | **11.815 / 12.101 ms** (lote 11.815 ms; amortizado 2.954 ms) | **22.551 / 23.767 ms** (lote 22.552 ms; amortizado 2.819 ms) |

### Coste añadido al recorrido completo de una delegación (`idu_do`: foto antes + foto después + diff + registro)

| Conjunto (Windows) | 1 agente (p50 total / base / **añadido**) | 4 agentes a la vez (p50 muro / espera por agente / base / **añadido**) |
| --- | ---: | ---: |
| Copia de este repo (+400 `dist/`, +2k `node_modules/`) | 1.506 ms / 33 ms / **+1,47 s** | 3.262 ms muro · 3.181 ms por agente / 135 ms base / **+3,13 s muro (+3,05 s por agente)** |
| 20.000 archivos (+2k `dist/`) | 6.632 ms / 28 ms / **+6,60 s** | 23.991 ms muro · 23.974 ms por agente / 111 ms base / **+23,88 s muro (+23,86 s por agente)** |

- **Nota práctica sobre 20.000 archivos en paralelo:** con 1 agente una delegación completa añade ~6,6 s (dos fotos de ~3,4 s); con 4 agentes a la vez cada agente espera ~11,8 s por foto (~23,9 s en total para antes+después), y con 8 fotos simultáneas la espera real (~22,6 s) supera el tope por defecto `maxMs = 15_000 ms` si se disparan todas en el mismo instante.
- **Clasificación con Git sin segundo recorrido:** `git ls-files --stage -z` y `git for-each-ref` se lanzan en paralelo tras una única llamada `git config` que recoge filtros locales y `core.excludesFile` (sin caché entre fotos); solo los candidatos de clase (b)/(h) sin archivos versionados se consultan por lotes con `git check-ignore --stdin -z` (0 aperturas en `dist/` y `node_modules/`).
- **Presupuestos por defecto (`DEFAULT_EVIDENCE_LIMITS`):** `maxMs = 15_000 ms`, `maxEntries = 50_000`, `maxBytes = 256 MB`, `maxGeneratedEntries = 15_000`, `maxGeneratedMs = 1_500 ms`, `concurrency = 16`, `hashConcurrency = 8`, `gitTimeoutMs = 5_000 ms`.
- **Qué proyectos quedarían `sin evidencia`:** monorepos con más de 50.000 entradas en clase (a), repos con >256 MB en clase (a) (incluidos binarios pesados o dumps en `tmp/`), discos lentos o muchas capturas simultáneas que superen 15 s, o repositorios con Git roto/lento (>5 s), submódulos truncados, archivos sin permiso, especiales o en la nube sin descargar.

## Límites conocidos

- **Metadatos falsificables en archivos sensibles:** como los archivos sensibles (clase d) nunca se abren por seguridad, solo se comprueban por metadatos (`dev`, `ino`, `size`, `mtimeNs`, `ctimeNs`). PODA declara explícitamente «comprobado solo por metadatos».
- **Procesos que escriben después:** si un proceso externo modifica o crea archivos después de registrar o mostrar «verificado», PODA lo detectará en la siguiente foto completa (`treeDigest`), pero no mantiene un demonio vigilando el disco en tiempo real.
- **Archivos en la nube sin descargar:** en Windows la detección sin hidratar usa el atributo *Offline* solo dentro de raíces OneDrive conocidas; otros proveedores virtuales que no expongan ese atributo podrían comportarse distinto.
- **Proyectos que quedan «sin evidencia»:** repositorios cuya clase (a) supere los topes por defecto (`maxEntries`, `maxBytes` o `maxMs`), directorios con binarios masivos no ignorados en (a), repositorios con Git roto/lento o carpetas con archivos bloqueados sin permiso de lectura.
