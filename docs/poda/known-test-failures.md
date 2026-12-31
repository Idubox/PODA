# Fallos de tests conocidos

Medido en Windows con Node 26.14 sobre clones limpios de `main` (`e709d68`) y de la rama `ddf5999`.
Cada archivo se ejecutó solo 3 veces y la suite completa una vez por commit.

## Resultado de la suite completa

- `main` (`e709d68`): 1922 tests, 1845 pasan, 4 fallan, 73 omitidos (215 s).
- rama (`ddf5999`): 1945 tests, 1866 pasan, 6 fallan, 73 omitidos (269 s, con otro agente usando la máquina).
- Primera corrida de la rama, antes del commit: 1945 tests, 1867 pasan, 5 fallan, 73 omitidos (217 s): los cinco fallos de abajo.

## Fallos observados

| Test | Solo main | Solo rama | Suite main | Suite rama | Clase |
| --- | --- | --- | --- | --- | --- |
| `lightweight-core` · shim nativo engram (línea 745) | 3/3 falla | 3/3 falla | falla | falla | entorno |
| `lightweight-core` · `--standalone debug config` (línea 837) | 3/3 falla | 3/3 falla | falla | falla | entorno |
| `poda-sandbox-verifier` · verificación por etapas (línea 126) | 3/3 pasa | 3/3 pasa | pasa | pasa | no reproducido |
| `poda-sandbox` · ejecución detenida (línea 102) | 3/3 pasa (1.6 s) | 3/3 pasa (1.6 s) | pasa (19.26 s) | falla (20.56 s) | carga |
| `tui` · entrada binaria `idupi` (línea 311) | 3/3 pasa | 3/3 pasa | falla (`status null`) | falla (`status null`) | carga |

1. **`lightweight-core` · shim nativo engram (línea 745).** Falla 3/3 solo y en la suite completa en ambos commits. La suite se ejecutó dentro de un worker de PODA/idu-pi, cuyo `PATH` tiene primero el shim read-only de engram y que define `IDU_ENGRAM_SHIM_DIR` y `ENGRAM_BIN`. El test toma el primer `where engram.exe`, que es ese shim, y el shim se lanza a sí mismo hasta agotar el timeout (`status null`). Verificado: sin esas variables ni esa entrada de `PATH` pasa en 1.70 s.
2. **`lightweight-core` · OpenCode `--standalone debug config` (línea 837).** Igual: 3/3 en ambos commits. Hereda `IDU_WORKER_STOCK=1` y un `HOME` de worker cuyo config de OpenCode no declara engram, así que no hay capa `--tools` (recibe `[]`). Verificado: con un home que declara engram y sin el flag heredado pasa en 2.78 s.
3. **`poda-sandbox-verifier` · verificación por etapas (línea 126).** Pasa 3/3 solo en ambos commits y pasa en ambas suites completas; falló una vez bajo carga. No reproducido; causa probable, no probada: un timeout bajo carga.
4. **`poda-sandbox` · una ejecución detenida termina de inmediato (línea 102).** 1.6 s solo, 3/3 en ambos commits. En la suite completa: 19.26 s en `main` (pasa por 0.74 s) y 20.56 s en la rama (falla) contra un límite fijo de 20 s (aserción en la línea 113). Carga.
5. **`tui` · `idupi` renderiza los agentes configurados (línea 311).** Pasa 3/3 solo en ambos commits; falla en la suite completa en ambos (`status null`). Carga; la causa exacta queda oculta porque la aserción (línea 335) no muestra `error` ni `signal`.

Otros fallos vistos una sola vez bajo carga y que pasan solos: `poda-manos` (solo en `main`: kill no confirmado a tiempo) y `poda-need-prediction` y `poda-sandbox` «a cleanup never takes back…» (solo en la rama: `EPERM` al borrar una carpeta temporal; 3/3 solos).

Conclusión: no hay una regresión repetible de la rama; la rama no cambia el código de esos tests. Límites de la evidencia: una sola corrida completa por commit y máquina compartida con otro agente.

## Cómo ejecutarlos fuera de PODA

Usar una PowerShell normal, no un worker de PODA. No deben estar definidas `IDU_ENGRAM_SHIM_DIR`, `ENGRAM_BIN`, `IDU_WORKER_STOCK` ni `IDU_WORKER`, y el shim read-only no debe ir primero en `PATH`. Compilar antes con `corepack pnpm build`.

Suite completa (script `test` de `package.json`, línea 21; compila y usa `scripts/run-tests-isolated.mjs` con un `IDU_HOME` temporal):

```powershell
corepack pnpm test
```

