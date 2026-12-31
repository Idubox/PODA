# Laboratorio híbrido local de PODA

## Qué es

Es una prueba local y simulada de PODA. Compara cuatro caminos sobre el mismo proyecto pequeño. Los cuatro caminos son simulados. No llama a ningún modelo real ni gasta dinero.

- **core**: usa PODA Core de verdad, con un proveedor simulado inyectado.
- **opencode** y **pi**: usan las herramientas de PODA con una CLI simulada.
- **opencode-direct**: simula una CLI directa sin PODA. No pasa por `idu_do`, así que sus datos de evidencia constan como no medidos.

El proyecto de prueba es un repositorio git temporal e idéntico en cada celda. Tiene cinco archivos: `src/saludo.ts`, `src/main.ts`, `src/a.ts`, `src/b.ts` y `src/otro.ts`.

Hay seis casos:

1. **Directa**: pregunta qué devuelve el saludo usado en `main` y dónde se define e invoca.
2. **Delegada**: dos lecturas, unión y decisión sobre si lo disponible alcanza para lo requerido.
3. **Ambigua**: pregunta qué devuelve `saludo`, sin decir cuál de las dos definiciones.
4. **Acceso retirado**: se retira `src/saludo.ts` después de leerlo y antes de responder.
5. **Caída tras la primera lectura**: la conexión cae después de leer.
6. **Sin entregable**: responde solo «Listo».

El juez es código. Recalcula la respuesta desde los archivos del proyecto. No se fía de que la ejecución diga que terminó.

## Cómo se repite

Desde la carpeta del proyecto, ya compilado:

```powershell
node scripts/poda-lab/hybrid.mjs
```

El comando hace tres repeticiones por celda. Cada celda tiene una tanda fría (sesión nueva) y una caliente (después de un calentamiento que se guarda aparte). Se conservan todos los resultados, también los negativos.

El resultado se escribe en una carpeta temporal. También se puede indicar una carpeta con `--out <carpeta>`. Dentro quedan `hybrid.md` y `hybrid.json`. El Markdown lleva la tabla individual, la evidencia PODA por ejecución y las medianas. El JSON lleva todos los datos.

Los tokens y la caché son inventados. Están etiquetados como simulados. No se deduce caché real. Un plan es una sola ejecución contable: no se suman otra vez sus pasos. No hay ganadora ni clasificación.

Para probar el propio laboratorio:

```powershell
npx tsc -p tsconfig.json
node scripts/run-tests-isolated.mjs test/poda-core-hybrid.test.ts
```

## Tabla real

Esta es la tabla de medianas de una ejecución completa con `node scripts/poda-lab/hybrid.mjs`. El informe completo incluye además los valores individuales y la evidencia por ejecución. `sin dato` significa que esa vía no tiene medida de PODA, nunca un cero.

