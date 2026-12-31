# Exploración de código con idu_do

Investigación del 28 de diciembre de 2026. Solo el paso 1 está autorizado para implementación. La selección automática, los mapas y los índices descritos aquí son hipótesis para evaluar. No se han instalado herramientas ni ejecutado los proyectos consultados.

## Decisión

Mantener TypeScript y el contrato actual de lectura. Antes de añadir un motor, medir si el coste dominante proviene de pedir archivos enteros, esperar a GitHub, recorrer el disco, analizar sintaxis o construir relaciones. El primer experimento debería comparar consultas equivalentes con el mismo motor y distintas instrucciones en un banco aislado. No cambiar la descripción de producción. Si la búsqueda textual y los rangos ya resuelven la pregunta, detenerse ahí.

## Qué se puede reutilizar

- `src/idu-do.ts` gestiona capacidades y deriva permisos de la autoridad del proyecto. `src/glob.ts` filtra rutas. No equivalen a un índice de símbolos. En PODA, `src/poda/terminal/pi-idu-do.ts` llama a `callDelegateTool` de `delegate-server.ts`. Ese punto común permite mantener una sola política para Pi y el servidor.
- `look` admite carpetas, líneas, rangos y búsqueda por texto con alternativas dentro de un archivo. El índice heurístico de declaraciones superiores de TS/JS, Python y Markdown se limita a 80 entradas. Una lista vacía no prueba ausencia. `need` puede resolver lecturas directas y acudir al armario. No confundir encontrar un nombre con resolver la identidad de un símbolo.
- `github-public.ts` usa Contents para directorios, archivos y respuestas específicas de la API con límite de 1 MiB por respuesta. La investigación anterior (#20) describe una caché en RAM del proceso por URL (10 minutos, 60 respuestas). Pedir un rango reduce el contexto pero puede descargar el archivo completo. Cambiar la referencia de la URL impide reutilización. Revocar debe impedir volver a servir resultados almacenados.
- El paso 1 avisa del recorte del armario a 20.000 caracteres, indica un mínimo si ya hubo recorte previo y restringe projectPath al proyecto. Autorizar un archivo no abre su directorio. `read-sizes.ts` separa las medidas de aprendizaje, rota reads.jsonl a unos 2 MiB y conserva una generación. Registra tamaños y metadatos operativos, sin rutas ni cuerpos. Las respuestas agrupadas pueden representar varias lecturas. Los caracteres se cuentan con length de JavaScript, los bytes de red recibidos tras descompresión. Los bytes de un servidor son los de su respuesta disponible, no los de su índice.
- En package.json se exige Node >=24. En node_modules/.pnpm se observaron TypeScript 5.9.3, @types/node 24.12.4 y undici-types 7.16.0. El compilador permite probar AST, símbolos y referencias de TS/JS en desarrollo con archivos virtuales controlados. Es dependencia de desarrollo, sin garantía de distribución en producción. No se observaron los cinco motores como dependencias directas instaladas aquí. No se inspeccionaron ejecutables globales.
- CodeGraph está disponible por el armario según #20. El orquestador anterior informó versión 1.6.7, índice local de 122 MiB para unos 696 archivos y nueve consultas, cinco recortadas. Para símbolos concretos obtuvo 1.000–3.500 caracteres. Hubo ruido en consultas amplias y un falso negativo con `compact_boundary`. Son resultados heredados, sin repetir ni medir una indexación nueva. La selección del índice puede ascender a un directorio padre. Antes de fiarse del resultado comprobar raíz, lenguaje y vigencia. No indexar repositorios ajenos en esta etapa.

## Fuentes públicas consultadas

Lecturas con PODA sobre HEAD. Versiones declaradas en los archivos consultados, no necesariamente publicaciones estables. HEAD es mutable y no se obtuvo un SHA fijo. No se accedió a los destinos externos de los enlaces incluidos en los documentos.

| Proyecto y fuentes | Versión y licencia observadas | Qué aporta y qué omite |
| --- | --- | --- |
| [Aider](https://github.com/Aider-AI/aider/blob/HEAD/aider/repomap.py), [versión](https://github.com/Aider-AI/aider/blob/HEAD/aider/__init__.py), [licencia](https://github.com/Aider-AI/aider/blob/HEAD/LICENSE.txt) | 0.86.3.dev, Apache-2.0 | Prioriza definiciones relacionadas en un presupuesto. Las coincidencias de nombres pueden unir símbolos distintos. |
| [ripgrep](https://github.com/BurntSushi/ripgrep/blob/HEAD/README.md), [manifiesto](https://github.com/BurntSushi/ripgrep/blob/HEAD/Cargo.toml) | 16.0.0, Unlicense o MIT | Recorrido paralelo, filtros, autómatas y optimizaciones de literales con SIMD. Para texto exacto usar semántica de cadena fija. Ignorados, ocultos y binarios pueden quedar fuera. Hay binarios Windows. |
| [Tree-sitter](https://github.com/tree-sitter/tree-sitter/blob/HEAD/README.md), [manifiesto](https://github.com/tree-sitter/tree-sitter/blob/HEAD/Cargo.toml) | 0.28.0, MIT | Árbol sintáctico concreto incremental, tolerante a errores. Requiere gramática por lenguaje y conservar el árbol para aprovechar cambios. No resuelve por sí mismo importaciones ni tipos. |
| [ast-grep](https://github.com/ast-grep/ast-grep/blob/HEAD/README.md), [manifiesto](https://github.com/ast-grep/ast-grep/blob/HEAD/Cargo.toml) | 0.51.4, MIT | Patrones de código con metavariables sobre Tree-sitter. Útil para distinguir llamadas de comentarios. Las formas sintácticas alternativas necesitan otros patrones. Aquí solo interesa lectura. |
| [Serena](https://github.com/oraios/serena/blob/HEAD/src/serena/tools/symbol_tools.py), [descripción](https://github.com/oraios/serena/blob/HEAD/README.md), [manifiesto](https://github.com/oraios/serena/blob/HEAD/pyproject.toml) | 2.1.1.dev0, aplicación GPL-3.0-or-later, SolidLSP MIT, conjunto GPL | Vista general, búsqueda de símbolos, referencias, implementaciones y jerarquía vía servidores de lenguaje. Requiere entorno y servidor adecuados. Un proyecto incompleto reduce la cobertura. No arrancar servidores configurados por un repositorio externo. |

### Cómo elige Aider

En repomap.py, líneas 310–574 y 611–754, se distinguen capturas de definiciones y referencias. Si hay definiciones sin referencias intenta completarlas con Pygments. Construye un multigrafo dirigido de archivos. Por cada identificador, el archivo que lo usa apunta a los que lo definen. El peso atenúa la repetición con raíz cuadrada. En esta revisión se multiplica por 10 para nombres mencionados y por 10 para nombres largos con determinados estilos, por 0,1 para nombres iniciados con guion bajo o definidos en más de cinco archivos, y por 50 si el origen está en el chat.

Personaliza PageRank con archivos en conversación, menciones y componentes de rutas. Reparte el rango de cada origen entre sus aristas en proporción al peso, suma por destino e identificador y ordena definiciones. Prueba prefijos de esa lista mediante búsqueda binaria y estima tokens de la representación compacta. Las cachés evitan reconstruir árboles y mapas. El resultado orienta la próxima lectura. No enumera necesariamente todas las referencias.

Ejemplo para PODA: al preguntar por recordRead, empezar con su definición, los sitios de llamada en delegate-server y la prueba de privacidad. Ampliar al adaptador Pi solo si hace falta explicar la instalación del registrador. Un nombre común como text tendría poca capacidad de discriminación. Probar primero un salto de relaciones ya disponibles y ordenar por coincidencia exacta, cercanía y diversidad de archivos. Comparar con texto simple antes de adoptar PageRank. Conservar archivo y líneas en la respuesta al usuario, nunca en la telemetría de tamaños.

## Git Trees y ampliación progresiva

El código local utiliza /contents. Lo siguiente describe el contrato conocido de Git Trees, pendiente de cotejo con la documentación oficial o una prueba autorizada. El alcance de lectura se limitó a los cinco repositorios. No se llamó a otra API ni se añadió soporte.

Una petición GET a `/repos/{owner}/{repo}/git/trees/{tree_sha}?recursive=1` permite listar rutas, tipos, modos, SHA y tamaños cuando estén disponibles, sin solicitar los cuerpos de los blobs. Preferir una revisión fija para todas las lecturas. El límite documentado conocido de una respuesta recursiva es 100.000 entradas o 7 MB. El límite local de 1 MiB puede intervenir antes. Si truncated es verdadero o no se puede decodificar el JSON completo, consultar subárboles selectivos sin el parámetro recursive o volver a Contents. Un catálogo incompleto nunca permite afirmar ausencia. No seguir enlaces simbólicos ni submódulos ni aceptar destinos arbitrarios de la respuesta. No confundir listar nombres con buscar dentro del código.

El catálogo compensa si ahorra suficientes consultas a directorios. Para un PR, una versión o un archivo conocido, mantener la lectura directa. Para una pregunta transversal, filtrar primero rutas por lenguaje, módulo y pruebas. Solicitar solo los blobs candidatos. Comprobar permisos al solicitar y al devolver, incluida caché. No usar configuración, plugins, scripts ni compilación del repositorio. No crear copias persistentes.

## Selección futura dentro de idu_do

Conservar permisos y formato de la lectura explícita. Nunca sustituir un archivo completo solicitado por un mapa. Ante un límite, avisar con cobertura y rangos faltantes. Para need, escoger internamente la vía más barata que pueda responder y ampliar si quedan incógnitas. Los costes siguientes son estimaciones relativas para una misma pregunta, sin mediciones comparativas en este equipo.

| Pregunta o vía | CPU / RAM / disco adicional | Latencia y contexto | Exactitud, omisiones y complejidad |
| --- | --- | --- | --- |
| Archivo o PR conocido | Baja / tamaño de respuesta / cero | Red si falta caché, contexto alto si entero | Fiel al contenido accesible. Revisar recortes. Baja. |
| Literal y rangos | Baja a media / baja por archivo / cero | Recorrido lineal, pocas líneas si es selectivo | Exacto en el ámbito inspeccionado. Falla con alias, exclusiones o diferentes grafías. Baja. |
| Patrón sintáctico | Media / árboles de candidatos / cero en RAM | Parseo inicial, fragmentos compactos | Menos ruido textual. Gramática, errores y variantes pueden ocultar casos. Media. |
| Símbolo o referencias con índice existente | Baja en caliente, alta al indexar / media a alta / índice existente | Rápida en caliente, devolver firmas y usos | Mejor identidad semántica si hay resolución. Revisar vigencia, código dinámico y referencias indirectas. Media. |
| Árbol de rutas e índice parcial temporal | Media / proporcional al subconjunto / cero persistente | Red inicial, varias consultas reutilizables | Indicar cuántos candidatos y módulos faltan. Media. |
| Mapa de relaciones | Media a alta / nodos y aristas / cero si temporal | Preparación y selección por presupuesto, contexto acotado | Favorece elementos centrales, puede excluir excepciones. Alta. |
| Copia e índice completos | Alta / alta / copia más índice | Preparación costosa, consultas repetidas compactas | Amplía cobertura si el lenguaje está soportado. Riesgos de configuración y aislamiento. Alta, fuera de alcance. |

Orden práctico: un literal comienza en texto, una pregunta por identidad en símbolos disponibles y un patrón en sintaxis solo si se justifica. Confirmar candidatos contra líneas originales, fusionar rangos contiguos y conservar definiciones, llamadas y pruebas relevantes. Si hay ambigüedad, ampliar a vecinos y luego al archivo completo. Si una búsqueda no encuentra nada, comprobar cobertura y cambiar de método antes de concluir ausencia. Para consultas repetidas, un índice en RAM limitado por bytes y ligado a tarea, revisión y permiso puede guardar solo los candidatos. Invalidarlo ante cambios o retirada. Ninguna ruta amplía autorizaciones.

## Lenguaje de un posible componente

Evaluación técnica cualitativa, sin instalar compiladores ni comparar binarios. No se consultaron proyectos adicionales. El coste de esperar a GitHub y los caracteres que consume el modelo no mejoran por cambiar de lenguaje. Separar lectura SSD, decodificación y copias, análisis y ranking, esperas de red, inicio de procesos e intercambio de resultados antes de elegir.

| Alternativa | Rendimiento, RAM y fiabilidad | Windows, distribución e integración | Mantenimiento |
| --- | --- | --- | --- |
| TypeScript sobre Node actual | Adecuado para E/S y selección de fragmentos. Objetos, cadenas duplicadas y GC pueden elevar RAM. Un cálculo largo bloquea el bucle si se ejecuta en el hilo principal. | Ya distribuido e integrado con permisos, cancelación, pruebas y telemetría. Evaluar lotes y límites antes de aislar CPU. | Menor coste, misma base de código. |
| Rust | Candidato para escaneo intensivo, estructuras compactas y latencia previsible sin GC. Seguridad de memoria en código seguro. FFI y gramáticas nativas requieren revisión. | Binarios por arquitectura y plataforma, comprobar MSVC y dependencias. Un proceso local evita acoplarse a la ABI de Node pero añade arranque, copias y cancelación. | Segundo compilador, CI y empaquetado. Interesante si domina CPU o memoria y hay una ganancia medida. |
| Go | Buen candidato para recorrer archivos concurrentemente con límites. GC y estructuras de cadenas pueden aumentar el pico. Comprobar carreras y límites de descriptores. | Ejecutable sencillo en Go puro para Windows. Usar gramáticas vía cgo complica compilación cruzada y despliegue. Mismo coste de transporte si es proceso aparte. | Segundo entorno de compilación. Solo si domina el recorrido concurrente y se verifica ventaja. |
| Blood | No se verificaron versión, compilador, garantías, rendimiento ni consumo con las fuentes autorizadas. No hay base para asignarle una ventaja. | Soporte Windows, binarios reproducibles, integración, licencia y depuración pendientes de evidencia. | Evaluación aplazada hasta identificar y validar la herramienta exacta. |

Si se justificase un proceso aparte, PODA conservaría los permisos y enviaría lotes acotados de datos con identificadores efímeros. Comparar el coste total incluido IPC. Exigir pruebas de Unicode, CRLF, rutas largas, enlaces de Windows, cancelación y recuperación de fallos. No incorporar un componente en esta etapa.

## Experimento mínimo antes de decidir

Siempre en el mismo equipo, usar un proyecto local controlado, una estrategia cada vez, sin suite simultánea. Proponer 15 preguntas con respuestas conocidas sobre literal, símbolo, referencia, patrón y ausencia, incluyendo alias y archivos ignorados. Comparar primero texto y rangos frente a instrucciones más claras con la misma información. Luego, si se autoriza, comparar símbolos y un salto de relaciones. Separar arranque en frío y repeticiones calientes, alternar orden y registrar mediana y p95 con suficientes repeticiones.

Medir solicitudes, bytes recibidos y analizados, caracteres finales, recorte y duración mediante las medidas del paso 1. No sumar una lectura agrupada dos veces. Medir aparte CPU, pico de RAM del árbol de procesos, disco del índice, tiempo hasta primera respuesta útil y tiempo de actualización. Estimar tokens como caracteres / 4 y distinguirlos de tokens reales. Calcular lecturas evitadas como diferencia frente al control para la misma respuesta correcta. Medir precisión (aciertos / resultados), cobertura (aciertos / relevantes), falsos negativos, afirmaciones de ausencia erróneas y exactitud de respuesta final. Revisar los casos sin resultados individualmente.

Para latencia, indexar solo si el ahorro por pregunta es positivo y el número esperado de consultas supera (preparación + actualizaciones) / (tiempo directo − tiempo con índice). Mantener límites de memoria, red y calidad por separado. No fijar un umbral universal de consultas. La opción mínima sigue siendo TypeScript y capacidades existentes hasta demostrar una mejora sin pérdida de cobertura.