Un archivo solo (tests ya compilados en `dist/test`):

```powershell
node --test dist/test/lightweight-core.test.js
node --test dist/test/poda-sandbox-verifier.test.js
node --test dist/test/poda-sandbox.test.js
node --test dist/test/tui.test.js
```

## Arreglos mínimos propuestos (no aplicados)

1. `lightweight-core` shim: limpiar del entorno del test `IDU_ENGRAM_SHIM_DIR`, `ENGRAM_BIN` y las entradas de `PATH` del shim antes de lanzar los hijos.
2. `lightweight-core` OpenCode: construir el test con `HOME`/`USERPROFILE` temporal con engram declarado y sin heredar `IDU_WORKER_STOCK`.
3. `poda-sandbox-verifier`: ampliar el timeout o aislarlo del test que lo ejecuta; diagnóstico no concluyente todavía.
4. `poda-sandbox`: dar margen al límite fijo de 20 s (o hacerlo configurable) y medir sin carga.
5. `tui`: incluir `error` y `signal` en el mensaje de la aserción y poner un timeout explícito al `spawnSync`.
6. Otros bajo carga: reintentar el borrado con `EPERM` en `poda-sandbox` y añadir timeout/diagnóstico al kill de `poda-manos`.

## Comprobación final de la rama

Rama `feat/poda-turn-ledger`, con entorno limpio (sin variables de worker ni de PODA, sin el shim read-only de engram en `PATH`, sin la configuración heredada de OpenCode y con el home normal del usuario; `IDU_HOME` temporal del aislamiento).

- Tests del laboratorio, uso por turno, resultados, aprendizaje y contabilidad de tokens: 87 tests, 87 pasan, 0 fallan.
- Suite completa (`node --test dist/test/*.test.js` mediante `scripts/run-tests-isolated.mjs`, sin recompilar): 1968 tests, 1894 pasan, 1 falla, 73 omitidos (180 s).
- Único fallo de la suite completa: `poda-manos` · «manos: only approved scripts run, their fingerprint keeps them current, failures and redaction are bounded, and timeout kills the tree» (línea 356; falla la aserción de la línea 408): el mensaje dice `stop not confirmed; it may still be running` en lugar de `killed`. Ejecutado solo 3 veces con el mismo entorno limpio: 3/3 pasa (29 tests, 0 fallan; 10.4 s, 10.4 s y 10.2 s). Es un fallo intermitente por carga, no de la rama.
- Los tests 1 y 2 de «Fallos observados» (`lightweight-core` · shim nativo engram y `lightweight-core` · OpenCode `--standalone debug config`) pasan en la suite completa con el entorno limpio; además, `lightweight-core` ejecutado solo 3 veces pasa 3/3 (19 tests, 0 fallan).
- Conclusión: no hay ningún fallo causado por la rama; el único fallo de la suite completa no se reproduce solo (3/3 pasa).

## Última comprobación (2026-12-23, con Pi 1.10.0 propio de los pilotos)

Rama `feat/poda-turn-ledger`, mismo entorno limpio descrito arriba (sin variables de worker ni de PODA, sin el shim de engram en `PATH`, con `USERPROFILE`/`HOME` en la carpeta del usuario y el `IDU_HOME` temporal del aislamiento; el lugar real de los pilotos se pasa aparte con `IDU_PI_PILOTS_PACKAGE_DIR`). Se ejecutó el script `test` con pnpm 12.23.0 (en esta consola no estaba instalado el comando `corepack`).

- Suite completa: 2031 tests, 1958 pasan, 0 fallan, 73 omitidos (192 s en total, 177 s de tests).
- No hubo ningún fallo que reportar.
- El `EPERM` de `poda-need-prediction` se reprodujo antes del arreglo en 7 de 48 corridas en paralelo (siempre al borrar `poda-need-*` en la prueba del armario) y dejó de aparecer en 48 de 48 corridas después de esperar en `stopAllRuns` el cierre del broker que se descartaba. El de `poda-sandbox` no se reprodujo en 114 corridas dirigidas; no se le añadió reintento a ciegas.

## Causa del fallo de `poda-manos` (2026-12-23)

No era lentitud: con 8 s de margen en lugar de 4 fallaba igual. La prueba mataba el árbol 300 ms después de arrancarlo, cuando `npm` todavía creaba sus hijos; un proceso nacido mientras `taskkill` recorre el árbol se escapa y mantiene abierta la salida, así que el aviso `stop not confirmed` era cierto. Falló 3 de 3 suites seguidas; la prueba espera ahora 5 s, con el árbol completo, y la suite siguiente pasó: 2043 tests, 1970 pasan, 0 fallan, 73 omitidos.