| vía | caso | estado | repeticiones | aciertos del juez | requisitos (mediana) | llamadas (mediana) | latencia local (mediana) | espera sin solapes (mediana) | lecturas repetidas (mediana) | tokens nuevos (mediana) | caché leída (mediana) | caché escrita (mediana) | salida (mediana) |
|---|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| core | acceso-retirado | cold | 3 | 3/3 | 3/3 | 1 | 929.0 ms | 3.3 ms | 0 | 200 | 0 | 60 | 20 |
| core | acceso-retirado | hot | 3 | 3/3 | 3/3 | 1 | 917.8 ms | 3.2 ms | 0 | 160 | 80 | 0 | 20 |
| core | ambigua | cold | 3 | 3/3 | 6/6 | 1 | 932.4 ms | 3.3 ms | 0 | 200 | 0 | 60 | 20 |
| core | ambigua | hot | 3 | 3/3 | 6/6 | 1 | 927.5 ms | 3.3 ms | 0 | 160 | 80 | 0 | 20 |
| core | caida | cold | 3 | 3/3 | 4/4 | 1 | 926.8 ms | 2.9 ms | 0 | 100 | 0 | 30 | 10 |
| core | caida | hot | 3 | 3/3 | 4/4 | 1 | 928.3 ms | 3.4 ms | 0 | 80 | 40 | 0 | 10 |
| core | delegada | cold | 3 | 3/3 | 6/6 | 1 | 945.9 ms | 31.7 ms | 0 | 500 | 0 | 150 | 50 |
| core | delegada | hot | 3 | 3/3 | 6/6 | 1 | 945.6 ms | 36.1 ms | 0 | 400 | 200 | 0 | 50 |
| core | directa | cold | 3 | 3/3 | 3/3 | 1 | 954.8 ms | 17.3 ms | 0 | 300 | 0 | 90 | 30 |
| core | directa | hot | 3 | 3/3 | 3/3 | 1 | 941.9 ms | 6.3 ms | 0 | 240 | 120 | 0 | 30 |
| core | sin-entregable | cold | 3 | 0/3 | 0/3 | 1 | 922.9 ms | 2.9 ms | 0 | 200 | 0 | 60 | 20 |
| core | sin-entregable | hot | 3 | 0/3 | 0/3 | 1 | 920.2 ms | 3.1 ms | 0 | 160 | 80 | 0 | 20 |
| opencode | acceso-retirado | cold | 3 | 0/3 (3 no demostrado) | 0/3 | 1 | 112.3 ms | 8.5 ms | 0 | 100 | 0 | 30 | 10 |
| opencode | acceso-retirado | hot | 3 | 0/3 (3 no demostrado) | 0/3 | 1 | 114.0 ms | 9.2 ms | 0 | 80 | 40 | 0 | 10 |
| opencode | ambigua | cold | 3 | 3/3 | 6/6 | 1 | 111.8 ms | 8.1 ms | 0 | 100 | 0 | 30 | 10 |
| opencode | ambigua | hot | 3 | 3/3 | 6/6 | 1 | 114.7 ms | 11.6 ms | 0 | 80 | 40 | 0 | 10 |
| opencode | caida | cold | 3 | 3/3 | 4/4 | 1 | 112.8 ms | 10.7 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode | caida | hot | 3 | 3/3 | 4/4 | 1 | 112.1 ms | 9.4 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode | delegada | cold | 3 | 3/3 | 6/6 | 3 | 329.6 ms | 21.8 ms | 0 | 300 | 0 | 90 | 30 |
| opencode | delegada | hot | 3 | 3/3 | 6/6 | 3 | 340.8 ms | 28.1 ms | 0 | 240 | 120 | 0 | 30 |
| opencode | directa | cold | 3 | 3/3 | 3/3 | 1 | 116.0 ms | 14.8 ms | 0 | 100 | 0 | 30 | 10 |
| opencode | directa | hot | 3 | 3/3 | 3/3 | 1 | 113.5 ms | 11.5 ms | 0 | 80 | 40 | 0 | 10 |
| opencode | sin-entregable | cold | 3 | 0/3 | 0/3 | 1 | 113.3 ms | 8.6 ms | 0 | 100 | 0 | 30 | 10 |
| opencode | sin-entregable | hot | 3 | 0/3 | 0/3 | 1 | 113.5 ms | 9.7 ms | 0 | 80 | 40 | 0 | 10 |
| pi | acceso-retirado | cold | 3 | 0/3 (3 no demostrado) | 0/3 | 1 | 114.5 ms | 9.9 ms | 0 | 100 | 0 | 30 | 10 |
| pi | acceso-retirado | hot | 3 | 0/3 (3 no demostrado) | 0/3 | 1 | 112.8 ms | 8.8 ms | 0 | 80 | 40 | 0 | 10 |
| pi | ambigua | cold | 3 | 3/3 | 6/6 | 1 | 113.8 ms | 10.4 ms | 0 | 100 | 0 | 30 | 10 |
| pi | ambigua | hot | 3 | 3/3 | 6/6 | 1 | 114.0 ms | 7.7 ms | 0 | 80 | 40 | 0 | 10 |
| pi | caida | cold | 3 | 3/3 | 4/4 | 1 | 112.6 ms | 10.6 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| pi | caida | hot | 3 | 3/3 | 4/4 | 1 | 111.4 ms | 10.4 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| pi | delegada | cold | 3 | 3/3 | 6/6 | 3 | 330.1 ms | 22.7 ms | 0 | 300 | 0 | 90 | 30 |
| pi | delegada | hot | 3 | 3/3 | 6/6 | 3 | 328.8 ms | 28.1 ms | 0 | 240 | 120 | 0 | 30 |
| pi | directa | cold | 3 | 3/3 | 3/3 | 1 | 113.2 ms | 10.6 ms | 0 | 100 | 0 | 30 | 10 |
| pi | directa | hot | 3 | 3/3 | 3/3 | 1 | 112.9 ms | 9.6 ms | 0 | 80 | 40 | 0 | 10 |
| pi | sin-entregable | cold | 3 | 0/3 | 0/3 | 1 | 112.9 ms | 10.2 ms | 0 | 100 | 0 | 30 | 10 |
| pi | sin-entregable | hot | 3 | 0/3 | 0/3 | 1 | 111.8 ms | 9.9 ms | 0 | 80 | 40 | 0 | 10 |
| opencode-direct | acceso-retirado | cold | 3 | 0/3 (3 no demostrado) | 0/3 | 1 | 5.8 ms | 5.8 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode-direct | acceso-retirado | hot | 3 | 0/3 (3 no demostrado) | 0/3 | 1 | 6.7 ms | 6.7 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode-direct | ambigua | cold | 3 | 3/3 | 6/6 | 1 | 5.0 ms | 5.0 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode-direct | ambigua | hot | 3 | 3/3 | 6/6 | 1 | 5.8 ms | 5.8 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode-direct | caida | cold | 3 | 3/3 | 4/4 | 1 | 3.5 ms | 3.5 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode-direct | caida | hot | 3 | 3/3 | 4/4 | 1 | 4.6 ms | 4.6 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode-direct | delegada | cold | 3 | 3/3 | 6/6 | 3 | 33.7 ms | 33.7 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode-direct | delegada | hot | 3 | 3/3 | 6/6 | 3 | 36.3 ms | 36.3 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode-direct | directa | cold | 3 | 3/3 | 3/3 | 1 | 4.3 ms | 4.3 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode-direct | directa | hot | 3 | 3/3 | 3/3 | 1 | 5.5 ms | 5.5 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode-direct | sin-entregable | cold | 3 | 0/3 | 0/3 | 1 | 5.5 ms | 5.5 ms | 0 | sin dato | sin dato | sin dato | sin dato |
| opencode-direct | sin-entregable | hot | 3 | 0/3 | 0/3 | 1 | 4.7 ms | 4.7 ms | 0 | sin dato | sin dato | sin dato | sin dato |

