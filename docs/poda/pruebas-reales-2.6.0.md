# Pruebas reales de la candidata 2.6.0

Candidata: `54b0f96`, rama `test/874-puertos-del-broker`. Sesión del 2026-12-31, en Windows, con cuentas reales. Refs #874.

Las pruebas manuales que faltan están paso a paso en [guia-pruebas-manuales-2.6.0.md](guia-pruebas-manuales-2.6.0.md).

## Qué código se estaba ejecutando

Comprobado antes de atribuir nada a la candidata.

| Comprobación | Quién | Resultado |
| --- | --- | --- |
| Los dos lanzadores de `poda` y el proceso de Node activo apuntan al compilado local del proyecto | El usuario, y un agente por separado | Coinciden |
| Orden de los hechos | Un agente | Cambio de rama, compilación y arranque de PODA, por ese orden. Nada se escribió después |
| Compilación limpia de `54b0f96` en una copia aparte, comparada por SHA-256 | Un agente | 325 de 325 archivos `.js` idénticos |
| Huella del código que PODA guarda al abrirse y al arrancar `idu_do` | PODA | `f849b37d67` en las dos, igual que la compilación limpia |

No comprobado: que los dos ejecutables del sandbox salgan de esa revisión. Solo consta que son anteriores al arranque.

## Qué se vio funcionar

- **Codex, como auditor, con su cuenta.** Encontró una suposición escrita como un hecho en un documento. Se corrigió y la segunda revisión salió limpia.
- **Pi, como agente, con una cuenta real.** Creó este documento y publicó un comentario en #874.
- **El agente pedido y el que corre.** Cuando el encargo obligaba a usar otra flota, PODA lo dijo antes, no arrancó nada y no gastó hueco.
- **Una auditoría con reparos no verifica.** PODA la registró como no concluyente.
- **Con un agente que aún puede escribir, tampoco.** PODA guardó la auditoría limpia, pero no dio la tarea por verificada.
- **Mensajes del usuario a mitad de turno.** Llegaron dos. Los agentes en marcha no se pararon y no se perdió ninguna respuesta.

## Límites encontrados

- **Un trabajo hecho en una copia dentro de `tmp/` no llega a «verificado».** Git ignora esa carpeta y PODA no ve qué archivos cambiaron. No da nada por bueno sin serlo, pero tampoco reconoce el trabajo.
- **En Windows, una auditoría dispone de unos 20.000 caracteres para los cambios.** En la prueba, al superar ese espacio con varios archivos, PODA no arrancó la auditoría y propuso cómo repartirlos.

## Qué falta

Están en [guia-pruebas-manuales-2.6.0.md](guia-pruebas-manuales-2.6.0.md), con preparación y mensajes exactos:

- Un trabajo real, con un auditor real, hasta «verificado».
- Un relevo real entre dos CLI, con una referencia como «la segunda».
- Retirar una fuente con `/fuentes` y comprobar que ya no se lee.
- Codex y Pi como orquestadores, y Pi con las cuentas que pide #834.
- Las pruebas que necesitan Docker.

Hasta entonces no se recomienda publicar la 2.6.0.
