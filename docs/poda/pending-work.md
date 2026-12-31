# Trabajos pendientes

Al día del 2026-12-25. Cada uno se aborda por separado y ninguno está empezado, salvo que se diga.

**Estabilización de 2.6.0 (2026-12-30):** #864 a #874, #834 y #882 están en una serie de nueve PR sin fusionar. Matriz, riesgos y orden en [estabilizacion-2.6.0.md](estabilizacion-2.6.0.md), secciones A y A.13. Lo que dejó el piloto (inicio de los agentes que escriben, permiso de fuentes, pruebas cortadas por tiempo, suite en una ejecución, carpetas largas y atribución de auditorías) está corregido.

| Trabajo que deja | Estado | Qué falta |
| --- | --- | --- |
| Relevo real entre dos CLI tras estos cambios | Sin hacer | Reiniciar PODA y hacerlo con cuentas reales |
| Pi con Google, Claude por OAuth, cambio de modelo y compactación | Medido con proveedor local | Verlo con cuentas reales y comprobar qué trae `session_compact` |
| Recorrido en contenedor | Bloqueado: Docker está instalado, pero su motor no está en marcha | Arrancar Docker con la imagen `node:24` y repetir la validación |
| Node.js, Git y GitHub CLI | **Hecho por el usuario** (26.15.1, 2.56.1 y 2.108.0) | Nada |
| Qwen 0.14.5, la instalada | No funciona con Node 26, ni como agente ni como orquestador. El fallo es de Qwen, no de PODA | Decidir si se actualiza. La 0.35.0 pasa 11 de 11 como agente, pero solo es parcial como orquestador |
| Comprobar las CLI como orquestador | **Implementado:** `idu-pi updates --check --orchestrator`. OpenCode 2.7.0 y Codex 0.180.0 son compatibles | Claude, Pi, `mcode`, Command Code, Antigravity y Kimi siguen sin comprobar en ese papel: falta su proveedor simulado |
| Agentes distintos según el nivel de datos | PODA ya avisa antes de cambiar de agente | Revisar la flota `critico`: varios puestos no usan la misma CLI que en `default`, por ejemplo `consult-1`, `consult-2` y `work-2` |
| Rutas e identificadores en el historial de los commits | **Resuelto:** la serie publicada es nueva y no los lleva | Nada. Los commits locales antiguos no se suben |
| CI de los PR encadenados | Solo corre contra `main` | Decidir si se lanza también en los PR que van sobre otra rama |
| «PR Validation» | Exige `Closes #N`, y el plan pide `Refs #N` para cerrar las issues a mano | Decidir cuál de las dos reglas manda. Mientras tanto ese control sale en rojo |
| Separar `conversation.ts` y `delegate-server.ts` | **Deuda posterior a la 2.6.0**, anotada el 2026-12-31. Entre los dos pasan de 9.000 líneas, y casi todos los PR de la serie los tocan | No se hace ahora. Antes: fijar por escrito qué parte es de cada uno (pantalla, turno, encargos, lecturas, armario, pruebas), y mover una por PR, sin cambiar lo que hace |
| Revisión voluntaria de secretos en datos antiguos | Diseñada | Decidir si se implementa; no se ha tocado ningún dato |
| Respuestas de un servidor MCP que habla directamente con el agente | Límite conocido | PODA no pasa por ahí: solo se evita dándole esas herramientas mediante el armario |

**PODA Core (2026-12-30), experimental y apagado por defecto:** #883, #884 y los planes de #885 están en borradores encima de la serie de la 2.6.0, y no forman parte de ella. Cada agente corre en un proceso aparte. Falta probarlo con un proveedor real, y eso necesita permiso para gastar. Qué hace y sus límites, en [poda-core.md](poda-core.md).

| Trabajo que deja | Estado | Qué falta |
| --- | --- | --- |
| Una petición real a un proveedor | Sin hacer | Permiso para gastar, un proveedor y su clave |
| Leer Norma y ARTEX, que cita el plan | Sin permiso de lectura | `/fuentes permitir …` con cada dirección |
| Reanudar desde `idu_do` | Hecho solo en el motor | Decidir cómo se pide |
| Costo y cuota de estas cuentas | No se miden | Un precio por modelo y de dónde leerlo |

### Defectos conocidos que esperan a la siguiente versión (2026-12-29)

Ninguno pierde trabajo. Los tres primeros son límites de la protección y no solo molestias: PODA no conoce todas las formas de decir algo, ni todos los nombres que un servidor puede dar a la misma fuente.