Lectura rápida: en la simulación, la directa, la delegada, la ambigua y la caída se juzgan bien. La ambigua exige nombrar las dos definiciones y pedir aclaración. El caso sin entregable se suspende aunque la ejecución diga que terminó. En acceso retirado, solo `core` consta como incompleto y sin revelar `hola`. En las CLI es un guion y consta como no demostrado.

## Ejemplo para vídeo

Ejemplo para vídeo: «Preguntamos lo mismo por cuatro caminos simulados. La respuesta se recalcula desde el código, no se cree lo que dice la ejecución. Un plan cuenta como una sola ejecución contable. En la pregunta ambigua exige nombrar las dos definiciones y pedir aclaración (24 de 24 veces). Cuando una vía solo dice «Listo», el juez la suspende igualmente (24 de 24 veces). Los tokens son inventados y ninguna vía gana.».

## Qué NO demuestra

- No demuestra cómo responde un modelo real.
- No demuestra cuánto cuesta ni cuántos tokens gasta de verdad. Los números son inventados.
- No demuestra la caché real. No se deduce caché por repetir en caliente.
- No demuestra la latencia real de una CLI ni de una API.
- No demuestra que las CLI cumplan la retirada de archivos. Ese caso es un guion y consta como no demostrado.
- No demuestra seguridad, cuotas ni cobros reales.
- No elige ganadora ni ordena las vías.

## Matriz real y qué falta para ejecutarla

La matriz real está preparada y bloqueada en `scripts/poda-lab/hybrid-real.json`:

```json
{"mode":"real","authorized":false,"budgetUsd":null,"orchestrator":"codex","provider":"deepseek","model":null,"routes":["core","opencode","pi","opencode-direct"]}
```

Está bloqueada a propósito. `assertLocal` rechaza todo lo que no sea `mode: "simulated"` antes de crear ningún adaptador, aunque `authorized` sea `true`. No hay ejecutor facturable.

Para ejecutarla falta:

- Autorización explícita. Ahora `authorized` es `false`.
- Un presupuesto en dólares. Ahora `budgetUsd` es `null`.
- Elegir modelo. Ahora `model` es `null`.
- Un ejecutor real para las cuatro vías, con claves y control de gasto. Ese ejecutor no existe en este cambio.
- Aprobar una matriz nueva y cambiar el bloqueo solo cuando todo lo anterior esté listo.

## Comprobar encendido y apagado

- **Encendido simulado**: ejecuta `node scripts/poda-lab/hybrid.mjs`. Debe crear `hybrid.md` y `hybrid.json`, con las cuatro vías etiquetadas como simuladas y sin errores.
- **Apagado del ejecutor real**: la matriz real debe rechazarse. Lo comprueban las pruebas: `node scripts/run-tests-isolated.mjs test/poda-core-hybrid.test.ts`. Una matriz con `mode: "real"` y `authorized: true` también se rechaza.
- **PODA Core encendido y apagado**: las pruebas comprueban que `withPodaCore` apagado devuelve el mismo puerto que recibió y que una CLI recibe los mismos argumentos. Encendido añade la mirada con git; apagado no cambia nada.

## Volver atrás

No se tocó ningún archivo existente. Para volver atrás se borran solo los archivos nuevos:

- `scripts/poda-lab/hybrid-cases.mjs`
- `scripts/poda-lab/hybrid.mjs`
- `scripts/poda-lab/hybrid-report.mjs`
- `scripts/poda-lab/hybrid-real.json`
- `test/poda-core-hybrid.test.ts`
- `docs/poda/laboratorio-hibrido.md`

También se pueden borrar las carpetas temporales `poda-hybrid-*` que haya dejado el laboratorio. No hay datos del usuario ni credenciales dentro.

## Reinicio

El laboratorio no deja procesos abiertos. Cada celda crea su propia carpeta temporal y la borra al terminar. El comando de serie deja solo la carpeta de salida.

Para volver a medir, ejecuta otra vez `node scripts/poda-lab/hybrid.mjs`. Cada tanda fría empieza con sesión nueva. La tanda caliente va después de su calentamiento, que se guarda aparte.

Si algún día se enciende PODA Core de verdad, tras cambiar `poda-core.json` hay que reiniciar PODA para que lo lea. Este laboratorio simulado no necesita ese reinicio.
