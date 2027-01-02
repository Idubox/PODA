# PODA Core: un agente propio que lee por API

**Experimental y apagado por defecto** (#883, #884 y #885). No forma parte de la 2.6.0. Solo se ha probado con proveedores simulados: que funcione con el simulador no demuestra que funcione con uno real.

## Qué es

Hoy todos los agentes de PODA son CLI: Claude, Codex, Pi y otras. PODA Core añade una segunda vía: PODA habla directamente con la API de un modelo y ejecuta ella misma lo que el modelo pide. De momento hace una sola cosa, **leer el proyecto y responder**: dónde se define algo, por dónde pasa, en qué archivos y líneas.

| | CLI | PODA Core |
| --- | --- | --- |
| Quién ejecuta las herramientas | La CLI, con sus reglas | PODA |
| Qué puede hacer | Lo que permita la CLI | `search` y `read`, dentro del proyecto |
| Con qué se paga | La cuenta o suscripción de la CLI | Una clave de API, aparte |
| Cómo se pide | Por nombre o por función | Solo por su nombre completo |

## Encenderlo

**Usar una API cuesta dinero aparte de tus suscripciones.** La cuenta de una CLI no sirve aquí, y PODA no lee sus credenciales.

1. Crea `poda-core.json` en la carpeta de IDU-PI (`IDU_HOME`). Nunca en un proyecto: podría elegir a dónde se manda su propio texto.
2. Pon la clave en una variable de entorno. En el archivo va **el nombre de la variable, nunca la clave**. Usa una variable propia, no una del sistema como `PATH`; una clave de menos de 8 caracteres no se acepta, porque no se podría ocultar bien.
3. Reinicia PODA.

```json
{
  "enabled": true,
  "providers": {
    "mi-proveedor": {
      "endpoint": "https://api.example.com/v1/chat/completions",
      "keyEnv": "MI_PROVEEDOR_API_KEY",
      "dataTier": "normal"
    }
  },
  "agents": {
    "core.lectura": { "provider": "mi-proveedor", "model": "nombre-del-modelo" }
  }
}
```

- El proveedor tiene que hablar el formato «chat completions» con herramientas y respuesta por partes.
- `dataTier` es el dato más delicado que puede ver: `libre`, `normal` o `critico`. Si no se pone, es `libre`, y casi ningún encargo de un proyecto le llegará.
- Opcionales: `effort` y `limits` en el agente, y `account` en el proveedor para distinguir dos cuentas.

Para apagarlo, quita el archivo o pon `"enabled": false`, y reinicia. Los registros quedan en `IDU_HOME/poda/core/`; se pueden borrar.

## Usarlo

Pide «que `core.lectura` busque dónde se define…». Antes de gastar, la lista de agentes enseña el proveedor y el modelo. La respuesta termina con dos datos que anota PODA, no el modelo:

- **Leído de verdad:** archivos y líneas que llegaron a recibir el modelo en algún momento de la ejecución, aunque después se hayan compactado.
- **Citas sin leer:** líneas que nombra y no llegó a ver.

## Planes de varios pasos

Para un encargo que se reparte entre varios: dos leen, otro lo comprueba y otro lo resume. Es un segundo interruptor. Sin `"plan": {}` en `poda-core.json` hay agentes, pero no planes.

El orquestador escribe el plan y lo manda a `core.plan`. PODA no decide pasos, no los añade y no los repite sola.

```json
{
  "steps": [
    { "id": "entrada", "agent": "core.lectura", "need": "Dónde entra una petición y qué la valida" },
    { "id": "salida", "agent": "core.lectura", "need": "Quién escribe la respuesta" },
    { "id": "junta", "kind": "join", "after": ["entrada", "salida"] },
    { "id": "revisa", "kind": "audit", "agent": "core.auditor", "need": "Comprueba las dos partes", "after": ["junta"] },
    { "id": "resume", "kind": "summary", "agent": "core.lectura", "need": "Explica el recorrido en diez líneas", "after": ["junta", "revisa"] }
  ]
}
```

| Paso | Qué hace | Lee archivos |
| --- | --- | --- |
| `read` (si no se pone `kind`) | Busca y responde | Sí |
| `join` | PODA junta los resultados, sin modelo ni gasto | No |
| `audit` | Comprueba en los archivos lo que dicen otros pasos | Sí |
| `summary` | Concluye con lo que recibe, en una petición | No |

Antes de gastar se comprueba el plan entero: 12 pasos como mucho, sin esperas en círculo, agentes que existen, nivel de datos y sitio en el presupuesto. Si un paso no puede hacerse, no empieza ninguno.

**El presupuesto es uno para todo el plan.** Por defecto son 400.000 tokens, 15 minutos y 2 pasos a la vez. Para cada paso que comprueba o concluye se apartan 40.000, que los lectores no pueden usar. Se cambia en `plan` con `maxTokens`, `maxMs`, `maxAtOnce` y `reserveTokens`. La respuesta dice lo gastado, y qué parte se cuenta por su máximo porque el proveedor no dio la cifra.

**Una revisión cuenta solo por lo que abrió.** PODA compara lo que cita cada parte con lo que el auditor leyó de verdad, y dice una de estas cosas:

- sin defectos;
- con observaciones;
- solo en parte, con lo que el auditor no leyó;
- la revisión no terminó, aunque otra de la misma parte sí lo hiciera;
- ya no vale, porque un archivo cambió después;
- nadie lo revisó.

Salvo en el primer caso y en el último, el plan consta como incompleto. También avisa si revisó el mismo modelo que hizo el trabajo.

**Lo leído viaja con el texto.** Si un paso recibe lo que otro sacó de un archivo que su proveedor no puede ver, no se hace, aunque haya pasos en medio. Tampoco si lo que otro escribió habla de claves, pagos o datos personales y quien lo escribió podía ver datos más delicados que él.

**Un plan cortado se puede seguir.** Se manda el mismo plan con `"resume": "CORE-…"`, el identificador que da la respuesta. PODA vuelve a mirar lo que miró cada paso terminado: si encuentra lo mismo, lo conserva sin pagarlo otra vez; si no, lo repite con todo lo que dependía de él. También lo repite si el registro del plan y el del paso no dicen lo mismo. Si el registro del plan está dañado, no lo sigue. Lo gastado antes sigue contando.

Límites de los planes:

- Si se sigue dos veces a la vez el mismo plan, cada una lleva su propia cuenta.
- Si aparece un archivo nuevo mientras el plan trabaja, las búsquedas ya hechas no se repiten. Solo se nota al seguirlo.
- Que una cita se haya leído no demuestra que lo que se dice de ella sea cierto: eso depende del auditor.
- Que un texto hable de datos delicados se decide por sus palabras. Puede rechazar uno inofensivo, y no reconoce uno que no las use.

## Seguir la ejecución de un agente suelto

Si un agente de PODA Core se queda a medias o se corta, la respuesta dice en una línea cómo seguir. Se manda otra vez lo mismo que se pidió (si el encargo llevaba `files`, también) con `run` y el identificador que dio la respuesta:

```json
{ "need": "Dónde se define el saludo", "agent": "core.lectura", "files": ["src/saludo.ts"], "run": "CORE-20260101000000-core.lectura-00000000" }
```

Solo se sigue si es el mismo agente, el mismo encargo, la misma carpeta, la misma configuración y la misma conversación o tarea. La conversación no se identifica por la pantalla —dos ventanas o un reinicio podrían compartir una pantalla desconocida—: se usa el identificador estable de la tarea de PODA o, si no hay tarea, el de la sesión del orquestador (`cli` y sesión). Si no hay ninguno de los dos, no se sigue nada y no se ofrece seguir. Si el identificador no existe, no es de PODA Core o es de otra ejecución, se rechaza con un mensaje claro y no se gasta. Una petición sin `run` empieza de cero.

**Se sigue a mano y es una decisión explícita.** Si una petición al modelo quedó sin respuesta, pudo cobrarse ya, y al seguirla el modelo puede volver a pedir algo parecido y cobrarse otra vez; PODA no lo reintenta solo, pero tampoco lo impide. Lo que quedó sin respuesta sigue contando como incierto y se descuenta por su máximo del margen de la ejecución que sigue, sin sumar dos veces su gasto.

Cada ejecución tiene como mucho una continuación para siempre: un archivo `<id>.next` en la carpeta de diarios que se publica entero y sin pisar nada (si ya existe, no se sustituye), y no se borra ni se recupera. Lo publica el proceso que va a hacer las peticiones, no el que lo lanzó.

**El diario es una máquina de estados.** Hay un único reductor puro (`reduceJournal` en `journal.ts`) que convierte los eventos en el estado de la ejecución o en el motivo por el que el diario no se puede leer; lo usan la admisión, la reproducción y la cuenta. Son imposibles y dejan el diario ilegible: `taken` en una raíz, `ended: incomplete` con una petición propia sin respuesta, una herramienta cuyos eventos no corresponden a una llamada de una respuesta anterior, y dos resultados para la misma llamada. Cada llamada de una respuesta tiene exactamente un resultado (`tool_done` o `tool_denied`); si el proceso murió antes de tenerlo, la reproducción lo reconstruye con una denegación y nunca deja una llamada sin resultado ni dos mensajes para la misma.

**Formato y versión.** El formato actual es la versión 2: la cabecera lleva `"version": 2`. Los diarios sin `version` son de la versión 1 (anteriores). En una continuación, la cabecera declara lo que hereda (`requests`, `pending`, `pendingTokens` y `read`) y los eventos volcados antes de `taken` tienen que cuadrar con esa declaración y con la ejecución anterior; si no se puede demostrar completa (por ejemplo, diarios de `e60169c`, que escribía `taken` antes de la herencia), se rechaza con un motivo claro y no se gasta. Los diarios de raíz sin `taken` siguen aceptándose con o sin versión.

**Cola incompleta frente a corrupción interior.** Una última línea cortada, sin su salto de línea, es una escritura parcial: se deja fuera y la ejecución se recupera. Cualquier otra línea dañada, o una línea cortada con salto de línea, es corrupción interior y se rechaza. Tras una escritura fallida (error de escritura o `fsync`) el diario no admite más líneas detrás: si falla `taken`, `started`, `model_request`, `model_answer` o `ended`, no se añade nada después de la cola cortada. Al recuperar, toda petición cuyo cierre (`model_answer` o `model_failed` no incierto) no conste cuenta como pendiente y se descuenta por su máximo.

**Secuencia exacta de una continuación.** No se altera el orden y cada paso comprueba lo que necesita antes de pasar al siguiente:

1. Leer el diario de la ejecución anterior (A) entero con el reductor: cabecera, formato, orden, estado de las peticiones y de las herramientas; una cola cortada se deja fuera y la corrupción interior o un estado imposible se rechazan.
2. Comprobar que el dueño de A está muerto, con su PID y su hora de arranque válida. Sin hora de arranque legible no se acepta ni siquiera `ESRCH` como muerte. Si sigue vivo, si no se puede saber o hay duda, se rechaza sin gastar.
3. Volver a leer A entera desde el disco **siempre que no haya `ended`**, aunque la primera lectura pareciera una continuación a medias, y repetir todas las comprobaciones sobre esa segunda lectura: entre la primera y la muerte A pudo pedir más, terminar o ser seguida. Solo la segunda lectura decide si se retrocede a su antecesor por ser media continuación.
4. Preparar la continuación (B) en su propio diario, versión 2: escribir en un solo volcado la cabecera que hereda de A (encargo, conversación, lo pendiente y su tope de tokens, las lecturas y las peticiones contadas) y TODOS los eventos heredados de A (respuestas del modelo, lecturas entregadas o rechazadas, compactaciones y lo que quedó sin respuesta). El reductor contrasta la herencia declarada con esos eventos antes de `taken`. B aún no es visible para nadie: no hay enlace que la publique.
5. Comprobar otra vez la cancelación y el plazo. La cancelación del proceso hijo se observa de forma síncrona con una marca que escribe el padre antes de publicar: si se canceló o venció, no se publica B, no se consume A y no se manda ninguna petición.
6. Publicar `A.next` con el identificador de B, entero y sin pisar nada. Primero se escribe y sincroniza la marca del temporal (con identidad de proceso); si la marca no se puede escribir, no se crea el temporal. Después temporal, `fsync` y enlace duro. La marca se conserva hasta confirmar el borrado del temporal o `ENOENT`. Si el enlace ya existe, otro ganó: se rechaza sin gastar y sin borrar el enlace ajeno.
7. Escribir `taken` en el diario de B, sincronizado. Desde aquí B es la única continuación de A.
8. Comprobar cancelación y plazo y hacer la primera petición.

**Qué pasa si el proceso muere o falla la escritura en cada hueco:**

| Muere entre | Qué queda | Qué se puede hacer |
| --- | --- | --- |
| Pasos 1 y 4 | Nada escrito por B | A se puede seguir otra vez |
| Paso 4 y 5 | El diario de B con la cabecera y lo heredado, sin `A.next` | B no se admite como continuación (nadie la publicó); A se puede seguir otra vez y el diario huérfano de B no cuenta |
| Paso 5 y 6 | Nada publicado | A se puede seguir otra vez; lo escrito para B no se toma por una continuación |
| Paso 6 y 7, o fallo al escribir `taken` | `A.next` apunta a B y B tiene ya todo lo heredado, sin `taken` (o con `taken` cortado) | B se sigue desde la petición que la nombró si su dueño está muerto; como A la publicó, se admite y conserva todo lo heredado |
| Paso 7 y 8, o fallo en `started`, `model_request`, `model_answer` o `ended` | B con `taken` y una cola incompleta como mucho; ninguna línea detrás del fallo | B se sigue desde lo que consta; lo heredado no se pierde ni se cuenta dos veces; toda petición sin cierre consta como pendiente y se descuenta |

**Qué se recupera y qué no.** Se recupera una escritura parcial en la última línea (esa línea se descarta), un fallo de `fsync` tras escribir una línea completa, y la cadena sigue tras un fallo en `taken`, `started`, `model_request`, `model_answer` o `ended`. No se recupera la corrupción interior ni un diario con estados imposibles (incluido `taken` en una raíz o `ended: incomplete` con una petición propia abierta): se rechazan. Tampoco se acepta una continuación cuya herencia no se pueda demostrar completa. Una pérdida de alimentación no está demostrada: se sincronizan los archivos (temporal, marca y diario), pero no el directorio que contiene los enlaces, así que no se puede garantizar que el nombre publicado sobreviva a un corte de corriente.

Lo que se escribe antes del enlace es lo que permite que un corte después del enlace no pierda respuestas del modelo, tokens, turnos ni evidencia. Un `model_request` escrito antes de enviar la petición cuenta como pendiente si el proceso muere antes de recibir la respuesta; solo lo que llevó una petición que de verdad salió cuenta como visto por el modelo.

No se puede seguir una ejecución cuyo proceso siga vivo —se sabe por su diario y por su PID con la hora de arranque—, ni una que ya tenga continuación: el rechazo dice cuál es la última de la cadena. Si no se puede saber si sigue viva, o el diario o el enlace no se pueden leer, se rechaza y se dice por qué; nunca se toma lo ilegible por ausente. Un diario antiguo sin PID ni hora de arranque, y sin `ended`, tampoco se sigue. Un diario ilegible nunca libera a un dueño vivo. Una continuación que no llegó a anotar `taken` solo vale si la anterior la publicó a ella como su siguiente; así no sirve de puerta trasera para seguir a la anterior. Si el enlace no se puede publicar (por ejemplo, en un disco que no admite enlaces duros), no se hace ninguna petición. No se publica sin identidad de proceso (PID y hora de arranque), y un `null` al leerla no se guarda en caché.

`maxTurns` cuenta todas las peticiones de la cadena, también las inciertas y las descartadas. Para ofrecer seguir y para admitir la continuación se usa la misma cuenta sobre los mensajes que de verdad se van a reconstruir, teniendo en cuenta lo que se puede compactar: no se sigue si ya terminó, si un archivo fue retirado o si no queda ni una petición de cierre. Tampoco se ofrece seguir si ya no queda margen de peticiones o de tokens.

## Cuando no cabe en el margen

Cada petición vuelve a enviar toda la conversación. Si no cabe o hay que concluir por falta de margen, PODA retira en un solo lote las lecturas antiguas de `search` y `read` que salieron bien, de la más vieja a la más nueva, y deja en su sitio una línea con lo que se pidió, el archivo y las líneas, y que se puede volver a pedir. No toca las de la última respuesta del modelo ni pide al modelo que resuma: no hace ninguna petición de más.

No se retiran las instrucciones, el encargo, los archivos señalados, lo de otros pasos, lo que dijo el modelo, los rechazos ni los avisos de cambio (estos se conservan aunque se quite su contenido). Solo se compacta lo que el modelo ya recibió, nunca una lectura nueva ni una que cambió hasta que la reciba de verdad; la evidencia y la nota de que se usó el valor actual solo cuentan si la petición llegó a salir. No se sustituye nada si la línea que quedaría no es más corta que lo que sustituye. Si ni siquiera compactando cabe un resultado nuevo, no se compacta nada y se rechaza ese resultado. Antes de abortar por falta de margen de peticiones, tiempo o repeticiones también se intenta compactar.

Lo que se retira se puede volver a pedir: no cuenta como repetido y se lee otra vez con los permisos de ese momento, hasta que se acaba por los límites de siempre. La evidencia y las cuentas no cambian; una retirada de archivo detiene igual la ejecución. El aviso de búsqueda incompleta se conserva tal cual, y la línea dice que volver a pedirla leerá lo que haya entonces. Las rutas y los textos que vienen del proyecto o del modelo se escapan y se acotan, para que ningún corchete ni separador Unicode pueda imitar un aviso de PODA. Queda anotado en el diario como `tool_compacted`, con la línea exacta y la evidencia, en un solo evento y un solo volcado a disco por lote; el lector también acepta el evento individual de diarios anteriores. El contenido compactado se libera: no llega a la pantalla ni al registro de delegación.

Al seguir una ejecución que compactó, el diario dice qué se compactó y se reconstruyen los mismos mensajes que vio el modelo: una lectura ya compactada se reconstruye con su línea y su evidencia guardadas, sin reabrir el archivo. La conversación se reconstruye por respuesta y por llamada, con exactamente un resultado por llamada. La evidencia y las notas de una lectura nueva o cambiada van ligadas a la identidad concreta de esa lectura y solo cuentan si viajó en una petición que de verdad salió. La sustitución se decide comparando los bytes del mensaje ya serializado, no solo los del contenido. Volver a leer algo compactado no aparece como repetido y una lectura ya compactada no se rechaza por no caber. Lo que se vuelve a leer en la continuación también se puede compactar.

En una prueba con proveedor simulado, con un archivo fijo de 120 líneas, se ahorraron 3.459 tokens estimados (10.375 bytes); es una simulación, no una medida real.

## La misma evidencia para una CLI y para una API

Con PODA Core encendido, PODA mira el proyecto con git antes y después de cada encargo, lo haga una CLI o un agente propio. Así puede decir qué archivos se añadieron, cambiaron o borraron, también con un agente que solo lee: **que no cambió nada solo se sabe si se ha mirado**. Si cambia algo mientras trabaja uno que solo lee, PODA avisa.

`evidence.ts` junta eso con lo que `idu_do` ya anotaba de cada encargo. No guarda otra contabilidad.

| Dato | De dónde sale |
| --- | --- |
| Qué cambió, y la revisión antes y después | PODA, con git |
| Cómo terminó o se detuvo, intento y a cuál repite | PODA |
| Qué modelo respondió, tokens y precio | Lo dice la CLI o el proveedor |
| Si está probado, revisado o verificado | Las pruebas y las auditorías de otros, nunca lo que el agente dice de su trabajo |

- Lo que nadie midió consta como desconocido, con su motivo, y nunca como cero.
- Lo cobrado, el precio calculado y la cuota son tres datos distintos.
- Un trabajo solo consta como verificado si se revisó todo lo que cambió. Los registros de antes, en los que nadie miró el proyecto, no pasan a verificados.
- Entre lo que cambió se señalan aparte las pruebas, la configuración, lo que ejecuta y lo que comprueba. Se decide por el nombre del archivo.
- Al seguir una ejecución cortada, cada una lleva solo su gasto. Sumarlas no cuenta nada dos veces.

Lo que no ve: los archivos que git ignora, lo de dentro de un submódulo, un cambio que se deshizo antes de terminar y quién hizo cada cambio, porque tú también puedes estar editando. Con más de 500 archivos con cambios sin commit no mira, y lo dice.

El mismo encargo de lectura por las dos vías, con proveedores simulados. **No compara modelos ni calidad**, solo qué se puede saber de cada vía. Los tokens son inventados. Se repite con `test/poda-core-evidence.test.ts`.

| | PODA Core | CLI simulada |
| --- | --- | --- |
| Vía | API, sin CLI | CLI |
| Intento | 1 | 1 |
| Se pidió | poda-core · simulado/modelo-a | claude · anthropic/modelo-cli |
| Corrió | poda-core · simulado/modelo-a | claude · anthropic/modelo-cli |
| Dice que respondió | modelo-a | modelo-cli |
| Cómo acabó | terminó | terminó |
| Archivos que cambiaron | ninguno, comprobado | ninguno, comprobado |
| Entrada nueva | 300 | 10 |
| Caché leída | 0 | 0 |
| Caché escrita | no consta: el proveedor no lo dijo | no consta: la CLI no lo dijo |
| Salida | 30 | 2 |
| Faltan cifras | no | no |
| Costo | no consta: nadie dio un precio | no consta: nadie dio un precio |
| Comprobado | solo que terminó | solo que terminó |

## Qué garantiza

- **Apagado no cambia nada.** `withPodaCore` devuelve el mismo objeto que recibió. Encendido, las llamadas a una CLI pasan con sus mismos argumentos; lo único que se añade es mirar el proyecto con git antes y después.
- **Lo que se enseña es lo que corre.** El destino se fija en un plan de un solo uso. Si después cambia el modelo, la dirección, la cuenta, la clave o el nivel de datos, no arranca: dice a dónde iría ahora, y eso vale desde el próximo turno.
- **No hay sustitutos.** Sin clave, sin permiso o con un error, lo dice y termina. PODA tampoco lo propone cuando se agota la cuota de una CLI.
- **Solo lee el proyecto.** Rutas relativas, sin enlaces, sin archivos ocultos ni de claves, sin los que piden un nivel de datos que el proveedor no tiene, y sin lo que retiraste con `/fuentes`. Si retiras algo que ya leyó, no da su respuesta; lo leído ya había llegado al proveedor.
- **Tiene límites:** 12 peticiones, 5 minutos, 200.000 tokens, 4.000 por respuesta y 2 trabajos a la vez. Guarda margen para responder con lo que tenga, y entonces consta como incompleto. Una lectura que no cabe en ese margen no se manda.
- **Lo dudoso se dice.** Una respuesta cortada, o que termina por un motivo desconocido, queda como incierta, no se repite sola y avisa de que pudo cobrarse. Una cifra que falta no se cuenta como cero, y una que no cuadra consigo misma no se usa. Al seguir una ejecución, lo que quedó sin respuesta se descuenta por su máximo.
- **La clave solo va en la petición.** No aparece en registros, mensajes ni errores. Los secretos de los archivos se ocultan antes de enviarlos, con los límites de `memory-engram-comparison.md`.

## Límites conocidos

- El máximo de tokens no es exacto. PODA estima cada petición antes de mandarla y corrige la estimación con lo que cuenta el proveedor; una puede pasarse algo.
- Si un archivo es delicado se decide por su nombre y el de sus carpetas, no por lo que contiene.
- Una retirada no corta la petición que ya está en marcha: se paga, y su respuesta se descarta.
- `/limite` y `/cuota` no miden estas cuentas, y no se calcula su costo en dinero.
- La pantalla no enseña el detalle de una ejecución de PODA Core, solo su progreso y su resultado.
- Escribir a `core.lectura` desde la pantalla no funciona: solo se llega por `idu_do`.
- Un plan y un agente suelto se pueden seguir desde `idu_do`. Para un agente suelto se repite el mismo `need`, `agent` y, si los hubo, `files`, con `run`, y solo desde la misma conversación o tarea con identidad estable. Para un plan se repite el mismo plan con `resume`; seguir un plan no exige la misma conversación, solo el mismo plan, archivos, carpeta y configuración.
- No recibe habilidades, instrucciones del proyecto ni servidores MCP. Si se le piden habilidades, lo dice y no empieza.
- Un plan no espera sitio: si uno de sus agentes ya tiene todos sus trabajos ocupados, no empieza.
- Que retires un archivo a mitad de trabajo se nota si el encargo tiene una tarea de PODA. Si esa tarea no se puede leer, el agente se detiene.
- Codex puede no pasar la variable de la clave al servidor de PODA. En ese caso se dice que falta.
- La búsqueda es de texto literal y no mira en `node_modules`, `dist` y carpetas parecidas. Dice siempre qué no miró.

## Cómo está hecho

Todo vive en `src/poda/core/`. El resto de PODA solo lo conoce donde `idu_do` abre su puerta a los agentes (`delegate-server.ts` y `pi-idu-do.ts`), en la regla que impide proponerlo como relevo y en `watch`, la función opcional que mira el proyecto y que apagado no existe.

| Archivo | Responsabilidad |
| --- | --- |
| `contract.ts` | Lo común a una CLI y a una API: encargo, destino, plan, eventos y resultado |
| `config.ts` | Leer y comprobar `poda-core.json` |
| `planner.ts` | Decir dónde correría y comprobar que sigue igual al arrancar |
| `port.ts` | Poner estos agentes junto a los de la flota |
| `host.ts` | Abrir el proceso del agente, escucharlo, pararlo y contar cómo acabó |
| `worker.ts` | Lo que corre en ese proceso |
| `cli-engine.ts` | La vía CLI bajo el mismo contrato. Solo para comparar en pruebas |
| `tree-seen.ts` | Qué cambió en el proyecto mientras trabajaba un agente, según git |
| `evidence.ts` | Lo que se sabe de cada ejecución, igual para una CLI y para una API |
| `workspace.ts` | `search` y `read`, con todo lo que no se puede leer |
| `transport.ts` | La salida a la red y el único sitio con la clave |
| `chat-provider.ts` | Una petición al modelo y su respuesta por partes |
| `journal.ts` | El registro de cada ejecución. Guarda rutas, líneas y huellas, no el texto de los archivos |
| `api-engine.ts` | El ciclo: pedir, comprobar, leer y concluir |
| `plan-spec.ts` | Leer un plan y rechazar el que no se puede hacer |
| `plan-runner.ts` | Hacer los pasos en su orden y decir qué quedó comprobado |
| `budget.ts` | Los tokens de un plan: lo apartado, lo prestado y lo gastado |
| `places.ts` | Cuántos trabajos tiene cada agente a la vez |
| `reservations.ts` | El único sucesor de cada ejecución (`<id>.next`), publicado sin pisar, y si otra puede seguirla |
| `plan-journal.ts` | El registro de un plan, para poder seguirlo |

### Decisiones

- **TypeScript, dentro de PODA.** El trabajo es esperar a la red y leer archivos, y ya existen aquí los niveles de datos, los secretos, las cuentas y las fuentes retiradas. Rust, Go o Blood añadirían otro compilador sin quitar ninguna espera. Se volverá a mirar con mediciones en #875.
- **Sin dependencias nuevas.** `fetch` de Node basta.
- **Se pide por nombre completo.** Se llama `core.lectura` y no `core-1`. Los guiones no se admiten: pedir la primera parte de un nombre con guion bastaría para que PODA lo eligiera.
- **Los datos que faltan llevan su motivo.** Pedido, resuelto y observado son tres datos distintos: si el proveedor dice que respondió otro modelo, se avisa.

### Por qué corre en un proceso aparte

Decidido el 31 de diciembre de 2026, con dos revisiones independientes: una de arquitectura (Gemini, por Antigravity) y una técnica (Codex). Las dos llegaron a lo mismo, y se comprobó en el código.

La primera versión corría dentro del proceso de `idu_do`. Ese proceso atiende también a las CLI que están trabajando: si el agente se atascaba o agotaba la memoria, se las llevaba consigo.

| Alternativa | Resultado |
| --- | --- |
| Dentro del proceso de `idu_do` | Descartada: un fallo del agente corta todo lo demás |
| **Un proceso hijo por ejecución, o por plan** | **Elegida**: se cierra solo él, y lo que hizo queda escrito |
| Un servicio siempre encendido | Descartada: añade puerto, permisos y versiones para un trabajo que dura minutos |
| El hijo a través de `runner.ts`, como una CLI | Descartada: no le da entrada, y por ahí van la clave, la orden de parar y el aviso de que PODA se cerró. Además lee la salida como la de una CLI |

**El núcleo no sabe dónde corre.** `api-engine.ts` y `plan-runner.ts` son los mismos dentro o fuera. `host.ts` y `worker.ts` son lo único que conoce el proceso; el resto de PODA ve el mismo contrato.

**Cómo se comporta el hijo:**

- Recibe la clave por su entrada, nunca como argumento ni variable. No hereda las demás claves del usuario.
- Tiene 512 MB de memoria como máximo.
- Al cancelar tiene 5 segundos para parar y dejarlo escrito. Si no lo hace, PODA lo cierra.
- Si PODA se cierra, el hijo lo nota, para y lo escribe.
- Si muere sin responder, PODA dice si algo pudo cobrarse. Si no puede confirmar que se cerró, también lo dice, no da el trabajo por terminado y le guarda su sitio hasta que desaparezca. Se puede volver a intentar.
- PODA comprueba cada línea que dice el hijo. Lo que ya sabe, como el agente o el registro, no lo toma de él.

**Qué se reutiliza y qué no:**

| Necesidad | De dónde sale |
| --- | --- |
| Cerrar el proceso y confirmarlo | `killChildTreeAsync`, el de las CLI |
| Leer líneas del hijo | `PodaLineBuffer`, el de las CLI |
| Comprobar el gasto que dice el proveedor | `readPodaUsageReport`, del intermediario de P07 |
| Escribir el registro sin perder líneas | `podaDurableAppend`, de P07 |
| Bytes por token al estimar | La constante de P07 |
| Descontar lo que quedó sin respuesta | La idea de P07: se cuenta por su máximo |
| Permisos, secretos, fuentes retiradas, nivel de datos | Los de PODA |
| Turnos, cancelación y registro de encargos | Los de `idu_do` |

Del intermediario de P07 (`p07-5-operational-broker.ts`) se dejó lo que solo sirve a las misiones aisladas: Docker, la credencial de Command Code, el archivo de control, la activación y la pausa preventiva. La reserva exacta, de un token por byte, tampoco sirve aquí: el agente concluiría antes de empezar.

**Riesgos que quedan:**

- Cada ejecución tarda algo más en arrancar, lo que tarda Node.
- Si PODA muere a la fuerza justo cuando el hijo está en un cálculo largo, este no lo nota hasta que termina ese cálculo.
- De un plan solo se sabe desde fuera que algo pudo cobrarse, no qué paso. El detalle está en su registro.

### Compatibilidad de las CLI con el contrato

Sale de leer los adaptadores, no de ejecutarlas con cuentas reales. Los detalles están en `cli-events.md`.

| CLI | Tokens de caché | Servidores añadidos por PODA |
| --- | --- | --- |
| Claude, OpenCode, Pi, Gentle Shell | Aparte de la entrada | Sí |
| Codex, Qwen | Dentro de la entrada | Sí |
| Command Code | Dentro de la entrada | No |
| Antigravity, `mcode`, Kimi | No se sabe | Sí |

- **Vale igual para una API:** niveles de datos, ocultar secretos, clasificar errores del proveedor, cuentas de tokens y fuentes retiradas.
- **Es propio de una CLI:** arrancar y cerrar procesos, sus carpetas temporales y la configuración de sus herramientas.

## Probarlo

`test/poda-core-contract.test.ts`, `test/poda-core-engine.test.ts`, `test/poda-core-process.test.ts` para el proceso aparte, `test/poda-core-evidence.test.ts` para la evidencia de las dos vías, `test/poda-core-plan.test.ts` para los planes, `test/poda-core-follow.test.ts` para seguir la ejecución de un agente suelto desde `idu_do` (también con el proceso hijo real y un servidor HTTP local en `127.0.0.1`) y `test/poda-core-compact.test.ts` para retirar lecturas antiguas cuando falta margen. La segunda levanta un servidor en este equipo y recorre el camino completo desde `idu_do`: respuesta en trozos, cortada o ilegible, error, redirección, cancelación, límite y reanudación.

Falta, y necesita permiso para gastar: una petición real a un proveedor.
