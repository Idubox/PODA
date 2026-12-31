# Resumen por issue · 2.6.0

Al día del 2026-12-30. El código está en la serie de PR de `estabilizacion-2.6.0.md`, A.13, sin fusionar: **ninguna issue se debe cerrar todavía**. Salvo que se diga, las pruebas usan proveedores simulados. Lo citado en `tmp/` es evidencia local sin publicar.

## #864

Base recuperable comprobada.

- Los 92 archivos se restauraron en una copia aislada, con el mismo contenido e índice. El estado de 97 archivos se guardó aparte.
- La diferencia de 92 a 97 está explicada archivo por archivo.
- Hay un orden de parches por dependencias. `conversation.ts` y `delegate-server.ts` se separan por fragmentos.
- Los cuatro `zz-incident` siguen en disco, pero la suite ya no los ejecuta.

## #865

Hallazgos 04, 06, 09, 14 y 15 y seguimientos P01, P02 y P11 corregidos.

- **P01:** un agente que escribe no arranca si su inicio no se puede guardar.
- **P02:** un bloqueo con dueño vivo no se quita por antiguo. Si murió, se recupera sin tocar uno nuevo.
- **P11:** con un historial ilegible, PODA explica qué pasa y ofrece seguir en una tarea nueva y enlazada. El original no se toca.

| Hallazgo | Ahora |
| --- | --- |
| 04 | El archivo y sus hashes se guardan antes de editar, no al terminar |
| 06 | Si el inicio no se puede guardar, no se edita |
| 09 | Rechazada, fallida e incierta son tres cosas distintas |
| 14 | Un checkpoint dañado no elige tarea por su cuenta y se conserva; uno ocupado no se trata como dañado |
| 15 | Lo que falta en el historial se dice, con sus números |

## #866

- **02 y 03:** una prohibición gana al permiso anterior por todas las vías que PODA controla, también con otro nombre o por el armario. Al retirarla se descarta lo que estaba en camino y no se usa la caché.
- **16:** una prohibición temporal, una retirada y una nueva autorización son cosas distintas. «No te autorizo a leer alpha» no concede nada, y un permiso «solo esta vez» termina con el siguiente mensaje.
- **P03:** «Consulta las siguientes issues» con sus direcciones ya es una autorización. Un texto pegado o una cita, no. Ante la duda se pregunta antes de gastar modelo.
- **Lo que PODA no entiende, lo pregunta.** Una condición, una parte, un plazo o una espera («mañana», «solo el README», «si falla la prueba») ya no conceden el permiso entero. A veces preguntará de más; es a propósito.
- **Lo mismo al retirar.** Si la tarea ya puede leer una fuente y una frase va en su contra sin que PODA la entienda («basta de X»), pregunta en vez de callar. Una prohibición general, repartida en varias líneas o sin verbo también cuenta.
- Un permiso guardado por una versión anterior con otro nombre interno se retira de verdad. Antes la pantalla lo decía y seguía activo.
- Preguntar por la lectura («¿qué pasa si lees X?») no la autoriza, y «A o B» pregunta cuál.
- **Servidores MCP tras una retirada:** PODA ya no busca el nombre de la fuente en el texto. Decide por lo que arranca de verdad: con algo retirado solo siguen codegraph auténtico, limitado a este proyecto, y context7 oficial si lo retirado son archivos. Los demás, también GitHub y las memorias, quedan suspendidos en esa tarea: no arrancan, no se listan, no reciben nada y lo que llegue tarde se descarta. Vale para el orquestador y para un agente que ya trabaja, y si la retirada llega mientras se prepara un agente, ese agente no arranca. Bloquea de más a propósito.
- **Preguntas:** «¿Qué hace X?» y «What does X do?» permiten leer X. Las de sí o no («Is X in my previous message?») ahora preguntan.
- **Fuera del control de PODA, y pide tu decisión para dar por cumplido el criterio 02:** las herramientas propias de cada CLI, los servidores de su configuración y los que un agente ya recibió directamente. PODA dice cuáles son esos últimos, pero no se los quita.
- Los defectos de reconocimiento que dejó la auditoría anterior (rutas de macOS y Linux, nombres partidos o con marcas) ya no abren esa vía: un servidor suspendido no recibe la petición.
- **Aviso «(ahora puede leerlo)» (comentario 8204108122):** diagnosticado, sin cambiar. Sale cuando la tarea ya tiene el permiso y una frase lo contradice, lo condiciona o choca con una prohibición. Preguntar es a propósito; el texto no dice qué frase lo provocó ni que permitir deja el permiso como estaba. No es una regresión de esta misión.
- Las 14 retiradas de la muestra anterior se reconocen, sin errores en 24 frases normales de control.
- «Te autorizo a leer P, no a U» y «Bajo ningún concepto leas U» retiran el permiso que U tuviera. Un permiso de una vez se retira antes de enviar el mensaje siguiente; si no se puede guardar, el mensaje no sale.
- **30-12, cierre operativo:** otro modelo revisó la identificación de servidores y encontró casos que la engañaban, ya corregidos. Un paquete tiene que estar dentro de `node_modules` y fuera del proyecto, y no se acepta con opciones de Node, de consola o de registro que cambien lo que arranca. **Límite nuevo:** un `.npmrc` o `bunfig.toml` que cambie el registro no se detecta.

