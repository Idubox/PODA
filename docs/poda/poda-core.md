# PODA Core: un agente propio que lee por API

**Experimental y apagado por defecto** (#883, #884 y la primera parte de #885). No forma parte de la 2.6.0. Solo se ha probado con proveedores simulados: que funcione con el simulador no demuestra que funcione con uno real.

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

- **Leído de verdad:** archivos y líneas que recibió.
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
- Un plan se puede seguir desde `idu_do`. Un agente suelto no: está hecho y probado en el motor, pero `idu_do` todavía no lo pide.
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

`test/poda-core-contract.test.ts`, `test/poda-core-engine.test.ts`, `test/poda-core-process.test.ts` para el proceso aparte, `test/poda-core-evidence.test.ts` para la evidencia de las dos vías y `test/poda-core-plan.test.ts` para los planes. La segunda levanta un servidor en este equipo y recorre el camino completo desde `idu_do`: respuesta en trozos, cortada o ilegible, error, redirección, cancelación, límite y reanudación.

Falta, y necesita permiso para gastar: una petición real a un proveedor.