Resuelto después en el código, no en la prueba: parar vuelve a mirar el árbol hasta que no aparece nada nuevo, y la prueba para otra vez a los 300 ms.

## Causa del fallo de «warns with a shortened command» (2026-12-24)

`poda-run-tmp-roles` fallaba solo con una carpeta temporal muy larga. No era la prueba: el aviso de borrado cortaba la orden por el final y escondía
qué se iba a borrar. Ahora corta por el medio y el destino siempre se ve; la prueba ya no depende de la longitud de la ruta.

## Fallos intermitentes con la máquina cargada (2026-12-23)

- `poda-manos` «edits have no quota» y `poda-terminal` «project memory keeps 20 full messages»: Windows tenía el archivo abierto en el momento de reemplazarlo. Era un fallo de PODA: la edición daba error y el turno se perdía sin aviso. Ahora se reintenta.
- `poda-p03-1-offline` «Defect #4» (`Postflight PS stderr`): dos veces en suites; pasa sola. Causa: la comprobación mira todos los `opencode.exe` y `codegraph.exe` del PC, y otra prueba, o el usuario, abría uno mientras tanto. Desde el 2026-12-24 vuelve a tomar la referencia si solo ve procesos nuevos.
- `poda-p07-5-broker` «re-checks revocation, cancellation, deadline and close» (`ECONNRESET`): una vez en una suite. El broker sale 120 ms después de `close`; con la máquina cargada la petición encuentra la conexión cortada. Las dos respuestas son correctas y la prueba comprueba que nunca se admite.
- `poda-p07-5-reservation-model` «a broker that dies with a request in flight»: una vez, con `--test-concurrency=6`. Causa encontrada y corregida el 2026-12-29 (más abajo).
- `lightweight-core` · OpenCode `--standalone debug config`: sigue fallando solo dentro de un worker de PODA, por el entorno que hereda.

## Causas resueltas en la estabilización 2.6.0 (2026-12-29)

