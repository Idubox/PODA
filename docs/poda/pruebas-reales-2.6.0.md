# Pruebas reales de la candidata 2.6.0 y de PODA Core

Dos cosas distintas: la candidata `54b0f96` (rama `test/874-puertos-del-broker`) y PODA Core experimental en `fef1e12`. Sesión del 2026-12-31, en Windows, con cuentas reales. Refs #874.

Las pruebas manuales que faltan están paso a paso en [guia-pruebas-manuales-2.6.0.md](guia-pruebas-manuales-2.6.0.md).

## Candidata 54b0f96

### Qué código se estaba ejecutando

Comprobado antes de atribuir nada a la candidata.

| Comprobación | Quién | Resultado |
| --- | --- | --- |
| Los dos lanzadores de `poda` y el proceso de Node activo apuntan al compilado local del proyecto | El usuario, y un agente por separado | Coinciden |
| Orden de los hechos | Un agente | Cambio de rama, compilación y arranque de PODA, por ese orden. Nada se escribió después |
| Compilación limpia de `54b0f96` en una copia aparte, comparada por SHA-256 | Un agente | 325 de 325 archivos `.js` idénticos |
| Huella del código que PODA guarda al abrirse y al arrancar `idu_do` | PODA | `f849b37d67` en las dos, igual que la compilación limpia |
| Los dos ejecutables del sandbox, compilados desde `54b0f96` con `go1.25.12` y `vcs.modified=false` | Un agente | Idénticos byte a byte: `poda-sandbox` SHA-256 `5e5ccc33892d78a711ef4ed348e882e735986dbbdb61ce2b3eddc8923e8bb055`; `poda-sh` SHA-256 `849576b5914cfdce2e1c8a3205bd9427dd41723bea17f1f72e05a7a249dadf4b` |

### Qué se vio funcionar

- **Codex, como auditor, con su cuenta.** Encontró una suposición escrita como un hecho en un documento. Se corrigió y la segunda revisión salió limpia.
- **Pi, como agente, con una cuenta real.** Creó este documento y publicó un comentario en #874.
- **El agente pedido y el que corre.** Cuando el encargo obligaba a usar otra flota, PODA lo dijo antes, no arrancó nada y no gastó hueco.
- **Una auditoría con reparos no verifica.** PODA la registró como no concluyente.
- **Con un agente que aún puede escribir, tampoco.** PODA guardó la auditoría limpia, pero no dio la tarea por verificada.
- **Mensajes del usuario a mitad de turno.** Llegaron dos. Los agentes en marcha no se pararon y no se perdió ninguna respuesta.

### Límites encontrados

- **Un trabajo hecho en una copia dentro de `tmp/` no llega a «verificado».** Git ignora esa carpeta y PODA no ve qué archivos cambiaron. Esta candidata **no avisa de cambios en archivos ignorados por Git**, así que tampoco reconoce el trabajo.
- **En Windows, una auditoría dispone de unos 20.000 caracteres para los cambios.** En la prueba, al superar ese espacio con varios archivos, PODA no arrancó la auditoría y propuso cómo repartirlos.

### Pruebas con Docker

Docker Engine 29.7.2, con `node:24` local. Sin descargas ni cambios de configuración.

Omitidas de la candidata: de 73 a 7; 66 se ejecutan ahora. Las 7 que siguen omitidas:

- el instalador POSIX;
- dos de `lab-project` (enlaces sin permiso en Windows, contenedor Linux);
- `lab` (shell POSIX);
- `armario-broker` (enlaces);
- `sandbox-mission` (solo corre si falta el sandbox);
- `simultaneous-saves` (enlaces de archivo).

**La suite entera de la candidata con Docker NO vale:** se lanzó sin `node_modules` en la copia. No hay todavía una suite entera válida con Docker para la candidata. Después se instalaron las dependencias sin red y se ejecutaron uno a uno los 14 archivos con Docker: **83 pruebas pasan y 37 fallan, 0 omitidas**.

| Archivo | Pasan | Fallan |
| --- | ---: | ---: |
| `p07-4-isolation` | 9 | 0 |
| `b1-b6-controls` | 11 | 0 |
| `real-transport` | 3 | 0 |
| `observer-acceptance` | 3 | 0 |
| `economic-continuity` | 1 | 0 |
| `mission` | 10 | 0 |
| `reasoning-wire` | 2 | 0 |
| `verifier` | 6 | 0 |
| `incremental-missions` | 9 | 1 |
| `live-readiness` | 8 | 1 |
| `pending-operation` | 10 | 3 |
| `work-unit-check` | 10 | 4 |
| `adaptive-mission` | 1 | 12 |
| `observer-missions` | 0 | 16 |
| **Total** | **83** | **37** |

