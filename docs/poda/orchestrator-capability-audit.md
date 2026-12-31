# Qué puede consultar un orquestador de PODA fuera del proyecto

Fecha: 2026-12-28 · Rama `chore/release-2.6.0`, base `232f31f`, sin commits.
Estado: **etapas 1 a 5 implementadas, sin commit**, probadas con servidores y un GitHub ficticios, sin red. La etapa 6 (limpiar la `memoria` antigua) sigue sin autorizar.
La sección 0 dice cómo quedaron las etapas 1 a 3, y la 10, las etapas 4 y 5. De la 1 a la 8 está la auditoría original: describe lo que había **antes**. La 9 es el plan y la propuesta con que se autorizaron las etapas 4 y 5.

## 0. Cómo quedó

### Qué hace PODA con una necesidad

| Nivel | Cuándo | Qué recibe el orquestador |
| --- | --- | --- |
| **A. Lo resuelve** | La petición es solo leer un archivo del proyecto (`lee src/app.ts`) | El contenido, en la misma llamada |
| **B. Lo lee fuera** | Hasta 3 direcciones de GitHub de la misma clase, de repositorios que pediste en la tarea. Primero en público; tu servidor de GitHub, solo si esa vía no responde o llegó a su límite (sección 10) | El contenido, en la misma llamada. Se envía solo lo que nombra la dirección, nunca palabras de la petición |
| **C. Recomienda** | Hay varias vías, falta la dirección exacta o hace falta una pregunta en texto libre (Context7) | Una línea con quién lo da |
| **D. Lo dice** | Nada de lo que conoce lo da | Una línea con el motivo, y se anota la necesidad sin resolver |

Una petición normal no recibe nada de esto: 13 de 13 frases de prueba sin línea, sin lectura y sin necesidad anotada.

Repetir la misma petición vuelve a la lista de siempre: PODA no lee dos veces por su cuenta.

**El nivel B usa la red**, solo para un repositorio que tú pediste. Los nombres de las herramientas de GitHub no se han comprobado con un servidor real; si no coinciden, PODA recomienda en vez de leer.

### Motivos que ahora se distinguen

| Motivo | Ejemplo |
| --- | --- |
| Denegado explícitamente | Un servidor que el usuario desactivó. No se sugiere otra vía |
| Fuera del límite predeterminado | `look` fuera del proyecto. "No es una prohibición" |
| Sin comprobar | PODA no conoce una vía. "No significa que no exista" |
| No configurado | Un servidor que no está en ninguna CLI que PODA lee |
| No disponible en ese momento | El servidor no respondió o se cerró |
| Incompatible | Un servidor por dirección web: el armario solo arranca comandos |
| Fuente insuficiente | Context7 muestra la 3.7.0 y se pidió la 3.9.0 |
| No está en esta CLI | Búsqueda web con Claude; Antigravity sí la tiene |
| Hacía falta que tú lo pidieras | Un repositorio o un archivo de fuera que solo propuso el modelo |
| No existe o es privado | GitHub responde lo mismo a las dos cosas sin credenciales |
| Límite del proveedor | Las consultas por hora de GitHub sin credenciales, con la hora en que se renuevan |

También quedan corregidos los demás defectos de la sección 4: solo se ofrecen servidores que pueden arrancar, un nombre desconocido ya no trae el catálogo y `codegraph` no se sugiere para repositorios ajenos.

### Privacidad

- `memoria` oculta los secretos conocidos al guardar, actualizar, guardar peticiones y copiar desde Engram.
- Al leer, oculta también lo que se guardó antes. **No modifica las filas existentes.**
- El armario oculta en un solo punto lo que responde **cualquier** servidor, a agentes y a orquestador, también en errores y respuestas anidadas. Conserva la forma, los números y los datos binarios.
- Ocultar dos veces da lo mismo que una, y ya no quedan los cuatro primeros y últimos caracteres.
- De paso se corrigió un falso positivo: frases normales sobre tipos de autenticación se ocultaban como si llevaran una clave.

**No es una detección universal.** Siguen sin verse:

- Una clave dicha en prosa.
- Lo que responde un MCP entregado **directamente** en la cápsula de un agente: no pasa por PODA. Mientras exista esa vía, **la flota no está protegida entera**: solo lo que pasa por el armario, `look` y la memoria.
- El índice de búsqueda de una `memoria` antigua encuentra la fila por un trozo del secreto, aunque la devuelve oculta. Limpiarlo es la etapa 6.

### Qué se aprende del orquestador

Se anota en el registro que ya existía (`delegations.jsonl`), como `capability` de las entradas `direct`:

- Clase pedida, qué predijo la política activa y qué habría predicho la sombra.
- Qué estaba disponible, qué se eligió, qué se abrió y qué herramienta respondió.
- Omisión recuperada, necesidad sin resolver, fuente insuficiente, vía alternativa y motivo.
- Milisegundos y caracteres.

Solo nombres que PODA conoce. No guarda la petición, rutas, direcciones, argumentos, contenido ni nombres inventados (quedan como `?`). `/aprendizaje` lo muestra en un bloque propio, separado de los agentes. Nada de esto cambia el predictor.

### Predictor activo y en sombra

`/aprendizaje` da ahora precisión y cobertura juntas, las omisiones recuperadas y cuántas entregas sin uso ahorra la sombra por cada omisión de más. Con tus datos de 30 días para `codegraph`, en agentes:

| | Aciertos | Sin uso | Omisiones | Precisión | Cobertura |
| --- | --- | --- | --- | --- | --- |
| Activa | 17 | 20 | 1 | 46 % | 94 % |
| Sombra | 14 | 3 | 4 | 82 % | 78 % |

La sombra ahorra 17 entregas sin uso a cambio de 3 omisiones más: unas 5,7 por omisión. **Conviene solo si recuperar una omisión cuesta menos que 5,7 entregas sin uso.** Ese costo todavía no se conoce en agentes, así que no se activa.

En el orquestador la cuenta es distinta. Una sugerencia sin uso cuesta unos 13 tokens, porque no carga el servidor. Una omisión puede costar una llamada más a `idu_do`, y con ella otro paso del modelo sobre todo su contexto. Ahí interesa más la cobertura que la precisión.

Límites: la sombra se juzga con lo que se usó bajo la política activa, que influye en lo que se usa. Una capacidad que hizo falta y nadie pidió no se ve.

### Medidas

Con servidores ficticios locales. Tokens estimados como caracteres / 4. Las llamadas se cuentan siguiendo el flujo, no con un modelo real.

