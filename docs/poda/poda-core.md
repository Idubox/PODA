# PODA Core: un agente propio que lee por API

**Experimental y apagado por defecto** (#883 y #884). No forma parte de la 2.6.0. Solo se ha probado con proveedores simulados: que funcione con el simulador no demuestra que funcione con uno real.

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
2. Pon la clave en una variable de entorno. En el archivo va **el nombre de la variable, nunca la clave**.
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

## Qué garantiza

- **Apagado no cambia nada.** `withPodaCore` devuelve el mismo objeto que recibió. Encendido, las llamadas a una CLI pasan con sus mismos argumentos.
- **Lo que se enseña es lo que corre.** El destino se fija en un plan de un solo uso. Si después cambia el modelo, la dirección, la cuenta, la clave o el nivel de datos, no arranca: dice a dónde iría ahora, y eso vale desde el próximo turno.
- **No hay sustitutos.** Sin clave, sin permiso o con un error, lo dice y termina. PODA tampoco lo propone cuando se agota la cuota de una CLI.
- **Solo lee el proyecto.** Rutas relativas, sin enlaces, sin archivos ocultos ni de claves, sin los que piden un nivel de datos que el proveedor no tiene, y sin lo que retiraste con `/fuentes`. Si retiras algo que ya leyó, no da su respuesta; lo leído ya había llegado al proveedor.
- **Tiene límites:** 12 peticiones, 5 minutos, 200.000 tokens, 4.000 por respuesta y 2 trabajos a la vez. Guarda margen para responder con lo que tenga, y entonces consta como incompleto. Una lectura que no cabe en ese margen no se manda.
- **Lo dudoso se dice.** Una respuesta cortada, o que termina por un motivo desconocido, queda como incierta, no se repite sola y avisa de que pudo cobrarse. Una cifra que falta no se cuenta como cero.
- **La clave solo va en la petición.** No aparece en registros, mensajes ni errores. Los secretos de los archivos se ocultan antes de enviarlos, con los límites de `memory-engram-comparison.md`.

## Límites conocidos

- El máximo de tokens no es exacto. PODA estima cada petición antes de mandarla y corrige la estimación con lo que cuenta el proveedor; una puede pasarse algo.
- Si un archivo es delicado se decide por su nombre y el de sus carpetas, no por lo que contiene.
- Una retirada no corta la petición que ya está en marcha: se paga, y su respuesta se descarta.
- `/limite` y `/cuota` no miden estas cuentas, y no se calcula su costo en dinero.
- La pantalla no enseña el detalle de una ejecución de PODA Core, solo su progreso y su resultado.
- Escribir a `core.lectura` desde la pantalla no funciona: solo se llega por `idu_do`.
- Reanudar está hecho y probado en el motor, pero `idu_do` todavía no lo pide.
- No recibe habilidades, instrucciones del proyecto ni servidores MCP.
- Codex puede no pasar la variable de la clave al servidor de PODA. En ese caso se dice que falta.
- La búsqueda es de texto literal y no mira en `node_modules`, `dist` y carpetas parecidas. Dice siempre qué no miró.

## Cómo está hecho

Todo vive en `src/poda/core/`. El resto de PODA solo lo conoce en dos sitios, donde `idu_do` abre su puerta a los agentes (`delegate-server.ts` y `pi-idu-do.ts`), y en la regla que impide proponerlo como relevo.

| Archivo | Responsabilidad |
| --- | --- |
| `contract.ts` | Lo común a una CLI y a una API: encargo, destino, plan, eventos y resultado |
| `config.ts` | Leer y comprobar `poda-core.json` |
| `planner.ts` | Decir dónde correría y comprobar que sigue igual al arrancar |
| `port.ts` | Poner estos agentes junto a los de la flota |
| `cli-engine.ts` | La vía CLI bajo el mismo contrato. Solo para comparar en pruebas |
| `workspace.ts` | `search` y `read`, con todo lo que no se puede leer |
| `transport.ts` | La salida a la red y el único sitio con la clave |
| `chat-provider.ts` | Una petición al modelo y su respuesta por partes |
| `journal.ts` | El registro de cada ejecución. Guarda rutas, líneas y huellas, no el texto de los archivos |
| `api-engine.ts` | El ciclo: pedir, comprobar, leer y concluir |

### Decisiones

- **TypeScript, dentro de PODA.** El trabajo es esperar a la red y leer archivos, y ya existen aquí los niveles de datos, los secretos, las cuentas y las fuentes retiradas. Rust, Go o Blood añadirían otro compilador sin quitar ninguna espera. Se volverá a mirar con mediciones en #875.
- **Sin dependencias nuevas.** `fetch` de Node basta.
- **Se pide por nombre completo.** Se llama `core.lectura` y no `core-1`. Los guiones no se admiten: pedir la primera parte de un nombre con guion bastaría para que PODA lo eligiera.
- **Los datos que faltan llevan su motivo.** Pedido, resuelto y observado son tres datos distintos: si el proveedor dice que respondió otro modelo, se avisa.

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

`test/poda-core-contract.test.ts` y `test/poda-core-engine.test.ts`. La segunda levanta un servidor en este equipo y recorre el camino completo desde `idu_do`: respuesta en trozos, cortada o ilegible, error, redirección, cancelación, límite y reanudación.

Falta, y necesita permiso para gastar: una petición real a un proveedor.
