# Estabilización 2.6.0 · tablero de ejecución y recuperación

Orquestador: Claude (Opus), con la flota real mediante `idu_do`. Ocho misiones: el piloto (28-12, secciones 1 a 11), la estabilización integral (29-12, sección A), su cierre técnico (A.7), el cierre definitivo (A.8), la consolidación (A.9), los commits locales (A.10), el actualizador con lo que quedaba (30-12, A.11) y el cierre operativo (30-12, A.12). **Manda la más reciente** cuando difieren.

## 0. Para retomar sin leer nada más

- **Estado:** publicado como una serie de nueve PR encadenados sobre `main`, sin fusionar (A.13). El trabajo se hizo antes en commits locales que no se suben: llevaban datos privados en su historial. Quedan los límites de A.11 y A.12.
- **Pendiente del usuario:** reiniciar PODA para que use el código nuevo, hacer un relevo real, arrancar Docker y revisar la flota `critico`. La lista está en `pending-work.md`.
- **Copias recuperables**, solo en el equipo donde se trabajó (`tmp/`, que git ignora). Todo lo que este documento cita dentro de `tmp/`, también `cierre.md`, es evidencia local sin publicar.
- **Resultado del cierre:** `tmp/estabilizacion-2.6.0/cierre.md`. Se escribe ahí y no aquí porque cambiar este documento cambia el árbol comprobado.
- **Validación con huella:** vale la que señala `cierre.md`. Las anteriores (`validacion-final/`, `validacion-cierre*/`, `validacion-ensayo-4/`, `validacion-definitiva/`) se conservan y ya no describen el árbol. Si la huella de ahora no coincide con la de allí, esa validación no vale para este árbol.
- **Cómo repetirla:** `node tmp/estabilizacion-2.6.0/validacion-final.mjs --out <carpeta> --sandbox`. Huella del árbol: `node tmp/estabilizacion-2.6.0/huella.mjs`.
- **Sin autorización:** fusionar en `main`, publicar versiones, cerrar issues, forzar pushes, borrar ramas o copias, tocar credenciales, instalar, levantar límites y activar el enrutamiento automático.

## A. Estabilización integral (2026-12-29)

Alcance: #864 a #874 y #834, hallazgos 01 a 17 y P01 a P11, según el encargo vigente de #863.

### A.1 Matriz por issue y criterio

**Hecho** significa corregido en local y con prueba en el proyecto. Casi todas usan proveedores simulados; lo que se vio en real se dice. Ninguna issue está cerrada ni fusionada.

| Issue | Criterio | Estado | Evidencia |
| --- | --- | --- | --- |
| #864 | Conciliar rama, índice y cambios; explicar 92 → 97 | Hecho | `conciliacion.md` |
| #864 | Restaurar en una copia aislada, con índice y archivos nuevos | Hecho | `restauracion.txt`, manifiestos SHA-256 |
| #864 | Clasificar y proponer parches por dependencias | Hecho | `parches.md` (8 lotes) |
| #864 | Separar los cuatro `zz-incident` sin borrarlos | Hecho | El lanzador ya no los ejecuta y lo dice |
| #865 | 04, 06, 09 · efectos | Hecho | `poda-operation-integrity` |
| #865 | 14, 15 · historial y checkpoint dañados | Hecho | `poda-history-integrity` |
| #865 | P01 · sin inicio guardado no arranca un agente que escribe | Hecho | `poda-start-persistence` |
| #865 | P02 · un bloqueo con dueño vivo no se quita | Hecho | `poda-history-integrity`, `poda-audit-relay` |
| #865 | P11 · salida guiada con un historial ilegible | Hecho | `poda-history-integrity` |
| #865 | Reauditar las correcciones finales del piloto y Manos sin paquete | Hecho | Las mismas y la auditoría 1 |
| #866 | 02, 03, 16 · prohibición, retirada y reautorización | Hecho en lo que PODA controla: se decide por lo que arranca, no por el texto (A.11). El criterio 02 pide además que el usuario acepte los límites | `poda-sources`, `poda-sources-866`, `poda-source-isolation-866` |
| #866 | P03 · «Consulta las siguientes issues» | Hecho; las issues de esta misión se leyeron en real con permiso | `poda-sources-866` |
| #866 | Transferencia, reintento y tarea nueva | Hecho en simulación | `poda-sources-866` |
| #866 | Un permiso con condición, parte, plazo o espera | Hecho: lo que PODA no entiende, lo pregunta | `poda-sources-866`, `source-order.ts` |
| #867 | 01, 05, 10, 11 · operaciones y archivos tras varios relevos | Hecho | `poda-relay-867` |
| #867 | Primera acción segura con un juez independiente del formato | Hecho en simulación | `poda-relay-867` |
| #868 | 07, 08, 17 · causa del error | Hecho | `poda-error-class-868` |
| #868 | 12, 13 · identidad de tareas y gasto de destinos fallidos | Hecho | `poda-accounting-868` |
| #868 | P04 · conciliar las nueve ejecuciones del piloto | Hecho; no se demostró ninguna pérdida | `poda-p04-868`, `p04-conciliacion.md` |
| #869 | «La segunda», 94 → 91, dos B y otra tarea (propuesta G) | Hecho | `poda-references-869`, `poda-audit-relay` |
| #869 | CONTINUIDAD-2027 y 2028 | Hecho en simulación. **Falta la transferencia real** | `poda-continuity-2027`, `poda-memory-references` |
| #870 | Privacidad por cada vía, límites y mitigación | Hecho con secretos ficticios | `poda-privacy-870` |
| #870 | Diseño de la revisión voluntaria de datos antiguos | Diseño, sin ejecutar | `orchestrator-capability-audit.md` |
| #871 | Codex nuevo, reanudado y transferido; esperas de 35, 60 y 120 s | Hecho con Codex 0.180.0 instalado y proveedor local. **Falta una cuenta real** | `poda-codex-exec`, `cli-events.md` |
| #871 | Matriz por versión | Hecho, con celdas «sin comprobar» | `cli-events.md` |
| #871 | Broker en Docker | **Bloqueado**: el servicio de Docker no está en marcha | `cli-events.md` |
| #871 | Actualizador: versiones, candidata, caché, comprobación y vuelta atrás | Hecho con proveedor simulado y CLI reales (A.11, A.12) | `poda-updater-871`, `poda-updater-compat-871` |
| #871 | `updates --check` como orquestador | Hecho para OpenCode, Codex y Qwen (A.12). **Falta** en las demás CLI | `poda-updater-compat-871`, `cli-events.md` |
| #871 | Catálogo aislado de Codex | Diseño, sin implementar | `cli-events.md` |
| #871 | P10 · cuelgue de Pi | Hecho: 13 de 32 repeticiones se colgaban; ahora 0 de 32 | `poda-live-messages` |
| #834 | Google, Claude por OAuth, cambio de modelo y compactación | Formas medidas en Pi 1.11.0 con proveedor local. **Falta una cuenta real** | `poda-terminal` |
| #872 | P05, P06 · atribuir auditorías; terminado, probado, auditado, verificado | Hecho, también con un agente cuya parada no se confirma (A.11) | `poda-p05-p06-872`, `poda-audit-evidence`, `poda-open-writer-872` |
| #868, #872 | Que corra el agente pedido, o que se diga antes | Hecho (A.12) | `poda-agent-identity-868` |
| #872 | Que un trabajo pueda llegar a verificado de extremo a extremo | Hecho en simulación (A.12). **Falta** verlo tras reiniciar PODA | `poda-verified-path-872`, `poda-audit-intent-872` |
| #866, #872 | Reauditar las últimas correcciones de A.11 | Hecho (A.12) | `poda-guarantees-866-872` |
| #872 | P07 · prueba cortada, fallida o cancelada | Hecho | `poda-test-outcome-p07` |
| #872 | P08 · lote largo frente a proceso sin señales | Hecho | `poda-activity-p08` |
| #872 | Registro de cada delegación | Hecho | A.3, A.7 y sección 8 |
| #868, #872, #873 | Conciliar la telemetría con lo que ocurrió | Hecho en el código. Los registros antiguos no se tocan | `poda-telemetry-868`, `poda-telemetry-872`, A.7 |
| #873 | Medidas separadas, con denominador y en sombra | Hecho. La sombra sigue en sombra | `poda-shadow-873` |
| #873 | P09 · carpetas de más de 200 entradas | Hecho; se verá al reiniciar PODA | `poda-look-pages` |
| #874 | Retirar el 0/7 → 7/7 | Hecho | `pending-work.md` |
| #874 | Árbol identificado, compilación limpia y suite en una sola ejecución, con el sandbox compilado de esta revisión | El resultado sobre el árbol final está en `cierre.md` | A.8 |
| #874 | Relevo real autorizado y pruebas en POSIX | **Sin hacer** | — |