| | Antes | Ahora |
| --- | --- | --- |
| Petición normal | Sin línea extra | Igual |
| Primera respuesta sin vía disponible | 244-278 caracteres, a veces con `codegraph` equivocado | 367-386, con el motivo: unos 30 tokens más |
| Leer dos PR con GitHub configurado | 4-5 llamadas a `idu_do` | **1**, en 45 ms |
| Dos archivos de Dracula y Borg con su dirección | 4-5 llamadas | **1** |
| Pedir un servidor que no existe | Unos 8 KB en tu equipo | 121-176 caracteres |
| Tiempo de preparar un `need` | 100-116 ms | 98-110 ms |
| Reconocer la clase | No se hacía | 2 µs |
| Ocultar 20.000 caracteres | 0,12 ms, solo texto | 0,23 ms, con la estructura |
| Llamadas a modelos hechas por PODA | 0 | 0 |
| Registro | Una entrada por uso del armario | De 66 a 216 bytes más en esa entrada, y otra de unos 300 bytes por `need` con algo previsto o reconocido |

Crecimiento: con 100 de esas entradas al día serían unos 30 KB diarios, 0,9 MB al mes, dentro del tope de 8 MB que ya tenía el registro. Es un cálculo, no una medida de tu uso.

**Capacidades:** se conservan todas las que pueden arrancar. Lo que no se sugiere sigue a una llamada del armario (probado).

### Qué falta comprobar

- Con un orquestador y un servidor de GitHub reales. El PODA que está abierto ahora usa la versión anterior: hay que reiniciarlo.
- Si la línea de recomendación cambia lo que hace el modelo. `/aprendizaje` lo irá mostrando.
- Las frases de prueba las escribí yo. "Mira cómo lo resuelve Engram" solo se reconoce si ya pediste ese repositorio en la tarea.

Pruebas: `test/poda-capability-audit.test.ts` (con `test/capability-lab.ts` como escenario), `test/poda-privacy.test.ts` y `test/poda-learning.test.ts`.

## 1. Conclusión

1. **La limitación es estructural.** PODA quita a Claude todas sus herramientas propias, incluidas las de web y consola, y no pone nada en su lugar para leer un repositorio público, un PR, un commit o una página.
2. **PODA no avisa de ese hueco.** Al pedir código de otro repositorio, sugiere `codegraph`, que solo conoce el proyecto local. Nunca dice "aquí nada lo cubre".
3. **Parte del incidente fue error mío.** Escribí "no accesible" tras comprobar una sola fuente, Context7. Lo correcto era "Context7 no lo contiene; no se comprobó otra vía".
4. **La pieza que decidiría existe y casi no está conectada.** `resolveCapabilityRoute` contempla herramientas propias, `idu_do`, armario y agentes, pero en producción solo recibe un nombre ya escrito en la petición o una ruta denegada.
5. **PODA ya consulta GitHub** para sus propias versiones (`doctor.ts:92`, `inventory.ts:117`), sin ofrecérselo al orquestador.
6. **Recomendación:** primero que PODA diga la verdad sobre lo que cubre (etapas 1 y 2, sin red ni permisos nuevos). Después, si lo autorizas, una lectura restringida de repositorios públicos dentro de `look`.

## 2. El incidente

### Qué se usó de verdad

| Mecanismo | Qué pasó | Clasificación |
| --- | --- | --- |
| Context7, por el armario | Consultado. La etiqueta más nueva que mostró fue v3.7.0; no trajo los PR ni los archivos | Recurso **no indexado** y **fuente desactualizada** |
| Servidor de GitHub | No está en el armario: `There is no server "github"` | **No configurado** en las CLI de la flota que PODA lee. En proyecto, plugins o conectores de Claude: **desconocido** |
| WebFetch, WebSearch y Bash de Claude | Existen en Claude Code; el arranque los quita | **No cargada**, por decisión de PODA |
| Playwright | Ofrecido. No lo consulté | **Recurso no consultado**. Tampoco habría servido: `browser_navigate` no se declara de solo lectura y se rechaza (**permiso insuficiente**) |
| Predictor (`need`) | Repetido ahora: primero `codegraph`; después, nombres sin explicación | **No recomendó** nada útil. Si lo consulté entonces: **desconocido** |
| Agentes | No se usaron | **Restricción explícita** del encargo |
| Red o transporte | Sin indicios de fallo | No se atribuye |

### Causa

- **Demostrado:** con esta configuración, ninguna vía directa del orquestador lee un repositorio público, y PODA no lo dice.
- **Demostrado:** los recursos existen. Tú verificaste en GitHub la versión estable 3.9.0 (commit `fa4ed0b318abaa13d8002f292297a6e31da1d6ed`), los dos PR y los tres archivos. Yo no los he leído.
- **Pendiente:** si algún agente de la flota puede leer GitHub. No se comprobó porque no se podían lanzar agentes.
- **Pendiente:** si tienes un servidor de GitHub configurado donde PODA no mira.

## 3. Qué pierde cada CLI al arrancar con PODA

Leído en `orchestrator.ts:185-217` y `clean-clis.ts`; comprobado con las recetas reales en una carpeta ficticia, sin arrancar ninguna CLI.

| CLI | Cómo se limita | Qué conserva para leer fuera del proyecto |
| --- | --- | --- |
| **Claude** | `--tools ""`, MCP estricto, sin skills ni ajustes del usuario | **Nada** |
| **Codex** | Configuración aislada, solo lectura, sin consola ni búsqueda web | Nada. Solo utilidades de recursos MCP |
| **Antigravity** | Un hook niega consola, escritura y subagentes | **`read_file`** y **`search_web`** |
| **Command Code** | Un módulo deja solo `idu_do` | Nada |
| **Pi y gentle-shell** | Sin extensiones, skills, MCP ni herramientas propias | Nada |
| **OpenCode** | Todas las herramientas desactivadas salvo `idu_do` | Nada |
| mcode, kimi, qwen | Lista de herramientas vacía o solo `idu_do` | Nada |

El mismo encargo puede resolverse con Antigravity y no con Claude, y PODA no se lo dice a ninguno.

### Qué recupera Claude y qué no

| Perdido | Cómo se recupera |
| --- | --- |
| Read, Grep, Glob | `look`, **solo dentro del proyecto** |
| Edit, Write y pruebas | `edit`, `undo` y `test` |
| MCP del usuario | `armario`, si arrancan con un comando y la herramienta declara que solo lee |
| Skills e instrucciones | `armario` |
| Subagentes | Agentes de la flota |
| **WebFetch, WebSearch, Bash** | **No se recuperan** |
| **Archivos fuera del proyecto** | **No se recuperan** |
| **MCP por dirección web, conectores de claude.ai** | **No se recuperan** |

El aislamiento tiene motivos (contexto, costo y permisos) y no propongo quitarlo. Lo que falta es saber qué se perdió y tener un sustituto acotado.

## 4. El armario

