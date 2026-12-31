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

En `tmp/stage5/job/` hay un ayudante PowerShell + `Add-Type` sin dependencias (`job-helper.ps1`) y un medidor (`run-proto.mjs`), sin integrar.

- Tiempo añadido: `spawn` directo de Node ~5-7 ms; el ayudante completo (arranque de PowerShell + compilación de `Add-Type` + crear job + `CreateProcess` suspendido + asignar + reanudar) ~1,2-1,3 s; dentro del ayudante, crear job + iniciar suspendido + asignar + reanudar ~16-17 ms.
- Memoria: pico contabilizado por el job ~19,9 MB para un Node ocioso y ~61,8 MB con worker + hijo separado + servicio simulado.
- Hijo separado (`detached`) dentro del job: muere al cerrar el job. Servicio simulado (`opencode serve --service`) iniciado dentro del job: también muere. Servicio compartido que ya existía fuera del job: sobrevive.
- Asignación al hijo de Node: asignar después de `spawn` mediante el ayudante tarda ~525-602 ms de extremo a extremo (arranque de PowerShell). Si el hijo espera antes de crear nietos, todos mueren con el job; si crea un nieto de inmediato, el nieto queda fuera y sobrevive. Es decir, con `spawn` + asignación posterior no se garantiza asignar antes de que empiece a crear hijos; hace falta `CREATE_SUSPENDED` o `PROC_THREAD_ATTRIBUTE_JOB_LIST`, o que el padre ya esté en el job.
- `tools/poda-sandbox/main_windows.go` ya crea un Job Object con `KILL_ON_JOB_CLOSE`, arranca con `CREATE_SUSPENDED`, asigna con `PROC_THREAD_ATTRIBUTE_JOB_LIST` (antes de ejecutar) y comprueba `IsProcessInJob`; pero siempre crea AppContainer, concede carpetas y restringe red/escritorio, y es un binario Go con spec/report propios. No se puede reutilizar tal cual para una corrida normal; su patrón de job sí. Además un job que mate todo mataría también al servicio compartido si se inicia dentro.

Recomendación: no integrar Job Object ahora; si se integra más adelante, hacerlo con un ayudante que solo cree el job (o un modo nuevo de `poda-sandbox`) que arranque suspendido con `PROC_THREAD_ATTRIBUTE_JOB_LIST`, deje fuera/rompa el servicio compartido y mantenga el cierre comprobado por nacimiento como red de seguridad.