| Dónde | Qué pasa |
| --- | --- |
| Permisos | Con algo retirado se suspenden en esa tarea todos los servidores que PODA no puede demostrar que no lleguen a ello, también las memorias. Bloquea de más a propósito. Límites en `estabilizacion-2.6.0.md`, A.11 |
| Permisos | El aviso «(ahora puede leerlo)» no dice qué frase lo provocó ni que permitir deja el permiso como estaba (comentario del 30-12 en #866). Propuesta: decir las dos cosas en el propio aviso, sin cambiar cuándo se pregunta |
| Resultados | Si PODA se cerró antes de saber el identificador de un agente que escribe, esa tarea no podrá verificarse. Hay que seguir en una nueva |
| Paradas | Los procesos que dejó un agente ya terminado pueden no constar: se dice que no se pudo confirmar |
| Historial | Con la máquina muy saturada (24 procesos de carga) aún puede rechazarse algún evento con `task store lock busy`: 2 de 1125. PODA lo avisa |
| Delegación | Un agente que acaba diciendo solo que espera a otro consta ya como incompleto (#885). Si lo dice de una forma poco común, o junto a otra cosa, sigue constando como terminado |
| Pantalla | Dos pantallas del mismo proyecto con `mcode`, Kimi o Qwen comparten un archivo de configuración: lo que haga un turno podría quedar apuntado en la tarea de la otra. Entre proyectos distintos está corregido (#885, `cli-events.md`) |
| Delegación | El orquestador no puede hablar con un agente en marcha: solo esperarlo o pararlo. Mientras uno escribe, tampoco puede editar ni probar |
| Pantalla | Una conversación de `mcode` o Kimi empezada antes de #885 sigue en la carpeta común. Dos de esas, de proyectos distintos y a la vez, aún pueden cruzarse. Las nuevas no |
| Pantalla | Si el usuario cierra la sesión de una de esas CLI, PODA no quita el enlace que tenía a sus credenciales |
| Historial | `archivo@history` no sigue un renombrado: la historia de git empieza en el nombre actual |
| Consumo | En `mcode`, Kimi y Antigravity no se sabe si los tokens de entrada incluyen la caché: PODA los suma y puede contar de más |
| Permisos | Un `.npmrc` o `bunfig.toml` puede cambiar de dónde se descarga context7 sin que PODA lo vea |
| Resultados | Una auditoría que responde sin usar ninguna herramienta queda incompleta si su CLI informa de ellas, aunque PODA le diera todos los cambios en la petición |
| Permisos | Una retirada dicha de forma muy poco corriente puede no entenderse. Lo seguro es `/fuentes`, que enseña y retira lo concedido sin interpretar nada |
| Resultados | Una auditoría solo cuenta como limpia si toda su respuesta es la línea exacta que PODA pide. Un auditor que no la escriba, o que le añada un resumen, queda sin conclusión aunque todo estuviera bien, y una revisión sin cambios que entregarle nunca cuenta como limpia. Falta ver con qué frecuencia la cumplen los auditores reales |
| Resultados | Los renombrados sin contenido, los cambios que solo tocan permisos y una tarea que solo editó el orquestador llegan a auditados, nunca a verificados |
| Permisos | Un permiso de una vez ya gastado bloquea de más las herramientas de GitHub y el armario durante el resto de la tarea |
| Permisos | El aviso de «solo esta vez» se explica mal cuando el permiso ya terminó |
| Permisos | Tras retirar una fuente, siguen fuera del control de PODA las herramientas propias de cada CLI, los servidores que un agente recibió directamente antes de la retirada y lo que PODA recuerda de conversaciones anteriores |
| Resultados | Un trabajo sin archivos cambiados puede llevar una etiqueta engañosa |
| Resultados | Un hallazgo numerado y sin gravedad no se cuenta |
| Resultados | El gasto sin asignar y el del orquestador se reparten mal entre sí; el total es correcto |
| Resultados | Falta un campo que diga qué ejecución reemplaza a otra |
| Historial | La historia de un archivo (`archivo@history`, #885) llega hasta donde llega el registro: al pasar de 8 MB se aparta y se conserva solo el anterior. Las tareas cerradas más antiguas también se podan, y entonces falta el encargo. Las ediciones directas del orquestador anteriores a este cambio no decían de qué proyecto eran: se cuentan y no se muestran |
| Recuperación | Un corte con «reset» o 503 queda como causa desconocida |
| Recuperación | Si `pruebas.json` está dañado, aprobar una prueba no lo explica bien |
| Recuperación | La carpeta de destino se crea antes de volver a comprobar que no es un enlace |
| Pantalla | Con `/nueva` en marcha, el aviso «No cabe…» del turno anterior despista |
| Pantalla | Si falla el cambio de CLI de una tarea terminada, queda interrumpida en vez de terminada |
| Pantalla | Un texto devuelto puede encontrarse con un borrador, y el visor puede abrirse tarde |
| Memoria | Una copia dañada de la memoria del proyecto no se explica |
| Solo Linux | Dos rutas que se distinguen por las mayúsculas se tratan como la misma evidencia |
| Análisis | El buscador de fallos no distingue un trabajo cortado de uno fallido |

## Aislamiento y eventos de las CLI (2026-12-28)

Incidente: Codex detenido por la herramienta «?». Corregido con simulaciones y con el Codex instalado contra un proveedor local, sin commit. Detalle, pruebas y garantías por CLI en `cli-events.md`.

| Trabajo | Estado | Qué falta |
| --- | --- | --- |
| Codex 0.180.0 se detenía en cada sesión nueva al usar `idu_do` | **Aplicado**, probado con simulador | Un turno con la cuenta real. `idu_do` se ofrece directamente, `exec` queda inerte y Codex espera al servidor de `idu_do`. La lista permitida no cambió. |
| `clock__sleep` en Codex | **Aplicado**: `--disable sleep_tool` | Verlo con la cuenta real, en una conversación nueva: las anteriores la conservan en su historial. |
| `send_message_to_user_async` y `request_user_input_async` | **Espera decisión** | Ningún ajuste las quita. Un catálogo propio (`model_catalog_json`) sí; probado solo en laboratorio. Falta saber cómo convive con el catálogo que recibe una cuenta real. |
| Avisos y preguntas a mitad de turno, como acciones de `idu_do` | Diseño, sin implementar | Los de Codex dan confirmaciones falsas. Propuesta con identificador y recibo en `cli-events.md`. |
| Diagnóstico de aislamiento con nombre conocido y posición de la llamada | **Aplicado** en las CLI con receta | Claude y Pi dicen el nombre conocido, pero no la posición: tienen otro lector. |
| Respuestas largas en Codex | Medido, sin cambios | Codex entrega 48.000 bytes y quita el centro; PODA corta a 60.000 caracteres. Decidir si PODA corta antes y dice qué rango falta. |
| Descripción compacta de `idu_do` | Trabajo futuro | Ocupa 3.054 caracteres por petición en Codex, casi todos fijos. Comparar versiones midiendo aciertos, no solo tamaño. |
| Origen del incidente | Muy probable, sin demostrar | La línea original no se guardó y no se puede recuperar. |
| Herramientas que no se detenían (vistas al terminar, segunda del mensaje, tipos nuevos) | Corregido | Verlo con cuentas reales. |
| `codex.list_mcp_resources` | Sin tocar | Está permitido con otro nombre y PODA lo detiene. Decidir si se admite. |
| Aislamiento efectivo de cada CLI, primero Antigravity y MiniMax | Solo documentado; trabajo independiente | Comprobar con proveedor simulado qué impide, qué anuncia y qué calla cada una. Después, usarlo en el enrutamiento por capacidades y permisos. Idea en `cli-events.md`. |
| Herramientas propias de Antigravity (`read_file`, `search_web`…) | Sin tocar | Solo se detectan. Decidir si el gancho debe rechazarlas. |
| Eventos y receta del orquestador en `updates --check` | Propuesto | Autorizarlo. Es lo único que descubriría una versión de Codex que ignore los ajustes en una sesión reanudada. |
| Eventos #91 y #94 | **Aplicado** con la propuesta G (#869) | El encargo #94 remite a un informe que solo está en #91: ahora viaja con él, o se avisa antes de enviar. |
| Compilados de pruebas temporales ya borradas | Sin efecto | `dist/test/zz-incident-a.test.js`, `-b`, `-c` y `-d` siguen ahí, pero la suite ya no los ejecuta y lo dice. |
| `poda-live-messages` «Pi's idu_do does the same» | **Corregido** (P10) | De 13 cuelgues en 32 repeticiones a ninguno en las mismas condiciones. Causa en `cli-events.md`. |

## Continuidad operativa · fase 4 (2026-12-28)

La referencia de la fase 2 describe una auditoría exhaustiva, con 53 llamadas a idu_do y 209.593 caracteres brutos para investigar el historial y el código. El paquete original tenía 12.676 caracteres. El usuario informó 89 llamadas del turno interrumpido, 49 lecturas, 37 ediciones y dos pruebas. Estas categorías suman 88. La llamada restante no tiene categoría comprobada. No se volvió a consultar ningún registro privado ni proveedor.

### Qué guarda el sistema

- Las ediciones directas pasaban por runManosAction sin op_update. Las lecturas tenían medidas separadas y las pruebas solo guardaban un extracto. El inventario de archivos se deriva de operaciones, no de Git. Las decisiones requieren un evento explícito. Una respuesta del modelo no es una decisión del usuario.
- Reutilizamos op_update para lecturas medidas sin ruta ni contenido, y para comienzo y final de edición, deshacer y prueba. Una interrupción sin final conserva la incertidumbre. El evento test incluye el ámbito solicitado. Las confirmaciones locales resueltas de fuentes quedan como decisiones. La actividad previa sin evento no se puede completar retroactivamente a partir de una huella.
- Al recuperar, se delimita por número de mensaje y estado interrumpido. La comparación de huellas muestra diferencias observadas sin atribuir autoría ni inferir borrados. Los últimos 40 registros de operaciones del checkpoint pueden omitir actividad del turno. El resumen consulta los eventos, agrupa por identificador y no cuenta dos veces el comienzo y fin. Los inventarios de archivos y hashes tienen límite de 60. Las vistas tests y operations amplían el resumen. En events se indica cómo avanzar por posición, hasta 50 eventos por página, con límite adicional de caracteres. Un evento individual demasiado grande puede aparecer truncado.
- Objetivo original y últimas instrucciones se conservan por separado. La recuperación apunta a la solicitud pendiente y deja al usuario decidir si una acción incierta debe repetirse. No deduce una acción siguiente de una prueba aprobada.
- En autorizaciones, una prohibición directa de acceso repetido se interpretaba como duda por el adverbio interpuesto. Las fórmulas generales de consultas externas tampoco coincidían siempre. Una prohibición temporal queda bloqueada hasta aclaración expresa, sin caducar al transferir de CLI o reiniciar. Una retirada permanente necesita una nueva autorización. Para concesiones antiguas se comprueban las restricciones reconocibles, sin cambiar el historial original. Los textos históricos no siempre conservan delimitadores de pegado. No reconstruir permisos positivos a partir de citas o resúmenes.
- Las señales de interrupción se clasifican aprovechando classifyStructuredEnvelopeError antes de reducir el fallo a un código de salida. Se conserva una categoría, certeza, código de salida y códigos de proveedor reconocidos cuando existen. Un 429 aislado sugiere frecuencia, no confirma el agotamiento de una cuenta. La falta de diagnóstico sigue siendo desconocida. El fallo histórico de Claude no se reclasifica retroactivamente.
- En /resultados, el desglose económico de recuperación se refiere a fallos, reintentos y correcciones. La entrega de contexto entre proveedores está en recovered, que pertenece a la tarea y se confirma al obtener respuesta con sesión. El resumen de la tarea activa muestra el número de recuperaciones y los caracteres de los paquetes. No se añade otra fila de consumo ni se copia la duración. El turno original y el posterior mantienen cada uno su gasto. Separar el precio real de los tokens del paquete del precio del desarrollo requiere datos de entrada y caché que los proveedores no desglosan. La entrega no equivale a un turno dedicado a auditar.

### Comparación controlada

En test/poda-operational.test.ts, proveedores simulados y almacenamiento temporal. El mismo historial sintético contiene 49 lecturas, 14 de ellas etiquetadas github, 37 ediciones, dos pruebas de distinto resultado, una concesión anterior, una prohibición y una huella al límite. Las 14 operaciones externas son una elección del escenario, no evidencia de que una reutilización sea una petición de red. Se evalúan siete datos concretos mediante coincidencias con los valores conocidos. No se evalúa la calidad de una respuesta de modelo.

| Medida del mismo ejercicio | Antes | Después |
| --- | ---: | ---: |
| Caracteres automáticos | 1.944 | 1.792 |
| Construcción local, una muestra sin transporte | 4,49 ms | 3,94 ms |
| Bytes UTF-8 de los eventos serializados con saltos de línea | 29.037 | 29.037 |

La comparación «0/7 → 7/7» de campos explícitos correctos en el paquete **no vale como mejora** y se retira: la rúbrica busca cadenas concretas que el formato nuevo escribe por construcción, el paquete antiguo tenía esos datos en las páginas de eventos que el procedimiento podía consultar, y la comparación daba a ambos generadores los mismos eventos sintéticos, incluso los que la ruta directa antigua no habría registrado. Mide etiquetas y formato, no comprensión ni acierto de la tarea. En la reproducción posterior las dos páginas ocuparon 9.888 y 9.055 caracteres; dos frente a cero es el número de consultas del procedimiento, no una medición de llamadas autónomas de otro modelo. Con eventos ausentes, paginar no recupera los datos.

El resumen se calcula sin otra copia persistente. Del historial sintético, 26.698 bytes corresponden a los 86 op_update de una sola fase. La escritura real de comienzos y fines, los identificadores, la rotación y el checkpoint pueden aumentar el tamaño. Estas cifras no miden el crecimiento físico de una sesión real. En repeticiones de la versión final se observaron también 5,10 y 7,69 ms. Las muestras de latencia no permiten inferir una aceleración.

En un ejercicio de volumen independiente se hicieron 49 lecturas y 37 ediciones con idu_do en un proyecto temporal, se inyectaron dos resultados de prueba y se eligió una consulta de lista como la acción sin identificar, solo para reproducir el volumen de 89. Se simuló un fallo por cuota y una transferencia de Claude a Codex. Las 14 lecturas GitHub produjeron una petición al proveedor falso. Se observaron 123 op_update (49 lecturas y dos eventos por edición), 43.137 bytes serializados, 926,68 ms hasta la transferencia y 4,69 ms de construcción de un paquete de 1.646 caracteres. El tiempo incluye las operaciones simuladas y las escrituras, no es una estimación del coste exclusivo del registro. No se ejecutaron pruebas anidadas ni modelos.

### Cobertura de validación

Se utilizaron lotes aislados por el límite previo de 300 segundos. Resultados finales sin sumar repeticiones de la misma prueba:

- task-view, costs, results, spend, continuity-953, task-recovery, sources, operational, read-sizes, capability-audit, armario-broker y armario. 176 correctas y 1 omitida en el lote. Se amplió después operational de 4 a 7 pruebas, las 7 correctas.
- orchestrator-visibility, terminal, native-messages, live-messages, turn-usage, manos, limits y learning. 329 correctas.
- continuity-2027, continuity-phaseb, continuity-2027-alternatives, live-receipts-recovery y survival-continuity. 70 correctas.

Total de los 25 archivos test/poda-*.test.ts anteriores con la ampliación incluida, 578 correctas, 1 omitida y 0 fallos. El extracto del primer lote no identifica la omitida. Pendientes los archivos fuera de la lista y la validación con errores reales de cada proveedor. No se afirma cobertura global.

### Aprendizaje · solo diagnóstico

Las cifras comunicadas para el incidente fueron 44 necesidades reconocidas, 14 reutilizaciones de fuentes autorizadas, dos turnos con predicción, dos omisiones recuperadas en 6.542 ms de media y unos 24 tokens sin uso de la activa frente a 12 de la sombra. No se consultó telemetría privada para verificarlas.

En learning.ts, el recuento de necesidades y el de usos corresponden a fases distintas. Reutilizar autorización no demuestra un acierto de caché ni una descarga. La cobertura del predictor se agrupa por turno y capacidad. Dos turnos no son 44 observaciones independientes. recoveredMs agrega la duración declarada del uso recuperado. Incluye trabajo que probablemente también sería necesario con predicción y puede coincidir con otros trabajos. No atribuir 13.084 ms de ahorro al predictor. Los tokens no usados se estiman a partir de la longitud del nombre y del formato de la sugerencia, divididos entre cuatro. La sombra no se factura como otra entrega al modelo.

Antes de alterar el predictor hacen falta cohortes por familia, disponibilidad y elegibilidad en el momento de decidir, aciertos, omisiones y necesidades desconocidas por turno, distribución p50/p95 del retraso incremental hasta la primera respuesta útil, coste de contexto realmente añadido, caché, solapamiento y corrección final. Comparar sobre las mismas necesidades, controlando CLI, tamaño y estado de caché. No guardar argumentos ni contenido. Probar anticipación únicamente si el beneficio marginal esperado supera el coste de dar pistas innecesarias, manteniendo permisos y cobertura. Ningún cambio al predictor en esta fase.

## Pendientes técnicos independientes de continuidad operativa (2026-12-28)

Auditoría de la tarea `tarea-F`. Diagnóstico histórico anterior a la fase 4. Véase arriba el alcance implementado. Los números son eventos del mecanismo local de recuperación. No hace falta copiar historiales ni invocar otro modelo.

- **Recuperación determinista del turno interrumpido.** Delimitar la última instrucción recibida sin respuesta (#22) y su interrupción (#32). Resumir los eventos intermedios y comparar la huella anterior (#21) con la final. Incluir última acción comprobada, fallo, operaciones inciertas y referencias para ampliar detalles. La transferencia fue manual (#33). No reintentar acciones automáticamente.
- **Inventarios.** Las vistas de operaciones, archivos y decisiones estaban vacías pese a dos ejecuciones de pruebas y cinco archivos de producción nuevos o distintos en la huella. Revisar qué rutas directas omiten los eventos existentes. Vincular operaciones y resultados al turno, distinguir ausencia de actividad de ausencia de registro. Para lecturas externas bastaría indicar fuente autorizada y estado, sin consultas ni contenido. Una diferencia de hash no prueba autoría.
- **Cuota.** El #31 solo indica salida 1. La causa probable era una cuota agotada. Conservar en el evento de error la categoría, certeza y código a partir del resultado estructurado del proveedor antes de convertirlo en texto genérico. Diferenciar cuota, frecuencia, credenciales, red, tiempo agotado, cancelación y salida desconocida. Una lectura local vigente puede corroborar, el código 1 por sí solo no. No guardar errores crudos.
- **Alcance de la evidencia.** El #28 falló en poda-read-sizes. El #29 pasó ese archivo, poda-capability-audit y poda-sources en 30,45 s. La suite completa #14 era anterior al cambio. Mostrar el alcance junto al resultado, sin extrapolar «test passed: test» a todo el encargo. Quedaba sin acreditar la investigación de cinco fuentes.
- **Objetivo vigente.** El resumen seguía mostrando #1 y ninguna acción siguiente. Conservar el objetivo original y referenciar la última petición de trabajo, sus restricciones posteriores y las pausas de auditoría por separado. Evitar adivinar una intención perdida.
- **Truncamiento.** Las huellas ordenadas se limitan a 60 archivos. Una prueba desplazada de la lista seguía en disco. Marcar cobertura incompleta, priorizar los archivos de operaciones del turno y evitar inferir borrados. Los eventos se paginan por posición (hasta 50) y la respuesta también puede cortarse por caracteres. Mostrar el siguiente desplazamiento desde el último evento íntegro. La auditoría necesitó `events offset=37`.
- **Autorizaciones contradictorias.** La fuente inicial seguía activa sin evento de retirada aunque el usuario había prohibido nuevas lecturas. Contrastar permisos con restricciones explícitas, respetar la prohibición y usar confirmación local ante ambigüedad. Probar cambio de CLI, caché y tarea nueva con simulaciones. La auditoría no hizo una consulta real para probar el acceso.
- **Coste de reconstrucción.** #36 registró 12.676 caracteres automáticos (3.169 tokens estimados). La auditoría posterior contó 53 llamadas a idu_do y 209.593 caracteres brutos (~52.398 tokens a cuatro caracteres por token antes de filtrar, sin equivalencia directa con facturación). Incluye inspección del código, paginación y consultas fallidas. Medir llamadas hasta localizar la siguiente acción segura, caracteres enviados y repeticiones evitadas en una reproducción fija. Mantener respuestas completas y salidas largas bajo demanda.

## Pedidos

| Trabajo | Qué falta |
| --- | --- |
| Issue #842 | Hecho y probado en local: el broker vuelve a comprobar la admisión después de leer el cuerpo, y un cliente que se va devuelve su hueco. Fusionado y cerrada. |
| Issue #834 | Hecho: las solicitudes limpias de Pi se validan con listas de lo permitido, con una ejecución real correcta en formato de chat. Fusionado. La issue sigue abierta por los límites conocidos, abajo. |
| Issue #795 | Comparador terminado (`comparator.md`); elección aprendida y consejo de auditoría en sombra (`adaptive-learning.md`). Punto por punto en `cierre-795.md`. Fusionado y cerrada. |
| OpenCode Go | Descartado por decisión del usuario (2026-12-27). |
| Editar agentes desde `/agentes` | Hecho y visto en uso real. Ese uso encontró que no se podía pasar un agente a otra CLI: cada cambio por separado se rechazaba. Corregido: la CLI y el modelo se guardan juntos. Un agente no tiene instrucciones propias guardadas: van en cada encargo. |
| Antigravity como orquestador | Falta una prueba real en la que revise el trabajo de un agente que escribe. |
| Competencia | Diseño y consumo estimado en `competition-design.md`. No ejecutarla sin autorización. |
| OpenClaw, DeepSeek dsh y Context7 | En pausa por decisión del usuario. |
| Actualizaciones del PC | Preparadas; las aplica el usuario con PODA cerrado. |

## Encontrados al revisar las actualizaciones

| Hallazgo | Qué falta |
| --- | --- |
| OpenCode no imponía el modo de solo lectura | Resuelto: todo está denegado salvo leer, buscar y los MCP que se le entregan, y la configuración del proyecto no se carga. Pierde la consola, los subagentes y la web; recibe el contexto de git desde PODA. De un MCP entregado se confía en que solo lea. `updates --check` lo prueba con la CLI real. |
| Codex 0.180.0 no podía leer en solo lectura | En workers (`src/cmdline.ts:411-415`) se resolvió con `approval_policy="never"` y, en Windows, `windows.sandbox="mxc"`. En el orquestador (`src/poda/terminal/clean-clis.ts`) se añadieron durante `CONTINUIDAD-953` y **se han revertido** con autorización del usuario. Sigue en solo lectura, también al reanudar (`-c sandbox_mode="read-only"`). Comprobado con la CLI instalada y un proveedor local simulado; al hacerlo se corrigió que `exec resume` no arrancaba por `--no-subagents`. Falta un turno con la cuenta real: la causa de los 4 fallos de Codex no está demostrada. |
| Auditoría independiente `CONTINUIDAD-953` | Hecha, con sus correcciones locales sin commit. Resultado, límites y lo que falta para publicar 2.6.0 en la sección 0 de `continuidad-953-audit-prep.md`. Conmutación automática desactivada. |
| Incidente `CONTINUIDAD-2027` | Corregido con proveedores simulados, sin commit. Al cambiar de orquestador llegan los mensajes del usuario enteros y en orden; si no caben, PODA lo dice y pregunta antes de enviar. **Falta** repetir el recorrido con proveedores reales. Cómo quedó, medidas y problemas abiertos en la sección 0 de `continuidad-2027-audit.md`. |
| Incidente `CONTINUIDAD-2028` | Corregido con proveedores simulados, sin commit. «Vamos con la segunda que me propusiste» lleva ahora la respuesta entera a la que se refiere, y si hay dos listas posibles PODA pregunta cuál. **Falta** la transferencia real. El diagnóstico está en `memory-engram-comparison.md` y las pruebas en `test/poda-references-869.test.ts` y `test/poda-memory-references.test.ts`. |
| Capacidades del orquestador fuera del proyecto | **Etapas 1 a 5 hechas, sin commit.** PODA lee en la misma llamada lo que puede, recomienda lo que no y dice el motivo cuando nada lo da. Lee en público los repositorios de GitHub y los archivos de fuera que el usuario pide en la tarea; `/fuentes` los enseña y los quita. `memoria` y el armario ocultan los secretos conocidos; los MCP entregados directamente a un agente siguen sin esa protección. Investigar un repositorio real funcionó; ahí se encontró, y se corrigió con simulaciones, que un permiso retirado en el mismo mensaje se ignoraba. **Falta** repetir con el GitHub real la retirada y el cambio de CLI: la prueba está al final de `orchestrator-capability-audit.md`. **Esperan autorización** auditar y limpiar la `memoria` antigua (etapa 6) y leer páginas web; las propuestas están en el mismo documento. |
| Los pilotos aislados exigen Pi 1.10.0 exacto | Resuelto: tienen su propia copia en `<IDU_HOME>/pi-pilots/1.10.0`, instalada sin tocar el Pi global con `node scripts/install-pi-pilots.mjs` desde `config/pi-pilots/1.10.0/`. Las pruebas usan esa copia y el Pi global 1.11.0 sigue igual para los agentes normales. En una máquina nueva hay que ejecutar primero el instalador. |
| Qwen Code 0.14.5 no termina una tarea con Node 26 | La 0.31.0 sí, pero no reanuda la sesión que PODA le pide y sus tokens no cuadran con los enviados. Adaptar PODA antes de actualizar. Ningún agente de la flota la usa. La vista de actualizaciones la muestra como no operativa. |
| Cuotas, modelos de la cuenta y sandbox real de cada proveedor | La comprobación local no los cubre: necesitan la cuenta real. |
| Actualizaciones automáticas | Siguen desactivadas hasta evaluar la fiabilidad de la comprobación local. |
| El agente que se ve al esperar tras un cambio de suplente | Resuelto: `wait` y `list` dicen quién trabaja en lugar de quién. |

## Rendimiento

Hecho y medido en `performance-2026-12.md`, también la segunda etapa. Queda:

1. El registro de una sesión activa se reescribe cada 10 s, y la cola de su log se vuelve a leer.
2. Job Object de Windows por ejecución: evaluado, no se incorpora por ahora. Crearlo desde Node cuesta más de un segundo, no alcanza a los nietos tempranos y cerraría un servicio compartido que naciera dentro. Medidas y límites en `process-ownership.md`.
3. Las carpetas `idu-*` y `poda-*` que las pruebas dejaron en la carpeta temporal de Windows: 42 158 y unos 7,5 GB el 2026-12-23. Las corridas nuevas ya no las acumulan. El limpiador está listo y probado en simulación (14.530 carpetas, 2,8 GB, el 2026-12-24); no se ha borrado nada. Con PODA y los agentes cerrados: `node scripts/temp-folders-clean.mjs --apply`. Ver `temp-folders.md`.
4. La mochila, las claves y el estado de actualizaciones reemplazan su archivo sin reintentar si Windows lo tiene ocupado. Dan un error, no pierden nada en silencio.

## Encontrados al medir el tiempo de los turnos

Datos y método en `turn-time-2026-12.md`.

| Trabajo | Estado | Qué falta |
| --- | --- | --- |
| Costo del orquestador con Claude | Resuelto; falta verlo en un turno real | Reiniciar PODA. El primer turno de una sesión ya abierta sale sin costo una sola vez. Ver `spend-telemetry.md`. |
| Agente que termina y no cierra | Resuelto con pruebas simuladas; falta verlo en uno real | Eran 5 esperas a un proceso en segundo plano (15.748 s) y 17 cierres tardíos (1.540 s). OpenCode se cierra a los 20 s de su mensaje final, o tras 10 min sin nada si espera a algo en segundo plano. |
| `idu-pi-parent-protocol` en trabajadores | Resuelto en el proyecto | La guía pasó de 25,9 a 8,7 KB, con cinco anexos que se leen si hacen falta, y `AGENTS.md` la pide solo al orquestador. Las ocho copias globales están al día desde el 2026-12-24, con copia de seguridad y sin tocar otras skills. Ver `instructions-map.md`. |
| Velocidad en el aprendizaje (#795) | Resuelto, en sombra | Se guarda cuánto paró cada ejecución al orquestador (`waited`). Necesita ejecuciones nuevas. Ver `adaptive-learning.md`. |
| Elección por rol (#795) | En sombra | Solo 3 de 83 elecciones posibles nombraban un rol, así que la sombra casi no aprende. No se obliga a pedir por rol. |
| Mensajes del usuario durante un turno | Hecho con Claude; falta verlo en un turno real | Activado en la instalación del usuario desde el siguiente reinicio. Se vuelve atrás con `/mensajes normal`. Codex, OpenCode y Pi: solo diseño. Ver `live-messages.md`. |
| Cierre de procesos ajenos | Resuelto con pruebas en el sistema real | PODA solo cierra lo que puede probar que es suyo y avisa si un agente cerró otra cosa. La consola de un agente no es una frontera de seguridad. Ver `process-ownership.md`. |
| Comparar versiones de PODA | Hecho; faltan turnos | `/resultados versiones`, desde cinco turnos por versión. |
| Límite de `wait` en las otras CLI | Pendiente | Medir cuánto espera cada una a una herramienta, con un proveedor simulado, antes de pasar de 30 s. |
| Primer agente de un rol | Resuelto | Se descartan los que no tienen cuota o no arrancan y se reparte entre los demás. Ver `adaptive-learning.md`. |
| audit-2 (Antigravity) | Resuelto y probado en real; sin pausa | Nada. Causa en `adaptive-learning.md`. |
| Prueba que se queda colgada | Resuelto | Falla con su nombre a los 240 s y la corrida se corta a los 9 min. |
| Ejecuciones sin final conocido al reanudar | Diseñado | Que PODA las muestre al volver. Ver `context-compactions.md`. |
| Fallos en pruebas de un trabajador | Resuelto | La suite heredaba `IDU_FLEET` del trabajador y fallaban cinco pruebas. |

## Encontrados en la última revisión (2026-12-24)

| Hallazgo | Consecuencia | Qué falta |
| --- | --- | --- |
| Pi como orquestador, otros formatos (#834) | Pi con una cuenta de Claude por OAuth (dos bloques de sistema), tras cambiar de modelo a mitad de sesión o tras compactar solo, se rechaza aunque sea legítimo. Google, siempre | Capturar esas solicitudes de Pi y admitirlas una a una. Falla hacia lo seguro |
| Lo que la validación de Pi no compara (#834) | El texto de razonamiento en formato de chat y de Anthropic, y los mensajes anteriores de una sesión reanudada, se comprueban en su forma y no en su contenido. Solo Pi podría cambiarlos | Nada urgente: Pi arranca sin extensiones ajenas |
| Cuota de OpenCode Go, OpenRouter y Vercel | No se lee antes de arrancar un agente: se sabe agotada cuando el proveedor contesta que lo está. El comparador lo dice y, en modo estricto, no la recomienda | Usar en el reparto la lectura que ya tiene la vista de cuotas. No es un criterio de #795 |
| Credencial de OpenCode Go guardada en Pi | Contesta 401. No es de PODA | Volver a iniciar sesión en Pi con ese proveedor |
| Servicio compartido de OpenCode | Si se queda averiado tras una actualización, `opencode` contesta error a todo. PODA ya no depende de él para conversar ni listar modelos; un agente que escribe, sí | `opencode service stop` con PODA cerrado, o reiniciar |
| Command Code deja `.commandcode/taste/` en el proyecto | Un archivo suelto, también de un agente que solo lee | Ignorarlo en git si molesta |

## Comprobaciones de Command Code con una solicitud real

El identificador de sesión es obligatorio desde el 2026-12-23 a las 23:59 UTC. En local, con proveedores simulados, cada conversación
mantiene el suyo y una nueva recibe otro. Con un mensaje corto real después de esa hora:

| Camino | Resultado |
| --- | --- |
| Pi con un modelo de Command Code | Aceptado |
| OpenCode con un modelo de Command Code | Aceptado |
| La CLI propia de Command Code | Aceptado |
| El broker de PODA, en un piloto aislado | Sin probar: necesita una misión con Docker. El código envía el identificador |

Que el servicio acepte la solicitud es la prueba; no se capturó la cabecera por el camino.