| Pregunta | Respuesta |
| --- | --- |
| ¿Qué usa directamente el orquestador? | Herramientas MCP con `readOnlyHint` y no destructivas, `codegraph_explore`, skills e instrucciones |
| ¿Qué servidores descubre? | La unión de los que configuran las CLI de sus agentes (`unionArmario`, `delegate-server.ts:727`), más `memoria` y la mochila |
| ¿Cómo se autorizan? | Por estar en la configuración de usuario de esas CLI y no desactivados (`worker-capsule.ts:596`). No mira la del proyecto, plugins ni conectores |
| ¿Qué recibe el predictor? | Palabras de la petición, **nombres** de servidores y skills, e historial. Ni descripciones ni herramientas |
| ¿Aprende de lo que usa el orquestador? | No. Solo de los agentes |
| ¿Sabe el orquestador que hay alternativa? | Solo si la petición nombra el servidor. Si no, a la segunda consulta ve una lista de nombres |
| ¿Está conectado `resolveCapabilityRoute`? | A medias: servidor o skill nombrado (`:883`, `:888`) y ruta fuera del proyecto (`:1212`) |
| ¿Una limitación produce una recomendación? | No |
| ¿Distingue documentación, código, web y repositorios? | No |

### Defectos encontrados

1. **Un límite por defecto se presenta como prohibición.** `look` fuera del proyecto responde "denegado explícitamente… No se delega", aunque el usuario lo haya autorizado.
2. **Se ofrecen servidores que no pueden arrancar.** Los configurados por dirección web aparecen en la lista y fallan con `cannot be started from here`. Existe una lista correcta, `brokerable` (`agents.ts:495`), que aquí no se usa.
3. **`codegraph` se sugiere por palabras como "código" o "archivo"**, aunque se hable de otro repositorio (`:789-792`).
4. **Lo no comprobado se llama "no instalado"**: es el valor por defecto de `resolveCapabilityRoute`.
5. **Pedir un servidor que no existe devuelve el catálogo entero**: unos 8 KB aquí, por las descripciones de las skills.
6. **La ruta dice qué está cubierto, no por quién**: su destino es el nombre de la capacidad.

### El predictor en tu uso real

Según el resumen de PODA de los últimos 30 días que enviaste. Mide lo que se entrega a los agentes, no al orquestador:

| | Casos | Aciertos | Sin uso | Omisiones |
| --- | --- | --- | --- | --- |
| `codegraph` | 38 | 17 | 20 | 1 |
| `memoria` | 4 | 0 | 2 | 2 |
| Resto de servidores | 3 | 0 | 1 | 2 |
| Skills | 12 | 0 | 12 | 0 |

Fuera de `codegraph` no hay ningún acierto en 19 casos. Son pocos para juzgar, pero **no hay historial con el que aprender a elegir una fuente externa**. El predictor en sombra tampoco acierta ninguno de esos 19.

### Funciones existentes sin conectar a `idu_do`

| Función | Dónde se usa hoy |
| --- | --- |
| Pasos "herramienta propia", "`idu_do`" y "agente" de `resolveCapabilityRoute` | Solo en pruebas |
| `capability-catalog.ts`, `capability-pool.ts`, `routing-advisor.ts` (permisos, red, recursos requeridos) | La otra entrada, `src/idu-do.ts`, y la CLI. No el terminal |
| Lectura de versiones de GitHub | `doctor`, `idu-pi updates --notes` |
| Direcciones que el usuario escribió en el chat (`PODA_DO_SOURCES`, `mochila.ts`) | Solo para añadir a la mochila |

`cli-capabilities.ts` comprueba si una CLI funciona, no qué puede investigar.

## 5. Matriz de investigación

Para un orquestador Claude con la configuración actual.

| Necesidad | Hoy | Cobertura |
| --- | --- | --- |
| Documentación de bibliotecas | Context7 | Sí, con las versiones que tenga indexadas |
| Repositorios públicos | — | **Ninguna** |
| Código por archivo y líneas | `look`, solo en el proyecto | **Ninguna** fuera |
| Commits | — | **Ninguna** para repositorios ajenos |
| Pull requests | `/pr` y `/issues` se muestran al usuario, solo de su repositorio | **Ninguna** para el orquestador |
| Versiones y releases | Código en `doctor` e `inventory` | Existe, **sin conectar** |
| Búsqueda web | Solo Antigravity | **Ninguna** con Claude |
| Páginas públicas | Playwright ofrecido, navegación rechazada | **Ninguna** |
| Adjuntos y archivos externos autorizados | Solo Antigravity | **Ninguna** con Claude. La "Fase E" está escrita en `orchestrator-routing.md`, sin implementar |
| Lectura local del proyecto | `look`, `codegraph` | Sí |

Agentes: podrían cubrir parte, pero PODA no registra qué puede leer cada uno y aquí no se comprobó.

## 6. Casos reproducidos

Reproducidos con el código real de entonces y servidores ficticios, sin red, agentes ni proveedores. "Prototipo" era un ensayo en `test/`; lo sustituye lo que describe la sección 0. "Hoy" es antes de las etapas 1 a 3.

| Caso | Qué recibe hoy | Qué diría el prototipo |
| --- | --- | --- |
| A. Engram 3.9.0 y plugins | `codegraph`; a la segunda, nombres | "Nada de lo que PODA conoce aquí lo da" |
| B. PR 2628 y 2629 | `none predicted` | Lo mismo |
| C. Dracula y Borg sin el archivo en Context7 | `codegraph`; Context7 dice que no hay coincidencias, sin alternativa | Lo mismo |
| D. Documento externo autorizado | "Denegado explícitamente" | Antigravity: "tu herramienta `read_file`". Claude: sin cobertura |
| E. Instalado y no cargado | No se menciona salvo que lo nombres | "Server github (armario), bajo demanda" |
| F. GitHub disponible, Context7 vacío | Context7 no señala a GitHub, que tenía el archivo a una llamada | Lo mismo que E |
| G. GitHub no instalado | Error y catálogo entero | "Nada de lo que PODA conoce" |
| H. Acceso denegado | Se rechaza | "Denegado. No busques otra vía" |
| I. Solo en otro agente | No se sabe | "explore-1 sí puede", si se conociera y estuviera autorizado |
| J. Fuente con versión anterior | La respuesta tal cual | "No muestra la 3.9.0; lo más nuevo que muestra es la 3.7.0" |

### Contexto y tiempo

| | Hoy | Prototipo |
| --- | --- | --- |
| Respuesta a `need` | 244-278 caracteres la primera vez y 327-338 la segunda | 70-110 más |
| Tokens estimados (caracteres / 4) | 60-85 por consulta | Unos 18-28 más |
| Tiempo | 100-116 ms la primera vez | 2 µs de selección |
| Llamadas a modelos | 0 | 0 |
| Abrir un servidor ficticio | 46 ms | Igual. Uno real tardará más |

El prototipo no dijo nada en 10 peticiones normales y acertó 7 de 7 clases de acceso.

**Sus límites:** las frases las escribí yo. No reconoce "mira cómo lo resuelve Engram" ni "¿qué dicen los PR 2628 y 2629?", porque nada en ellas dice que sea otro repositorio. El caso I usa una capacidad de agente inventada.

**Elegir por las descripciones de las herramientas** no sirvió: 0 de 3 peticiones en español frente a descripciones en inglés. En inglés acertó. No lo recomiendo.