- **Entorno heredado (tests 1 y 2 de «Fallos observados»).** `scripts/run-tests-isolated.mjs` quita ahora del entorno del hijo `OPENCODE_*` (incluidas `OPENCODE_CONFIG` y `OPENCODE_CONFIG_CONTENT`), `IDU_ENGRAM_SHIM_DIR`, `ENGRAM_BIN`, `IDU_WORKER_STOCK`, `IDU_WORKER_ENGRAM_WRITE`, `IDU_REAL_ENGRAM_BIN` y `NODE_TEST_CONTEXT`, y saca del `PATH` la carpeta del shim read-only heredada. Prueba: `test/poda-test-outcome-p07.test.ts` («run-tests-isolated cleans inherited agent variables and leaves out compiled tests without source»), rojo 0/6 → verde 6/6. `poda-canary-regressions` deja de fallar por `OPENCODE_CONFIG_CONTENT` heredado; en la ejecución final pasa.
- **`poda-need-prediction` «armario property…».** El cierre del broker se registra antes de cualquier aserción y `stopAllRuns` espera el cierre del broker que se descarta; la expectativa de `fitArmario` se ajustó al aviso añadido. El archivo pasa de 557 s sin mensaje a ~25 s con la causa; documentado en `estabilizacion-2.6.0.md`. El `EPERM` al borrar `poda-need-*` no reapareció tras ese cambio.
- **`poda-live-messages` / P10 «Pi's idu_do does the same».** La prueba espera a que los dos `port.send` arranquen, con plazo propio de 10 s que dice qué esperaba, y cierra sesión, promesas y outbox en `finally` también al fallar (32 repeticiones: 13/32 cuelgues antes, 0/32 después). El mismo caso en producción (`answerOf` de `delegate-server.ts`) también está corregido. Ver `cli-events.md` y `live-messages.md`.
- **`process-ownership` «on Windows an idle hidden program…».** Falló en dos de tres suites enteras y nunca suelto. No era lentitud ni la prueba: PowerShell escribe en la página de códigos de la consola y convierte `“` en `"`, así que una comilla tipográfica en la línea de órdenes de cualquier proceso del PC rompía la lista entera. Otra prueba, o un encargo real del usuario, basta para provocarlo. Corregido en los tres sitios que leen esa lista (`ASCII_JSON` en `process-start.ts`), con una prueba que lo reproduce siempre.
- **`poda-p07-5-broker` (`ECONNRESET`).** Visto otra vez, en una de cinco suites enteras. Provocado a propósito, es una carrera de la prueba y no del broker: su conexión se corta antes de que la prueba la esté escuchando, porque el broker sale a los 120 ms de cerrarse. Además, el puerto era fijo y podía estar ocupado; ahora se pide uno libre al sistema. En serie, 20 de 20. No está demostrado que fuera la causa de las dos veces anteriores.
- **`poda-p07-5-reservation-model` «a broker that dies with a request in flight».** Volvió a fallar en una suite entera. Es de la prueba, no del broker: miraba `status.json` cada 5 ms, Windows no deja reemplazar un archivo que se está leyendo, y al broker lo mataba antes de que pudiera reescribirlo. La reserva sí estaba en su diario. Provocado a propósito, falla siempre con la misma aserción y el mismo tiempo (18,7 s). Ahora la prueba provoca ese choque siempre y comprueba lo que recibió el cliente y el diario. De paso, el plazo de 6 s cuenta desde que el broker arranca: antes incluía el arranque de Node, y con 7 s de retraso fallaban las dos pruebas del archivo.
- **`poda-activity-p08`.** Falló una vez: la prueba leía el reloj dos veces y a veces caían en segundos distintos. Ahora lo lee una vez.
- **`poda-agent-control` «the processes of a stop…».** Falló una vez: daba 30 ms reales para tres lecturas, y el reloj de Windows avanza de 15 en 15. Donde se espera que todo vaya bien, el plazo es amplio; lo que se comprueba no cambia.
- **Los tres intermitentes que quedaban, corregidos en el producto (2026-12-30).** Bloqueo de la tarea, parada contada como «terminó solo» y cierre del broker. Causas, medidas y límites en `estabilizacion-2.6.0.md`, A.11. Los dos párrafos siguientes describen cómo estaban antes; la prueba de los tres procesos vuelve a usar la espera real.
- **`poda-stabilization-953` «three processes writing at once».** Falló una vez, en una suite entera. Cada escritura espera 1 s como mucho su turno y, con la máquina saturada, a alguna no le llega: se rechaza y lo dice (`task store lock busy`). Medido con tres procesos escribiendo sin pausa: sin carga, 0 de 12 rondas pierden algo; con los 12 núcleos ocupados, 11 de 15. Ningún número se repite. En la suite no se guardó el error, así que es la causa más probable de ese fallo. La prueba busca carreras, no velocidad, y ahora espera hasta 60 s: 15 de 15 con la misma carga. El límite del producto sigue igual (`pending-work.md`).
- **`poda-agent-control` «with real processes, the stop of one run…». Corregido el 2026-12-30.** Falló una vez, en una suite entera: dijo `finished` en vez de `stopped`. Causa probable, no reproducida: la orden que para un proceso tiene 10 s para confirmar que no queda nada. Si se agotan, el proceso ya ha muerto pero la parada no consta, y `endRun` entiende que terminó solo. Medido: 0,8 s sin carga y de 8,1 a 9,4 s con treinta procesos leyendo la lista de Windows. No es solo de la prueba: con el PC saturado, PODA podría decir que un agente terminó por su cuenta cuando lo paró ella.
- **Dentro de un worker de PODA** la suite puede fallar por el entorno: el lanzador, con `ENAMETOOLONG`, si la carpeta temporal tiene una ruta muy larga. Sin corregir: usar una carpeta temporal corta. `agent-control` y `run-outcome` fallaban por la tarea y el turno heredados (`PODA_TERMINAL_ID`, `PODA_TURN_ID`): el lanzador ya los quita.
- **Resultado de `idu_do test` (P07).** `manos.ts` y `scripts/run-tests-isolated.mjs` distinguen fallo de aserción, plazo de una prueba (`--test-timeout`), corte del lanzador (540 s), cancelación del usuario, plazo propio de Manos y fallo del lanzador; conservan fase, última prueba terminada, archivos sin terminar y la aserción aunque se corte. Prueba nueva `poda-test-outcome-p07` (6 tests, rojo 0/6 → verde 6/6) y salida en `tmp/estabilizacion-2.6.0/m2/p07-*.txt`.
- **Las pruebas del sandbox de Windows** se omiten si no está compilado. `validacion-final.mjs --sandbox` lo compila en la copia y entonces se ejecutan; a cambio se omite una, la que comprueba qué pasa cuando no lo hay.
- **`poda-agent-identity-868` «872 C: stop and turn close…». Corregido el 2026-12-30, en el producto.** Falló una vez, en una suite entera. La parada de una prueba se confirmaba en unos 3 s, pero PODA seguía esperando a que se cerrara su salida. Se creyó que la tenía un proceso ajeno y se dejó de esperar. **Ese diagnóstico era erróneo:** la tenía un proceso de la propia prueba que PODA no había visto, y su aviso de «parada sin confirmar» era cierto (ver el 31, más abajo). Volvió a fallar en dos suites, por otra causa: la orden que cierra el árbol tiene 10 s y PODA se rendía a los 8. Con 24 paradas a la vez pasó en 9, y todas se confirmaron después. Ahora espera a que esa orden responda; otra prueba lo reproduce siempre. **El 2026-12-31 apareció la causa de fondo.** Falló con dos suites a la vez. La prueba usaba un proceso que terminaba solo a los 10 s; con uno de 120 s se vio que quedaban vivos procesos de paradas que PODA daba por confirmadas (5 de 60 pruebas, con 14 a la vez). Nacían mientras se cerraba el árbol. Corregido en el producto, con el plazo de la orden en 20 s: `process-ownership.md`, «Lo que nace mientras se para». La prueba ya no exige rapidez, y comprueba que no queda ningún proceso cuando PODA dice que paró.
- **`poda-canary-regressions` «opencode real…». Corregido el 2026-12-31, en la prueba.** Dejaba colgada la CI entera, en Windows y en Linux. Arranca el OpenCode instalado, y en la CI no hay ninguno: el error de arranque no lo escuchaba nadie, el servidor de la prueba seguía abierto y el archivo no terminaba nunca. Aquí no se veía porque OpenCode sí está. Ahora se omite, y dice por qué; si está y no arranca, falla.
- **`poda-p07-5-recovery` «recovery after a broker dies at any step…». Corregido el 2026-12-31, en la prueba.** Falló una vez, en una suite entera, con «the broker did not start». La prueba buscaba un puerto libre y lo soltaba, y otro proceso podía cogerlo antes que el broker (`EADDRINUSE`). Con 14 a la vez pasó en 2 de 70. Otras seis pruebas del broker hacían lo mismo, y una lo tapaba con reintentos. Ahora el sistema da el puerto cuando el broker lo abre (`test/poda-broker-port.ts`), sin reintentos. El broker no cambia.
- **`poda-test-outcome-p07` «a run cut by the launcher limit…». Corregido el 2026-12-31, en el lanzador.** Falló una vez, en una suite entera. Al agotarse el plazo, el lanzador apuntaba qué pruebas habían terminado y después paraba el árbol. Con el equipo cargado esa parada tarda segundos: lo que terminaba mientras tanto salía en pantalla y faltaba en el resumen, también el motivo de un fallo. Ahora para primero y apunta después. Con 14 a la vez, la misma prueba pasa de 37 fallos en 42 a ninguno.
- **`poda-agent-identity-868` «872 C: a long test returns a background notice…». Corregido el 2026-12-31, en la prueba.** Falló una vez, en la CI de Windows. Una sola espera de 4 s no bastó para que arrancara `npm`, y PODA respondió bien: «sigue en marcha». La prueba vuelve ahora a esperar, como haría un orquestador. Los plazos son los mismos.
- **Compilados huérfanos en `dist/test`.** El lanzador ejecuta solo pruebas con fuente en `test/` y dice cuántas deja fuera (4: `zz-incident-{a,b,c,d}.test.js`); no borra archivos.

