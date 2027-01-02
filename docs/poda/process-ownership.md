# Propiedad de procesos en PODA e idu-pi

## El incidente

Un agente delegado ejecutó `taskkill //PID 49328 //T //F` sobre un `opencode.exe serve --service` compartido que existía desde 136 s antes de la delegación, suponiendo que «empezó a la hora de nuestra primera prueba y su padre probablemente murió». Mató 20 procesos. OpenCode 2.6.7 arranca ese servicio por sí mismo (motivo `version-mismatch`) y todas las ventanas de OpenCode del usuario lo comparten. Ningún código de limpieza de PODA participó.

## La regla

PODA y sus workers solo terminan procesos cuya propiedad está probada. Los servicios compartidos nunca se terminan, aunque desciendan de una corrida. Si no se pueden probar los descendientes, se termina solo la raíz probada y se informa `unconfirmed`.

## Cómo se prueba la propiedad

- Mientras Node tiene un `ChildProcess` que no terminó, su pid no puede reutilizarse: esa raíz está probada.
- En Windows, un solo comando PowerShell abre el proceso, compara su hora de inicio UTC en milisegundos (`SAME_START_MS = 2`) y lo termina mientras lo tiene abierto; después recorre descendientes desde `Win32_Process` hasta que no aparecen nuevos.
- Cada descendiente se compara por su **hora de creación completa** (ticks UTC de `Win32_Process`, tolerancia de 2 microsegundos). Un proceso es del árbol solo si su padre ya es del árbol y es más antiguo; un huérfano cuyo número de padre fue reutilizado nunca se sigue.
- **Primero se mira y se retiene, después se cierra.** El árbol se lista y se abre entero antes de terminar nada. Cuando un proceso de Node termina, Windows termina con él a sus hijos directos, y lo que ellos arrancaron quedaría colgando de un número que nadie vio. La primera versión cerraba antes la raíz y dejaba vivo ese nieto (Node → `cmd` → Node, como hace npm); lo descubrió la suite completa y tiene su prueba.
- Mientras un proceso está retenido su número no se reutiliza. Si un padre desapareció antes de poder retenerlo, lo que dice colgar de él no se toca y el resultado es `unconfirmed`.
- La raíz se termina primero. Si la lista de procesos no se puede leer, se termina solo la raíz y el resultado es `unconfirmed`; no hay respaldo con `taskkill /T`. Que después el hijo ya no exista no convierte ese resultado en confirmado.
- El reloj de Node puede ir unos milisegundos por detrás del que fecha los procesos: se toleran 50 ms al comprobar un hijo recién arrancado, y además tiene que ser hijo directo de PODA.
- Todos los cierres de PODA e idu-pi en Windows pasan por esta vía (`killChildTreeAsync` o `killRecordedProcess`): `runner.ts`, `compatibility.ts`, `cli-capabilities.ts`, `harness-ping.ts`, `real-executor.ts` y `ecosystem/reap.ts`. `process-utils.ts` ya no usa `/T`.

## Lo que nace mientras se para (2026-12-31)

`npm` arranca un `cmd`, y ese `cmd` arranca el programa. Si PODA cierra `npm` cuando el `cmd` acaba de nacer, Windows cierra también el `cmd` y el programa queda vivo, colgando de un número que nadie vio. Leer la lista de procesos tarda de una décima de segundo a varios segundos con la máquina llena, así que la ocasión no era rara: con 14 paradas a la vez quedaron vivos en 5 de 60 pruebas, y PODA decía que la parada estaba confirmada. Se vio al dar a la prueba un proceso que dura 120 s en vez de 10; antes terminaba solo y parecía parado.