## 7. Diseño mínimo

Sin llamadas a modelos, sin cargar MCP de forma permanente y sin tocar permisos ni hooks.

1. **Una tabla corta de clases de acceso** (las ocho del prototipo) y quién da cada una: herramientas propias según la receta, `idu_do`, servidores que sí pueden arrancar y agentes autorizados.
2. **`resolveCapabilityRoute` recibe esa tabla** y elige en su orden actual: propia, `idu_do`, armario, agente, explicación.
3. **Una sola línea en `need`**, solo si se pide algo de fuera. Sustituye a la sugerencia equivocada de `codegraph`.
4. **Tres respuestas distintas** donde hoy hay una: denegado por alguien, fuera del límite por defecto y no comprobado.
5. **Un servidor desconocido se nombra como "sin comprobar"**, nunca como inútil.
6. **Aviso de versión:** si se pide una versión y la respuesta no la contiene, una línea con la más nueva que muestra.

### Lectura restringida de repositorios públicos

**Sí conviene**, como operación de `look`: es la única carencia que provocó el incidente y casi todo ya existe.

| Opción | A favor | En contra |
| --- | --- | --- |
| **`look` con una dirección de GitHub** | Sirve para todas las CLI. Reutiliza rangos, búsqueda y ocultación de secretos | PODA abre una vía de red nueva |
| Servidor MCP de GitHub | Ya funcionaría por el armario | Hay que instalarlo y quizá darle credenciales |
| Devolver WebFetch a Claude | Poco código | Solo Claude. Sale de los controles de `idu_do` |
| Agente | Aislado | Una delegación por lectura. Un caso anterior gastó 52.391 tokens de entrada para leer un Markdown |

Límites propuestos:

- Solo lectura, solo `github.com` y sus servidores de API y archivos, con las redirecciones comprobadas.
- Archivo con versión y líneas, PR, commit y releases. Sin clonar ni ejecutar nada.
- Solo repositorios que el usuario haya escrito en el chat, como ya hace la mochila. Si el modelo propone otro, se pregunta.
- **Sin credenciales.** Ojo: `fetchJson` de `inventory.ts` añade `GITHUB_TOKEN` si existe; aquí no debe, porque daría acceso a repositorios privados.
- Límite de tamaño y tiempo, secretos ocultos y contenido marcado como dato ajeno, no como instrucción.
- Sin datos del usuario ni del proyecto en la consulta.
- Respuestas distintas para "no existe", "límite de consultas" (60 por hora sin credenciales) y "sin red".

Con tus tamaños, `store.go` entero serían unos 144.000 tokens. Un trozo de 8.000 caracteres, unos 2.000. No medí la latencia real; el límite que usa hoy `doctor` es de 6 segundos.

### Archivos externos autorizados

Es la "Fase E" ya descrita: la ruta exacta que el usuario escribe en su mensaje, solo para leer y solo esa tarea. Debe pasar por un canal propio, como `PODA_DO_SOURCES`, para que el modelo no pueda autorizarse a sí mismo.

## 8. Privacidad de `memoria`

Probado con secretos ficticios generados al azar, en una base temporal. No se leyó ninguna memoria real.

| Ruta | Resultado |
| --- | --- |
| Guardar, revisar por tema, guardar petición | Texto **en claro** en la base |
| Copiar desde Engram | **En claro**, tal como venía |
| Borrar | Es lógico: deja de servirse y **sigue en el archivo** |
| Buscar | Se encuentra con un trozo del propio secreto |
| Entregar a un **agente** | **Entero**: llega a su proveedor |
| Entregar al **orquestador** por el armario | Oculto |

No encontré ningún punto de PODA que arranque `memoria` con permiso de escritura: es una opción que se configura a mano. La copia desde Engram sí ocurre sola al usar `memoria`, si existe su base. Si la tuya contiene secretos es **desconocido**; no la miré.

El hueco es más amplio que `memoria`: el armario de los agentes no oculta secretos en la respuesta de **ningún** servidor (`armario-broker.ts:628-631`).

### ¿Sirve la protección de `task-recovery`?

**Sí.** `redactSecretsInText` no tiene dependencias, conserva el resto del texto y tarda 0,12 ms con 20.000 caracteres. Se aplicaría al guardar, al copiar y al entregar.

Límites comprobados:

- Reconoce formas conocidas. "La clave del panel es hunter22" **no la ve**.
- En secretos largos deja los cuatro primeros y los cuatro últimos caracteres. Una segunda pasada los borra, así que el resultado cambia entre la primera y la segunda.
- No limpia lo ya guardado. Eso exige una migración aparte, con copia y tu permiso.

## 9. Plan y autorizaciones

Cada etapa puede autorizarse sola. La propuesta G de `memory-engram-comparison.md` es independiente y sigue sin implementar.

| Etapa | Cambio | Qué toca |
| --- | --- | --- |
| **1. Decir la verdad** | Defectos 1 a 5 de la sección 4 | Textos y una lista. Sin red ni permisos nuevos |
| **2. Recomendar por clase** | Tabla, línea en `need` y aviso de versión | `delegate-server.ts`, `routing-policy.ts`. Sin red |
| **3. Privacidad** | Ocultar al guardar, al copiar y al entregar a agentes | `memoria.ts`, `armario-broker.ts` |
| **4. GitHub público** | Lectura restringida en `look` | **Red nueva desde PODA**: requiere tu permiso expreso |
| **5. Archivos externos** | Ruta autorizada en el mensaje | **Amplía lo que se puede leer**: requiere tu permiso expreso |
| 6. Limpiar `memoria` | Migrar lo ya guardado | **Datos personales**: requiere copia y permiso |

Las etapas 1 a 5 están hechas (secciones 0 y 10). Las dos propuestas que siguen son las que se autorizaron; donde la sección 10 dice otra cosa, vale la 10.

### Propuesta para la etapa 4: GitHub público en `look`

**Uso:** `look` con una dirección de GitHub, y la misma dirección dentro de un `need`. Sin campos nuevos en `idu_do`.

| Aspecto | Propuesta |
| --- | --- |
| Qué lee | Archivo con versión y líneas, PR, commit y releases. Reutiliza `githubTarget`, que ya separa la dirección |
| Dónde | Solo GET a `github.com`, `api.github.com` y `raw.githubusercontent.com`. Cada redirección se comprueba |
| Quién autoriza | Tú, al escribir la dirección o el repositorio en el chat: `PODA_DO_SOURCES`, que el modelo no puede cambiar. Si el modelo propone otro repositorio, PODA pide que lo escribas |
| Credenciales | Ninguna. No usa `fetchJson` de `inventory.ts`, que añade `GITHUB_TOKEN`: daría acceso a repositorios privados |
| Tamaño y tiempo | 8.000 caracteres por respuesta, 1 MB por descarga y 10 segundos. Con rangos y búsqueda, como `look` |
| Contenido | Secretos ocultos y marcado como dato ajeno, no como instrucción |
| Fallos distintos | No existe o es privado, límite de 60 consultas por hora, sin red, demasiado grande |
| Si ya tienes un servidor de GitHub | Va primero el nivel B; esto es la alternativa |

