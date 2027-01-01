# Propuesta para repartir las delegaciones de un turno (#863)

Borrador para decidir. **No cambia ningún límite hoy.** El código actual está en `delegate-server.ts` (`MAX_PER_TURN = 12`, `MAX_AT_ONCE = 4`, `started.count += 1` para toda delegación que arranca) y las cifras salen del registro local de delegaciones; las medidas detalladas están aparte y aquí solo van proporciones.

## El problema

Toda delegación que arranca gasta una de las 12 plazas del turno, tarde lo que tarde y cambie lo que cambie: una corrección de una línea cuenta igual que una implementación de veinte minutos. Las plazas no se apartan para nadie; el orquestador suele gastarlas en trabajo y la auditoría va al final, cuando ya no queda sitio, y se queda sin lanzar. Además, la verificación es por ejecución: una corrección es otra ejecución que necesita su propia auditoría limpia sobre el contenido nuevo, así que cada ronda de hallazgos pide otra auditoría.

En el registro local, alrededor de una de cada cinco vueltas con agentes llega a 12, y esas vueltas se llevan cerca de la mitad de las delegaciones. El trabajo ronda la mitad de las ejecuciones, la auditoría algo menos de una cuarta parte, y explorar, consultar y otras funciones el resto. De las auditorías que señalan problemas, unas dos terceras partes tienen después un trabajo en la misma pantalla; en un tercio de los casos ese trabajo es justo el siguiente paso. Y de esas correcciones, cerca de dos terceras partes vuelven a tener otra auditoría después.

## Medido en un turno real (31 de diciembre)

En un turno se usaron **12 de 12 encargos**. Una auditoría de **116.832 caracteres** no cabe en una sola delegación, cuyo límite es **20.044**; partirla en grupos gastaría **4 o más** encargos. Además, **dos correcciones quedaron sin auditar** por falta de encargos. Sigue siendo una propuesta: **no se ha cambiado ningún límite**.

## Etapa 1 · Reserva de plaza para la auditoría

El total del turno sigue siendo 12. Al arrancar un trabajo que escribe, PODA aparta una plaza para la auditoría de ese trabajo. Otro agente que escriba no puede ocupar las apartadas; el orquestador sí puede liberarlas de forma explícita y la liberación queda anotada en el registro. Las auditorías pueden usar su plaza reservada o cualquier plaza libre. Si nunca se libera, la plaza se queda esperando a la auditoría y se ve en la pantalla y en `/resultados`.

## Etapa 2 · Reutilizar la sesión del mismo autor y del mismo auditor

Corregir lo que encontró una auditoría continúa la sesión del mismo autor; volver a mirar esos hallazgos continúa la sesión del mismo auditor. Nunca se mezclan: un autor no audita su trabajo y un auditor no corrige lo que revisó. La continuación solo se ofrece si la ejecución anterior terminó bien y su sesión sigue disponible; si no, se empieza de cero y se dice.

**Qué CLI permite hoy continuar una sesión, según el código.** Hoy PODA no continúa la sesión de un agente delegado: `delegate-server.ts` manda `sessionId: null` en cada envío, aunque cada respuesta ya trae el `sessionId`. El motor de idu-pi sí sabe reanudar (`src/cmdline.ts`): Claude (`--resume`), OpenCode (`--session`, que exige un id que empiece por `ses`), Pi (`--session`), Codex (`exec resume`), Kimi (`-S`), Qwen (`-r`), Antigravity (`--conversation` o `--session` en su puente), Command Code (`--session`) y mcode (`--session`). Las recetas limpias del orquestador (`clean-clis.ts`, `orchestrator.ts`) y `/resumen` también reanudan la CLI orquestadora. No todas están igual de probadas en real; esa es la deuda que hay que cerrar antes de encender la etapa.

Dos formas de contarla, a comparar:

- **Contar menos:** una continuación ocupa media plaza, o un peso menor. Refleja que gasta menos contexto y suele ser más corta, pero el límite deja de ser un número entero fácil de explicar y de auditar, y se puede convertir en una puerta para encadenar ejecuciones sin tope real.
- **Tope propio:** las continuaciones no gastan las 12 plazas normales, sino un cupo aparte con su propio máximo (por ejemplo, el mismo número que las auditorías reservadas o un cupo fijo por turno). Es más fácil de explicar, mantiene enteras las 12 plazas para trabajo y auditoría nuevos, y se para en un número claro. La pega es que hay dos contadores que vigilar y hay que elegir su tamaño.

