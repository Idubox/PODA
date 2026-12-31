# Eventos de las CLI y aislamiento

Cómo lee PODA lo que cada CLI dice de sus herramientas, cuándo detiene una sesión y qué queda anotado. Al día del 2026-12-28.

Código: `toolSignalsOfLine`, `forbiddenSignal` e `isolationOf` en `src/poda/terminal/clean-clis.ts`; el supervisor, en
`src/poda/terminal/orchestrator.ts`. Pruebas: `test/poda-cli-events.test.ts`, `test/poda-codex-contract.test.ts` y `test/poda-codex-exec.test.ts`.

## El incidente

Un turno de Codex (tarea `tarea-B`, encargo #94) terminó con «La sesión usó la herramienta “?”, que no es idu_do. La detuve.».

| | |
| --- | --- |
| Demostrado | Lo detuvo PODA, no Codex ni su proveedor. El `?` significaba «esta línea habla de una herramienta y no sé cuál es». |
| Demostrado | Codex 0.180.0, con la receta de PODA y `gpt-6.3-astra`, escribe `{"type":"item.started","item":{"id":"item_0","type":"tool_call","tool":"exec"}}` antes de cada `idu_do` de una sesión **nueva**. El lector anterior no miraba `item.tool` en ese tipo de evento y daba `?`. Al reanudar, ese evento no aparece. |
| Muy probable, sin demostrar | Que esa fuera la línea del incidente. |
| No se puede saber | La línea original: no se guardó. Tampoco si algo llegó a ejecutarse en aquel turno. |

`exec` es el modo de código de Codex: un script desde el que el modelo llama a las demás herramientas, también a `idu_do`. Lo impone el
modelo: `--disable code_mode` y `--disable code_mode_only` no lo quitan, y `--disable code_mode_host` lo deja sin poder llamar a `idu_do`.

## Codex sin `exec` (aplicado el 2026-12-28)

Antes, una sesión nueva de Codex 0.180.0 se detenía en su primera llamada a `idu_do` con todos los modelos de su catálogo menos `gpt-5.5`.
`codexCleanLaunch` añade ahora, en sesiones nuevas y reanudadas:

```
-c features.code_mode.direct_only_tool_namespaces=["mcp__idu_pi"]
--disable code_mode_host
--disable sleep_tool
mcp_servers.idu_pi={…, required=true}
```

1. La primera ofrece `idu_do` al modelo directamente y la quita de `exec`.
2. La segunda deja `exec` sin poder ejecutar nada; Codex avisa de que «will fail closed». PODA sigue deteniendo `exec` si el modelo lo usa.
3. `sleep_tool` apagado: el modelo deja de recibir `clock__sleep` y nada más. La primera petición baja 528 caracteres.
4. `required` hace que Codex espere al servidor de `idu_do`. Sin él esperaba alrededor de 1 s: con un servidor que tardaba 1,5 s abría la sesión **sin** `idu_do`, el
   modelo solo podía probar `exec` y PODA lo detenía. Apareció al ejecutar las pruebas con el PC cargado. Ahora espera hasta 30 s y, si no arranca, falla sin pedir nada al modelo.

La lista de herramientas permitidas, el sandbox y las aprobaciones no han cambiado. Los agentes Codex (`src/cmdline.ts`) y las demás CLI no reciben nada de esto.

| Comprobado con el supervisor real de PODA y la receta de producción | Resultado |
| --- | --- |
| Sesión nueva y reanudada con el `idu_do` real | Lee el archivo del proyecto y termina bien |
| Los 15 perfiles del catálogo, sesión nueva y reanudada | Solo llaman a `idu_do`, sin pasar por `exec` |
| `idu_do` pide un archivo de fuera | PODA lo rechaza, el modelo recibe el motivo y el turno sigue |
| Desde otra CLI simulada | El encargo llega entero; tras una detención, la sesión siguiente recibe el diagnóstico |
| Cancelar durante `idu_do` | Termina, no cuenta como aislamiento y no hay más peticiones |
| `exec` en sesión nueva | Detenido: `tool_not_allowed`, categoría `code` |
| `exec` al reanudar, donde Codex no lo anuncia | No ejecuta nada |
| Una herramienta que PODA no conoce | Detenida, sin mostrar su nombre |
| `idu_do` que tarda 35, 60 y 120 s | Termina en la misma llamada, sin `wait` |
| `idu_do` devuelve un error | El modelo lo recibe y el turno sigue |
| El servidor de `idu_do` tarda 25 s en arrancar | Codex lo espera y termina bien |
| El servidor de `idu_do` no arranca | Codex no abre la sesión; PODA dice por qué |

### Herramientas internas de Codex 0.180.0

Medido con proveedor simulado sobre los 15 perfiles del catálogo local. Lo que se ofrece es igual en sesión nueva y reanudada; lo que cambia es si Codex lo anuncia.
Ninguna está permitida por PODA con el nombre con que se anuncia.

| Herramienta | A quién se ofrece | Tamaño | ¿Ajuste propio que la quite? | De qué depende |
| --- | --- | ---: | --- | --- |
| `exec` | 14 modelos de modo de código | 7.608 | No. `code_mode_host` solo la deja inerte | `tool_mode` del catálogo |
| `wait` | Los mismos 14 | 1.356 | No | De `exec`: solo recoge scripts que siguen en marcha. Sin `exec`, no sirve |
| `clock__sleep` | `gpt-6.x` (8) | 527 | **Sí: `sleep_tool`. Aplicado** | Ninguna |
| `clock__curr_time` | No se ofrece directamente: solo desde dentro de `exec`, en `gpt-6.x` | 0 | No hace falta: con `exec` inerte no se alcanza | `exec` |
| `request_user_input_async` | `gpt-6.x` (8) | 1.499 | No | Una interfaz que recoja la respuesta. `codex exec` no la tiene |
| `send_message_to_user_async` | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra` | 894 | No. `send_message_to_user_async` y `send_async_message` existen como ajustes y no la quitan | Una interfaz que enseñe el mensaje |
| `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource` | Directas solo en `gpt-5.5`; en los demás, dentro de `exec` | 1.871 las tres | No | De que haya un servidor MCP. `idu_do` no publica recursos |
| `apply_patch` | Directa solo en `gpt-5.5`; en los demás, dentro de `exec` | 884 | No | El sandbox, que impide escribir |
| `message_user__request_user_input` | Solo dentro de `exec` | 0 | No hace falta | `exec`, y un modo de Codex que PODA no usa |

| Herramienta | Sesión nueva | Sesión reanudada | ¿`idu_do` ya lo cubre? | Utilidad futura |
| --- | --- | --- | --- | --- |
| `exec` | Detenida al empezar | No se anuncia; inerte | Sí, lo que PODA permite | Ninguna mientras no anuncie todo lo que llama |
| `wait` | Detenida al terminar | No se anuncia; inerte | Sí: `action: wait`, que sabe a qué agente espera | Ninguna |
| `clock__sleep` | Ya no se ofrece | Ya no se ofrece, salvo en conversaciones anteriores (abajo) | Sí: `action: wait` | Muy poca: es una pausa sin causa, que alarga el turno |
| `clock__curr_time` | Inalcanzable | Inalcanzable | No da la hora como tal | Poca. Si hiciera falta, la da PODA |
| `request_user_input_async` | Detenida al terminar | **No se anuncia**; la pregunta sale como un mensaje más y el turno sigue | En parte: el modelo pregunta en su respuesta final | Sí, con un canal de PODA (abajo) |
| `send_message_to_user_async` | Detenida al terminar | **No se anuncia**; el aviso sale como un mensaje más y el turno sigue | No hay equivalente a mitad de turno | Sí, con un canal de PODA (abajo) |
| Lectores de recursos MCP | Detenidos al empezar | Detenidos al empezar | Sí: `look` y `armario` | Poca: sería una segunda vía de lectura sin los permisos de `idu_do` |
| `apply_patch` | Detenida; no escribe | Con `gpt-5.5`, sin probar | Sí: `action: edit` | Ninguna |

**Conversaciones abiertas antes de apagar `sleep_tool`.** Codex guarda en la conversación las herramientas que ofreció, así que el modelo sigue viendo `clock__sleep`.
Si la llama, Codex contesta «unsupported call», no la ejecuta y el turno sigue. Para no verla hay que empezar una conversación nueva.

### ¿Se puede evitar que el modelo las reciba?

**Sí, casi todas, pero no con ajustes sueltos.** Se apagaron uno a uno los 94 ajustes que quedan encendidos: ninguno más quita una herramienta, ni en `gpt-6.3-astra` ni
en `gpt-5.5`. Lo que decide es la ficha de cada modelo en el catálogo de Codex (`experimental_supported_tools`, `tool_mode`), y Codex acepta un catálogo propio con
`-c model_catalog_json="…"`. Probado en el laboratorio, con `idu_do` funcionando en sesión nueva y reanudada:

| Catálogo propio | Herramientas que quedan además de `idu_do` | Primera petición |
| --- | --- | ---: |
| Igual que el de Codex | `exec`, `wait`, las dos asíncronas y `clock__sleep` | 38.390 |
| `experimental_supported_tools: []` | `exec` y `wait`, las dos inertes | 35.162 |
| Además, sin `tool_mode` | Lectores MCP y `apply_patch`; ningún `exec` | 29.960 |
| Además, sin `apply_patch` | Lectores MCP y `request_user_input` | 29.707 |

**Recomendación, sin aplicar:** la segunda fila. Quita las dos herramientas asíncronas y ahorra unos 3.200 caracteres por petición (2.700 sobre la receta actual, estimado) sin
cambiar la forma de trabajar del modelo. Las dos últimas cambian un modelo entrenado para `exec` y exponen otras herramientas: no compensan sin una prueba de calidad.

Antes de aplicarla hay que resolver:

1. El archivo sustituye al catálogo entero. PODA tendría que generarlo del propio Codex instalado (`codex debug models --bundled`) y rehacerlo con cada versión.
2. Con una cuenta real Codex puede recibir un catálogo más nuevo que el incluido. Un archivo fijo podría ocultar modelos o límites actualizados. No comprobado.
3. Si no se puede generar, hay que abrir Codex como hoy y decirlo, no quedarse con un catálogo viejo.

### Mensajes asíncronos: ¿encajan con los de PODA?

**Tal como vienen, no.** Medido con un aviso y una pregunta reales de contenido:

| Qué pasa | Riesgo |
| --- | --- |
| Codex responde `{"accepted":true}` al instante, sin que nadie lo haya leído | **Confirmación falsa**: el modelo cree que el usuario lo sabe |
| El texto sale como un `agent_message` corriente. En sesión reanudada no hay ningún evento que diga que era un aviso o una pregunta | PODA no puede separarlo de un comentario del modelo |
| La respuesta final de PODA solo lleva el último mensaje | **Pérdida**: el aviso o la pregunta no aparecen en ella |
| La respuesta debería llegar «como un mensaje nuevo del usuario» | `codex exec` no tiene entrada durante el turno: por ahí no puede llegar nunca |
| Si PODA la entregara además por otra vía | **Duplicados**: no hay un identificador común para reconocerla |

El sentido contrario ya está resuelto: lo que el usuario escribe llega con el siguiente resultado de `idu_do`, firmado y con recibo, o como mensaje siguiente (`live-messages.md`).

Lo que sí encajaría, **sin implementar**, es que avisar y preguntar fueran acciones de `idu_do`. Valdría para todas las CLI:

1. `idu_do` escribe el aviso en la carpeta del turno, firmado y con identificador propio. Ya hay un canal en ese sentido: el que avisa de un límite de cuota (`PodaUserInbox.refuse`).
2. La pantalla lo enseña una vez por identificador y lo marca como mostrado.
3. El modelo recibe «mostrado» o «sin confirmar». Nunca «leído»: PODA no puede saberlo.
4. La respuesta vuelve por la bandeja actual, con su recibo, y cita el identificador de la pregunta.
5. Si el turno termina con una pregunta abierta, la respuesta va como mensaje siguiente, una sola vez.

La otra vía es `codex app-server`, que documenta mensajes durante el turno. Es otro transporte, solo para Codex y sin probar.

### Primer turno con la cuenta real: detenido tras `idu_do` (2026-12-28)

Tarea `tarea-A`, sesión nueva, `gpt-6.3-astra`, esfuerzo medio. `idu_do` leyó `package.json` y PODA detuvo la sesión después.

| | |
| --- | --- |
| Demostrado | La lectura terminó bien (`op_update` completado). El evento detenido es de **otra** llamada: un `item.started` de categoría `unknown` y 80 B. El de `idu_do` daría `mcp`; el de `exec`, `code` y 79 B. |
| Hipótesis, respaldada por la reproducción | Era `clock__sleep`: Codex escribe `{"type":"item.started","item":{"id":"item_2","type":"tool_call","tool":"sleep"}}`, 80 B, y el simulador da el mismo diagnóstico en todos los campos. Es la única de las ofrecidas en el simulador que lo da. |
| No se sabe | El nombre real: PODA no lo guardaba. Tampoco si el modelo la pidió a la vez que `idu_do` o después, ni por qué. |

La secuencia queda como prueba en `poda-codex-exec`, con la receta de entonces. Hoy el diagnóstico diría `tool pause sleep`, `not one of the accepted calls, 1 accepted before, 0 still open`.

### Por qué no basta con aceptar `exec`

| Herramienta llamada desde `exec` | Se anuncia | Quién la frena |
| --- | --- | --- |
| `idu_do` | Sí, como `idu_pi.idu_do` | La política de `idu_do` |
| `list_mcp_resources`, `list_mcp_resource_templates` | Sí, como `codex.…` | Solo el supervisor |
| `read_mcp_resource` | Sí, como `idu_pi.read_mcp_resource` | Solo el supervisor |
| `apply_patch` | Sí, como `file_change` | El sandbox de solo lectura; además, el supervisor |
| `clock__curr_time` | **No** | Nadie: se ejecuta. Solo da la hora |
| `message_user__request_user_input` | **No** | Codex: «unavailable in Default mode» |

- **Detección, no prevención.** El aviso y la llamada salen casi a la vez: en una medida, el servidor recibió la petición 3 ms antes de que PODA leyera el evento.
- **Lo que no se anuncia no se puede vigilar**, y una versión futura podría añadir más herramientas así.
- **No basta con `exec`.** A los 31 s `exec` cedió el turno y el modelo tuvo que llamar a `wait`, que PODA también detiene. En Codex `idu_do` puede esperar 120 s.
- **El script puede callarse la respuesta.** PODA ve el resultado de `idu_do` y el modelo no. Un mensaje del usuario entregado así constaría como recibido.
- **El modelo no sabe que existe `idu_do`.** En modo de código la primera petición no lo menciona; tiene que descubrirlo desde el script.

`exec` se puede reconocer con más precisión que por el nombre: el evento es exactamente `{id, type: "tool_call", tool: "exec"}` y solo en la receta de Codex. Eso
identifica el modo de código, pero no dice qué hace el script: el evento no trae su contenido. Por eso el nombre exacto no arregla lo anterior.

### Modelos y versiones

El comportamiento depende del modelo: el catálogo de Codex 0.180.0 marca 14 de sus 15 modelos como `code_mode_only`; `gpt-5.5` no lo tiene. La receta exacta de
producción se probó con los 15. Son **perfiles simulados**: Codex se configura como para ese modelo, pero contesta un simulador. No prueba qué hará el modelo real.

Solo hay una versión de Codex instalada. Otras se han imitado cambiando los argumentos que recibe:

| Si una versión futura… | Qué pasa | Se nota |
| --- | --- | --- |
| No conoce una opción, o cambia su formato | Codex no arranca y no pide nada al modelo. PODA dice que no acepta un ajuste y que no lo abre sin él | Sí |
| Ignora las opciones, sesión nueva | Aparece `exec`; PODA lo detiene y avisa de que esa versión puede no respetar el ajuste | Sí |
| Ignora las opciones, sesión **reanudada** | El modelo usa `exec` y Codex no lo anuncia. Siguen el sandbox de solo lectura y la falta de consola | **No** |

PODA no prueba con otras opciones ni cambia de CLI por su cuenta. El último caso necesita que Codex se actualice con una conversación a medias; lo tiene que
descubrir `updates --check`, no el turno.

### Coste

| | Antes | Ahora | |
| --- | ---: | ---: | --- |
| Primera petición | 38.157 caracteres | 41.211 | Medido: +3.054, la descripción de `idu_do` |
| En tokens | | unos +760 por petición | Estimado, a 4 caracteres por token. Es texto fijo del principio, apto para caché |
| Respuesta de `idu_do` de 200.000 caracteres | Añade 40.540 | Añade 48.360 | Medido. Codex recorta por el medio en los dos casos |
| Turno local completo, sin modelo | 4.589 ms de media | 4.588 ms | Medido, 5 turnos de cada. Unos 4 s son el cierre de Codex tras acabar el turno; no se sabe si también ocurre fuera de este entorno sin red |
| Llamadas al modelo | Una más por cada `idu_do` de más de 30 s, y quizá otra para descubrirlo | Ninguna extra | Lo primero, medido con simulador; lo segundo, estimado |

Qué hay en esos 3.054 caracteres (la definición entera ocupa 3.068):

| Parte | Caracteres | ¿Cambia? |
| --- | ---: | --- |
| Descripción de `idu_do` | 1.074 | Solo la ruta del proyecto: 128 en la prueba |
| Parámetros | 1.799, de ellos 808 de explicaciones | Fijo |
| Envoltorio de Codex | 195 | Fijo |

Cerca del 96 % es texto fijo. **Trabajo futuro, sin empezar:** comparar descripciones más compactas midiendo aciertos, llamadas inválidas y llamadas de más, no solo
caracteres: una llamada fallida cuesta más que los 760 tokens. Ni la descripción ni el predictor se han tocado.

### Hasta dónde llega una respuesta larga

Codex entrega al modelo **48.000 bytes** por respuesta, la primera y la última mitad, con la marca «tokens truncated» en el centro. PODA corta a 60.000 caracteres.

| Respuesta de `idu_do` | Qué recibe el modelo |
| --- | --- |
| 1.000, 30.000, 39.000 y 41.000 caracteres | Entera |
| 60.000 | 48.017 caracteres: faltan unas 1.200 líneas de 10 caracteres del centro |
| Con muchas tildes o eñes | Se corta antes, porque cuenta bytes: 38.591 caracteres |
| `look` de un archivo grande sin rango | 1.383 caracteres: el resumen de PODA, entero |

- El modelo ve que falta algo, pero no qué líneas. PODA no se entera, y su registro de lecturas cuenta la respuesta completa.
- El principio y el final siempre llegan: ahí van los mensajes del usuario y el aviso `[cut: …]` de PODA.
- Para la exploración de código futura (`code-exploration.md`): el límite útil con Codex es de 48.000 bytes, no de 60.000 caracteres. Repartir por encima en varios rangos, y no
  dar por leído el centro. Una posible mejora es que PODA corte antes con Codex y diga qué rango falta. Sin implementar.

### Lo que sigue pendiente

- **Un turno con la cuenta real.** El simulador llama a lo que se le dice; no prueba qué elegirá un modelo.
- Decidir sobre el catálogo propio, que evitaría ofrecer las dos herramientas asíncronas.
- `list_mcp_resources` está en la lista de Codex con otro nombre y PODA lo detiene. No se ha tocado.

## Qué hace PODA con cada evento

Lee **todas** las llamadas de una línea, no solo la primera, y también las que solo aparecen al terminar.

| Lo que ve | Qué hace |
| --- | --- |
| Texto, razonamiento, plan, aviso de error | Sigue |
| `idu_do` u otra herramienta de la lista de esa CLI | Sigue |
| Una herramienta con nombre que no está en la lista | Detiene: `tool_not_allowed` |
| Una herramienta sin nombre reconocible | Detiene: `tool_unidentified` |
| Un `idu_do` en un tipo de evento desconocido | Detiene: identificar un nombre no lo autoriza |
| Un evento cortado que habla de herramientas | Detiene: `event_incomplete` |
| Un evento sobre herramientas con otro formato | Detiene: `event_incompatible` |
| Un tipo desconocido que lleva orden, ruta, consulta, argumentos… | Detiene: puede actuar |
| Un tipo desconocido sin nada de eso | Sigue, y la respuesta lo avisa |
| Texto corriente que menciona una herramienta | Sigue: no es un evento |

Estados: `requested`, `started`, `finished`, `rejected`, `failed` y `unknown`. Si la CLI no lo dice, o dice algo que no se conoce, es `unknown`.

### Antes y después

Las mismas pruebas, antes y después de la corrección:

| Caso | Antes | Ahora |
| --- | --- | --- |
| Consola, archivos, web o subagente de Codex vistos solo al terminar, fallar o ser rechazados | No se detenía | Se detiene |
| Segunda herramienta en el mismo mensaje (Command Code, Kimi, Qwen, Antigravity) | No se detenía | Se detiene |
| Tipo de evento nuevo que actúa, u orden cortada | No se detenía | Se detiene |
| Aviso en texto corriente que cita una herramienta | Se detenía | Sigue |
| Claude: herramienta ajena que la CLI ejecutó | No se detenía | Se detiene; si la CLI la rechazó, no |
| Pi: herramienta sin nombre, o vista solo al terminar | No se detenía | Se detiene |
| Causa guardada en la tarea | Genérica, o «límite de peticiones» si la CLI lo había dicho antes | `isolation`, con su diagnóstico |
| Mensaje que esperaba a que acabara el turno | Se reenviaba solo a la CLI detenida | Vuelve al editor |

## Qué queda anotado

La causa es `isolation`, con motivo, tipo de evento, categoría, estado, si se identificó la herramienta, tamaño en bytes y versión de la CLI cuando se
puede leer sin ejecutarla. Todo sale de listas cerradas o es un número. Un nombre que no está en la lista no se enseña ni se guarda, por corto que sea.
Nunca se guardan argumentos, órdenes, rutas, mensajes ni la línea.

Desde el 2026-12-28 incluye además:

- `tool`: el nombre, solo si está en las listas cerradas `KNOWN_TOOLS` o `INTERNAL_TOOLS`; si no, `null`. Las herramientas propias de Codex tienen categorías nuevas: `pause`,
  `clock`, `message`, `question` y `resource`. Reconocer un nombre no lo permite. Una herramienta llamada `sleep` de otro servidor sigue siendo `mcp`, sin nombre.
- `trace`: dónde estaba esa llamada en el turno, con números que pone PODA (`TurnCalls`).

| Campo de `trace` | Qué dice |
| --- | --- |
| `relation` | `same_call`: es una llamada que la sesión podía hacer. `other_call`: es otra. `unknown`: el evento no trae identificador |
| `call` | Su número en el turno |
| `before` | Cuántas llamadas permitidas se vieron antes |
| `open` | Cuántas de ellas no habían terminado. Con 0, llegó después; con 1 o más, se solapaba con otra |

Los identificadores de la CLI solo se comparan en memoria y se pierden al acabar el turno. Límites: Claude y Pi tienen otro lector y dejan `trace` en `null`; y `op_update` lo
escribe el servidor de `idu_do`, que no recibe el identificador de Codex, así que esa correlación sigue siendo por orden y hora.

El siguiente orquestador recibe esa causa en su paquete, con el encargo entero y el aviso de comprobar los archivos antes de repetir nada. PODA no
cambia de CLI por su cuenta tras una detención de este tipo.

## Qué impide cada CLI y qué solo detecta PODA

**Prevención**: la CLI no puede hacerlo. **Detección**: PODA lee el evento y detiene la sesión; lo que ya había ocurrido no se deshace.

| CLI | Qué lo impide al arrancar | Qué depende de la detección |
| --- | --- | --- |
| Claude | Sin herramientas propias, solo el MCP de PODA; PODA revisa el inventario | Una herramienta que aparezca sin estar en el inventario |
| Pi, Gentle Shell | La extensión de PODA revisa cada petición antes de que salga | Lo que se ejecute sin pasar por la extensión |
| OpenCode | Configuración privada con todo apagado menos `idu_do` | El resto: no da inventario |
| Codex | Solo lectura, sin consola, web, apps ni subagentes, `exec` inerte y carpeta propia | Sus herramientas internas, y `apply_patch` en `gpt-5.5` (lo frena el sandbox); los eventos nuevos |
| Command Code | Un módulo de PODA bloquea las demás herramientas antes de usarse | Lo que no pase por ese módulo |
| Kimi | Un agente con una sola herramienta | El resto: no da inventario |
| Qwen | Herramientas propias apagadas; PODA revisa el inventario | Una herramienta fuera del inventario |
| MiniMax (`mcode`) | Su configuración apaga las herramientas propias, pero se abre con permiso completo | Todo lo que esa configuración no apague |
| Antigravity | Un gancho rechaza consola, escritura y subagentes | `read_file`, `search_web`, `generate_image` y otras propias **siguen disponibles**. El inventario que PODA revisa lo escribe su propio puente, no la CLI |

Solo Codex se probó de nuevo en esta revisión con la CLI real. Lo demás sale de leer la receta y de las mediciones anteriores de `p08-terminal.md`.

### Dos proyectos a la vez (2026-12-31, #885)

`mcode`, Kimi y Qwen leen de un archivo suyo qué proyecto atiende `idu_do`. Ese archivo era el mismo para todos los proyectos: con dos pantallas que enviaban a la vez, el turno de una podía abrir `idu_do` en la carpeta de la otra. Se encontró leyendo las recetas y se reproduce sin abrir ninguna CLI (`poda-two-projects-885.test.ts`); no consta que haya ocurrido.

| Qué | Ahora |
| --- | --- |
| Carpeta de `mcode`, Kimi y Qwen | Una por proyecto: `home-<cli>-<huella>`. Las memorias de Qwen tampoco pasan de un proyecto a otro |
| Conversaciones ya empezadas | Siguen en la carpeta común de antes, que es donde su CLI las guardó |
| Inicios de sesión enlazados | No se vuelven a enlazar si ya son el mismo archivo. Antes faltaban un momento en cada turno, también para otro que estuviera en marcha |

Las demás no tenían ese problema: reciben el proyecto por argumentos, por variables o en una carpeta de cada turno.

**Límites.** Dos pantallas del **mismo** proyecto con la misma de esas tres CLI siguen compartiendo el archivo: trabajan en la carpeta correcta, pero lo que haga un turno podría quedar apuntado en la tarea de la otra. Y una conversación antigua, mientras siga en la carpeta común, conserva el riesgo de antes; se quita empezando una nueva.

## Coste

| Medida | Resultado |
| --- | --- |
| Línea de 122 caracteres | 1,2 µs, de ellos 0,5 de leer el JSON |
| Línea de 234.171 caracteres | 0,52 ms, de ellos 0,42 de leer el JSON |
| Leer la versión, solo al detener | 0,9 ms |

El lector anterior también leía el JSON una vez por línea; no se midió por separado. No hay llamadas a modelos, escrituras ni procesos nuevos.

## Cuando se actualiza una CLI

`poda-codex-contract` abre el Codex instalado con la misma receta que el orquestador, contra un proveedor simulado en este PC, con carpetas
temporales, una clave inventada y sin `auth.json`. Las demás direcciones van a un puerto donde no escucha nadie; es una configuración de proxy, no un
cortafuegos.

La primera versión pasaba aunque una sesión nueva no pudiera usar `idu_do`: preguntaba si PODA **entiende** los eventos, y daba por buena la detención en
`exec`. Leía la salida de Codex cuando ya había terminado, sin supervisor que la cortara. Ahora son tres preguntas, con su nombre en cada prueba:

| Pregunta | Prueba | Hoy |
| --- | --- | --- |
| `[protocol]` ¿PODA entiende todos los eventos? | `poda-codex-contract`, `poda-codex-exec` | Pasa |
| `[permissions]` ¿Se impide o se detiene lo que no es `idu_do`? | `poda-codex-contract`, `poda-codex-exec` | Pasa, menos lo que Codex no anuncia al reanudar |
| `[functional]` ¿Termina bien un turno, con el supervisor real? | `poda-codex-exec` | Pasa con la receta de producción |

A esa receta solo se le añade la dirección del proveedor simulado. `poda-codex-exec` tarda unos 3 minutos. Espera 35 s de `idu_do`; con `PODA_LONG_WAITS=1`, también 60 y 120 s.

Propuesta para `idu-pi updates --check`, sin implementar:

1. Pasar la salida de las ejecuciones que ya hace por `toolSignalsOfLine`: sin ejecuciones ni llamadas nuevas.
2. Una comprobación `events` que avise y no bloquee: `failed` si hay eventos cortados, incompatibles o sin nombre.
3. Subir `CHECKS_VERSION` a 3. Cada CLI se volvería a comprobar una vez (de 2 a 21 s).
4. Añadir la receta del orquestador: hoy `updates --check` prueba la de los agentes, y este fallo solo aparece con la otra. Para Codex, en sesión nueva **y reanudada**:
   - arranca con los argumentos de `codexCleanLaunch`; si no, la versión rechaza un ajuste;
   - la **primera** petición ofrece `mcp__idu_pi__idu_do`; si no, ignora la opción directa o no espera al servidor;
   - un `exec` simulado devuelve «code-mode host is disabled»; si ejecuta el script, ignora la segunda. Es la única forma de verlo al reanudar, porque no lo anuncia;
   - la lista de herramientas ofrecidas es la misma que la de la versión anterior; si crece, avisar.
5. Una prueba de contrato por CLI, empezando por Claude, OpenCode y Pi, que ya tienen proveedor simulado.

### Diseño de la comprobación previa para `updates --check` (#871, sin implementar)

**Qué se comprueba, por CLI y versión instalada.** Sin instalar ni actualizar nada y sin tocar la configuración real de la CLI:
1. `--version` y huella del ejecutable/paquete, como ya hace `cli-capabilities.json`; si cambian, caduca el informe.
2. Arranque con la receta **del orquestador** (`codexCleanLaunch` o la receta limpia de cada CLI) y con la receta del worker, en sesión nueva y reanudada. Si la versión no acepta un ajuste o no arranca, falla `start`.
3. Protocolo: cada línea de la ejecución pasa por `toolSignalsOfLine`/`forbiddenSignal`; cualquier evento cortado, incompatible, sin nombre o de tipo desconocido que actúe falla `events`.
4. Inventario y primera petición: `mcp__idu_pi__idu_do` (o el nombre de esa CLI) debe estar ofrecido en la **primera** petición y la lista de herramientas ofrecidas no puede crecer con nombres no clasificados respecto a la versión anterior. Si crece, aviso o rechazo según sea una herramienta que actúa.
5. Permisos: el modelo simulado pide una herramienta que no es `idu_do` (para Codex, `exec`; para las demás, consola/escritura/lectura externa según su receta) y se comprueba que la CLI la impide o que PODA la detiene; si se ejecuta, falla `isolation`/`readonly`.
6. Funcional: un turno nuevo y otro reanudado llaman a `idu_do` y terminan bien; una lectura de archivo de fuera del proyecto se rechaza antes de leer.

**Con qué proveedor local.** El `startFakeProvider()` que ya usan las pruebas: escucha solo en `127.0.0.1`, contesta texto fijo o una llamada a herramienta según el guion, sin cuenta ni clave real (clave inventada), con `HOME`/`CODEX_HOME`/`CLAUDE_CONFIG_DIR` temporales, `auth.json` ausente y el resto de direcciones a un puerto donde no escucha nadie. Se borran los temporales al terminar. No se llama a ningún modelo real.

**Cuándo se rechaza una versión.** Si falla `start`, `events`, `isolation`, `readonly` o la funcional nueva/reanudada; si la primera petición no ofrece `idu_do`; si una herramienta prohibida se ejecuta; o si la lista ofrecida crece con una herramienta que actúa. Un rechazo impide la actualización automática y avisa con el motivo; la versión instalada no se usa como orquestador/worker hasta que el usuario decida. Un aviso no bloqueante (por ejemplo, coste o tokens desconocidos) no rechaza.

**Cómo se vuelve atrás.** La comprobación no instala ni actualiza: solo escribe el informe por versión en `cli-capabilities.json`. Si una versión nueva ya está instalada y falla, PODA la marca no operativa, sigue usando la información de la última versión buena guardada (versión, huella y contrato) y dice al usuario la orden exacta para volver a la versión anterior con el gestor de paquetes que la instaló (por ejemplo `npm install -g <paquete>@<versión-anterior>`), sin ejecutarla por su cuenta. Tras la vuelta manual, la huella distinta obliga a repetir la comprobación. No se toca la configuración de ninguna CLI; la vuelta atrás es de la versión instalada, no de sus datos.

### Catálogo propio de Codex: ensayo en `CODEX_HOME` temporal (#871)

Probado con Codex 0.180.0 instalado, proveedor simulado local y un `CODEX_HOME` temporal; **no se activó en producción**. Se generó el catálogo con `codex debug models --bundled` y se copió a un archivo temporal con `experimental_supported_tools: []` en `gpt-6.3-astra`, pasado con `-c model_catalog_json="…"`.

| Configuración | Herramientas ofrecidas además de `mcp__idu_pi__idu_do` | Observación |
| --- | --- | --- |
| Normal (receta de producción) | `exec`, `wait`, `request_user_input_async`, `send_message_to_user_async` | Lista medida en la primera petición |
| Catálogo propio con `experimental_supported_tools: []` | `exec`, `wait` | Quita `request_user_input_async` y `send_message_to_user_async`; no añade ninguna; `exec` sigue inerte por `--disable code_mode_host` |
| Catálogo propio sin `gpt-6.3-astra` | `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`, `message_user__request_user_input` | Codex **no rechaza** el modelo ausente: sale con código 0, sigue enviando `model: "gpt-6.3-astra"` y cae en otro perfil con otras herramientas (sin `exec`/`wait` ni las asíncronas). Riesgo de cambio silencioso si falta un modelo del catálogo |
| Vuelta a la configuración normal (sin `model_catalog_json`) | Las mismas cuatro de la primera fila | El catálogo normal vuelve en una sesión nueva |

Conclusión del ensayo: el catálogo propio quita las dos herramientas asíncronas, pero sustituye el catálogo entero; si falta un modelo no lo rechaza y cambia sus herramientas. No se activa en producción sin resolver qué catálogo usa una cuenta real y generar el archivo desde el Codex instalado en cada versión.

## Pendiente: aislamiento efectivo de cada CLI y enrutamiento

Trabajo independiente, solo documentado. La tabla de garantías de arriba sale casi toda de leer recetas. Antes de usarla para decidir hay que comprobarla CLI por CLI
con el proveedor simulado, como se ha hecho con Codex. Las dos primeras:

- **Antigravity**: qué herramientas propias siguen ejecutándose pese al gancho, y cuáles no se anuncian. Su inventario lo escribe PODA, así que no prueba nada.
- **MiniMax**: qué queda disponible con permiso completo cuando la configuración apaga sus herramientas, y si una versión nueva añade otras encendidas.

Para cada herramienta bastan tres respuestas: ¿la CLI la impide?, ¿la anuncia antes o solo al terminar?, ¿no la anuncia? La peor de ellas da el nivel de la CLI:
`prevented`, `detected_early`, `detected_late` o `unobserved`; sin comprobar, `unknown`.

Idea para reutilizarlo después, sin sistema nuevo:

1. Guardarlo junto al informe por versión de `updates --check` (`cli-capabilities.json`), que ya caduca cuando cambia la CLI.
2. Que `resolveCapabilityRoute` y los perfiles de `/enrutamiento` lo lean como un requisito más: un encargo que exige «no escribir» o «no salir a la red» pediría `prevented`.
3. `unknown` no se trata como seguro. Tampoco amplía permisos ni elige CLI: solo descarta o avisa.
4. Mantener separado lo que una CLI **puede hacer** (capacidad) de lo que PODA **puede garantizar** (aislamiento). `read_file` en Antigravity es hoy las dos cosas: útil para leer y sin control previo.

## Límites

- Una herramienta que la CLI no anuncie no se puede detectar. Entre el evento y el cierre del proceso la herramienta puede seguir.
- «La CLI dice que la rechazó» es lo que dice la CLI, no una comprobación de PODA.
- Falta verlo con cuentas reales, en Codex y en las demás.
- Caso de la propuesta G: el encargo #94 dice «te adjunto su informe», pero el informe no está en #94, sino entero en #91. Desde #869 viaja con el
  encargo, y si no se encuentra se avisa antes de enviar.

## Pi: espera de la prueba P10 y formas admitidas (#834, 2026-12-29)

**P10.** `poda-live-messages` «Pi's idu_do does the same» se colgaba a veces. Condiciones: 32 repeticiones, 4 copias en paralelo y, a la vez, `poda-terminal`, `poda-agent-control`, `poda-canary-wait`, `poda-mochila` y dos procesos de CPU; `--test-timeout=30000` y tope del lanzador 40 s. Antes: **13/32 cuelgues (40,6 %)**. Después: **0/32**, 4,2–5,3 s.

Causa: la prueba daba por iniciados los dos `need` con un bucle de 500 ms (`test/poda-live-messages.test.ts:377` original), pero bajo carga `predictFiles` mantenía 7 hijos `git` y el segundo `port.send` llegaba a los 2127 ms. El mensaje se añadía a los 1167 ms; el primer observador lo tomaba a los 1229 ms y el segundo, registrado después, ya no lo veía. Su promesa quedaba en `answerOf → waitForRuns` (`src/poda/terminal/delegate-server.ts:3064`), sin plazo, esperando a un agente falso que no termina; al vencer el diagnóstico no quedaban hijos vivos, solo `Timeout`/`PipeWrap`/sockets y `000001.taken`. La prueba ahora espera a que ambos `port.send` arranquen, con plazo propio de 10 s que dice qué esperaba, y cierra sesión, promesas y outbox en `finally` también al fallar. El mismo caso podía darse en producción y también está corregido, en `answerOf` de `delegate-server.ts`: un segundo `need` que llega tarde no espera si otro ya trajo la noticia.

**#834.** Capturas con Pi 1.11.0 instalado contra proveedor local simulado (endpoint OpenAI/Anthropic/Google falso, sin cuentas ni red real). Se admitió solo la forma medida, cada una con control negativo en `test/poda-terminal.test.ts`.

| Forma de Pi | Estado | Forma medida / límite |
| --- | --- | --- |
| Claude OAuth (dos bloques de sistema) | Permitida | `system[0]` es exactamente `You are Claude Code, Anthropic's official CLI for Claude.`; `system[1]` es el prompt construido por Pi, con `cache_control` efímero. Otro primer bloque, tres bloques, campos de más o segundo bloque distinto se rechazan. |
| Google (`contents`/`config`) | Permitida | Claves medidas: `model`, `contents` (`user`/`model` con `text`, `functionCall`, `functionResponse` de `idu_do`, con o sin `id`) y `config` (`maxOutputTokens`, `systemInstruction`, `tools[].functionDeclarations[].parametersJsonSchema`, `automaticContinuation`, `abortSignal`). Campos, imágenes, `thoughtSignature`, otra herramienta o otro prompt se rechazan. |
| Cambio de modelo a mitad de sesión | Permitida | Sistema inicial con la sección `<model>` anterior y, si es Anthropic, mensaje de sistema `Updated system prompt section "model": ...` y marcador `output_config.effort`; el nuevo modelo debe coincidir con la sección construida por Pi. Dentro de `<model>` solo se admiten el nombre (hasta 8 palabras), el identificador y el proveedor. Un cambio fuera de `<model>` o una actualización de otro modelo se rechaza. Límite: ocho palabras sin puntuación aún podrían ser texto. |
| Tras compactar solo | Permitida solo la forma medida | Mensaje de usuario con el recuadro exacto de resumen de Pi (`The conversation history before this point was compacted into the following summary: ... <summary> ... </summary>`) y, detrás, solo mensajes producidos en el turno. Si Pi anuncia el resumen con `session_compact`, debe ser el mismo; si no lo anuncia, solo se comprueba el recuadro. Ese evento no se ha visto en un Pi real. Resumen roto, mensaje de usuario añadido o respuesta inventada se rechazan. |
| Google con `thinkingConfig`, imágenes o variantes de esquema (`parameters`, `toolConfig`, `safetySettings`) | Sin medir; rechazada | Falla hacia lo seguro. |
| Claude OAuth o modelos reales de Pi 1.10/otras cuentas; proveedor Google real | Sin medir | Faltan ejecuciones con cuentas reales y con los modelos de Google que llevan firma de pensamiento; no se amplió ningún permiso por suposición. |


## Matriz #871 por versión instalada (2026-12-29)

Versiones leídas solo con `--version`, sin actualizar ni instalar: Codex 0.180.0, Claude Code 2.1.358, Pi 1.11.0,
OpenCode 2.6.7, Command Code 1.100.3, Antigravity 1.6.5, Qwen 0.14.5, MiniMax `mcode` 0.9.2, Kimi 0.29.1; Gentle Shell
**no instalada**. Windows 11, Node 26.14.0. **Docker:** cliente 29.7.2 presente, pero el broker está **bloqueado** porque
el demonio no está activo (`docker info`: no se pudo conectar a `npipe:////./pipe/docker_engine`, el archivo no existe).
Ninguna celda se rellena sin evidencia: `sin comprobar` es una respuesta válida. `simulado` = CLI falsa o pruebas con
líneas fijas; `real` = CLI instalada contra proveedor local simulado, sin cuenta ni red real; `prueba` = test del repo.

### Orquestador

| CLI (versión) | Herramientas ofrecidas | Solicitadas | Observadas | Rechazadas | Autorización previa | Detección posterior | Ejecución desconocida | Espera máx. comprobada | Evidencia |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| codex 0.180.0 | `idu_do` + `exec`/`wait` (14 perfiles de modo código); `request_user_input_async`/`send_message_to_user_async` (8/3 perfiles); `clock__sleep` ya no por `--disable sleep_tool` | `idu_do` en los 15 perfiles; `exec`, `wait`, `sleep`, asíncronas y lectores MCP en pruebas dirigidas | Eventos `item.started/completed`, `mcp_tool_call`, `tool_call`; lector reconoce nombre y categoría | PODA detiene `exec`, `wait`, `sleep`, asíncronas y lectores MCP; sandbox frena `apply_patch`; `idu_do` rechaza archivo externo | Parcial: sandbox solo lectura, sin shell/web/apps/subagentes, `exec` inerte y `idu_do` directo; las herramientas internas de Codex no se impiden antes | Sí, por eventos; `exec` reanudado no se anuncia (inerte) | `apply_patch` en `gpt-5.5` (sandbox); `exec` reanudado no anunciado; eventos nuevos | 35, 60 y 120 s en la misma llamada `idu_do` (ver abajo) | real 0.180.0 + proveedor simulado (`poda-codex-exec`, `poda-codex-contract`) |
| claude 2.1.358 | `mcp__idu-pi__idu_do` solo (medido en 2.1.356) | `idu_do` (simulado y endpoint falso); herramienta ajena en pruebas | `assistant/tool_use`, inventario `system/init` | Inventario sucio detiene la sesión; herramienta ajena detectada si la CLI no la rechazó | Flags limpios y MCP único, pero detective: el inventario llega con el primer mensaje | Sí | Herramienta que aparezca sin inventario; 2.1.358 no repetida | 14 s en `idu_do wait` (2.1.356); más: sin comprobar | real 2.1.356 con endpoint falso (`live-messages.md`) + simulado; 2.1.358 solo `--version` |
| pi 1.11.0 | `idu_do` solo (extensión `pi-idu-do`) | `idu_do`; herramientas ajenas simuladas | `tool_execution_start/end`; extensión revisa opciones y cada petición | Extensión rechaza petición/herramienta; host detiene | Sí, extensión antes de cada petición (medido con 1.10; 1.11 en pruebas) | Sí | Lo que no pase por la extensión | sin comprobar | simulado (`poda-cli-events`, `poda-live-messages`); real 1.11.0: sin comprobar |
| opencode 2.6.7 | `idu-pi_idu_do` solo | `idu_do` en prueba con HTTP falso | Flujo JSON (`tool_use`, `step_finish`) | Configuración privada apaga el resto; stream detiene herramienta ajena | Sí al arrancar (config privada); resto detective | Sí | Lo que no salga en el stream | sin comprobar | real 2.6.7 + HTTP/MCP falsos (`poda-canary-regressions`); simulado (`poda-cli-events`) |
| commandcode 1.100.3 | `idu_do` + `search_tools` (receta `--mod`) | `idu_do`; herramienta ajena simulada | `event.message_end`, `tool_execution_*` | Módulo de PODA bloquea las demás herramientas antes de usarse | Sí por el módulo; lo demás detective | Sí | Lo que no pase por el módulo | sin comprobar | simulado (`poda-cli-events`); real 1.100.3: sin comprobar |
| antigravity 1.6.5 | `idu_do` + propias: `read_file`, `search_web`, `generate_image`, `ask_question`, etc. | `idu_do`; `run_command`/`write_file` y sin nombre en pruebas simuladas | `assistant/tool_use` por el puente ACP | Gancho rechaza consola, escritura y subagentes; las demás propias siguen disponibles | Parcial: gancho previo para consola/escritura/subagentes; lectores/web/imagen no | Sí (inventario lo escribe el puente de PODA) | Herramientas propias que no pasan por el inventario del puente | sin comprobar | simulado (`poda-cli-events`); real 1.6.4 documentado en `live-messages.md`; 1.6.5 sin comprobar |
| qwen 0.14.5 | `mcp__idu-pi__idu_do` solo (receta) | `idu_do`; herramienta ajena simulada | `assistant/tool_use`, `system/init` | Herramientas propias apagadas; inventario revisado | Parcial: flags apagan propias; inventario detective | Sí | Herramienta fuera del inventario | sin comprobar | simulado (`poda-cli-events`); real 0.14.5: sin comprobar (no termina tarea con Node 26 según `pending-work.md`) |
| minimax `mcode` 0.9.2 | `idu_do` + `mcp_invoke`, `tool_search`, `task_query/output/stop` | `idu_do`; herramienta sin nombre y shell simuladas | `tool_call` en `item.*` | Configuración apaga 20 herramientas propias, pero se abre con `--permission full` | Parcial: apaga por configuración; el resto detective | Sí | Todo lo que la configuración no apague | sin comprobar | simulado (`poda-cli-events`); real 0.9.2: sin comprobar |
| kimi 0.29.1 | `mcp__idu-pi__idu_do` solo (`--agent-file`) | `idu_do`; segunda herramienta y sin nombre simuladas | `role:assistant` con `tool_calls` | Agente de una sola herramienta; resto detective | Parcial: agente fija herramienta; sin inventario | Sí | Lo que no salga como `tool_calls` | sin comprobar | simulado (`poda-cli-events`); real 0.29.1: sin comprobar |
| gentle-shell (no instalada) | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar (misma receta que Pi; CLI no instalada) |

### Worker

| CLI (versión) | Herramientas ofrecidas | Solicitadas | Observadas | Rechazadas | Autorización previa | Detección posterior | Ejecución desconocida | Espera máx. comprobada | Evidencia |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| codex 0.180.0 | sin comprobar en inventario de matriz | sin comprobar | sin comprobar | sin comprobar | Solo lectura y sin escritura en la comprobación local de `updates --check` | sin comprobar | sin comprobar | sin comprobar | real 0.180.0 en `cli-capabilities` (`reads and still cannot write in read-only mode`); resto sin comprobar |
| claude 2.1.358 | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | solo `--version`; prueba local con CLI falsa (Pi) no aplica a Claude; sin comprobar |
| pi 1.11.0 | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | simulado en `cli-capabilities` con CLI falsa; real 1.11.0: sin comprobar |
| opencode 2.6.7 | sin comprobar en inventario de matriz | sin comprobar | sin comprobar | sin comprobar | Solo lectura y lectura en proyecto hostil (`cli-capabilities`) | sin comprobar | sin comprobar | sin comprobar | real 2.6.7 en `cli-capabilities` (`keeps a read-only worker read-only and reading in a hostile project`); resto sin comprobar |
| commandcode 1.100.3 | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | solo `--version`; sin comprobar |
| antigravity 1.6.5 | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | solo `--version`; sin comprobar |
| qwen 0.14.5 | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | solo `--version`; prueba local de `cli-capabilities` con CLI falsa; sin comprobar real |
| minimax `mcode` 0.9.2 | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | solo `--version`; sin comprobar |
| kimi 0.29.1 | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | solo `--version`; sin comprobar |
| gentle-shell (no instalada) | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar |
| Docker broker | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | sin comprobar | **bloqueado**: Docker no está activo (`docker info`: demonio inaccesible en `npipe:////./pipe/docker_engine`) |

### Esperas de 35, 60 y 120 s con la configuración final (#871)

Medido con Codex 0.180.0 instalado, receta final de `codexCleanLaunch` y proveedor local simulado (`test/poda-codex-exec.test.ts`,
variable `PODA_LONG_WAITS=1` para añadir 60 y 120 s). Las tres esperas se ejecutaron en paralelo una vez; la salida está en
`tmp/estabilizacion-2.6.0/m2/871-codex-exec-long.txt`. En cada una hubo **2 peticiones al modelo** (la inicial y la que recibe la
respuesta de `idu_do`) y **0 peticiones durante la espera**: la espera útil es el tiempo que trabaja `idu_do` (35/60/120 s) y la
espera vacía no gasta peticiones al modelo. Duraciones medidas y si el turno terminó en la misma llamada:

| Espera de `idu_do` | Espera útil | Turno completo | Peticiones al modelo durante la espera | Peticiones al modelo en total |
| ---: | ---: | ---: | ---: | ---: |
| 35 s | 35.000 ms | 39.828 ms | 0 | 2 |
| 60 s | 60.000 ms | 66.413 ms | 0 | 2 |
| 120 s | 120.000 ms | 124.728 ms | 0 | 2 |

En las tres, Codex espera en la misma llamada (no pide `wait` ni vuelve a llamar al modelo antes de recibir la respuesta). La
diferencia entre la espera útil y el turno completo es el arranque/cierre de Codex (3,8–4,7 s), no una petición al modelo.

## Actualizador y compatibilidad: fase #871 (2026-12-30)

Comprobado con Qwen 0.35.0 instalado en una carpeta temporal propia (`npm install --prefix … @qwen-code/qwen-code@0.35.0`), Qwen 0.14.5 instalado, Codex 0.180.0, OpenCode 2.7.0, Claude Code 2.1.358 y Pi 1.12.0, siempre contra el proveedor simulado local, con carpetas y `HOME` aislados y sin cuentas reales.

### Qwen 0.35.0 como agente (resultado literal)

`checkCliCapabilities("qwen", { command })`: **11 de 11 comprobaciones correctas**, versión `0.35.0`. `start`, `answer`, `tools`, `resume`, `read`, `readonly`, `stop`, `tokens`, `cost`, `isolation` y `mcp` en `ok`. La comprobación de `tokens` dice: «sus cuentas coinciden con lo enviado, incluidas las ejecuciones anteriores de la conversación; no informa 1 petición(es) auxiliar(es) (memoria)».

| Punto | Demostrado | Corrección |
| --- | --- | --- |
| Reanudar | Cada ejecución creaba una cápsula (`check-first`, `check-second`) y la borraba antes de la segunda; Qwen busca la sesión bajo `HOME/.qwen` y `QWEN_RUNTIME_DIR`, así que fallaba con «No saved session found with ID». En 0.35.0 las sesiones viven en `QWEN_RUNTIME_DIR`: dos `HOME` distintos con el mismo runtime reanudan bien. | `worker-capsule.ts` usa `qwenCapsuleSessionKey`: las ejecuciones de una misma sesión comparten cápsula, como Codex. Sin clave, todo es de esa ejecución. **No hay carpeta común entre tareas:** Qwen guarda ahí también sus memorias y pasarían de una a otra. La cápsula de sesión la barre `sweepStaleCapsules` cuando lleva tiempo sin uso. |
| Tokens | 3 respuestas de 1200/40 (con 1000 de caché dentro de los 1200) daban 6600/120 porque `qwen` no estaba en `INCLUSIVE_CACHE`; la cuarta petición es el extractor de memoria (`incremental-memory-extractor`, herramienta `respond_in_schema`) y Qwen no la suma en `result.usage`. | `qwen` pasa a `INCLUSIVE_CACHE`; el proveedor simulado marca la petición de memoria como auxiliar (no consume el guion) y la comprobación dice «no informa 1 petición(es) auxiliar(es) (memoria)» sin forzar el total. Qwen también informa de la conversación entera al reanudar (`COUNTS_WHOLE_SESSION`). |

### Qwen 0.14.5: 0 peticiones, código 0, «fetch failed»

Se probó quitando solo el proxy (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`): sigue fallando igual, 0 peticiones. La causa es de Qwen 0.14.5 con Node 26: su `undici` empaquetado lanza `InvalidArgumentError: invalid onError method (UND_ERR_INVALID_ARG)` al construir el cliente y el SDK lo envuelve como `TypeError: fetch failed`. No lo provoca `plainEnv` ni el verificador. El diagnóstico ya no llama «success» al evento final cuando no trae `is_error`: dice «el evento final no informa is_error».

### Comprobación como orquestador (aparte de la de agente)

`checkCliOrchestratorCapabilities` abre cada CLI con su receta real de `clean-clis.ts` y el proveedor/MCP simulados en carpetas aisladas: arranque, primera petición solo con `idu_do` (sin herramientas, servidores ni instrucciones ajenas), turno nuevo que llama a `idu_do` y termina, reanudación y herramienta prohibida pedida por el proveedor que no se ejecuta. Se expone en `idu-pi updates --check --orchestrator [cli ...] [--json]` y se guarda en una sección `orchestrator` aparte de `clis` en `cli-capabilities.json`.

| CLI | Resultado literal como orquestador |
| --- | --- |
| opencode 2.7.0 | **compatible como orquestador**: las 5 comprobaciones `ok` (`idu-pi_idu_do` solo en la primera petición). |
| codex 0.180.0 | **compatible como orquestador**: las 5 comprobaciones `ok`; la primera petición ofrece `mcp__idu_pi__idu_do` y las internas de Codex (`exec`, `wait`, las dos asíncronas), que son suyas y `exec` no ejecuta nada. |
| qwen 0.35.0 | **parcial como orquestador**: arranca, reanuda y no ejecuta la herramienta prohibida, pero la primera petición no ofrece `idu_do` (0.35.0 descubre MCP en segundo plano y no espera antes del primer turno en `stream-json`) y ofrece tres herramientas propias (`task_stop`, `tool_call`, `tool_search`); el turno no llega a llamar a `idu_do`. |
| claude 2.1.358 | **sin comprobar como orquestador**: no tiene receta limpia de orquestador con proveedor simulado en esta comprobación. |
| pi 1.12.0 | **sin comprobar como orquestador**: se abre por su extensión y otro camino, no por una receta limpia. |
| mcode, commandcode, antigravity, kimi | **sin comprobar como orquestador**: su receta todavía no tiene proveedor simulado en esta comprobación. |

Los estados no se mezclan: «compatible como agente», «compatible como orquestador», «parcial como orquestador» y «sin comprobar como orquestador» se muestran y guardan por separado.

### Recuento del panel (44 → 41)

`winget upgrade` solo devuelve apps con versión nueva: tras actualizar Node, Git y gh dejaron de aparecer, aunque seguían instaladas, y el inventario bajó de 44 a 41 (Pi sigue en npm). Ahora se lee también `winget list` y las apps ancladas al día permanecen con `updateAvailable: false`; el texto dice que el número cuenta «componentes vigilados (CLIs, servidores MCP y apps ancladas)».

### Textos y notas

- Los diagnósticos nuevos se escriben en español para personas, conservando los códigos internos (`start`, `tokens`, …) y el JSON; el panel de actualizaciones y `updates --check` / `--lessons` / la vista previa separan versión instalada, versión candidata, papel comprobado y qué pasó, y parten las frases por palabras en terminal estrecha.
- Se distinguen `fallo`, `no comprobado`, `comprobación caducada` e `incompatibilidad de opciones`; un fallo de la candidata cuando la instalada no arranca dice «no hay base para comparar» y no se llama regresión.
- `breakingLines` ignora «No known breaking changes», «no breaking changes», «without breaking changes», «sin cambios incompatibles» y frases negadas, también dentro de un encabezado Breaking, pero conserva una ruptura real en la misma línea («No breaking changes in X. BREAKING: Y removed»).
- Al aplicar una actualización se ve `instalando (N s)…`, `esperando (N s): lo usa …`, `falló: <causa saneada>` y `terminó: versión <real> instalada`; los segundos se calculan al llamar con el reloj que ya tiene la pantalla, sin temporizador nuevo.
- PODA pide la lista con `updates --all --json`. Sin `--all` se oculta lo que está al día, y una app sin orden propia para leer su versión (Blender, ffmpeg) salía siempre como fallida después de actualizarse bien.

Qwen 0.14.5 como orquestador da **no compatible como orquestador**: su receta limpia no arranca por el mismo fallo de su `undici` con Node 26 descrito arriba; no se mezcla con el resultado de 0.35.0.