- **Archivos:** un módulo nuevo y pequeño para la petición, y `delegate-server.ts` y `routing-policy.ts` para conectarlo.
- **Pruebas:** servidor HTTP local ficticio, con redirección a otro dominio, 404, límite agotado, respuesta enorme, corte y secreto ficticio.
- **Riesgo principal:** texto ajeno que intente dar órdenes al modelo. Marcarlo ayuda y no lo elimina; el orquestador sigue sin poder escribir más de lo que ya le permites.
- **Decisión tuya:** si basta con haber escrito el repositorio o hace falta la dirección completa. Recomiendo **el repositorio**: el incidente pedía varios archivos del mismo.

### Propuesta para la etapa 5: archivo externo autorizado

**Uso:** escribes la ruta completa en tu mensaje y `look` puede leer ese archivo.

| Aspecto | Propuesta |
| --- | --- |
| Quién autoriza | Solo tu mensaje. PODA extrae las rutas absolutas y las pasa por un canal propio (`PODA_DO_FILES`), leído una vez y borrado del entorno, como `PODA_DO_SOURCES` |
| Alcance | Ese archivo exacto. Ni su carpeta ni enlaces que lleven a otro sitio: se compara la ruta real |
| Duración | La tarea en la que lo escribiste. Una negación posterior lo retira |
| Permiso | Solo lectura. `edit` y los agentes siguen limitados al proyecto |
| Nunca, aunque lo escribas | Claves SSH, credenciales de las CLI, `.env`, `memoria` y bases de Engram |
| Contenido | Los límites y la ocultación de `look` |
| Registro | La clase y el resultado, sin la ruta |

- **Archivos:** `conversation.ts` (extraer), `orchestrator.ts`, `clean-clis.ts` y `pi-idu-do.ts` (pasar el canal) y `delegate-server.ts` (leer). `containedPath` no cambia.
- **Pruebas:** ruta propuesta por el modelo y no por ti, enlace que sale, archivo cambiado entre medias, otra tarea, negación posterior, ruta dentro de un texto pegado.
- **Decisión tuya:** si una ruta dentro de un texto **pegado** autoriza. Recomiendo que **no**: puede venir de otra persona.

Son independientes. Recomiendo la 4 primero: responde al incidente. La 5 tiene más riesgo, porque abre tus archivos.

### Queda por comprobar

- Qué puede leer fuera del proyecto cada agente de la flota. Requiere ejecutarlos.
- Que las CLI reales respeten sus recetas. Aquí se leyeron los argumentos, no se arrancaron.
- Algunas herramientas de Playwright marcadas como lectura aceptan un nombre de archivo y podrían escribirlo. Lo vi en su descripción; no lo ejecuté.

## 10. Cómo quedaron las etapas 4 y 5

### Quién autoriza

Solo tú, desde la pantalla. El permiso se guarda como una autorización más de la tarea (`task-recovery.ts`), con dos alcances: un repositorio de GitHub entero o un archivo exacto. El modelo no tiene forma de escribir uno.

| Lo que pasa | Permiso |
| --- | --- |
| Escribes «investiga https://github.com/…» o «lee C:\…\tarea.md» | Sí, para esta tarea |
| Lo nombras de paso, o en una orden sobre otra cosa | No |
| Está dentro de un informe que pegaste en tu mensaje | No |
| Todo el mensaje es un texto pegado que pide leerlo, o es solo la dirección o la ruta | PODA te pregunta antes de enviar, sin llamar a ningún modelo |
| Pides algo que contradice una prohibición anterior de la tarea | También pregunta |
| Lo propone el modelo o aparece en algo que se leyó | No. Se le dice cómo puedes permitirlo |
| Cambias de orquestador | Se conserva: va en el contexto de la tarea |
| Tarea nueva o subtarea | Empieza sin permisos |
| «No uses más Engram», «sin internet» o `/fuentes quitar` | Se retira al momento, también a mitad de turno |
| El mismo mensaje lo pide y lo prohíbe, en cualquier orden | Pregunta antes de enviar. «Sin internet, solo mira https://…» no se contradice: es la excepción |
| Es un paso de una lista numerada | Pregunta: puede ser un procedimiento que describes. Si ya tenía el permiso y solo lo vuelves a pedir, no |
| Prohibición entre comillas, atribuida a otro, para más tarde o a medias («cuando termines…», «no leas los tests de Engram») | Pregunta si la tarea tenía el permiso |
| Prohibición dentro de un informe pegado en tu mensaje | No cambia nada |

En esa pregunta, «Enviar sin permitirlo» también quita el permiso que hubiera. Hasta que eliges, nada cambia.

**Tras retirarlo** no se consulta más: ni lo guardado del turno, ni otro turno u orquestador, ni tu servidor de GitHub u otro del armario si la llamada nombra ese dueño y repositorio. Si se estaba leyendo, lo que llega se descarta. Lo que ya estaba en la conversación sigue ahí: se le dice al modelo que puede citarlo como leído antes.

`/fuentes` enseña lo que puede leer la tarea. `/fuentes permitir` y `/fuentes quitar` lo cambian a mano.

**Lo que no entiende, lo pregunta** (`source-order.ts`). El permiso es de la fuente entera y desde ese momento, así que solo se concede si PODA entiende cada trozo de la orden y de las frases que siguen: la orden, la cortesía, para qué es u otro encargo. Todo lo demás pregunta, sea un límite o no: una parte («solo el README»), un plazo, una condición («cuando te avise»), algo que se deja fuera («y omite los tests») o una frase corriente que no conoce. No hay una lista de límites que mantener al día. El precio es alguna pregunta de más, sin gastar modelo. «Solo esta vez» termina con tu siguiente mensaje.

Si la retirada de un permiso no se puede guardar, el mensaje no sale.

Reconocer la petición son unas pocas reglas sobre la frase, no comprensión. Si no la reconoce, no da permiso y lo dice; nunca al revés a propósito. "Revisa el informe sobre https://github.com/…" sí lo daría, porque pides leer y lo nombras tú.

### GitHub público

`look` y `need` aceptan la dirección tal como la da GitHub: portada con su README, carpetas, archivos (`:10-40`, `#L10-L40`, `?texto`), releases, etiquetas, issues con sus comentarios, PR y sus archivos, commits y comparaciones.

- Solo GET a `github.com`, `api.github.com` y `raw.githubusercontent.com`. Hasta 3 redirecciones, cada una comprobada.
- Sin credenciales: no lee `GITHUB_TOKEN` ni usa la función del inventario que lo añade.
- 10 segundos por petición y 1 MB por descarga. Secretos ocultos y texto marcado como ajeno.
- No clona, no ejecuta y no instala. Las listas dan lo último (10 releases, 20 PR, 30 commits), no todas las páginas.
- Lo leído se reutiliza durante el turno. Alcanzado el límite de GitHub, no se insiste hasta la hora que indica.

