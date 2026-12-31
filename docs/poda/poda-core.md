# PODA Core: el contrato

**Experimental y apagado por defecto** (#883). No forma parte de la 2.6.0. Aquí solo está la base: el contrato, la configuración y la comprobación del destino. **Todavía no hace nada por sí sola**: el agente que lee por API llega con #884.

## Para qué

Hoy todos los agentes de PODA son CLI. PODA Core permite que PODA hable también directamente con la API de un modelo, con las mismas garantías y el mismo tipo de resultado.

El contrato separa tres cosas que no son lo mismo: el agente **pedido**, el destino **resuelto** y el modelo **observado**. Lo que no se sabe lleva su motivo, nunca un cero ni un texto vacío.

## Qué garantiza

- **Apagado no cambia nada.** `withPodaCore` devuelve el mismo objeto que recibió. Encendido, las llamadas a una CLI pasan con sus mismos argumentos.
- **Lo que se enseña es lo que corre.** El destino se fija en un plan de un solo uso. Si después cambia el modelo, la dirección, la cuenta, la clave o el nivel de datos, no arranca: dice a dónde iría ahora, y eso vale desde el próximo turno.
- **No hay sustitutos.** Sin clave o sin permiso, lo dice y termina. La cuenta de una CLI no sirve como acceso a una API, y PODA no lee sus credenciales.
- **No hay selección automática.** Estos agentes se piden por su nombre completo, como `core.lectura`.

## Cómo está hecho

Todo vive en `src/poda/core/` y nada del resto de PODA lo usa todavía.

| Archivo | Responsabilidad |
| --- | --- |
| `contract.ts` | Lo común a una CLI y a una API: encargo, destino, plan, eventos y resultado |
| `config.ts` | Leer y comprobar `poda-core.json`, en la carpeta de IDU-PI |
| `planner.ts` | Decir dónde correría y comprobar que sigue igual al arrancar |
| `port.ts` | Poner estos agentes junto a los de la flota |
| `cli-engine.ts` | La vía CLI bajo el mismo contrato. Solo para comparar en pruebas |

### Decisiones

- **TypeScript, dentro de PODA.** El trabajo es esperar a la red y leer archivos, y ya existen aquí los niveles de datos, los secretos, las cuentas y las fuentes retiradas. Rust, Go o Blood añadirían otro compilador sin quitar ninguna espera. Se volverá a mirar con mediciones en #875.
- **La configuración nunca está en un proyecto**, que podría elegir a dónde se manda su propio texto. El archivo nombra la variable de entorno con la clave, nunca la clave.
- **Los nombres no llevan guiones.** Pedir la primera parte de un nombre con guion bastaría para que PODA lo eligiera.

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

`test/poda-core-contract.test.ts` compara la misma tarea por una CLI simulada y por una API simulada: éxito, fallo, rechazo, cancelación, resultado incierto y modelo cambiado.