## #867

- **01, 05, 10 y 11** corregidos: tras dos destinos fallidos y un reinicio se conservan archivos y operaciones; muchas lecturas no tapan a quien escribió; lo que no cabe se declara.
- Si el contexto no se puede preparar, el mensaje no sale.
- Falta un relevo real tras estos cambios.

## #868

- **07, 08 y 17:** un límite de frecuencia, una cuota agotada, un 429 suelto y un exceso de contexto se distinguen. Una señal ya superada no tapa la causa final.
- **12 y 13:** la tarea conserva su identidad al transferirla, y el gasto de un destino fallido se cuenta una vez. Lo desconocido no es cero.
- **P04:** conciliadas las nueve ejecuciones del piloto. No se demostró ninguna pérdida de gasto.
- **Trabajo cortado:** un agente al que su proveedor corta, o que acaba sin responder, queda incompleto. Antes constaba como bueno: en la misión del 29-12 un agente con dos cortes salía con 8 de 8.
- **Falta:** un campo que diga qué ejecución reemplaza a otra. Sin él no se puede saber qué trabajo se rehízo.
- **Identidad (30-12):** `consult-1`, pedido como Codex, corrió con Claude porque la palabra «autorizada» subió el nivel de datos y movió el encargo a otra flota. No fue cuota, relevo ni error de atribución. Podía afectar a cualquier agente, no al orquestador. Ahora PODA avisa antes de gastar y espera a que se repita el encargo; si se pide una CLI concreta, nunca la cambia. Cada ejecución guarda lo pedido, lo efectivo, la flota y el modelo informado.
- **Tokens:** los de Qwen ya no suman la caché dos veces. En `mcode`, Kimi y Antigravity no se sabe si la entrada la incluye.

## #869

- «La segunda», «la B» y «la respuesta 28» llevan la respuesta a la que se refieren, con su origen.
- Si hay dos B distintas, PODA pregunta cuál antes de enviar.
- CONTINUIDAD-2027 y 2028 pasan en simulación, ya como pruebas permanentes. Falta la transferencia real.

## #870

- Comprobado con secretos ficticios: escritura y lectura de memoria, registros, recuperación, armario, errores de un agente y su nombre de modelo.
- **Límites:** una contraseña escrita en prosa no se reconoce, y lo que un servidor MCP responde directamente a un agente ya está en su proveedor.
- La revisión de datos antiguos está diseñada y no se ha ejecutado.
- El actualizador ya no guarda ni enseña la salida de un instalador ni de una CLI: solo un nombre de error conocido o un texto fijo. Los informes guardados antes se limpian al leerlos.
- Ocho documentos llevaban rutas del usuario, sesiones o identificadores de tareas. Se han quitado de los archivos, no del historial de los commits locales. No había claves.

## #871