### Defecto de Docker en Windows

Causa demostrada con control: en Windows, `pnpm` deja `node_modules/typescript` como enlace (junction) a una ruta absoluta; montado en un contenedor Linux queda colgando, la sonda muere con «Cannot find module '/deps/node_modules/typescript'» y PODA descarta ese error y dice «expected one sealed result, found 0». Con una copia de las dependencias sin enlaces: `work-unit-check` 14/0, `pending-operation` 13/0, `incremental-missions` 10/0, `live-readiness` 9/0, `adaptive-mission` 12/1, `observer-missions` 8 en verde y 8 sin ejecutar (se cortó por tiempo).

Es un defecto del producto, no solo de las pruebas, y ya está en `main` (`c0c09db`): archivos `p07-5-work-unit-check.ts`, `p07-5-workspace-preflight.ts`, `p07-5-two-phase-verifier.ts`, `p07-5-mission-runtime.ts` y `p07-5-docker-pi-executor.ts`. No es una regresión de la candidata. Arreglo propuesto, sin hacer: montar una copia plana sin enlaces, como ya hace el sandbox de Windows, y enseñar el error real de la sonda.

### Un fallo aparte sin causa demostrada

«Pi never loads extensions, settings or system prompts that the agent wrote». La parte de protección pasa (con aislamiento no se carga nada); falla el control contrario (sin la protección debería cargarse y no se carga), así que en esta máquina la prueba no demuestra que sea la protección quien lo impide.

### Antes y después de Docker

Docker antes y después: mismas imágenes y volúmenes. Una prueba cortada a la mitad deja contenedores y redes `poda-p07-5-*` sin recoger.

### Prueba real de la guía · paso 1

Lo ejecutó y comunicó el usuario con la candidata `54b0f96`:

- Prueba 1 de la guía, sobre un repositorio Git desechable independiente, fuera de PODA, con 3 archivos versionados, una prueba inicial correcta, estado Git limpio y manos apagadas.
- Orquestador: Claude Sonnet 5.6. Implementación: `work-3`, OpenCode, DeepSeek V4.1 Flash 1214 vía Vercel. Auditor: `audit-1`, Codex GPT-6.3 Astra.
- Resultado: cambio en dos archivos, dos pruebas correctas según el trabajador y auditoría independiente sin hallazgos.
- `/resultados`: «terminada, auditada sin problemas». `/aprendizaje`: 1 trabajo verificado; `work-3` con 1 auditada y 1 verificada.
- Turno de 89 segundos, mínimo 0,175 $ equivalente API.

Con esto **«verificado con una delegación real» queda DEMOSTRADO en el camino normal**. Siguen abiertos los cambios no observables y la verificación falsa: #872 no se cierra.

### Qué falta

Están en [guia-pruebas-manuales-2.6.0.md](guia-pruebas-manuales-2.6.0.md), con preparación y mensajes exactos:

- Los cambios no observables y la verificación falsa (#872), incluido que tras acabar el orquestador no pudo consultar el estado consolidado con `idu_do`, aunque `/resultados` y `/aprendizaje` sí lo muestran.
- Un relevo real entre dos CLI, con una referencia como «la segunda».
- Retirar una fuente con `/fuentes` y comprobar que ya no se lee.
- Codex y Pi como orquestadores, y Pi con las cuentas que pide #834.
- Una suite entera válida de la candidata con Docker (la intentada no vale, ver arriba).

Hasta entonces no se recomienda publicar la 2.6.0.

## PODA Core (experimental, fef1e12)

PODA Core en `fef1e12`, suite entera con Docker y sandbox: **3196 pruebas, 3135 pasan, 28 fallan, 26 canceladas, 7 omitidas**.

Los mismos 14 archivos, uno a uno, dan exactamente los mismos números que la candidata (83 pasan, 37 fallan, 0 omitidas). Seis archivos agotaban 240 s en la suite entera y sueltos pasan en 9 a 75 s: carga de la máquina. Tres pruebas propias de Core (dos de seguir a la vez, una de mirar el proyecto) fallaron en la suite entera y sueltas pasaron las tres veces.

Las 21 omitidas de más en la copia de Core eran porque no estaba compilado el sandbox de Windows. Sin él se omiten 22 y se ejecuta una que solo corre sin sandbox. Con él: 29 pasan, 0 fallan, 1 omitida en esos 6 archivos. No es regresión ni dependencia que falte.