Recomendación: empezar por el tope propio, y solo después de medir cuántas continuaciones reales hay y cuánto ahorran.

## Etapa 3 · Límite dinámico

Entre un mínimo y un máximo que fija el usuario, el límite del turno se mueve según la complejidad del encargo (archivos, tamaño, riesgo, si escribe o solo lee), la cuota conocida de cada cuenta y lo que suele gastar cada función. Si la cuota de una cuenta es desconocida, nunca sube el límite; solo puede dejarlo en lo que ya era. El máximo por defecto es el de hoy: 12. El mínimo y el máximo se ven antes de empezar y el motivo del ajuste queda anotado. La cuota conocida y el gasto habitual ya existen en el código (`limits.ts`, `usualSpend` de `learning.ts`); la complejidad habría que calcularla sin llamar a un modelo.

## Etapa 4 · Entre turnos

Cuando se agotan las plazas, PODA guarda la cola pendiente: qué faltaba, con qué revisión de archivos se calculó y qué auditoría queda por hacer. Al volver el usuario, se la ofrece y se lanza solo si lo pide. PODA nunca empieza un turno por su cuenta. Una misión de varios turnos solo se permite con permiso explícito y con un tope del usuario; sin eso, no hay continuación automática.

## Lo que no cambia

Nada de lo anterior toca las 4 delegaciones a la vez (`MAX_AT_ONCE`), los permisos de cada agente, el nivel de datos, la parada de un agente en marcha, el gasto máximo por turno de cada cuenta (`limits.ts`) ni las reglas de verificación: sigue haciendo falta prueba o auditoría limpia que cubra el contenido que dejó el trabajo.

## Primero en sombra

Antes de encender nada se mide en sombra, sin Reserva real ni cambiar el límite: en cada turno se anota qué plaza se habría apartado, si se habría usado o liberado, si se habría quedado un trabajo o una auditoría sin lanzar, cuántas correcciones siguen a una auditoría y cuántas se reauditan, y qué sesiones habrían podido continuar por CLI. Se mide durante 30 días o hasta juntar 15 turnos con trabajo que escribe, lo que llegue más tarde, y se compara con el registro actual. Se justificaría activar la etapa 1 si las auditorías que faltan por falta de plaza bajan sin que aumenten los turnos que terminan con trabajo sin hacer, y si al menos el 80 % de las plazas apartadas se usan o se liberan con motivo. Si se apartan y quedan muertas más de una cuarta parte, se ajusta antes de activarla.

**Riesgos:** menos plazas libres para trabajo en paralelo y turnos que terminan antes; sesiones continuadas con contexto viejo o con sesgo del autor; un auditor que repite mirando lo mismo puede pasar por alto lo nuevo; el límite dinámico puede disparar gasto si la cuota se lee mal; la cola entre turnos puede quedar obsoleta si los archivos cambiaron; y las medidas en sombra no deben guardar textos, rutas personales ni identificadores.

**Volver atrás:** cada etapa va detrás de una opción propia, apagada por defecto. Apagar la opción devuelve el reparto de hoy (12 y 4) sin migrar datos; las continuaciones se ignoran y se empieza sesión nueva; la cola guardada no se lanza sola y se puede descartar. El registro conserva lo que se apartó y por qué, para poder comparar.

## Qué tiene que decidir el usuario

1. ¿Autorizamos solo la medición en sombra de la etapa 1, sin cambiar el límite? **Recomendación: sí, empezar por ahí.**
2. Si la sombra lo justifica, ¿encendemos la reserva con el total de 12 y liberación explícita del orquestador? **Recomendación: sí, con esos resultados a la vista.**
3. ¿Las continuaciones cuentan menos o llevan tope propio? **Recomendación: tope propio, tras medir cuántas hay.**
4. ¿Damos permiso para misiones de varios turnos? **Recomendación: no por defecto; solo con permiso explícito y tope del usuario.**