- Codex 0.180.0 instalado, contra un proveedor local: sesión nueva, reanudada y transferida, y esperas de 35, 60 y 120 s sin peticiones mientras espera.
- **P10:** el cuelgue de Pi aparecía en 13 de 32 repeticiones con carga; con las mismas condiciones, en ninguna de 32. La causa era una espera que no se enteraba de una noticia ya recogida.
- Matriz por versión de diez CLI en `cli-events.md`. Docker está bloqueado porque su servicio no está en marcha, y Gentle Shell no está instalada.
- **Actualizador corregido.** OpenCode 2.7.0 ofrecía 2.7.0 porque PODA lo trataba como una reparación: ya no. El corte de 60 s era un informe guardado; hoy OpenCode pasa 12 de 12, y no se reprodujo la causa de aquel corte. Pi pasa 11 de 11.
- **Qwen 0.14.5 no funciona con Node 26:** su librería de red falla antes de hacer ninguna petición. Es de Qwen y ya está demostrado.
- **Qwen 0.35.0, probada en una carpeta temporal:** 11 de 11 como agente. La reanudación y los tokens eran defectos de PODA. Como orquestador es parcial: no ofrece `idu_do` en la primera petición.
- Versiones según SemVer 2.0, veredicto ligado a la versión y al binario, lectura de la versión antes y después de instalar, y orden para volver si falla.
- **Comprobación como orquestador:** `idu-pi updates --check --orchestrator`, aparte de la de agente. OpenCode 2.7.0 y Codex 0.180.0 son compatibles. Claude, Pi, Command Code, `mcode`, Antigravity y Kimi están sin comprobar.
- **De 44 a 41 componentes:** no se perdió ninguno. `winget` solo enumeraba lo actualizable; ahora se lee también lo instalado.
- La pantalla separa instalada y candidata, muestra instalación, espera, fallo y éxito, no corta los diagnósticos y ya no toma «No known breaking changes» por una ruptura.
- Node, Git y GitHub CLI los actualizó el usuario.

## #834

Pi 1.11.0 contra un proveedor local: se admiten Google, Claude por OAuth, el cambio de modelo y la compactación, solo en la forma medida y cada una con su caso rechazado. Falta verlo con cuentas reales, y Google con pensamiento o imágenes sigue rechazado.

## #872

- **P05 y P06:** cada auditoría queda unida a lo que revisó. Terminado, probado, auditado y verificado son estados distintos, y un cambio posterior caduca la evidencia. Nadie se verifica a sí mismo.
- **P07:** una prueba dice si falló, si se cortó por tiempo, si se canceló o si no llegó a arrancar.
- **P08:** un lote largo que avanza se distingue de un proceso sin señales.
- **Hallazgos sin contar:** PODA apuntó cero en dos auditorías que tenían 26 y 27, porque no leía `·` como separador. Ahora los cuenta, también con prioridades P0 a P3, y si una línea parece un hallazgo y no la entiende no da la auditoría por limpia.
- **Prueba fallida:** sigue pesando hasta que pase otra del mismo script, con al menos su alcance y sobre esos archivos.
- **Verificado exige contenido:** una prueba o una auditoría solo verifica si consta que vio lo mismo que dejó el trabajo. Una auditoría antigua, que no lo guardaba, deja el trabajo como auditado; el número histórico de verificados puede bajar. La huella de un archivo de más de 64 MB tampoco verifica.
- **Auditorías que no concluyen:** interpretar sus frases no bastaba; en la muestra de 20 dudosas, 10 salían limpias. Ahora solo es limpia la respuesta que es, entera, una línea exacta que PODA pide; con algo al lado queda sin conclusión. Si PODA no le entregó ningún cambio, no es limpia diga lo que diga, y un archivo que solo se le nombró por ser muy largo no queda verificado.
- **Con auditores reales (29-12):** una revisión dejada a medias a propósito, una completa y otra con un defecto plantado. PODA registró la primera como no concluyente y contó dos problemas en la tercera (el de gravedad baja no se cuenta, por diseño). La completa la registró como no concluyente porque la PODA en marcha era anterior a esta regla; con el código nuevo, la misma respuesta es limpia. Las tres respuestas quedan como prueba en `poda-audit-evidence`.
- **Uso real:** 9 delegaciones en el piloto, 12 en la estabilización, 12 en el cierre y las del cierre definitivo, que están en `cierre.md`. Dos cortes del proveedor en la estabilización y uno en el cierre, sin pérdida de lo escrito.
- **Agente sin parada confirmada:** la tarea no queda verificada mientras pueda seguir vivo. Se cierra cuando no queda ninguno de sus procesos, y entonces solo verifica una prueba de todo el proyecto. Si PODA se cerró antes de conocer su identificador, esa tarea no podrá verificarse.
- **Sin ver en real:** el agotamiento de una cuota, y con qué frecuencia responde un auditor solo con la línea pedida.
- **Los cero verificados (30-12):** parte era el historial, que antes del 29-12 no guardaba qué leyó cada auditoría, y parte eran defectos ya corregidos. Un trabajo grande se verifica con varias auditorías, uno ya guardado se audita por su commit, y un borrado también cuenta. Hay 19 pruebas del camino completo. Los registros reales no se han tocado.
- **La palabra «cambios»** ya no recorta una auditoría ni impide lanzarla.
- **Progreso:** los avisos de bucle comparan la orden entera, y PODA avisa cuando un agente que debe escribir solo lee. No lo para.
- **Pruebas largas:** siguen en segundo plano y su resultado se recoge después.