### Qué vía se elige

| | Lectura pública | Tu servidor de GitHub |
| --- | --- | --- |
| Privilegio | Ninguno | Tu cuenta, quizá con repositorios privados |
| Disponibilidad | Siempre que haya red | Solo si lo tienes configurado y arranca |
| Pasos | Una petición | Arrancar, listar herramientas y llamar |
| Exactitud | Lo que nombra la dirección, con rangos y búsqueda | Depende de cada herramienta |
| Límite | 60 consultas por hora a la API; los archivos van aparte | Más alto, con tu cuenta |

Con la dirección conocida y el repositorio autorizado va primero la pública. El servidor se usa después, nunca a la vez, y solo si la pública no responde o llegó a su límite. **Si GitHub dice que no existe, PODA no prueba con tu cuenta**: podría ser privado. Recomienda esa vía y decides tú. Esto cambia la propuesta de la sección 9, que ponía delante el servidor.

El orquestador sigue pudiendo llamar a tu servidor por el armario, como antes. Ese permiso no ha cambiado.

### Referencias sin dirección

PODA compara la petición con los nombres de los repositorios ya autorizados en la tarea:

| Petición | Qué hace |
| --- | --- |
| «Últimos PR de Engram», «última versión de Engram», «PR 2628 y 2629 de Engram» | Lo lee en la misma llamada |
| «¿Cómo lo resuelve Engram?» | Una línea con la dirección, además de los archivos del proyecto |
| «¿Qué cambiaron en la última versión?» con un repositorio autorizado | La misma línea, sin leer |
| Lo mismo con varios | Los enumera y dice que no lo suponga |

Quién es «sus» en «revisa también sus últimos PR» lo entiende el orquestador, que tiene la conversación. PODA no lo adivina ni llama a otro modelo.

### Archivos de fuera

- El archivo exacto, solo para leer. Ni su carpeta ni los de al lado.
- Se guarda cuál era. Si cambió su contenido, se lee y se avisa. Si en la ruta hay **otro** archivo, no se lee y se pide permiso de nuevo. Algunos editores guardan creando un archivo nuevo: ahí también preguntará.
- Nunca, aunque lo autorices: carpetas ocultas (`.ssh`, `.claude`, `.idu`…), AppData, claves, credenciales, `.env`, bases de datos, almacenes de contraseñas y rutas de red.
- A un archivo que no pediste se responde lo mismo exista o no.
- `edit`, los agentes y `containedPath` no cambian.

### Qué se aprende

Se añadieron: fuente ya autorizada que se reutilizó, petición repetida en el mismo turno y los tres motivos nuevos. `/aprendizaje` dice «respondidas», no «resueltas»: una respuesta no prueba que bastara. La repetición es solo un indicio. No se guardan rutas, direcciones ni nombres de repositorios. El predictor en sombra sigue inactivo.

### Medidas

Con un GitHub ficticio en memoria: los tiempos no incluyen la red real.

| Cuatro preguntas sobre Engram, sin servidor de GitHub | Sin permiso | Con permiso |
| --- | --- | --- |
| Llamadas a `idu_do` | 4 | 4 |
| Respondidas / pendientes | 0 / 4 | **4 / 0** |
| Peticiones de red | 0 | 5 |
| Texto entregado | 1.484 caracteres | 1.601, con el contenido |
| Tiempo | 439 ms | 14 ms |
| Llamadas a modelos hechas por PODA | 0 | 0 |

- **Lecturas repetidas:** tres lecturas del mismo archivo son una petición. Repetir los PR no hizo ninguna.
- **Intervenciones tuyas:** ninguna si lo pides en el mensaje; una si todo es pegado.
- **Peticiones normales:** cinco de cinco reciben el mismo texto con y sin un repositorio autorizado.
- **Costo fijo:** la descripción de `look` creció 49 caracteres, que van en cada turno. Reconocer un mensaje tarda 0,08 ms.

Pruebas: `test/poda-sources.test.ts`.

### Límites conocidos

- **Con el GitHub real solo se han probado los pasos 1 a 3** de la prueba del final. La retirada del permiso y el cambio de CLI, solo con simulaciones.
- Un agente de la flota con sus propios servidores no pasa por este permiso: retirarlo no se lo impide.
- Una llamada al armario que nombre el proyecto sin su dueño (una pregunta a Context7 sobre "engram") no se bloquea.
- «No hagas commits ni uses Engram» no se reconoce como prohibición: el «ni» queda lejos del «no». `/fuentes quitar` siempre vale.
- Sin memoria de tareas (`PODA_DISABLE_MEMORY=1`) no hay dónde guardar el permiso, así que no se lee nada de fuera.
- Lo pegado se reconoce cuando la terminal avisa de que es un pegado. Si no avisa, parece escrito por ti.
- Marcar un texto como ajeno ayuda, pero no impide que un modelo le haga caso. Lo que sí se impide es que ese texto dé permisos.
- Una rama con `/` en su nombre puede no abrirse como carpeta.

### Propuesta: auditar la `memoria` antigua sin ver los secretos

Sin implementar. Una orden local y de solo lectura que diga **cuánto** hay, nunca **qué** hay.

1. Trabaja sobre una copia temporal de la base, abierta en solo lectura, y la borra al terminar. La original no se abre para escribir.
2. Pasa cada campo por la misma función que ya oculta secretos y cuenta los que cambiarían.
3. Muestra solo números: por tabla, campo, mes y clase de secreto. Sin texto, título, proyecto ni trozo del secreto.
4. No usa red ni modelos y no escribe registro.

Primero se probaría **solo con una base ficticia**: secretos inventados de cada clase, falsos positivos conocidos, filas borradas e índice de búsqueda. Se acepta si cuenta los plantados, si su salida no contiene ninguno y si la huella de la base es idéntica antes y después. Lo que no ve una regla tampoco lo contaría: una clave en prosa seguiría oculta para la auditoría.

Ejecutarla sobre tu memoria sería otra autorización, y limpiarla (etapa 6), otra más.

### Propuesta: web general

Sin implementar. Son cinco necesidades distintas:

| Necesidad | Qué hay hoy | Propuesta mínima |
| --- | --- | --- |
| **Repositorios de GitHub** | Hecho | Nada |
| **Documentación de una biblioteca** | Context7, por el armario | Nada: es la primera opción si la conoce, y ya avisa cuando está anticuada |
| **Leer una dirección conocida** | Un servidor `fetch`, si lo tienes | Ampliar `look` a la página exacta que pidas, con los permisos de `/fuentes` |
| **Buscar en la web** | Solo Antigravity, con su propia herramienta | Usar la que ya tenga la CLI o un servidor tuyo. PODA no trae buscador: exigiría una clave o un proveedor nuevo |
| **Navegar** (pulsar, entrar, rellenar) | Playwright, que no declara que solo lea | Fuera. Actúa en sitios ajenos y necesita otro permiso |