- **Se mira dos veces.** Después de la lista completa se buscan por su número los que han nacido mientras se leía, que es un momento, y solo entonces se cierra.
- **Lo que nace mientras PODA mira y cierra no se da por parado.** Un proceso nacido entre la última mirada antes de cerrar y el último cierre, cuyo padre no está y nadie vio, puede ser del árbol o de otro programa. PODA no lo cierra, porque no puede probar que es suyo, y dice que la parada no está confirmada. Cuando termina ese proceso, y lo que él haya arrancado, la parada sí queda confirmada.
- **La salida que sigue abierta también cuenta.** Si todo lo que se vio de una prueba ha terminado y su salida sigue abierta, algo que ella arrancó la tiene. Nadie escribe hasta que se cierra. PODA ya no cierra esa salida por su lado: hacerlo borraba la única señal de que quedaba algo.
- **Una parada es una sola.** Si se cancela una prueba y además vence su plazo, no se lanzan dos paradas. Un fallo al dar la orden de cierre ya no se cuenta como que la prueba no arrancó.
- La orden de cierre tiene 30 s en lugar de 10, y deja de mirar a los 17,5. Con la máquina llena necesitaba más de 10, y si se agotaban ya no había forma de saber qué quedaba: 1 de cada 228 paradas dejaba el proyecto bloqueado hasta reiniciar. Ahora, si se agota el tiempo, dice qué vio.

## Servicios compartidos

Tabla única en `src/poda/terminal/process-kill.ts` (`SHARED_SERVICE_RULES`), probada contra la línea de comandos propia del proceso leída del sistema:

| Nombre | Línea de comandos |
| --- | --- |
| `opencode-service` | `opencode[.exe|.cmd|.bat] serve … --service` (o `node <script> opencode serve --service`) |

Ese proceso y todo lo que cuelga de él quedan fuera del árbol que se termina. Comprobación aislada con `opencode` 2.6.7 (HOME/XDG/temp propios, sin cuenta, proveedor falso local): `opencode run` sin `--standalone` arrancó un hijo privado `opencode.exe serve --stdio --port 0`, no `serve --service`; con `--standalone` tampoco usa el servicio compartido. El ajuste oficial `--standalone` evita el servicio de fondo y es seguro; PODA ya lo pasa en stock/solo lectura/sin escritura de Engram, pero no se ha activado aquí para la ruta de escritura con Engram escribible.

## Cierre tras la respuesta final de OpenCode

Tras el `step_finish stop` se esperan 20 s; tras `background_wait`, 10 min. Solo cuando vence ese tiempo se mira una vez a los descendientes vivos; las sondas no se repiten antes de 30 s (`OPENCODE_PROBE_MIN_INTERVAL_MS`).

| Estado observado | Decisión |
| --- | --- |
| Modelo terminado, sin descendientes `work` (o solo servidores MCP/LSP) | Terminado pero abierto: cerrar la raíz y su árbol probado |
| Un descendiente `work` vivo (herramienta trabajando) | No cerrar; volver a sondear como pronto a los 30 s |
| `background_wait` con un trabajo `work` vivo | Seguir esperando hasta el límite propio de la corrida, aunque haya silencio |
| Solo un servicio compartido (y lo suyo) | Dejarlo vivo; cerrar la raíz si no hay trabajo |
| La sonda no se pudo leer (`ok: false`) | No cerrar nada; reintentar a los 30 s |
| Llegan eventos nuevos durante la sonda, otro `step_start` o reintento | Abortar el cierre |
| La corrida se canceló o venció mientras tanto | Abortar el cierre |

No cuentan como trabajo la consola que Windows da a cada programa (`conhost.exe`) ni los lanzadores de `opencode run` que se arrancan unos a otros: son el propio agente. Sin esto, una corrida terminada no se cerraría nunca.

## Permisos de escritura de OpenCode