## Vistos una vez en la serie de #863 (2026-12-31)

Suite completa del commit `1b7c72a`. Falló dos veces seguidas, una por cada fallo distinto, y pasó a la tercera (PR #920). Los tres resultados guardados tienen 3127 tests y 73 omitidos: los dos primeros, 3053 pasan y 1 falla; el tercero, 3054 pasan y 0 fallan.

- **`poda-agent-control` · «agent control: a child that ended gets no signal, nor does a stranger that has its number».** Archivo `test/poda-agent-control.test.ts`, línea 546 de la prueba compilada (569 en la fuente). Falla la aserción `assert.equal(await stop, true)`: el proceso terminó, pero la parada no se confirmó. Resultado de la aserción: `false !== true`. Causa no demostrada. Es el mismo fallo del resultado guardado como «parada sin confirmar»; se cuenta una sola vez.
- **`poda-test-outcome-p07` · «P07: a run cut by the launcher limit keeps the phase, last test, unfinished files and the lost assertion».** Archivo `test/poda-test-outcome-p07.test.ts`, línea 97 de la prueba compilada (102 en la fuente). Falla la aserción `assert.match(first, ...)`: esperaba `última prueba terminada: armario property` y vio el archivo `b.test.js` como última prueba terminada, con `archivos sin terminar: test/b.test.ts`. Causa no demostrada.