## #873

- Petición, predicción, uso, alternativa, utilidad y falta de respuesta se miden por separado, con su denominador y sin guardar texto ni rutas. El predictor sigue en sombra.
- **P09:** `look` recorre carpetas de más de 200 entradas por páginas.
- Un trabajo incompleto no entra en las medidas ni como éxito ni como fallo.
- El 62 % de espera de la misión del 29-12 está bien contado, sin sumar solapes. Qué parte era evitable no se puede demostrar: faltan los intervalos de cada espera y la duración de cada `look`.
- Aún no hay datos representativos para decidir si cambia la selección.

## #874

- La validación del árbol final, con su huella, su recuento y la última revisión independiente, está en `tmp/estabilizacion-2.6.0/cierre.md`. Las cifras de cada rama publicada están en su PR. Las anteriores (`5a0ea9754223…` y `1a8f3fbf…`) ya no describen el código.
- Seis revisiones en el cierre, seis en el cierre definitivo y las de la consolidación, de la 13 a la 25. Las cuatro últimas las hizo otro modelo; lo que dejaron abierto se corrigió el 30-12, con otra auditoría independiente (tablero, A.11). Los cinco archivos grandes se leyeron enteros. De los ocho defectos bajos que quedaban, tres están corregidos, uno no lo era y cuatro esperan a la siguiente versión (`pending-work.md`).
- Las 22 pruebas del sandbox de Windows se ejecutan con el ejecutable compilado de esta revisión.
- Una prueba intermitente del broker, anotada desde el 23-12, tiene ya causa probada: la prueba leía un archivo que el broker intentaba reemplazar.
- **Los tres fallos intermitentes eran del producto y están corregidos** sin ampliar plazos de prueba: la espera del historial, una parada contada como «terminó solo» y el broker que se cerraba sin dejarlo escrito. Causas y medidas en el tablero, A.11.
- **Cierre operativo (30-12):** la primera suite completa encontró seis fallos que ningún agente había comunicado. Tres eran defectos nuevos de esta misión y tres, pruebas que esperaban lo de antes o un orden que no siempre se da. Se corrigieron sin ampliar plazos (tablero, A.12).
- Sin hacer: relevo real, Docker y POSIX. Fusionar y publicar la versión lo decide el usuario.

## #882

- El aviso de procesos ajenos era falso: PODA no leía que la CLI había pasado esas órdenes a segundo plano.
- Era real que el agente cerró procesos por PowerShell después de que se le negara `taskkill`. Ahora los trabajadores OpenCode tampoco pueden por esa vía, y el aviso lo distingue.
- Cada cierre y cada limpieza comprueban antes que el proceso o la carpeta siguen siendo de esa ejecución. Límites en `process-ownership.md`.

## Material para documentación y vídeos

- **La prueba que tapaba su propio error:** 557 s sin mensaje; 25 s con la causa tras cerrar bien un proceso.
- **La prueba que pasaba por el motivo equivocado:** al quitar la corrección también fallaba, pero por otra causa. Al rehacerla apareció el número repetido.
- **Quién revisa a quién:** el trabajador declara, el orquestador comprueba y otro modelo audita.
- **La B que nadie sabía cuál era** (el más fácil de grabar): PODA propone dos listas con una opción B distinta, se cambia de CLI y se escribe «Vamos con la B». Antes el mensaje salía sin avisar; ahora pregunta cuál, sin gastar modelo. Se reproduce con `test/poda-audit-relay.test.ts`, «the user chooses which B it is».
- **«No te autorizo a leer alpha» concedía permiso:** la frase contenía «autorizo». Está en `test/poda-sources-866.test.ts`.
- **Una comilla que dejaba ciega a PODA:** con un proceso abierto cuya orden contenga `“hola”`, PODA no podía leer la lista de procesos. Se reproduce siempre con `test/process-ownership.test.ts`, «whatever quotes and letters». Tres auditorías no lo vieron; lo delató una prueba que parecía lenta.
- **La actualización a la misma versión:** OpenCode 2.7.0 ofrecía 2.7.0. Se ve antes y después con `idu-pi updates`; la evidencia está en `tmp/actualizador-2.6.0/`.
- **Código 0 y ni una petición:** Qwen dice que terminó bien sin haber preguntado nada. Se reproduce con `idu-pi updates --check qwen`, sin gastar cuenta.
- **El cuelgue que un reintento escondía:** 13 de 32 con carga; suelto, casi siempre pasaba.