En trabajadores OpenCode de escritura, el capsule añade al final de `permissions` reglas V2 de `shell` que niegan comandos directos que cierran procesos por nombre o pid: `taskkill*`, `stop-process*`, `pkill*`, `killall*`, `tskill*`, `wmic*delete*`, `wmic*terminate*`. Solo miran el comienzo del comando, para no bloquear una búsqueda o un commit que mencione esas palabras. `kill <pid>` de la consola sigue permitido: es la forma normal de cerrar un proceso que el propio agente arrancó. No modifica las reglas del usuario (se conservan antes, y también el `permission` legado). Probado con OpenCode 2.6.7 contra un proveedor falso: su escáner negaba también `cmd /c`, `powershell -Command` y comandos compuestos. **Con 2.7.0 no fue así:** a un agente se le negó `taskkill` y la misma orden pasó con `powershell -Command "Stop-Process …"`. Por eso hay reglas propias para `powershell`, `pwsh`, `cmd` y `bash` con `taskkill` o `stop-process` dentro (#882). Bloquean también una búsqueda que se haga con esas palabras por esa vía. Un script propio sigue pudiendo terminar hijos. El mensaje de la versión instalada es genérico (`Permission denied: shell`), sin motivo personalizado.

## Aviso al orquestador

Al terminar una corrida, PODA lee su registro y avisa de las órdenes de cierre. Separa tres cosas, porque el registro prueba la orden y no su efecto:

| Qué consta | Aviso |
| --- | --- |
| Dio la orden sobre un proceso que no consta que arrancara | «ordenó cerrar procesos que no consta que arrancara». No dice de quién eran: no se sabe |
| Su CLI rechazó la orden | «quiso cerrar procesos…, y su CLI lo impidió» |
| Se le impidió y lo ordenó de otra forma, también con un proceso suyo | «su CLI le impidió cerrar un proceso suyo y lo ordenó de otra forma» |

Vale como prueba de que un proceso es suyo lo que imprimió una herramienta (un trabajo de consola o un «started/iniciado» con ese pid) y el pid que OpenCode da en sus propios campos cuando pasa una orden a segundo plano. No vale lo que diga el modelo ni que una orden imprima ese mismo texto.

**Una alerta falsa (30-12, #882).** PODA avisó de que un agente había cerrado dos procesos ajenos. Eran suyos: dos órdenes lentas que OpenCode pasó a segundo plano, con su pid en el registro. PODA no leía ese dato. Las carpetas que borró también las había creado él. Sí era real otra cosa: le habían negado `taskkill` y lo consiguió por PowerShell. No bloquea nada ni usa ningún modelo. Sobre 268 registros reales avisa en 8, entre ellos el del incidente. Código: `src/poda/terminal/kill-warning.ts`.

## Lo que queda débil

- En POSIX el cierre usa el grupo de procesos (`SIGKILL` a `-pid`), sin comparar nacimiento por descendiente. El proceso principal sí se compara, también en el cierre forzado que llega segundos después de pedirle que termine (#882): si su número es ya de otro, o no se puede leer de quién es, no se envía nada. Quedan dos huecos, los dos muy improbables. En macOS la hora solo tiene segundos: dos procesos con el mismo número nacidos en el mismo segundo no se distinguen. Y si en esos segundos el grupo entero termina, su número pasa a otro grupo y el primero de ese otro también termina, se alcanzaría a lo que quede de él.
- El aviso no entiende todas las formas de escribir una orden: por ejemplo, `Stop-Process -Id @(1; 2)` o un número guardado en una variable.
- `struck` cuenta como parada alcanzada. Si después ya no existe ninguno de los procesos que constan en el registro, la ejecución figura como parada aunque no se haya podido comprobar todo su árbol. Lo que quede suelto no se busca.
- El aviso acepta como prueba lo que imprime una herramienta («started … 4242»). Un programa podría imprimir el número de otro proceso y evitar el aviso. Es un aviso, no una barrera: no decide ningún cierre.
- La carpeta de cápsulas no se limpia si ella o `runtime` son un enlace: no se puede saber que lo de dentro sea de PODA.
- Entre la última mirada y el cierre pasa un instante. Un nieto que nazca justo entonces, bajo un padre que Windows termina a la vez, puede quedar vivo. Ya no se da por parado: ver «Lo que nace mientras se para».
- Si la raíz termina sola justo antes de cerrarla, se da por cerrada. Lo que hubiera dejado separado no se busca: ya nadie puede probar que es suyo.
- Si la orden de cierre se queda sin tiempo después de mirar, entrega lo que vio y PODA termina la comprobación más tarde. Si no llegó a mirar ni una vez, porque la lista de procesos no se pudo leer o Windows tardó más de 30 s, y la raíz termina, no queda nada con lo que comprobarlo: la parada sigue sin confirmar, y nadie escribe en el proyecto, hasta reiniciar PODA. Es a propósito: soltarlo por tiempo sería decir que está parado sin saberlo.
- Un proceso ajeno que nace mientras se para, y cuyo padre termina enseguida, se toma por dudoso y bloquea la escritura mientras viva. Se probó a contar también los que nacían durante toda la primera lectura de la lista: con 24 pruebas a la vez las dudas pasaron de 1 a 3 de 228 paradas y una de ellas hizo fallar la suite completa. Lo que se ganaba eran procesos que se separan solos, que tampoco se buscan si nacieron antes de la parada, así que se volvió al rato corto.
- Un servidor del armario al que se le cierra la entrada puede terminar antes de que PODA mire qué cuelga de él. Es el mismo límite de la raíz que termina sola.
- Un servicio compartido que no se lanzó separado muere con quien lo lanzó, también cuando este termina con normalidad.
- Un proceso separado (`detached`) cuyo padre intermedio ya murió antes de la sonda no es alcanzable por la cadena de padres; `IDU_RUN_ID` no se usa aquí (solo `leftover-servers.ts` para LSP).
- El rastreador de fin de OpenCode se desactiva si el log trae una línea JSON rota; entonces no hay cierre anticipado y manda el timeout de la corrida.
- Las reglas de shell de OpenCode no son una frontera de seguridad: un script lanzado por el worker puede cerrar procesos, y el mensaje de denegación no explica el motivo.
- La sonda de descendientes lanza PowerShell; añade su latencia al cierre (no se integra Job Object).

## Prototipo de Job Object (Windows)

En `tmp/stage5/job/` quedó un ayudante PowerShell + `Add-Type` sin dependencias (`job-helper.ps1`) y un medidor (`run-proto.mjs`), sin integrar: añadía ~1,2-1,3 s de arranque, y asignar después de `spawn` no garantizaba asignar antes de que el hijo creara nietos.

### Evaluación #882: `tools/poda-job` + `src/poda/terminal/job-group.ts`

Prototipo medido y probado, **sin conectar a ningún lanzamiento real de PODA**: nada cambia por defecto y no se habilitan escritores fuera del aislamiento.

- **Alcance declarado (P9):** **solo para ejecuciones no interactivas** (`CREATE_NO_WINDOW`, `stdin`/`stdout`/`stderr` por tuberías, `stdin` se cierra tras entregar `input`, sin consola ni TTY ni preguntas interactivas).
- **Ayudante Go mínimo (`tools/poda-job/main_windows.go`):** solo `golang.org/x/sys`, sin AppContainer, sin permisos extra, sin concesiones de carpetas. Crea un Job Object con `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` y **sin** `BREAKAWAY_OK` ni `SILENT_BREAKAWAY_OK`; exige identidad verificada del padre (`--parent-pid` + `--parent-created-ticks`) y falla cerrado si el padre ya murió o su PID fue reutilizado (P6); rechaza explícitamente scripts `.cmd` y `.bat` tanto en la orden original como tras `exec.LookPath` con motivo claro (P8); crea el archivo de informe solo en una ruta **absoluta, nueva y exclusiva** (`O_CREATE|O_EXCL`) marcada con `runId` y nunca ignora errores de escritura (P4); expone un named pipe de control con `FILE_FLAG_FIRST_PIPE_INSTANCE`, **DACL restringida al SID del usuario actual** (`D:P(A;;GA;;;<SID>)`) y verificación `GetNamedPipeClientProcessId` + ticks de creación del cliente contra el padre esperado, completando la conexión autenticada **antes** de reanudar la raíz (P3); sincroniza un estado de cierre irreversible (`lifecycleMu` + `closing`) con `CreateProcess` y `ResumeThread` (P2); y en un segundo `close()` vuelve a comprobar/devuelve el estado real sin fabricar `confirmed: true` (P7).
- **Interfaz TypeScript (`src/poda/terminal/job-group.ts`):** `startPodaJob` / `runInPodaJob` (`PodaJobRun`, `PodaJobReport`, `PodaJobList`, `PodaJobStatus`). Devuelve `stdoutBuffer` y `stderrBuffer` (`Buffer` crudo) además de `stdout`/`stderr` en texto (P10). No lee `PODA_JOB_HELPER` del entorno: solo acepta una opción explícita `helperPath` para pruebas (P5). Comprueba que el `runId` del informe coincida con la corrida y expone cualquier fallo en `reportError` (P4). El informe incluye `leftOverProcesses` con `(pid, createdMs, createdTicks)` capturados del propio Job antes de terminarlo (P1). `scripts/build-poda-sandbox.mjs` construye `dist/bin/poda-job.exe` junto a los otros ayudantes.

#### Lo demostrado con pruebas reales en esta máquina (`test/poda-job-object-882.test.ts` + `go test`)

- **Contención de descendientes:** todo lo que cuelga de la raíz queda dentro y muere al cerrar el grupo, confirmando vacío: nieto normal; hijo `detached` (`DETACHED_PROCESS`), `start /b`, `Start-Process`, cadena `npm -> cmd -> node`; padre intermedio que muere y deja un hijo separado vivo.
- **`CREATE_BREAKAWAY_FROM_JOB`:** no saca al hijo del grupo en esta máquina (en contexto de jobs anidados `CreateProcess` puede devolver éxito, pero el proceso sigue listado dentro y muere al cerrar; si el job no está anidado devuelve `ERROR_ACCESS_DENIED`). El job no habilita `BREAKAWAY_OK`.
- **Raíz que termina sola dejando un hijo escribiendo:** el ayudante captura la identidad del hijo desde el Job (`leftOverProcesses`), lo detiene, confirma vacío, informa `leftOver` y conserva el código de salida de la raíz. La prueba verifica que el archivo deja de crecer sin consultar `processStartTime` tras el fin (P1).
- **Muerte del padre (PODA) o del ayudante y cancelación determinista en el arranque:** matar el envoltorio padre mata raíz e hijo; matar el ayudante dispara `KILL_ON_JOB_CLOSE`; cancelar en fases deterministas (`pre_aborted`, `immediate`, `on_connected`, `on_ready`) no deja procesos ni consulta PIDs después de acabar (P1).
- **Aislamiento y escala:** dos proyectos a la vez (cerrar uno no toca ni raíz ni hijo del otro); 20 grupos simultáneos cierran y confirman vacío.
- **Jobs anidados en ambos sentidos (P11):** probado que cerrar el grupo **interior** deja vivo al exterior, **y probado explícitamente** que cerrar el grupo **exterior** mata al ayudante interior, a la raíz interior y al hijo `detached` interior, confirmando vacío.
- **Flujos binarios y código de salida (P10):** `stdoutBuffer` y `stderrBuffer` preservan bytes binarios exactos (`0x00, 0x01, 0x02, 0xff, 0xfe, 0x41`) junto con `stdout`/`stderr` y el código de salida `42`.
- **Endurecimiento del prototipo (P1–P8):**
  - P1: `owned()` rechaza matar un PID sin identidad de creación o del informe del Job, avisa y deja intacto el proceso.
  - P2: `close()` antes de `CreateProcess` (sincronizado de forma determinista sin esperas a ojo) confirma vacío e impide irreversiblemente que la raíz arranque después.
  - P3: un segundo proceso del mismo usuario que intenta conectarse al pipe de control es rechazado por PID/creación, desconectado y el ayudante falla cerrado sin reanudar la raíz.
  - P4: ruta de informe relativa o ya existente rechazada (`O_CREATE|O_EXCL` en TS y Go sin tocar el archivo antiguo), `runId` verificado, y error de escritura/ruta imposible notificado en `stderr` y `reportError`.
  - P5: la variable de entorno `PODA_JOB_HELPER` se ignora por completo; solo funciona `options.helperPath`.
  - P6: padre muerto o con ticks de creación distintos provoca fallo cerrado (`exitCode: 125`) antes de crear la raíz.
  - P7: prueba unitaria Go (`TestCloseGroupSecondCloseDoesNotFabricateConfirmed`) demuestra que un segundo `close()` cuando el primero no confirmó vacío re-comprueba y devuelve `confirmed: false` mientras queden procesos, más doble `close()` real en integración.
  - P8: `.cmd` y `.bat` rechazados en TS y tras `LookPath` en Go con motivo claro.
- **Límite demostrado (escape por broker externo):** probado con `Win32_Process.Create` por WMI y con una tarea programada de `schtasks` (con identidad tomada al crear, P1): quedan fuera del job y sobreviven a su cierre.
- **Simulación de servicio compartido:** probado con un programa ficticio propio (`fake-opencode.cjs`), **no** con el binario real de OpenCode: una instancia arrancada fuera del job sobrevive al cierre; una arrancada dentro muere con el grupo.

#### Lo supuesto o no probado en esta máquina

- **Creación de un servicio de Windows (SCM):** se supone el mismo comportamiento de escape que WMI/`schtasks` porque lo crea `services.exe` fuera del job; **no se probó** porque requiere elevación de administrador.
- **Procesos elevados por UAC u otro principal/broker:** se supone que quedan fuera del job por el mismo principio; **no se probó** para no disparar diálogos UAC reales.
- **Comportamiento del binario real de OpenCode dentro del Job Object:** solo se simuló con `fake-opencode.cjs`; no se lanzó el binario real de OpenCode ni su ruta `--standalone` dentro de `poda-job.exe`.
- **Aislamiento entre usuarios distintos del DACL del pipe:** se probó el rechazo de otro proceso del mismo usuario por PID+creación (P3) y se construyó la DACL explícita `D:P(A;;GA;;;<SID>)`, pero no se probó desde una segunda cuenta de usuario de Windows.
- **Linux (`cgroups v2`) y macOS (`kqueue` / `launchd`):** solo análisis por escrito (ver sección siguiente); no se ejecutó en Linux ni en macOS.

#### Límites de diseño que siguen vigentes

- Por el escape demostrado vía WMI/`schtasks` (y el supuesto vía SCM/UAC), hay que **mantener la sonda de descendientes y el cierre comprobado por nacimiento como red de seguridad** y seguir sin `taskkill /T` ni cierres por nombre.
- Un Job Object es contención de **vida de procesos**, no de archivos, red ni permisos: no sustituye al aislamiento de escritores ni al AppContainer de `poda-sandbox`. No se integró para no cambiar nada por defecto ni habilitar escritores fuera del aislamiento.
- Si el ayudante es matado a la fuerza (`SIGKILL`/`TerminateProcess`) no escribe el informe final (aunque el job muere igual por `KILL_ON_JOB_CLOSE`); el llamador debe tratar el cierre como no confirmado por informe y comprobar únicamente los PIDs cuya identidad ya conoce.
- `conhost.exe` aparece a veces en `list` como proceso del job (es la consola de Windows); no cuenta como trabajo en `leftOver`, pero sí se mata al cerrar.

#### Servicio compartido de OpenCode (`opencode serve --service`)

Opciones evaluadas (con la salvedad anterior de que las pruebas usaron un servicio simulado, no el binario real de OpenCode):

1. **Arrancarlo antes y fuera del job** (por PODA/anfitrión o un broker fuera del job) y no meterlo nunca en el grupo: sobrevive, pero el agente puede seguir intentando arrancar su propia instancia compartida dentro del job si no se le impide.
2. **`--standalone` para los agentes dentro del job**: evita que usen/arranquen el servicio compartido; ya se pasa en stock/solo lectura/sin escritura de Engram, pero no está activado en la ruta de escritura con Engram escribible.
3. **No meter en el job a los agentes que necesitan el servicio compartido**: conserva la sonda y el cierre por árbol actuales.

Recomendación: **no meter nunca el servicio compartido dentro del job**. Para la ruta OpenCode que use Job Object, habilitar antes `--standalone` (o arrancar el servicio fuera y comprobar que el agente no crea otro dentro), y dejar el servicio compartido fuera; mientras la ruta de escritura con Engram no tenga `--standalone`, no envolver esas corridas en el job y mantener la red de seguridad actual. Si se integra en el futuro, mantener además la regla de servicios compartidos y la sonda de descendientes para WMI/tareas/servicios.

#### Mediciones (Windows 11, Node 26.15.1, Go 1.25.12; 50 muestras salvo donde se indica)

- Arranque añadido (`node -e process.exit(0)`, de la llamada a `spawn`/`startPodaJob` hasta `close`): directo p50 **45,25 ms** / p95 **52,48 ms**; con `poda-job` p50 **87,32 ms** / p95 **101,41 ms**; añadido p50 **+42,07 ms**, p95 **+48,93 ms**.
- Memoria del ayudante con raíz + hijo: working set **7,35 MB**, pico **7,35 MB**, privada **13,25 MB**; binario **2,25 MB**.
- Preguntar quién queda: `list` por el pipe p50 **0,149 ms** / p95 **0,239 ms** (50); `status` p50 **0,071 ms** / p95 **0,089 ms**; `readProcessRows` actual por PowerShell p50 **537,44 ms** / p95 **622,44 ms** (8).
- Cerrar el grupo: `close` del job p50 **0,239 ms** / p95 **0,384 ms** (50); `killProcessTreeAsync` actual por PowerShell p50 **1.351,15 ms** / p95 **1.628,90 ms** (8).

#### Linux y macOS (solo por escrito, no probado)

- **Linux**: el equivalente más cercano es **cgroups v2** (`pids.max`, `cgroup.procs`, `cgroup.events` con `populated 0`, y `cgroup.kill` desde el núcleo 5.14) moviendo el proceso al cgroup antes de que cree hijos; `PR_SET_CHILD_SUBREAPER` solo hace que los huérfanos se reparenten al supervisor (no contiene ni mata por sí solo), `PR_SET_PDEATHSIG` avisa al hijo cuando muere el padre pero no cubre nietos ni procesos que lo cambian, y los grupos de proceso (`setsid`/`setpgid` + `kill(-pgid)`) se escapan con `setsid`/`daemon` y tienen la carrera de reutilización de PID ya descrita. No se puede garantizar si no hay cgroup v2 delegado y con `cgroup.kill`, ni contra procesos lanzados por `systemd`/`at`/`cron`/un servicio fuera del cgroup o con privilegios para migrarse; un `cgroup.kill` no da el mismo “confirmado vacío” si el supervisor muere antes de leer `cgroup.events`.
- **macOS**: no hay Job Objects ni cgroups. `kqueue` (`EVFILT_PROC` con `NOTE_EXIT`/`NOTE_FORK` según disponibilidad) solo observa, no contiene ni mata; los grupos/sesiones POSIX (`setpgid`/`kill(-pgid)`) se escapan con `setsid`, no hay `PR_SET_CHILD_SUBREAPER`, y la hora de creación por `proc_pidinfo` tiene resolución de segundos (el límite ya documentado). `launchd` puede gestionar servicios, no un grupo arbitrario de hijos con muerte al cerrar el padre. No se puede garantizar matar a todos los descendientes ni confirmar vacío si muere el supervisor.

#### Qué haría falta para usarlo

1. Mantenerlo **opt-in** y fuera de los lanzamientos por defecto; no tocar cápsulas, AppContainer ni permisos de escritura.
2. Decidir el alcance: primero ejecuciones no interactivas que no dependen del servicio compartido (o con `--standalone` ya activado); el servicio compartido se arranca fuera o no se envuelve.
3. Integrarlo en `runner`/`terminal`/`real-executor` detrás de una opción explícita, guardando el PID/instante de la raíz y el informe verificado por `runId`; usar `close()` + confirmación de vacío, y tratar ayudante muerto/informe ausente como no confirmado. Conservar la sonda de descendientes y `killRecordedProcess` como red de seguridad para WMI/tareas/servicios y procesos con más privilegios.
4. Añadir pruebas con el binario real de OpenCode en `--standalone` y medir de nuevo en la máquina real antes de habilitarlo. Orden sugerido: (a) `--standalone`/servicio fuera y opción de configuración; (b) envoltorio en un solo lanzador piloto (terminal) con informe y red de seguridad; (c) extender a los demás lanzadores solo tras pasar `poda-process-scope-882`, `process-ownership`, `poda-sandbox` y `poda-job-object-882`; (d) nunca habilitar escritores fuera del aislamiento.
