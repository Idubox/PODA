# Medida en sombra del reparto de delegaciones (#863)

Lectura de solo lectura del registro local de delegaciones de PODA. **No cambia nada:** siguen las 12 plazas por turno, las 4 a la vez, los permisos y la verificación. Solo compara tres políticas sobre turnos ya registrados; es un contrafactual, no una promesa de mejorar la calidad.

## Qué se mide y fórmulas

- **Actual:** 12 plazas por turno; cada ejecución iniciada gasta 1; sin reservas.
- **Reserva fija:** cada trabajo que escribe gasta 1 plaza y aparta 1 para su auditoría. Otra lectura solo usa plazas libres; una auditoría que cubre un trabajo pendiente usa su plaza apartada.
- **Reserva dinámica:** cada trabajo escrito sin auditar aparta 1 plaza, más 1 si su riesgo llega a 3, con máximo 4. Riesgo = mín(3, archivos cambiados) + mín(2, tamaño/200) + 2 si zona sensible del código + 2 si la ejecución acabó mal + 2 si tenía hallazgos previos; el tamaño ausente suma 0. Sin aleatoriedad.

Por política se cuentan auditorías pendientes al acabar el turno (trabajo que escribió sin auditoría posterior que cubra su contenido), retrabajo tras auditoría con hallazgos y reauditación, tokens y coste conocidos (lo desconocido no se rellena con cero), duración conocida, plazas reservadas usadas o desaprovechadas y calidad de la entrega (verificado, auditado con problemas, auditado sin verificar, sin auditar, fallado, cortado por tiempo). Las tareas de varios turnos se separan como aproximación de misiones largas; el registro no trae un campo de misión.

## Resultados agregados

Registro local: 77 turnos con ejecuciones iniciadas, 426 ejecuciones iniciadas y 12 sin arrancar.

| Medida | Actual | Reserva fija | Reserva dinámica |
| --- | ---: | ---: | ---: |
| Ejecuciones admitidas | 426 | 342 | 353 |
| No habrían cabido (trabajo / auditoría / otras) | 0 | 84 (52 / 24 / 8) | 73 (39 / 27 / 7) |
| Auditorías admitidas | 97 | 73 | 70 |
| Trabajos que escriben | 226 | 171 | 185 |
| Auditorías pendientes al acabar | 222 (98 %) | 168 (98 %) | 182 (98 %) |
| Plazas reservadas creadas / usadas / sin usar | 0 / 0 / 0 | 171 / 3 / 168 | 264 / 3 / 162 |
| Retrabajos tras auditoría con hallazgos | 47 | 26 | 28 |
| Reauditados con cobertura probada | 1 (2 %) | 0 | 0 |
| Ejecuciones sin coste conocido | 115 | 103 | 104 |
| Tiempo conocido de ejecuciones | 65,5 h | 49,7 h | 53,1 h |

Calidad de los trabajos que escriben (actual): 1 verificado (0 %), 1 auditado con problemas (0 %), 2 auditados sin verificar (1 %), 188 sin auditar (83 %), 15 fallados (7 %) y 19 cortados por tiempo (8 %). En las otras dos políticas el verificado sigue en 1 y la proporción sin auditar se queda en 84 %.

Por bloques: 72 turnos normales (395 ejecuciones iniciadas) y 5 de tareas de varios turnos (31 iniciadas). En las de varios turnos la reserva fija y la dinámica dejan fuera 4 ejecuciones; en las normales, 80 y 69.

## Huecos del registro

- 33 de 77 turnos con ejecuciones no tienen registro de turno; 117 de 426 iniciadas (27 %) no tienen `startedAt`, así que su orden se reconstruye por hora de fin; 61 no traen `outcome`.
- 115 ejecuciones no tienen coste conocido y 9 no traen tokens; no se inventan. No hay duración ausente en esta lectura.
- 240 ejecuciones no traen `changed`; de 226 trabajos que escriben, 40 no lo traen y 78 lo traen vacío. Ningún trabajo trae tamaño cambiado (líneas o bytes).
- De 97 auditorías iniciadas, 4 tienen enlace explícito de cobertura, 7 tienen hashes de evidencia y 88 no tienen ningún enlace de cobertura. Por eso una auditoría posterior sin prueba cuenta como pendiente y se informa aparte.
- Los rechazos por llegar a 12 o a 4 a la vez no se escribían: hay 0 anotaciones pasivas. El número de turno sí va en el sufijo del padre. La opción pasiva, apagada por defecto, anota solo `limitHit` y si escribía, sin texto, rutas ni identificadores nuevos.
- La anotación de hallazgos previos por trabajo depende de lo que traiga el propio trabajo: no hay enlace general a la auditoría anterior.

## Límites

Los turnos reales ya estaban condicionados por la política actual: el orden de salida no sería el mismo con otra política. Esta medida solo dice qué ejecución no habría cabido y qué auditoría sí, no que la calidad habría mejorado. Las plazas reservadas que «nadie usa» son las que no consume una auditoría con cobertura probada al acabar el turno. La separación de misiones largas es un proxy.

## Qué haría falta para decidir

Encender la anotación pasiva y leer durante 30 días o hasta 15 turnos con trabajo que escribe, con enlaces de cobertura completos, orden de inicio y rechazos por límite anotados, y tamaño cambiado si se quiere ajustar el riesgo. Después repetir esta página y aplicar el criterio de la propuesta: que bajen las auditorías pendientes sin aumentar los turnos que terminan con trabajo sin hacer, y que al menos el 80 % de las plazas apartadas se usen o se liberen con motivo.

## Recomendación

**Reserva fija y dinámica: descartadas por ahora.** Con el registro actual las reservas se usarían en 3 de 171 (fija) o 3 de 264 (dinámica) y se quedarían sin usar al acabar en 58 de 77 turnos; además dejarían fuera 84 o 73 ejecuciones, incluidas 24 o 27 auditorías, sin bajar la proporción de trabajos pendientes (98 % en las tres). La causa principal es que el registro no permite probar qué auditoría cubrió qué contenido. No se activa ninguna; la medición en sombra se conserva como referencia y queda pendiente de auditoría independiente.