### A.2 Auditorías

| Ronda | Quién | Resultado | Después |
| --- | --- | --- | --- |
| 1, cambio integrado | audit-1 | 26 hallazgos | Tratados |
| 2, cambio integrado | audit-1 | 27 hallazgos; «no aprobaría 2.6.0 todavía» | 25 corregidos y 2 justificados sin cambio |
| 3, correcciones de la ronda 2 | work-3, que no las había hecho, junto con la validación | 8 defectos demostrados, 4 de ellos graves (`auditoria-3.md`) | Los corrigió él, cada uno con su prueba en rojo y en verde. El orquestador los revisó y corrigió un efecto secundario |

La ronda 3 encontró, entre otros: «Lee cualquier cosa excepto X» concedía X; «Cuando acabes te autorizo a leer X» concedía en el acto; una auditoría que leyó otro contenido verificaba el trabajo; y una cancelación se anotaba como límite de frecuencia.

No todos los hallazgos se vieron fallar antes de corregirlos: solo los que el auditor reprodujo. Los demás tienen prueba de que ahora funcionan.

Los dos que no se cambian:

- **La primera consulta puede esperar hasta 3 s.** Solo pasa con un bloqueo antiguo cuyo proceso parece seguir vivo, y se recuerda 10 s. Un plazo menor daría bloqueos falsos con la máquina cargada.
- **`poda-terminal:unknown` queda exento de guardar el inicio.** Es un uso sin tarea: no hay dónde guardarlo. El motivo está en el código.

Las regresiones acumuladas encontraron además estos defectos, ya corregidos con prueba:

- `/resultados` llamaba «auditado sin problemas» a un trabajo comprobado solo con pruebas, y «sus pruebas pasan» a uno que solo había pasado un `lint`.
- Una auditoría sin huellas propias daba por bueno un archivo que otro había cambiado antes de que ella lo leyera.
- **Una comilla `“` en la línea de órdenes de cualquier proceso del PC dejaba a PODA sin la lista de procesos**, y sin saber si un agente seguía trabajando. Se tomó primero por una prueba lenta; volvió a fallar y se encontró la causa. Afectaba también a las actualizaciones y al inventario de la máquina.
- La corrección de las órdenes condicionales hacía preguntar también por «Mira si X guarda bien» o «Luego lee X».

Esas correcciones se auditaron en la misión de cierre (A.7), que también resolvió los tres permisos que quedaban abiertos: «Te autorizo a leer P, no a U» retira el de U, «mañana» se pregunta, y «one time» vale una vez.

### A.3 Agentes y consumo

| Ejecución | Trabajo | Tiempo | Tokens nuevos / caché / salida | Coste API |
| --- | --- | ---: | --- | --- |
| `work-3` | #864 | 339 s | 78k / 2,1M / 39k | — |
| `work-1` | #865 | 1802 s | 222k / 21,8M / 111k | — |
| `work-2` | #868, cortado | 2365 s | 2,1M / 7,8M / 91k | sin dato |
| `work-3` | #834 y P10 | 2813 s | 453k / 58,7M / 179k | — |
| `work-1` | #867 y #869 | 2901 s | 290k / 28,5M / 150k | — |
| `work-2` | #868, cortado otra vez | 853 s | 754k / 3,4M / 53k | sin dato |
| `work-3` | #866, #870, P08, P09 | 1833 s | 332k / 34,6M / 132k | — |
| `work-3` | #868, #872, #873, P04 a P06 | 1680 s | 581k / 58,7M / 162k | — |
| `work-1` | #871, P07, preparación de #874 | 2761 s | 207k / 28,5M / 117k | — |
| `audit-1` | Auditoría 1 | 304 s | 104k / 2,1M / 6k | sin dato |
| `audit-1` | Auditoría 2 | 335 s | 111k / 2,5M / 10k | sin dato |
| `work-3` | Revisión 3 y validación con huella | 2543 s | 355k / 36,1M / 135k | — |

Son las 12 que permite un turno. El consumo del orquestador no se conoce por fase.

### A.4 Coordinación

- **Dos cortes seguidos de work-2** por un fallo del flujo de su proveedor: 3218 s y 2,9M de tokens nuevos. Lo que dejó escrito se conservó y otro agente lo terminó.
- **Retrabajo del orquestador:** corrigió él los hallazgos de las dos auditorías. Por eso la tercera revisión la hace otro.
- **Pruebas que daban por buena la regla antigua:** seis archivos trataban como verificado un trabajo cuyos cambios nadie conocía, o auditado por su propio autor. Se cambiaron las fichas de las pruebas, no la regla.
- **Avisos de «sin actividad»** durante trabajos que sí avanzaban: falsas alarmas. P08 lo corrige, pero PODA no lo usa hasta que se reinicie.

### A.5 Riesgos y límites

| Asunto | Gravedad |
| --- | --- |
| Nada se ha visto con las cuentas y CLI reales tras estos cambios | Alta |
| Un servidor MCP que habla directamente con un agente escapa al filtro de secretos: su respuesta ya está en el proveedor y en su log | Media |
| Una contraseña escrita en prosa, sin nombre de clave, no se reconoce | Media |
| Docker: el recorrido en contenedor sigue sin probarse | Media |
| Pi: un nombre de modelo de hasta ocho palabras sin puntuación podría colar texto; el evento `session_compact` no se ha visto en un Pi real | Baja |
| GitHub: más de 20 comentarios por incidencia, sin comprobar | Baja |
| Gentle Shell no está instalada: sin comprobar | Baja |
| El detalle de la auditoría original (01 a 17) y el final de la línea base de #872 llegan recortados: se trabajó con el índice y los criterios de cada issue | Media |

### A.6 Próximo paso seguro

1. Leer `cierre.md` y comprobar que la huella de ahora es la validada. Si no lo es, repetir `validacion-final.mjs`.
2. Decidir qué se hace con los defectos abiertos de A.10: la regla estricta tras una retirada, corregir cada forma o publicarlos como límites conocidos.
3. Decidir si el criterio 02 de #866 se da por cumplido con los límites de A.9, y cuándo se sube la rama.
4. Reiniciar PODA, porque la que está abierta usa el código anterior, y hacer un relevo real entre dos CLI, un turno con Codex y otro con Pi.
5. Arrancar Docker y repetir la validación: las omitidas por ese motivo dejarán de estarlo.

### A.7 Cierre técnico (2026-12-29)

**Auditorías**, todas de otro modelo que quien escribió lo revisado:

| Ronda | Quién | Veredicto | Después |
| --- | --- | --- | --- |
| 1 | audit-1 | No apto, unos 15 hallazgos | Tratados |
| 2 | audit-1 | No apto, unos 40 | Tratados |
| 3, 30 archivos enteros con SHA-256 | audit-1 | No apto, 20 | Tratados |
| 4 | audit-1 | No apto: 12 cerrados, 8 abiertos y unos 14 nuevos | Tratados |
| 5 | audit-2, sin cuota en audit-1 | No apto, 31. Solo leyó: no ejecutó nada ni dio huellas | Corregidos con prueba o justificados |
| 6, lo corregido después de la 5, ejecutando unas 250 frases | work-1, que había escrito parte de la telemetría | Apto con reservas: 3 defectos altos, 3 medios y 8 bajos | Corrigió los altos y medios con prueba. El orquestador los revisó y quitó una regresión: «No lo toques y lee X» prohibía X |

La sexta encontró lo más grave: PODA daba por limpia una auditoría que confesaba no haber terminado, y «Bajo ningún concepto leas X» no retiraba el permiso. Los ocho bajos están en `auditoria-6.md`, sin tocar.