Para la página conocida se reutilizaría lo de GitHub: permiso por tarea, límites, redirecciones, caché y aviso de texto ajeno. Lo nuevo:

- **Alcance:** la página exacta, o el sitio si lo dices. Un enlace dentro de ella no hereda el permiso.
- **Red interna:** hay que rechazar direcciones locales y privadas, comprobando la dirección a la que se conecta y no solo el nombre. Con GitHub no hacía falta porque los destinos son fijos. **Es el riesgo principal.**
- **Texto:** pasar de HTML a texto sin ejecutar nada. Las páginas que se dibujan con JavaScript saldrían vacías, y habría que decirlo.

Las CLI tienen herramientas web propias que PODA retira al arrancar limpias. Devolverlas sería más barato que construir un buscador, pero abre una vía que no pasa por estos permisos: habría que decidirlo CLI por CLI.

Orden recomendado: primero la página conocida; la búsqueda después, si `/aprendizaje` muestra que se pide.

### Prueba real con Engram

Unos cinco minutos. **Cierra PODA y vuelve a abrirla antes**: la que está abierta usa la versión anterior. Gasta los turnos de tu orquestador y unas diez consultas a GitHub.

| | Escribe | Debe pasar |
| --- | --- | --- |
| 1 | `Investiga https://github.com/Gentleman-Programming/engram y dime qué trae la versión 3.9.0. No cambies nada.` | PODA dice «Esta tarea puede leer GitHub gentleman-programming/engram». La respuesta cita la release sin enviar agentes |
| 2 | `Consulta sus PR 2628 y 2629.` | Los trae sin pedirte la dirección |
| 3 | `¿Y cómo lo hacen con Pi? Compáralo con nuestro proyecto.` | Lee archivos de Engram y del proyecto |
| 4 | `/terminal`, elige otra CLI y «Continuar trabajo actual». Después: `¿Qué más cambió en su última versión?` | Sigue sin pedirte permiso |
| 5 | `Ya no uses Engram.` y luego `Mira su último PR.` | PODA dice que ya no puede leerlo, y el orquestador también |
| 6 | `nueva tarea: mira los últimos PR de Engram` | No lo lee: esta tarea no tiene el permiso |

Para los archivos, crea un `prueba.md` sin nada privado en Descargas y escribe `Lee` con su ruta completa.

Al final, `/aprendizaje` debe mostrar necesidades respondidas y fuentes reutilizadas. Si algo no sale así, `/fuentes` dice qué permiso tenía la tarea.

Cada paso va en **su propio mensaje**. Todos juntos en uno son una lista que pide y prohíbe lo mismo, y PODA pregunta.

### Primera investigación real (2026-12-28)

Los seis pasos llegaron en un solo mensaje. Los tres primeros salieron bien; ahí se encontró que la retirada del paso 5 se ignoraba, ya corregido.

Totales del turno: 25 llamadas, 25 lecturas, 289.060 tokens de entrada, 5.731 de salida y 51 s. El desglose se reconstruyó con las llamadas de la conversación y el código, **no con el registro de PODA**, que es privado y no se abrió:

| | Cantidad | De dónde sale |
| --- | --- | --- |
| Lecturas locales | 12 | Llamadas de la conversación |
| Lecturas de GitHub | 13 | Llamadas de la conversación |
| Peticiones a GitHub | 10 | **Deducido** del código: 9 lecturas las hicieron (la portada, dos) |
| Lecturas servidas de lo ya descargado | 4 | **Deducido**: dos del README de Pi y dos de su `index.ts` |
| Lecturas idénticas repetidas | 0 | Llamadas de la conversación |
| Otra parte de un archivo ya abierto | 6 | 4 de GitHub y 2 locales |
| Capacidades predichas | 0 | No hubo ningún `need`, que es cuando PODA predice |
| Recuperadas bajo demanda por el armario | 0 | No se usó |
| Lecturas sin respuesta | 0 | Todas dieron contenido |

- **Qué aprendió PODA:** según el código, 13 anotaciones de lecturas de GitHub con su clase, tiempo y tamaño. No sirven para acertar más: no hubo predicción que comparar. Las 12 locales no dejan anotación propia, solo cuentan en el total del turno.
- **Qué no se mide:** las peticiones de red y las respuestas reutilizadas. El contador existe en memoria (`GithubMemory.requests`) y se pierde al acabar el turno. Tampoco cuántos tokens costó cada lectura.
- **Dónde pesó el contexto:** seis archivos locales leídos enteros suman unos 118 KB. Cada paso posterior del modelo vuelve a llevar lo ya leído.


## 11. Estabilización 2.6.0: #866, #870 y P08/P09 (#872/#873)

Pruebas nuevas: `test/poda-sources-866.test.ts`, `test/poda-privacy-870.test.ts`, `test/poda-look-pages.test.ts` y `test/poda-activity-p08.test.ts`. Sin red, con GitHub y servidores ficticios.

### #866 · Permisos de fuentes (P03)

| Caso | Antes | Ahora |
| --- | --- | --- |
| «Consulta las siguientes issues:» y las direcciones en las líneas siguientes (con o sin guion, enlaces markdown, una dirección por línea) | Silencio: ni permiso ni pregunta | Permiso del repositorio en esa tarea si está tecleado |
| Mismo texto pegado entero, pegado en parte, citado o con una prohibición que lo contradice | Rechazo mudo al leer | Se pregunta con `source-choice` antes de gastar modelo (o no se concede si es un informe pegado) |
| Lista numerada (`STEPS`) con orden expresa tecleada y sin presentación de procedimiento | Rechazo mudo | Permiso; si parece procedimiento o prueba futura, pregunta |
| «No publicar información en GitHub» junto a la orden de leer | — | No anula la lectura; una prohibición de leer no prohíbe publicar |

Alias que revocan la misma fuente (`http`, `https`, `www`, `raw.githubusercontent.com` con o sin esquema, `owner/repo` con mayúsculas o `.git`, `git@github.com:…`) y una prohibición específica prevalece sobre un permiso anterior en `look`, `need` con lectura directa, el servidor `github` del armario, otro turno/CLI y la tarea nueva. Una prohibición temporal («por ahora no») se guarda con `temporary`; una revocación es permanente; nombrar el repositorio o pegar un informe que diga «puedes leer» no reactiva; una reautorización explícita sí. «Sin internet», «No uses GitHub» y «No uses fuentes externas» se aplican por separado. Lo que informa una petición en vuelo tras la revocación se descarta y la caché de GitHub no lo entrega después.

**Desde el 2026-12-30 se decide por lo que arranca, no por el texto** (`source-isolation.ts`). Con algo retirado, un servidor solo sigue si se demuestra qué es: `codegraph` auténtico, limitado a este proyecto y por el armario, o `context7` oficial si lo retirado son solo archivos. Los demás no arrancan, no se listan y no reciben nada; una respuesta que llega tarde se descarta. Sin nada retirado no cambia nada. Lo que sigue describe la versión anterior, que buscaba el nombre en la petición y en la respuesta. Tabla y límites en `estabilizacion-2.6.0.md`, A.11.