**Permisos (#866).** Las rondas encontraban siempre otra frase rara. Se dejó de añadir casos: toda frase libre pasa por una sola función, `restricts`, y lo que pone una condición, una parte, un plazo o una espera se pregunta. Preguntar de más es deliberado.

**Justificado sin cambio:**

- Un trabajo que solo responde «Done.» no cuenta como conclusión.
- Una prueba con el mismo nombre que un archivo que existe se toma por «archivo sin pruebas».
- Un proceso que acabó con error, aunque además quede incompleto, sigue contando como fallo.
- Entre pedir un puerto libre y usarlo, otro programa puede ocuparlo. Solo afecta a la prueba.

**Por qué se agotaron las 12 delegaciones de la misión integral:** 9 fueron de implementación, 2 de ellas cortadas y rehechas; 2, auditorías; 1, revisión y validación. Quedó sin hacer auditar lo último y repetir la validación.

**Conciliación con el uso real:**

| Lo que decía PODA | Lo que pasó | Origen |
| --- | --- | --- |
| work-2: 8 de 8 bien | Sus dos últimas ejecuciones las cortó su proveedor tras tres reintentos | Defecto de la versión que corría; corregido en local |
| 0 hallazgos en dos auditorías | 26 y 27 | No leía `·` como separador; corregido en local |
| 37 problemas | 5 atribuidos, 27 sin atribuir y 5 del orquestador, de siete auditorías antiguas | Correcto, pero sin desglosar |
| 0 verificados | Faltaban las huellas de los archivos y el alcance de 39 pruebas | Límite de lo ya registrado; ahora se guardan |
| Sin correcciones | Ese dato cuenta correcciones del usuario, no trabajo rehecho | Falta un campo `replaces` |
| 62 % de espera | Unión de intervalos, sin doble cuenta: 10.133 de 16.400 s | Correcto. Qué parte era evitable no se puede demostrar |

El reemplazo de work-2 lo eligió el orquestador, porque work-3 estaba libre; PODA no. De los 36 archivos que tocó, 8 ya los había tocado work-2. Cuánto contenido se rehízo no se puede medir. No se sabe si ese proveedor sigue fallando.

**Agentes y consumo del cierre:**

| Trabajo | Agente | Tiempo | Tokens nuevos / caché / salida | Coste API |
| --- | --- | ---: | --- | --- |
| implementación | work-3 | 1427 s | 384k / 21,4M / 115k | — |
| implementación | work-1 | 1494 s | 294k / 19,5M / 129k | — |
| auditoría 1 | audit-1 | 291 s | 65k / 853k / 9k | sin dato |
| implementación | design-2, desviado a Claude Opus | 1104 s | 264k / 3,3M / 49k | — |
| auditoría 2 | audit-1 | 520 s | 144k / 3,0M / 16k | sin dato |
| implementación | work-1 | 1005 s | 224k / 12,8M / 97k | — |
| implementación, cortado casi al final | work-3 | 1290 s | 561k / 18,6M / 86k | — |
| auditoría 3 | audit-1 | 613 s | 435k / 9,2M / 13k | sin dato |
| implementación | work-1 | 1638 s | 260k / 19,9M / 104k | — |
| auditoría 4 | audit-1 | 298 s | 95k / 1,4M / 11k | sin dato |
| auditoría 5 | audit-2 | 860 s | 432k / 2,1M / 138k | sin dato |
| revisión 6 y validación | work-1 | 3159 s | 235k / 29,5M / 137k | — |

### A.8 Cierre definitivo (2026-12-29)

Encargo vigente de #863: revisar lo cambiado desde la sexta revisión y lo que quedaba sin leer de los cinco archivos grandes, corregir lo que impida cerrar, ejecutar las pruebas del sandbox y preparar los commits.

**Lectura de los cinco archivos grandes.** Cada uno, entero y por alguien que no lo había escrito:

| Archivo | Líneas leídas | Quién | Después |
| --- | --- | --- | --- |
| `delegate-server.ts` | 4446 de 4446 y, corregido, 4466 de 4466 | audit-2 | Defectos corregidos |
| `orchestrator.ts` | 1130 de 1130 y 1135 de 1135 | audit-2 | Apto |
| `task-recovery.ts` | 3873 de 3873 y 3889 de 3889 | audit-5 y audit-2 | Defectos corregidos |
| `manos.ts` | 1359 de 1359, dos veces | audit-5 y audit-2 | Apto |
| `conversation.ts` | 4228 de 4228 y 4301 de 4301 | consult-2 y audit-2 | Defectos corregidos |

audit-2, audit-5 y consult-2 solo leyeron: no ejecutaron nada, y cada hallazgo suyo se contrastó con el código antes de tocarlo. Los permisos, la telemetría y todo lo corregido los revisó audit-1, que sí reproduce lo que afirma.

**Rondas:**

| Ronda | Quién | Veredicto | Después |
| --- | --- | --- | --- |
| 7 | audit-1, audit-2, audit-5 y consult-2 | No apto | Corregido con prueba o justificado |
| 8, lo corregido en la 7 | audit-1 y audit-2 | No apto, 21 reproducidos por audit-1 | Uno no era defecto y otro espera; el resto, corregido |
| 9, lo corregido en la 8 | audit-1 | No apto: 13 que impedían cerrar y 3 que podían esperar | 15 corregidos, 1 espera |
| 10, lo corregido en la 9 | audit-1 | No apto: 4 de los 13 seguían en alguna variante | Corregidos con prueba, más otra tanda de frases propia |
| 11, lo corregido en la 10 | audit-1 | No apto: los 4 resueltos, 5 grupos nuevos que impedían cerrar y 3 que podían esperar | Los 8, corregidos |
| 12, lo corregido en la 11 | audit-1, con una muestra de 125 frases fijada antes de probar | No apto: lo anterior resuelto y otros 4 que impedían cerrar | Corregidos con prueba. La revisión de esa corrección es la ronda 13 (A.9) |

**Qué enseñaron:**

- **Retirar un permiso fallaba más que darlo.** «Basta de X» o «Revoco X» no hacían nada, y no lo decían. Ahora vale la misma regla que para conceder: si la tarea ya puede leer una fuente y una frase va en su contra o es muy corta, y PODA no la entiende, pregunta.
- **Un permiso guardado por una versión anterior no se retiraba**, aunque la pantalla dijera que sí: PODA calculaba su nombre en vez de mirarlo.
- **«Veredicto: no concluyente» contaba como auditoría limpia** si después decía «sin hallazgos».
- **De un archivo de más de 64 MB solo se mira el principio**, así que su huella ya no verifica nada.
- **Un mensaje escrito a mitad de turno salía sin las restricciones** si la tarea desaparecía antes. Ahora vuelve al editor.
- **Buscar otra frase que falle no termina nunca.** Se cambió lo que pasa cuando PODA no entiende: una pregunta solo concede si es claramente sobre la fuente, y una frase contra los repositorios pregunta, sea corta o larga.
- **Con las auditorías eso no basta.** Un auditor puede dudar de mil maneras, y en dos muestras nuevas las reglas de texto solo reconocieron la mitad. Se le dijo entonces cuándo no podía escribir «No problems found.»; en A.9 se cambió por una línea exacta y se probó con auditores reales.
- **Endurecer una regla destapó una prueba** (`local-replay`) que daba por verificada una auditoría sin constancia de lo que leyó. Se cambió su ficha y se añadió el caso contrario.

**Los ocho hallazgos bajos de la sexta revisión:**

| # | Hallazgo | Destino |
| --- | --- | --- |
| 1 | «No leas A y te autorizo a leer B» perdía B | Corregido |
| 2 | Aviso engañoso de «solo esta vez» | Siguiente versión |
| 3 | Una orden citada no pregunta | No es un defecto |
| 4 | «Reading A is forbidden» | Corregido |
| 5 | Etiqueta de un trabajo sin archivos cambiados | Siguiente versión |
| 6 | Hallazgo numerado y sin gravedad | Siguiente versión |
| 7 | Causa de un corte con «reset» o 503 | Siguiente versión |
| 8 | «Apto con reservas» contaba como limpia | Corregido |

Lo que espera está en `pending-work.md`.

**Pruebas que antes no se ejecutaban.** Las 22 del sandbox de Windows se ejecutan con el ejecutable compilado de esta misma revisión. Siguen sin ejecutarse, cada una por su motivo: Docker, enlaces de Windows, POSIX y Linux. El recuento está en `cierre.md`.

**Consumo antes de la décima ronda** (el resto, en `cierre.md`):

| Trabajo | Agente | Tiempo | Tokens nuevos / caché / salida |
| --- | --- | ---: | --- |
| ronda 7, permisos y telemetría | audit-1 | 475 s | 146k / 4,0M / 13k |
| ronda 7, dos archivos | audit-2 | 625 s | 378k / 3,2M / 87k |
| ronda 7, dos archivos | audit-5 | 1112 s | 186k / 3,9M / 94k |
| ronda 7, un archivo | consult-2 | 1173 s | 549k / 7,9M / 107k |
| implementación | work-3 | 704 s | 205k / 7,8M / 74k |
| implementación, cortada por límite de salida | work-1 | 1051 s | 77k / 758k / 173k |
| ronda 8 | audit-1 | 556 s | 112k / 4,1M / 18k |
| ronda 8 | audit-2 | 896 s | 697k / 5,7M / 134k |
| ronda 9 | audit-1 | 508 s | 131k / 5,0M / 15k |

### A.9 Consolidación (2026-12-29)

Encargo: que otro revise la última corrección, repetir las muestras, probar con auditores reales, resolver el acceso por un servidor MCP con otro nombre y, si todo sale bien, hacer nueve commits locales.

| Ronda | Quién | Veredicto | Después |
| --- | --- | --- | --- |
| 13, permisos y veredicto de auditorías | audit-1 | No apto, 10 defectos | Corregidos con prueba |
| 14, lo corregido en la 13 | audit-1 | No apto: 9 de 10 resueltos y 7 nuevos | Corregidos con prueba |
| 15, lo corregido en la 14 | audit-1 | No apto: 5 de 7 resueltos y 6 señalados | 5 corregidos y 1 rechazado con motivo |
| 16, los caminos completos | audit-1 | No apto: 4 de 5 resueltos y 3 nuevos | Corregidos con prueba |
| 17, lo corregido en la 16 | audit-1 | No apto: 2 de 4 resueltos y 5 señalados | 4 corregidos y 1 rechazado con motivo |
| 18, lo corregido en la 17 | audit-1 | No apto: 1 de 4 resuelto y otras variantes de los otros 3 | Corregidos por su regla, con una matriz de nombres por formas de escribirlos (hoy, 7 por 55) |
| 19, lo corregido en la 18 | audit-1 | No apto: 3 de 4 resueltos y 5 señalados | 3 corregidos, 1 rechazado con motivo y 1 espera |
| 20, lo corregido en la 19 | audit-1 | No apto: 1 de 3 resuelto y 2 señalados | Corregidos con prueba. El orquestador encontró además otro caso más corriente: el nombre al principio de una línea en un JSON metido dentro de texto |
| 21, sobre un árbol ya validado | audit-1 | No apto: 2 de 2 resueltos y 2 nuevos, ambos de fuentes retiradas | Corregidos con prueba: ruta de Windows dentro de un JSON y nombre destacado solo en parte (`acme/**lib**`) |
| 22 a 25 | audit-2 | No apto | En A.10 |

La 21 gastó la última delegación del turno. Como no fue favorable, no se hicieron entonces los commits. Quedó por leer lo escrito después, que revisó la A.10:

- `task-sources.ts`: `read`, `bare`, `EDGES`, `names`, `isName`.
- `audit-evidence.ts`: `markOf` y `hashOfResult`. La suite completa, con la máquina cargada, encontró que `git diff` lee el archivo más de una vez: si otro lo escribe en medio, su línea `index` y su texto son de contenidos distintos. Ahora se comprueba que nadie lo haya tocado entre medias.

**Rechazado con motivo:**

- Que `look` no enseñe un repositorio permitido porque su texto cite al retirado. Esa petición la hace PODA a una dirección exacta y sabe que no viene del retirado.
- Que una tarea no quede verificada si un agente dejó un contenido y ahora hay otro. Lo que se auditó es lo que hay ahora, y eso dice el estado de la tarea. El trabajo de ese agente no queda verificado.
- Que no valga una respuesta que solo contiene la línea, con espacios delante. Si es todo lo que dice el auditor, la está afirmando.

**Auditorías: ya no se interpreta si una revisión es limpia.** De 20 informes dudosos, 10 salían limpios. Ahora PODA pide una línea exacta y nada más (al principio valía al final de un informe, A.10); si no, la auditoría no concluye. Además, una a la que PODA no entregó ningún cambio nunca cuenta como limpia, y un archivo que solo se le nombró nunca queda verificado. Tampoco si se auditó un commit y el archivo ha cambiado después, ni si alguien lo escribía mientras se preparaba la auditoría.

| Auditor real | Encargo | Qué registró PODA |
| --- | --- | --- |
| audit-4 | Dejar un archivo sin leer a propósito | No concluyente; no verifica nada |
| audit-5 | Revisión completa y correcta | No concluyente, porque la PODA abierta era anterior a la regla. Con el código nuevo, la misma respuesta es limpia |
| audit-2 | Un archivo con un defecto plantado | Lo encontró; dos problemas contados. El de gravedad baja no se cuenta, por diseño |

**Servidor MCP con otro nombre (criterio 02 de #866).** Reproducido con uno ficticio: retirado el permiso, seguía llegando a la fuente. Ahora cada llamada por el armario se comprueba con la tarea antes de pedir y al recibir, también en un agente que ya trabaja, en los errores y en las memorias. En una tarea con fuentes, un servidor que puede ir por el armario ya no se entrega directamente.

**Lo que PODA no puede vigilar:**

- las herramientas de red propias de cada CLI y los servidores de su configuración;
- un servidor sin armario posible, entregado antes de la retirada;
- un servidor que no nombra la fuente ni al pedir ni al responder, o que la nombra de una forma irreconocible.

El criterio solo se cumple entero si el usuario acepta esos límites.

**Las muestras, el consumo y el resultado final** están en `cierre.md`.

### A.10 Commits locales y auditoría con otro modelo (2026-12-29)

El usuario autorizó los nueve commits sin esperar a la última revisión. Se hicieron con el árbol validado, sin subirlos. Después, audit-2 (Helium, que no escribió nada de lo revisado) leyó solo lo pendiente. No ejecuta código: el orquestador reprodujo los hallazgos que se corrigen aquí o quedan abiertos con gravedad media o alta.

| Ronda | Alcance | Veredicto | Después |
| --- | --- | --- | --- |
| 22 y 23 | Informe contradictorio, huella de una auditoría y servidor con otro nombre | No apto | Corregido con prueba |
| 24 y 25 | Lo corregido en la 22 y la 23 | No apto: 1 alto, 3 medios y bajos | **Sin corregir**, por la regla acordada de no abrir otro ciclo |

**Corregido tras la 22 y la 23:**

- **Informe contradictorio.** Seis informes que contaban un defecto y acababan con la línea exacta salían limpios. Ahora la respuesta entera tiene que ser esa línea. Se borraron unas 170 líneas de expresiones que intentaban entender el resto.
- **Huella de una auditoría.** Cada trozo se comprueba contra el nombre de su archivo, y de varios commits manda el último en el historial.
- **Tarea verificada.** No lo está si no cambió nada, ni si un agente que escribía falló sin que se sepa qué dejó.
- **Fuente retirada.** Se reconoce en más formas: etiquetas, enlaces, entidades HTML, escapes de Markdown, y carpeta y nombre en campos separados. `corp_acme/lib` ya no se confunde con `acme/lib`. Si la tarea no se puede leer, no arranca ningún agente.
- **Tiempo.** Un texto hostil de 100 KB tardaba 19,7 s; ahora, 6 ms.

**Defectos que quedaron abiertos entonces** (los altos y medios se corrigieron en A.11). Ya estaban en los nueve commits; ninguno lo introdujo la corrección:

| Gravedad | Qué pasa | Dónde |
| --- | --- | --- |
| Alta en macOS y Linux | Un archivo retirado cuya ruta empieza por `/` no se reconoce si delante hay una palabra, un guion o un número: «Read /home/ana/notas/nuevo.txt», `cat /home/…`. `flat` quita el espacio de delante de la barra y `names` lo toma por otra ruta. Con `C:\…` y con repositorios sí se reconoce | `task-sources.ts` |
| Media | Tampoco si la carpeta acaba en barra y el nombre va en otro campo del mismo texto: `dir: C:\notas\` y `file: nuevo.txt` | `task-sources.ts`, `flat` y `names` |
| Media | En una respuesta, un nombre con escapes de Markdown en su propio campo (`my\_lib`), con tildes detrás de `file=`, o con la clave en negrita (`**Owner:** acme`) no se reconoce. En la petición sí | `task-sources.ts`, `withdrawnInAnswer` |
| Media | Si la parada de un agente que escribe no se confirma, una auditoría limpia de lo demás verifica la tarea, aunque ese agente pueda seguir escribiendo | `delegate-server.ts`, `taskCurrentChanges` |
| Baja | Un binario nuevo de más de 1 MB cuenta como archivo largo y no como no enseñado. No queda verificado | `audit-evidence.ts`, `newFileChunk` |
| Baja | Un nombre con comillas o barras, solo posible fuera de Windows, no se comprueba contra su trozo | `audit-evidence.ts`, `chunksOf` |
| Baja | Con un permiso de una vez ya gastado, el rechazo de un servidor sale sin decir de qué fuente es | `delegate-server.ts` |

**Cómo se corregirían.** Los de reconocimiento comparten una causa: se busca un nombre dentro de texto libre, y siempre hay otra forma de escribirlo. En lugar de seguir añadiendo formas conviene decidir la regla: tras una retirada, no usar en esa tarea ningún servidor que no sea del propio proyecto. Es más estricto y no depende de cómo se escriba el nombre. El del agente sin parada confirmada pide guardar que su final se desconoce, distinto de un trabajo que el proveedor cortó y cuyos archivos sí se saben.

### A.11 Actualizador, compatibilidad y defectos pendientes (2026-12-30)

Encargo: auditar el actualizador, actualizar Node, Git y GitHub CLI de forma controlada, repetir la compatibilidad con proveedores simulados y cerrar lo que A.10 dejó abierto. El resultado de la suite, los commits y el consumo están en `cierre.md`; la evidencia de antes y después, en `tmp/actualizador-2.6.0/`.

**Actualizador (#871).** Los cuatro casos del encargo:

| Caso | Causa | De quién es | Ahora |
| --- | --- | --- | --- |
| OpenCode 2.7.0 ofrece 2.7.0 | PODA ofrecía «reparar» una CLI no operativa aunque no hubiera versión nueva | PODA | Corregido: no se ofrece ni se instala una versión igual, anterior, no comparable o preliminar sobre una estable |
| OpenCode, no operativo por 60 s | Informe guardado de una comprobación que se pasó de tiempo. Hoy pasa 12 de 12 en 11 s. La causa de aquel corte no se reprodujo | Sin demostrar | Un corte por tiempo sale como «dudoso», con su fecha. Caduca si cambian la versión, el binario o las comprobaciones |
| Qwen termina con código 0 | No llega a pedir nada al proveedor (0 peticiones, 0 respuestas) y lo cuenta como éxito, con `fetch failed` | Qwen 0.14.5. Que influya Node 26 es una hipótesis | Sigue sin servir. PODA dice por qué, sin copiar la salida |
| Pi, operativo | Correcto: 11 de 11 con el binario instalado | — | Se dice que es como agente |

Lo demás corregido:

- Las versiones se comparan según SemVer 2.0, también las preliminares y las de cuatro números.
- Se distinguen seis formas de no arrancar.
- Una candidata de la que solo se miró la ayuda nunca es «compatible».
- Justo antes de instalar se lee la versión que hay. Una lista de hace horas podía bajar de versión a una CLI ya actualizada en otra terminal.
- Después de instalar se comprueba la versión y, si la CLI tiene comprobación local, que funcione. Si falla, dice qué versión quedó y la orden para volver.
- El motivo de un fallo es un nombre conocido o un texto fijo: nunca la salida del instalador, que puede llevar rutas o sesiones.

**Ninguna CLI está comprobada como orquestador.** Command Code, `mcode`, Antigravity y Kimi no tienen comprobación local. PODA no vuelve atrás por su cuenta: enseña la orden.

**Node, Git y GitHub CLI: sin actualizar.** Están instalados para todo el equipo, la sesión no es de administrador y PODA funciona sobre Node. Las órdenes, las comprobaciones y la vuelta atrás están en `tmp/actualizador-2.6.0/actualizar-windows.md`.

**Fuentes retiradas (#866).** Se dejó de buscar el nombre en el texto. Con algo retirado, un servidor solo sigue si se demuestra qué es, por lo que arranca de verdad:

| Servidor | Repositorio retirado | Archivo retirado |
| --- | --- | --- |
| codegraph auténtico | Sigue, solo sobre este proyecto y por el armario | Igual |
| context7 oficial | Suspendido | Sigue |
| Cualquier otro, también GitHub y las memorias | Suspendido | Suspendido |

La decisión se comprobó con la configuración real de cinco CLI, sin arrancar los servidores. El resto, con servidores ficticios. Los tres defectos de reconocimiento de A.10 ya no pueden ocurrir por esta vía: un servidor suspendido no recibe la petición.

Lo que PODA no puede garantizar:

- las herramientas propias de cada CLI y los servidores de su configuración;
- lo que un agente en marcha ya recibió directamente: PODA dice cuáles son, pero no se los quita;
- que un paquete con el nombre oficial, puesto a mano en el disco, sea el oficial: la identidad es el paquete que declara como suyo el programa que arranca.

**Escritor sin parada confirmada (#872).** La tarea no queda verificada mientras un agente que escribe pueda seguir vivo. Se cierra cuando no queda ninguno de sus procesos, ni el agente ni quien lo lanzó. Como no se sabe qué escribió después, entonces solo verifica una prueba de todo el proyecto. Si PODA se cerró antes de saber el identificador de esa ejecución, la tarea no podrá verificarse: hay que seguir en una nueva.

**Los tres fallos intermitentes (#874)** eran del producto, no de las pruebas. No se amplió ningún plazo de prueba:

| Fallo | Causa | Ahora |
| --- | --- | --- |
| Tres procesos escribiendo a la vez | El segundo de espera se gastaba aunque el turno avanzara | Cuenta por cada dueño, con tope de 5 s. Con todos los núcleos ocupados, de 11 de 15 rondas con pérdidas a 0 de 15; con 24 procesos de carga, 1 de 15 (2 de 1125 eventos, avisados) |
| Una parada contada como «terminó solo» | Si se agotaba el tiempo, no constaba que el proceso ya había muerto por la parada | Se anota al terminarlo. Y uno que terminó por su cuenta ya no cuenta como parado |
| El broker no dejaba escrito su cierre | Un lector con el archivo abierto impedía reemplazarlo: 12 de 12 | Lo reintenta hasta 2 s antes de salir. No está demostrado que fuera la espera que venció en la suite |

**Auditoría independiente:**

| Quién | Alcance | Hallazgos | Después |
| --- | --- | --- | --- |
| audit-1, ejecutando | Actualizador, paradas y broker | 6 | 6 corregidos con prueba |
| audit-2, solo leyendo | Fuentes, escritores y bloqueo | 6, con varios casos cada uno | Corregido lo confirmado en el código; el resto, abajo |
| audit-1, ejecutando | Las correcciones de las dos anteriores | 5; uno lo introdujo una de ellas | Corregidos con prueba. No se abrió otra ronda: esta última corrección no la ha revisado otro |

De audit-2 no se cambió:

- **Que una auditoría no baste tras un escritor cerrado tarde.** Es a propósito: nadie sabe qué archivos tocó.
- **Un registro que dice «falló» y no tiene ningún proceso** cierra al escritor. Se toma por un agente que no llegó a arrancar; no se vio ningún caso contrario, pero tampoco está demostrado.
- **Que el bloqueo pueda esperar sin fin** si aparece uno abandonado cada vez. Hace falta un proceso que muera en cada intento.

Las pruebas de lo que señaló audit-2 pasan con la corrección. No se vieron fallar antes una por una.

**Aviso «ahora puede leerlo» (comentario del 30-12 en #866).** Solo diagnóstico. Sale cuando la tarea ya tiene el permiso y una frase va en su contra, pone una condición o choca con una prohibición. Preguntar ahí es a propósito. Lo que falla es el texto: no dice qué frase lo provocó, y la opción de permitir no aclara que deja el permiso como estaba. No es una regresión de esta misión. Propuesta en `pending-work.md`.

**Privacidad.** Los cuatro documentos señalados, y otros cuatro que llevaban lo mismo, ya no tienen rutas del usuario, sesiones ni identificadores de tareas. No había claves ni correos personales: las dos coincidencias eran `git@github.com`. Lo que se publica es una serie de commits nueva, sin esos datos (#864).

**Problemas de la propia PODA al usarla:**

- Un trabajador leyó 45 minutos sin escribir nada. PODA avisó del gasto, pero no de que no avanzaba.
- `consult-1`, pedido como Codex, respondió Claude sin avisar, y lo cargó a otra cuenta.
- `consult-4` no arranca si se le entrega codegraph.
- Los avisos de «posible bucle» fueron falsos: eran ediciones seguidas del mismo archivo.
- Una auditoría que lista «cambios» se toma por una revisión de diferencias y queda limitada a unos 20.000 caracteres.
- El orquestador no tiene forma de ejecutar git ni de medir: lo hizo con pruebas temporales que se borran solas.

### A.12 Cierre operativo (30-12)

Parte de los 18 commits anteriores, sin tocarlos. Las cifras finales están en `cierre.md`.

**Identidad de modelos (#868, #872).** `consult-1`, pedido como Codex, corrió con Claude por una palabra del encargo: «autorizada» subió el nivel de datos a crítico, y en la flota `critico` ese puesto es de Claude. No fue la cuota, ni un relevo por fallo, ni un error de la telemetría: el registro decía la verdad. Podía pasarle a cualquier trabajador, consultor o auditor. El orquestador no usa flotas y no le afecta.

- Si el puesto pedido va a correr con otra CLI u otro modelo, PODA lo dice **antes** de gastar y espera a que se repita el encargo. Quien pide una CLI concreta nunca recibe otra.
- La lista de agentes, su disponibilidad y sus servidores se calculan con el perfil que correrá de verdad. Por eso no arrancaba `consult-4`: se le ofrecía codegraph según la CLI de la lista, y corría otra.
- Cada ejecución guarda lo pedido, lo efectivo, la flota y el modelo que la CLI dice haber usado.

**Aprendizaje (#872).** Los cero trabajos verificados tienen dos partes. El historial empieza el 20-12 y solo guarda qué leyó cada auditoría desde el 29-12: lo anterior no se puede verificar, y no se ha tocado. Pero también había defectos actuales, ya corregidos:

| Qué lo impedía | Ahora |
| --- | --- |
| Una sola auditoría tenía que cubrirlo todo; con más de unos 22.000 caracteres de cambios no cabía | Cuenta la unión de varias auditorías limpias sobre el contenido vigente |
| El trabajo ya guardado en un commit no tenía cambios que enseñar | Se audita nombrando el commit |
| Un archivo borrado no dejaba huella | Consta como borrado y se puede verificar |
| La palabra «cambios» recortaba la auditoría o impedía lanzarla (17 veces) | Solo un diff o un commit pedido de forma expresa |
| Una prueba más larga que la llamada no llegaba a constar | Sigue en segundo plano y se recoge su resultado |

El camino completo, del trabajo a «verificado», queda probado con 19 casos, incluidos reemplazos, dos autores en un archivo, auditorías parciales y ediciones posteriores.

**Progreso (#872).** Los avisos falsos de bucle salían de comparar la orden recortada: dos ediciones distintas parecían iguales. Ahora se compara entera. PODA cuenta lecturas y ediciones, y avisa cuando un agente que debe escribir solo ha leído durante mucho rato. No lo para, y no gasta modelo en vigilarlo.

**Pruebas largas.** `idu_do` ya no pierde una suite que dura más que la llamada: a los 200 s la deja en segundo plano y se consulta con `wait`, `check` o `stop`.

**Actualizador (#871, #834).** El detalle está en `cli-events.md`.

| Síntoma en Qwen | De quién era |
| --- | --- |
| No reanudaba | De PODA: cada ejecución estrenaba carpeta y Qwen no encontraba su sesión |
| 6600 y 120 tokens frente a 4800 y 160 | De PODA y de su proveedor simulado: la caché se sumaba dos veces, y la petición extra de memoria gastaba una respuesta del guion |
| 0.14.5 no hace ninguna petición | De Qwen: su librería de red no funciona con Node 26 |
| 0.35.0 no ofrece `idu_do` en la primera petición | De Qwen: conecta los servidores después de empezar. Por eso es solo parcial como orquestador |

La bajada de 44 a 41 componentes no era una pérdida: `winget` solo enumeraba lo actualizable, y Node, Git y GitHub CLI dejaron de salir al ponerse al día. `idu-pi updates --check --orchestrator` comprueba aparte ese papel.

**Correcciones que estaban sin auditar (#866, #872).** Otro modelo revisó `packageOf`, `context7Proof`, `releaseOwnLock`, `installedVersionOf` y `strikeOnUnix`, y encontró 13 defectos. Los límites de #866 de A.11 siguen en pie.

**Auditoría:**

| Quién | Alcance | Hallazgos | Después |
| --- | --- | ---: | --- |
| audit-1 | Las cinco correcciones anteriores | 13 | Corregidos |
| audit-2 | Lo mismo | — | Su informe de 58 KB no llegó entero y no se cuenta |
| audit-1 | Fases 1 a 5 | 10 | Los 10 corregidos, con prueba |
| audit-2 | Fases 1 a 5 | 20 | Corregidos, salvo los límites de abajo |

La última corrección la revisó el orquestador, no otro auditor. Para compensarlo, se deshicieron 16 correcciones una a una: su prueba detectó las 16.

**Límites que quedan:**

- En `mcode`, Kimi y Antigravity no se sabe si los tokens de entrada incluyen la caché. PODA los suma, y puede contar de más.
- Un `.npmrc` o `bunfig.toml` puede cambiar de dónde se descarga context7 sin que PODA lo vea.
- Dos procesos pueden coincidir al soltar el bloqueo de una tarea en una ventana de tiempo mínima.
- Las memorias automáticas de Qwen siguen activas, aisladas por sesión. Su credencial se enlaza, no se copia.
- Un agente que termina diciendo que espera a otro se da por terminado.
- Si la configuración no clasifica sus flotas por nivel de datos, PODA no puede aplicar el nivel mínimo.
- El paso de la sesión de Qwen desde el gestor de procesos no tiene prueba propia.

**Problemas de la propia PODA al usarla:** en la lista salía una CLI y corría otra (`work-2`, `audit-2`); un informe demasiado largo no se podía leer; no hay forma de hablar con un agente en marcha; y mientras uno escribe, el orquestador no puede editar ni probar. La primera suite completa encontró seis fallos que ningún agente había comunicado. La segunda encontró otro, de una corrección posterior: una app bien actualizada podía salir como fallida.

### A.13 Serie publicada (30-12)

Los commits locales no se podían subir: su historial tenía rutas, identificadores de sesiones y lecturas de cuota. La serie se rehízo sobre `main` con el mismo código, y los documentos se limpiaron antes de cada commit.

| Orden | Rama | Qué lleva |
| ---: | --- | --- |
| 1 | `fix/874-procesos-de-windows` | Leer bien la lista de procesos de Windows |
| 2 | `fix/870-secretos-fuera-de-registros` | Secretos fuera de memoria, registros y armario |
| 3 | `feat/867-continuidad-fuentes-y-cuentas` | Continuidad, permiso de fuentes, cuentas y eventos por CLI |
| 4 | `fix/882-procesos-propios` | Cerrar y limpiar solo lo propio |
| 5 | `fix/872-evidencia-de-verificacion` | Qué hace falta para constar como verificado |
| 6 | `feat/871-actualizador` | Actualizador y comprobación como orquestador |
| 7 | `fix/866-aislar-fuentes-retiradas` | Servidores suspendidos tras una retirada |
| 8 | `fix/868-agente-pedido-y-efectivo` | Que corra el agente pedido, o que se diga antes |
| 9 | `docs/874-candidata` | Estos documentos; es la punta de la serie |

- **Por qué la tercera es tan grande:** se intentó partir en cuatro, y las tres primeras partes dejaban entre 8 y 17 pruebas en rojo.
- **CI:** solo corre en los PR contra `main`. En los demás, la evidencia es la suite local de cada rama, que figura en su PR.
- **#882:** PODA avisó de que un agente había cerrado procesos ajenos. Eran órdenes suyas que su CLI había pasado a segundo plano. Sí era real que, tras negársele `taskkill`, lo consiguió por PowerShell. Lo corregido y sus límites están en `process-ownership.md`.

---

Lo que sigue es el piloto del 28 de diciembre, tal como quedó.

## 1. Objetivo

Usar PODA para comprobar y corregir PODA. Alcance: issues #864, #865 y el piloto de #872. #863 (plan maestro) y #795 son contexto; el resto del plan sigue pendiente.

**Fuentes no leídas:** las cinco issues. PODA rechazó `look` sobre `github.com/Idubox/PODA`: «el usuario no lo ha pedido en esta tarea», aunque el encargo dice «Consulta las siguientes issues» con sus direcciones. No se rodeó con un agente. #865 se trabaja con los hallazgos copiados en el encargo; lo que #864 y #872 digan además de eso **no se ha comprobado**. Se desbloquea con `/fuentes permitir https://github.com/Idubox/PODA`.

## 2. Estado inicial

| Dato | Valor |
| --- | --- |
| Rama y base | `chore/release-2.6.0` en `232f31f`, índice vacío |
| Cambios sin commit | 92 archivos: 52 modificados (+4808 −659), 40 nuevos, 0 borrados |
| Compilación | `tsc --noEmit` sin errores (ejecutado por work-3) |
| Incompleto declarado | Una prueba `todo`: `test/poda-memory-references.test.ts:123` (CONTINUIDAD-2028, espera autorización) |
| Residuos, sin borrar | `dist/test/zz-incident-{a,b,c,d}.test.js` sin fuente; carpeta `-p/` vacía en la raíz |
| Agentes activos al empezar | Ninguno de esta conversación. Dos `poda-bin.js` vivos: puede haber otra ventana de PODA abierta sobre el mismo proyecto |

### Grupos de cambios

| Grupo | Archivos |
| --- | ---: |
| Aislamiento y eventos de CLI | 10 |
| Continuidad, recuperación y mensajes en vivo | 25 |
| Enrutamiento, capacidades, fuentes y armario | 21 |
| Memoria, secretos y Engram | 10 |
| Cuotas, gasto y telemetría | 21 |
| Documentación transversal | 4 |
| Higiene de pruebas | 1 |

`conversation.ts` y `delegate-server.ts` mezclan varios grupos: no se pueden separar en commits por archivo entero. Las fechas de los cambios van del 27 al 28 de diciembre; la autoría no consta y no se atribuye.

## 3. Tareas

| Id | Tarea | Estado | Responsable | Archivos |
| --- | --- | --- | --- | --- |
| T0 | Base recuperable e inventario | Verificada | work-3 | `tmp/estabilizacion-2.6.0/` |
| T1 | Cuestionar el diseño de A1a y A1b | Hecha | consult-3 | solo lectura |
| T2 | A1b: historial (14, 15) y contrato de operaciones | Verificada, sin commit | work-1, corregida por el orquestador | `task-recovery.ts`, `conversation.ts`, `test/poda-history-integrity.test.ts` |
| T3 | A1a: operaciones (06, 04, 09) | Verificada, sin commit | work-3, corregida por el orquestador | `manos.ts`, `delegate-server.ts`, `test/poda-operation-integrity.test.ts` |
| T4 | Auditoría independiente | Cerrada: dos rondas y una revisión acotada | audit-1 | solo lectura |
| T5 | Validar la orquestación | Hecha; lo que falta está en la sección 7 | orquestador | este documento |
| T6 | Suite completa por lotes | Hecha: 230 de 230 archivos | orquestador y work-3 | `test/poda-need-prediction.test.ts`, `test/poda-stabilization-953.test.ts` |
| T7 | Borradores para las issues, sin publicar | Hecha | orquestador | `estabilizacion-2.6.0-issues.md` |

## 4. Causas demostradas

| Hallazgo | Causa en el código de partida |
| --- | --- |
| 06 | `delegate-server.ts:2735`: `mark("started")` ignora el resultado de `appendEvent`, y la edición sigue |
| 04 | `delegate-server.ts:2732`: el archivo solo se guarda al completar; no hay estado previo |
| 09 | `delegate-server.ts:2737`: todo error es `failed`. `task-recovery.ts:977`: todo `failed` sin repetición segura se describe como resultado desconocido. `delegate-server.ts:2742`: un test rechazado, que no se ejecutó, cuenta como comprobación fallida |
| 14 | `task-recovery.ts:1572-1622`: ante un checkpoint ilegible se activa la tarea abierta más reciente; un bloqueo pasajero de Windows se trata igual y luego se sobrescribe; las entradas incompletas se descartan sin aviso o lanzan excepción (`:1635`, `:1639`, `:1856`) |
| 15 | `task-recovery.ts:1091`: toda línea ilegible se descarta sin aviso; si es `task_start`, desaparece la tarea |

## 5. Decisiones

| Decisión | Motivo |
| --- | --- |
| El inicio se registra tras validar y antes de la última relectura del archivo | Registrarlo entre la relectura y la escritura ampliaría la carrera con otra escritura (consult-3) |
| `appendEvent` dirá si el evento quedó en el log aunque falle el checkpoint | Hoy responde `ok:false` con el evento ya guardado; negarse a editar dejaría un inicio fantasma (consult-3) |
| Se guarda el hash previo y el esperado, no el contenido | Basta para comprobar qué pasó, y el contenido puede tener secretos |
| Nunca se repite solo, ni con el archivo como antes de la edición | El usuario pudo deshacerla a mano |
| Los `failed` antiguos siguen siendo inciertos | Se guardaron sin distinguir el motivo |
| Con varias tareas abiertas y sin saber la activa, no se elige ninguna | Es lo que pide el hallazgo 14 |
| Registrar antes de arrancar un agente que escribe queda fuera de A1 | Mismo defecto (`delegate-server.ts:3412`), con otra limpieza y más riesgo. Propuesto como A2 |

## 6. Pruebas

### Antes de modificar

| Ejecución | Resultado |
| --- | --- |
| Suite completa | **Sin resultado válido**: 554 s, por encima del límite de 540 s del lanzador. No dice qué falló |
| 13 archivos de continuidad, manos, fuentes y estabilización | 1 fallo, 117 s |

Fallo heredado: `poda-stabilization-953` «Codex: the installed CLI takes the orchestrator's launch…». Codex 0.180.0 no abre la sesión porque el servidor `idu_pi` que usa la prueba no responde y ahora es obligatorio. **Resuelto**: el simulador ya responde.

### Por qué la suite completa no terminaba

`poda-need-prediction` «armario property…» fallaba siempre y dejaba abierto su broker, así que la ejecución no acababa y el lanzador la cortaba sin decir qué había fallado. Dos defectos heredados, solo de la prueba:

1. El cierre estaba al final y no se alcanzaba al fallar. Ahora se registra antes que nada: el archivo pasa de 557 s sin mensaje a 25 s con la causa.
2. Esperaba 20.000 caracteres en total, y `fitArmario` (cambio anterior sin commit) da 20.000 de contenido más un aviso. `poda-read-sizes` fija lo segundo a propósito, así que se actualizó la prueba antigua. El código no cambió.

### Auditorías

| Ronda | Resultado |
| --- | --- |
| 1 | 9 hallazgos, todos válidos y corregidos |
| 2 | Una corrección parcial y 3 casos nuevos; el resto, confirmado. Los 4 restos se corrigieron con prueba |
| 3, solo sobre esos 4 restos | 1 correcto, 4 defectos en los otros tres. Corregidos con prueba. **Estas últimas correcciones no tienen otra auditoría** |

Tercera revisión: una edición cruzada con otra quedaba oculta; la copia `.pinned.jsonl` de versiones anteriores tapaba un final ilegible; `startTask` con un identificador ya usado repetía el número 1; `activeTaskId` vacío se detectaba, pero impedía volver a poner la tarea en uso. Las cuatro pruebas fallan al quitar su corrección. Sigue sin prueba propia que Manos quede apagado si un mensaje sale sin paquete.

Restos de la ronda 2, con la prueba en rojo al quitar cada corrección y en verde al ponerla:

- Un mensaje de recuperación salía sin sus restricciones si la tarea no se podía leer en ese momento. Ahora no sale y se dice.
- Una edición posterior del mismo archivo no se tenía en cuenta si ya no estaba en las 40 operaciones del checkpoint. Ahora se busca en el log.
- Con el final del log ilegible se repetía un número de evento. Ahora no se escribe.
- `activeTaskId` vacío no se trataba como daño.

La primera prueba del tercer caso era débil: fallaba por otro motivo. Se rehízo hasta reproducir el número repetido.

### Después: suite por lotes

230 archivos, cada uno en al menos un lote sin fallos. No es una única ejecución, y los lotes con repeticiones no se suman.

| Lote | Archivos | Pruebas | Pasan | Fallan | Omitidas | Quién |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `agy-bridge` a `ecosystem-disk-index` | 20 | 257 | 257 | 0 | 0 | orquestador |
| `ecosystem-disk-map-s9` a `leftover-servers` | 20 | 208 | 204 | 0 | 4 | orquestador |
| `lightweight-core` a `poda-codex-contract` | 20 | 309 | 308 | 0 | 1 | orquestador |
| Continuidad, manos, fuentes e integridad | 15 | 256 | 255 | 0 | 0 (1 `todo`) | orquestador |
| `poda-codex-exec` a `poda-memoria` | 15 | 193 | 193 | 0 | 0 | work-3; salida comprobada |
| `poda-mission-metrics` a `p04-3-a-3` (+4 repetidos) | 19 | 182 | 181 | 0 | 1 | orquestador |
| `p04-3-a-4` a `p07-5-continuity-evaluator` | 20 | 148 | 129 | 0 | 19 | orquestador |
| `p07-5-economic-continuity` a `reasoning-wire` | 20 | 136 | 99 | 0 | 37 | orquestador |
| `p07-5-recovery-fold` a `poda-real-executor` | 20 | 192 | 182 | 0 | 10 | orquestador, segunda pasada |
| `poda-recall` a `poda-survival-continuity` | 20 | 165 | 164 | 0 | 1 | orquestador |
| `poda-survival-health` a `security-offline-imports` | 20 | 345 | 345 | 0 | 0 | orquestador |
| `security-scan` a `version-changelog` | 17 | 127 | 126 | 0 | 1 | orquestador |
| `video-audio` a `wu2-engram…` | 8 | 95 | 95 | 0 | 0 | orquestador |

- **Omitidas:** los motivos que se ven en la salida son Docker apagado, enlaces sin permisos en Windows y pruebas que piden Linux. El recorrido real en contenedor **no se ha comprobado**. La salida se recorta: no se revisó el motivo de cada una.
- **`todo`:** CONTINUIDAD-2028, heredada, espera autorización.
- **Durante ocho lotes** (desde `poda-mission-metrics`) hubo en `fitArmario` un cambio que luego se deshizo. Se repitieron los archivos del armario, los de predicción y el lote que falló por él.
- **Después de la tercera revisión** solo cambió `task-recovery.ts`. Se repitieron los 15 archivos de continuidad (255 pasan, 1 `todo`) y otros 18 que usan tareas (481 pasan, 1 omitida). Los demás lotes son anteriores a ese cambio.
- **Intermitente heredada, sin resolver:** `poda-live-messages` «Pi's idu_do does the same» se colgó 240 s en un lote de 19 archivos y lo dejó sin terminar. Sola pasó en 1 s, y también en el lote de work-3. **Puede volver a impedir que la suite completa acabe.**
- Las pruebas usan proveedores simulados. Algunas usan el Codex instalado contra un proveedor local.

## 7. Validación de la orquestación

| Caso | Observado | Tipo |
| --- | --- | --- |
| Conservación de restricciones y permisos | Falso negativo: una petición expresa de leer issues no se reconoce como permiso | Flota real |
| Resultado de una prueba larga | `idu_do` devuelve «failed» sin decir que se cortó por tiempo; con el archivo suelto sí nombra la prueba | Flota real |
| Trabajador interrumpido | work-3 parado a los 2003 s: PODA dice que no terminó, que no dejó respuesta y que lo que escribió puede seguir en disco. Sus archivos de evidencia se conservaron | Flota real |
| Mensaje del usuario durante una espera | Llegó sin parar al agente ni repetir el encargo | Flota real |
| Trabajo largo visible | El canario avisa de «sin actividad» mientras corre un lote de 9 minutos. No para a nadie, pero no distingue esperar de estar atascado | Flota real |
| Recepción repetida | Volver a esperar un trabajo terminado no duplica su respuesta | Flota real |
| Auditoría con información incompleta | «3 problems could not be attributed to any run»: sin el identificador en el encargo, los defectos no se atribuyen a quien los causó | Flota real |
| Terminado frente a verificado | La flota muestra «0 verified» en todos los agentes: lo que el orquestador comprueba con `test` no se refleja ahí | Flota real |
| Recepción tardía de resultados | Un resultado tardío de otra tarea ya no la activa tras un checkpoint dañado | Prueba simulada |
| Recuperación y operaciones repetidas | Muerte real de un proceso antes y después de escribir; nada se repite solo | Prueba con proceso real |
| Conservación de restricciones | Sin poder leer la tarea, el mensaje no sale | Prueba simulada |
| Agotamiento de cuota | Alternativas al agotarse, en `poda-continuity-953` y `poda-task-recovery` | Solo simulado: ninguna cuota se agotó |

## 8. Agentes y consumo

| Ejecución | Agente | Motivo | Tiempo | Tokens |
| --- | --- | --- | ---: | --- |
| `work-3` | work-3 | Necesita consola; historial de 74 de 75 | 227 s | 80k nuevos, 757k caché, 30k salida |
| `consult-3` | consult-3 | Otra cuenta y otro modelo que los que implementan | 243 s | 138k nuevos, 23k salida |
| `work-1` | work-1 | A1b | 933 s | 152k nuevos, 9,2M caché, 91k salida |
| `work-3` | work-3 | A1a | 506 s | 148k nuevos, 4,8M caché, 52k salida |
| `audit-1` | audit-1 | Otra cuenta y otro modelo que los que implementan | 97 s | 58k nuevos, 398k caché, 3k salida |
| `audit-1` | audit-1 | Segunda ronda | 113 s | 52k nuevos, 535k caché, 3k salida |
| `work-3` | work-3 | Lotes de la suite; parado por el orquestador | 2003 s | 27k nuevos, 188k caché, 9k salida |
| `explore-1` | explore-1 | Nombres que `look` no enseña a partir de 200 | 77 s | 13k nuevos, 18k caché, 13k salida |
| `audit-1` | audit-1 | Revisar las últimas correcciones del orquestador | 63 s | 25k nuevos, 221k caché, 1k salida |

Las lecturas de cuota de las cuentas no se publican. No hay tokens del orquestador por fase.

**Trabajo repetido por el orquestador:** revisó y corrigió A1b y A1a tras los trabajadores, y repitió fuera del worker el archivo que se colgaba. Dos intentos propios costaron unos 9 minutos cada uno por no cerrar antes el broker.

## 9. Riesgos y deuda

| Asunto | Gravedad | Dónde sigue |
| --- | --- | --- |
| El inicio de un agente que escribe se registra sin comprobar que quedó guardado (`delegate-server.ts`, `began(null)`) | Alta | **A2**, siguiente bloque |
| Las correcciones de la tercera revisión no tienen otra auditoría | Media | Revisarlas con el commit |
| `poda-live-messages` se cuelga a veces y con ella la suite | Media | `pending-work.md` |
| `tasks.lock` se quita a los 10 s sin comprobar si su dueño sigue vivo | Media | A2 |
| Un log ilegible de forma permanente impide seguir escribiendo en esa tarea | Media | A propósito; falta una salida guiada para el usuario |
| Sin `fsync` por evento: un corte de luz puede perder los últimos | Baja | Documentado |
| La pila de deshacer solo está en memoria | Baja | Documentado |
| Permiso expreso de GitHub no reconocido | Media | `pending-work.md` |

## 10. Commits propuestos, sin hacer

1. Integridad del historial y de las operaciones (#865): `task-recovery.ts`, `manos.ts`, sus partes de `delegate-server.ts` y `conversation.ts`, y las dos pruebas nuevas.
2. Pruebas que se colgaban o fallaban: `poda-need-prediction` y el simulador de `poda-stabilization-953`.
3. Los grupos anteriores, según la sección 2.
4. Documentación.

`delegate-server.ts` y `conversation.ts` exigen separar por fragmentos. Además, 1 se apoya en cambios anteriores de los mismos archivos: puede tener que ir después de Continuidad.

## 11. Próximo paso seguro

1. Que el usuario decida los commits y si permite leer las issues (`/fuentes permitir https://github.com/Idubox/PODA`).
2. A2.
3. La intermitente de `poda-live-messages`.