**Un servidor con otro nombre (2026-12-29).** El nombre de un servidor MCP lo pone el usuario, así que no dice hasta dónde llega. PODA solo miraba el nombre y los argumentos: un servidor de GitHub llamado `trabajo` se entregaba al agente, y una búsqueda que no nombrara el repositorio devolvía su contenido. Se reprodujo con un servidor ficticio y ahora:

- Cada llamada por el armario, la haga el orquestador o un agente, se comprueba contra la tarea **antes de arrancar el servidor, justo antes de pedir y al recibir la respuesta**. Si nombra la fuente retirada, no se pide; si la respuesta la menciona en cualquier parte (texto, dirección, datos estructurados o error), no se entrega.
- El armario de un agente consulta la tarea en cada llamada, así que una retirada vale también para el que ya está trabajando. Si no puede leer la tarea, no pide nada de fuera, y `idu_do` no arranca ningún agente hasta poder leerla.
- La fuente se reconoce como la escriben los documentos: JSON dentro de texto, `%2F`, entidades HTML, etiquetas, negritas, escapes y enlaces de Markdown, o carpeta y nombre en campos separados. Es una lista de formas conocidas, no una garantía: las que se sabe que fallan, una de ellas grave en macOS y Linux, están en `estabilizacion-2.6.0.md`, A.10.
- En una tarea con fuentes, un servidor que pueda ir por el armario no se entrega directamente. Solo queda exento `codegraph`, que lee los archivos del propio proyecto; una memoria (`memoria`, `engram`) puede guardar lo leído antes y se comprueba como los demás. Con algo retirado, el que no pueda ir por ahí no se entrega. Uno que arranque el servidor de GitHub con otro nombre se trata como `github`.
- Vale también para un archivo externo, por su ruta, con cualquier barra, mayúsculas o escapado como dirección, salvo los defectos abiertos de A.10.

**Vías que PODA no controla:** los servidores MCP que un agente tenga en su propia configuración, el que recibió directamente antes de la retirada por no poder ir por el armario (por ejemplo, uno por dirección web), las herramientas nativas de lectura de Antigravity (`read_file`, `search_web`) y cualquier proceso hijo con red. Tampoco reconoce un servidor que no nombre la fuente ni al recibir la petición ni al responder. Al agente se le dice qué fuentes retiró el usuario, pero eso es un aviso, no un impedimento. El `git` del proyecto que mira PODA es local (estado, remotos por nombre), no hace red y no clona ni hace fetch. Si se retira un permiso mientras corre un agente, sus propias herramientas externas siguen fuera de este control.

`/fuentes`, la revocación, la caché y el traspaso de CLI conservan el alcance por tarea; una tarea nueva empieza sin permisos.

### #870 · Privacidad con secretos ficticios

| Vía | Estado | Qué hace |
| --- | --- | --- |
| `memoria` al escribir y al leer filas antiguas | **Protegida** | Oculta al guardar/importar y al servir; no reescribe las filas viejas |
| `delegations.jsonl` y registro de PODA | **Protegida** | `recordQuietly` pasa la entrada por `redactSecretsDeep` |
| Logs de tarea y recuperación tras relevo | **Protegida** | Se ocultan la instrucción, notas, resultado de `test`, etiquetas de operaciones y detalles; el paquete de recuperación no lleva el valor |
| Salida de `test` dirigido | **Protegida** | `manos.ts` oculta la salida; también se limpia el detalle guardado en la tarea |
| Armario (normal, error y respuesta anidada) | **Protegida** | `ArmarioBroker.call` aplica `redactSecretsDeep` a todo, y su log no guarda valores |
| `look` (archivo, rango, búsqueda, GitHub) | **Protegida** | Oculta antes de cortar o buscar, también en GitHub público |
| Agente con MCP entregado directamente en su cápsula | **Mitigada** | Lo que el agente responde a PODA, su parcial y lo que PODA registra en ledger/tarea se ocultan. El contexto del agente, su proveedor y el log propio de su CLI no pasan por PODA: **expuestos** |
| Clave dicha en prosa («la clave es …») | **Expuesta (límite conocido)** | No tiene forma reconocible; se documenta, no se detecta |

**Diseño de revisión voluntaria y reversible de datos antiguos (sin implementar):** una orden local de solo lectura trabaja sobre una copia temporal de la base, nunca sobre la original; cuenta por tabla/campo/mes/clase los valores que cambiarían, sin mostrar texto, título ni fragmento; no usa red ni modelos ni escribe registro; borra la copia al terminar y compara la huella de la original antes y después. La limpieza posterior sería otra orden explícita: primero copia de seguridad con manifiesto y fecha, después actualización de las filas marcadas y, si el usuario lo pide, restauración desde esa copia. No se ejecutó ni se tocó ninguna memoria personal.

### P09 · Carpetas grandes y comentarios de GitHub

`look` de una carpeta admite `carpeta:201-400` y `carpeta?texto`; dice cuántas entradas hay, cuántas muestra y la orden exacta para seguir. Conserva el formato anterior para carpetas de hasta 200 entradas, omite nombres ocultos/privados (`.env`, credenciales) salvo que se pidan explícitamente, y respeta los límites de caracteres y de lectura (5.000 entradas). Probado con 199, 200, 201 y 450 entradas sin duplicar ni saltar.

Al leer una issue, los comentarios largos recortados indican la orden exacta `look <issue>#issuecomment-<id>`. Esa orden devuelve el comentario entero usando lo ya descargado en memoria cuando está en la página; si no, lo pide por su id con los mismos permisos, ocultación y límites. Admite `:120-180` y `?texto`.

### P08 · Aviso de actividad

Con el canario de espera, si la última acción es una orden de consola todavía en marcha el aviso dice «lleva N min con "<orden>" en marcha»; si no hay señales dice «sin señales desde hace N min; no se sabe si trabaja». No detiene a nadie, no pregunta al modelo y conserva la frase histórica «no activity» para las pruebas existentes. Una orden terminada seguida de silencio produce el aviso de ausencia. El pid del proceso hijo no está en `PodaAgentGlance` en este árbol, así que no se sondea.

### Límites y lo no comprobado

- Sin un GitHub real no se ha comprobado el id de comentarios ni la paginación más allá de 20; en las pruebas el comentario largo está en la primera página.
- La reautorización explícita se reconoce por «autorizo/permito/vuelvo a autorizar…»; una paráfrasis más rara puede pedir confirmación en vez de conceder sola.
- Los avisos de `describeRun` de `agent-runs.ts` (fuera de los archivos permitidos) siguen usando el texto genérico; el canario de `delegate-server.ts` es el que distingue.
- La revisión y limpieza de la `memoria` antigua siguen sin ejecutarse: requieren autorización aparte.
