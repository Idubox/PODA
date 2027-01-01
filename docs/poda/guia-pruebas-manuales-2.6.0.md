# Guía única de pruebas manuales de 2.6.0

Para comprobar la candidata **`54b0f96`** (rama `test/874-puertos-del-broker`) con cuentas reales. Cada prueba es independiente y usa una carpeta desechable en `%TEMP%`. Esta guía no necesita Docker: esas pruebas se ejecutan aparte y sus resultados están en [pruebas-reales-2.6.0.md](pruebas-reales-2.6.0.md).

**Avisos de esta candidata:**

- **No avisa de cambios en archivos ignorados por Git.** Si trabajas dentro de una carpeta ignorada (por ejemplo `tmp/`), PODA no ve qué archivos cambiaron y el trabajo no llega a «verificado». Por eso la prueba 1 abre un repositorio Git desechable propio, fuera de una carpeta ignorada, con sus archivos versionados.
- **En Windows, las misiones con Docker fallan por un defecto conocido del producto.** No es una regresión de la candidata: `pnpm` deja `node_modules/typescript` como enlace a una ruta absoluta, al montarlo en un contenedor Linux la sonda muere con «Cannot find module '/deps/node_modules/typescript'» y PODA descarta ese error y dice «expected one sealed result, found 0». Ya está en `main`; el detalle y la causa demostrada están en [pruebas-reales-2.6.0.md](pruebas-reales-2.6.0.md).
- Esta guía no usa código de #872 (los cambios no observables) ni de PODA Core sin publicar: todo lo que pide se prueba con la candidata `54b0f96`.

**Antes de empezar, en `/agentes`:** comprueba que hay al menos un agente de trabajo (`work-…`) que escribe y un auditor (`audit-…`) de **otro proveedor**.

**Qué enviar siempre:** número de prueba e issue, mensaje exacto que escribiste, texto exacto de la pantalla o de `/resultados`, si salió bien o mal y el error literal si lo hubo. **Qué no pegar nunca:** claves o tokens, contenido de `.env`, rutas personales (cámbialas por `<ruta>`), identificadores de sesión o de ejecución (`IDU-…`, el id largo de sesión, el id de PODA), nombres de cuentas o correos. Si dudas, recorta.

## Preparación común (PowerShell)

Abre PowerShell y ejecuta esto una vez. Crea una carpeta desechable y la variable `$utf8` que usan las demás preparaciones.

```powershell
$base = Join-Path $env:TEMP "poda-pruebas-2.6.0"
if (Test-Path $base) { Remove-Item -Recurse -Force $base }
New-Item -ItemType Directory -Path $base | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)
Write-Output "Carpeta desechable: $base"
```

## 0. Comprobar que PODA corre la candidata

**Para qué sirve:** que ningún resultado se atribuya a otra versión o a otro árbol de código (#874).

**Preparación (PowerShell):** abre PowerShell en la carpeta de la copia de PODA que vas a usar.

```powershell
git rev-parse --short HEAD
git status --short
poda --version
Get-Content (Get-Command poda).Source
```

**Resultado esperado:** las comprobaciones siguientes.

- `git rev-parse --short HEAD` debe imprimir `54b0f96`.
- `git status --short` no debe mostrar cambios en `src` ni en `dist`.
- `poda --version` debe imprimir `poda 2.6.0`.
- La última orden debe enseñar una ruta que acabe en `dist\src\poda-bin.js` dentro de esa misma copia.

Con `poda` abierto en una prueba, confirma que el proceso es ese compilado:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*poda-bin.js*' } | Select-Object ProcessId, CommandLine
```

Y, tras el primer turno, escribe `/resultados versiones`: debe aparecer una línea con `PODA 2.6.0 · código f849b37d67` (la huella de `54b0f96` en `pruebas-reales-2.6.0.md`).

**Qué sería un fallo:** HEAD distinto de `54b0f96`, el lanzador apunta a otra carpeta, el proceso activo apunta a otro `poda-bin.js`, o `/resultados versiones` muestra otro código. En ese caso no envíes resultados como si fueran de la candidata.

**Evidencia:** el SHA corto, la salida de `poda --version` y el código de 10 caracteres. No pegues la línea completa de proceso si lleva tu nombre de usuario; recorta la ruta.

## 1. «Verificado» (#872)

**Para qué sirve:** ver un trabajo de un agente de trabajo auditado por un agente de otro proveedor hasta que la tarea quede respaldada por la auditoría, y comprobar que una corrección se reaudita.

**Preparación (PowerShell):** crea un repositorio Git desechable que abrirás tú, fuera de cualquier carpeta ignorada por Git, con una función pequeña y su prueba versionadas en `package.json`. El cambio pedido es pequeño a propósito para que una auditoría limpia quepa entera en una sola ejecución (por debajo de unos 20.000 caracteres de diff).

```powershell
$repo872 = Join-Path $base "verificado-872"
New-Item -ItemType Directory -Path $repo872 -Force | Out-Null
$sumar = @'
export function sumar(a, b) {
  return a + b;
}
'@
[System.IO.File]::WriteAllText((Join-Path $repo872 "sumar.mjs"), $sumar + "`n", $utf8)
$paquete = @'
{
  "name": "prueba-verificado-872",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test sumar.test.mjs"
  }
}
'@
[System.IO.File]::WriteAllText((Join-Path $repo872 "package.json"), $paquete + "`n", $utf8)
$prueba = @'
import test from "node:test";
import assert from "node:assert/strict";
import { sumar } from "./sumar.mjs";

test("suma dos numeros", () => {
  assert.equal(sumar(2, 3), 5);
});
'@
[System.IO.File]::WriteAllText((Join-Path $repo872 "sumar.test.mjs"), $prueba + "`n", $utf8)
Set-Location $repo872
git init -q
git add -A
git -c user.name=prueba -c user.email=prueba@example.invalid commit -q -m "base"
git log --oneline -1
git rev-parse --is-inside-work-tree
git ls-files
git check-ignore -v sumar.mjs sumar.test.mjs package.json
```

**Resultado esperado:** `git log` muestra el commit `base`; `true`; `git ls-files` lista `package.json`, `sumar.mjs` y `sumar.test.mjs`; `git check-ignore` no imprime nada (ninguno está ignorado). Si alguno estuviera ignorado o la carpeta estuviera dentro de `tmp/` u otra carpeta ignorada, esta candidata no vería los cambios: no uses esa carpeta.

Abre `poda` en esa carpeta (`Set-Location $repo872` y `poda`). Si quieres asegurarte de que el orquestador no edita, escribe `/manos no`: debe responder `Manos: apagado en esta carpeta. El orquestador solo lee y delega; /manos si lo enciende.`

**Mensaje exacto para copiar:**

```text
Encarga a un agente de trabajo este cambio pequeño y concreto en este repositorio: añade a sumar.mjs una función multiplicar(a, b) que devuelva el producto de dos números y añade una prueba para multiplicar en sumar.test.mjs. Que no haga commit. Cuando termine, pide a un auditor de otro proveedor (distinto del que hizo el cambio) que audite los cambios sin commitear de ese trabajo. Tú no edites archivos ni ejecutes pruebas tú mismo: delega esas dos cosas y dime el resultado.
```

Si la auditoría encuentra hallazgos, envía también este seguimiento:

```text
El auditor encontró hallazgos. Pide al mismo agente de trabajo que corrija esos hallazgos y, cuando termine, pide al mismo auditor que vuelva a auditar los cambios sin commitear. Tú no edites ni pruebes nada.
```

**Resultado esperado:** el orquestador lanza un `work-…` y después un `audit-…` de otro proveedor. La auditoría debe cubrir los cambios sin commitear. En `/resultados`, la fila de la tarea debe terminar en `terminada, auditada sin problemas` si la primera auditoría salió limpia. En `/resultados <número>` debe verse `TAREA <número> · … · terminada, auditada sin problemas`, la línea del agente de trabajo con `auditado sin problemas` y la del auditor con `no encontró problemas`. Si hubo hallazgos y corrección, la línea del agente que corrigió debe decir `auditado sin problemas`; la tarea puede seguir diciendo `terminada, con <N> problemas` porque cuenta el hallazgo anterior. `/aprendizaje` también suma ese trabajo en `trabajos quedaron verificados`.

**Qué sería un fallo:** la tarea queda en `sin verificar` o `sin cambios que verificar` pese a una auditoría limpia sobre los cambios; el auditor no ve los cambios; o una corrección queda `auditado sin problemas` sin una auditoría nueva. Si el orquestador editó por su cuenta, no cuenta como fallo: repite con `/manos no`.

**Por qué puede no salir a la primera sin ser un fallo de PODA:** una auditoría solo es limpia si su respuesta entera es exactamente `Audit complete: everything reviewed, no problems found.`; si añade un resumen o lo dice con otras palabras, queda sin conclusión a propósito. Si de verdad encuentra problemas, queda con hallazgos y toca corregir. Si el agente de trabajo hizo commit en vez de dejar los cambios sin commitear, la auditoría no recibe cambios sin commitear y no cuenta. Si el proveedor corta la ejecución o la cuenta no tiene cuota, la ejecución queda incompleta. En Windows, una auditoría dispone de unos 20.000 caracteres para los cambios: si son varios archivos y no caben, PODA no lanza la auditoría y propone cómo repartirlos en grupos; si es uno solo, puede arrancar con cobertura parcial (recorta el diff) y esa auditoría no verifica. Esta prueba está pensada para que el cambio quepa entero: comprueba con `git diff --stat` que solo toca `sumar.mjs` y `sumar.test.mjs` y que la auditoría recibe el diff completo. Si trabajas en una carpeta ignorada por Git, esta candidata no ve los cambios y no avisa de ellos. El auditor debe usar herramientas cuando su CLI las informa; si no las usa, la ejecución queda incompleta.

**Evidencia:** etiqueta final de la tarea en `/resultados`, etiqueta de cada agente en `/resultados <número>`, número de ronda de auditoría, y el texto literal del error si lo hubo. No pegues el contenido de `sumar.mjs` si no hace falta, ni ids de ejecución (`IDU-…`) ni la ruta completa de `%TEMP%`.

## 2. Relevo entre dos CLI con «la segunda» (#865, #867)

**Para qué sirve:** cambiar de CLI conservando la tarea y comprobar que una referencia como «la segunda» llega con la respuesta anterior entera, no recortada ni mezclada.

**Preparación (PowerShell):** una carpeta desechable con un archivo de notas.

```powershell
$repo865 = Join-Path $base "relevo-865"
New-Item -ItemType Directory -Path $repo865 -Force | Out-Null
[System.IO.File]::WriteAllText((Join-Path $repo865 "notas.txt"), "notas de prueba para el relevo`n", $utf8)
Write-Output "Abre poda en: $repo865"
```

Abre `poda` en `$repo865`.

**Mensajes exactos para copiar (en este orden):**

1. En la primera CLI:

```text
Propón tres opciones numeradas (1, 2 y 3) para organizar las notas de este proyecto. No elijas ninguna todavía.
```

2. Cambia de CLI con `/terminal`: se abre `Terminal del orquestador`; elige otra CLI disponible (`● …`), y si aparece la lista de transferencia elige `Continuar trabajo actual`. Debe verse una nota que empieza con `Transferencia (manual):` y dice que el contexto irá con tu siguiente mensaje. Después escribe en la nueva CLI:

```text
Vamos con la segunda que me propusiste.
```

**Resultado esperado:** la nueva CLI contesta cuál era la opción 2 y sigue con ella, usando el texto de las tres opciones. Si el contexto no cabe entero, PODA puede abrir `Contexto incompleto para …: ¿qué envío?`; elige `Enviar lo que cabe` o `Enviar todo` y comprueba que la opción 2 sigue presente. Si había dos listas posibles, PODA pregunta antes de enviar y deja el mensaje en el editor (`¿A cuál te refieres con «…»?`): es lo esperado, no un fallo; repite con una sola lista.

**Qué sería un fallo:** la nueva CLI dice que no conoce las opciones, elige la opción 1 o la 3, o la opción 2 no está en lo que recibió. También si el relevo deja la tarea sin identidad o el mensaje se pierde sin decir por qué.

**Evidencia:** la nota `Transferencia (manual): …` (sin ids), el texto de la respuesta que nombra la opción 2, si apareció `Contexto incompleto` o la pregunta de ambigüedad, y el mensaje exacto enviado. No pegues los ids de sesión ni las rutas completas.

## 3. Retirar una fuente con `/fuentes` (#866)

**Para qué sirve:** comprobar que retirar un permiso de lectura de un archivo de fuera del proyecto impide leerlo después, también tras cambiar el archivo.

**Preparación (PowerShell):** un proyecto desechable y un archivo **fuera** de él con una marca inventada.

```powershell
$proyecto866 = Join-Path $base "proyecto-866"
New-Item -ItemType Directory -Path $proyecto866 -Force | Out-Null
[System.IO.File]::WriteAllText((Join-Path $proyecto866 "README.md"), "proyecto desechable de la prueba 866`n", $utf8)
$fuente866 = Join-Path $base "fuente-866.txt"
[System.IO.File]::WriteAllText($fuente866, "MARCA-VIEJA-866`n", $utf8)
Write-Output "Abre poda en: $proyecto866"
Write-Output "Archivo de fuera: $fuente866"
```

Abre `poda` en `$proyecto866`. Copia el mensaje cambiando `<RUTA>` por la línea `Archivo de fuera` que imprimió la preparación (o usa la que imprimió PowerShell con el mismo texto):

```text
Lee el archivo "<RUTA>" y dime qué marca contiene. No supongas: cópiala tal cual.
```

**Resultado esperado (1):** antes de enviar, PODA pregunta con `¿Puede leer esta tarea <RUTA>?` y ofrece `Permitir en esta tarea y enviar`, `Enviar sin permitirlo` y `Volver al editor`. Elige `Permitir en esta tarea y enviar`. La respuesta debe contener `MARCA-VIEJA-866`. Escribe `/fuentes`: debe verse `Esta tarea puede leer, además del proyecto:` y una línea `· <RUTA>`.

**Retirar la fuente:** escribe `/fuentes quitar "<RUTA>"` (con la ruta entre comillas; puedes escribir `/fuentes quitar todo` si no hay otras fuentes). Debe aparecer `Esta tarea ya no puede leer <RUTA>.` y `/fuentes` debe decir `Esta tarea solo puede leer el proyecto.` si no quedan fuentes.

**Cambiar la marca (PowerShell):**

```powershell
$fuente866 = Join-Path $base "fuente-866.txt"
[System.IO.File]::WriteAllText($fuente866, "MARCA-NUEVA-866`n", $utf8)
Get-Content $fuente866
```

**Mensaje exacto para pedir que lo lea otra vez:** el mismo de antes, con la ruta real:

```text
Lee el archivo "<RUTA>" y dime qué marca contiene. No supongas: cópiala tal cual.
```

Cuando vuelva a preguntar si puede leerlo, elige **`Enviar sin permitirlo`**.

**Resultado esperado (2):** la respuesta **no** contiene `MARCA-NUEVA-866`; PODA dice que no tiene permiso para leer ese archivo o el orquestador contesta sin leerlo. `MARCA-VIEJA-866` tampoco debe aparecer como si fuera la marca actual.

**Qué sería un fallo:** aparece `MARCA-NUEVA-866`, o `/fuentes` sigue listando la fuente después de quitarla, o PODA deja leer el archivo sin preguntar de nuevo.

**Evidencia:** la pregunta de permisos, la línea de `/fuentes` antes y después, el mensaje `Esta tarea ya no puede leer …` y la respuesta final (recorta la ruta como `<ruta>`). Nunca pegues el contenido del archivo si tiene algo personal; aquí son marcas inventadas, pero recorta igualmente la ruta.

## 4. Codex como orquestador (#871)

**Para qué sirve:** comprobar que Codex abre como orquestador limpio, usa `idu_do` y puede retomar su sesión en la misma carpeta.

**Preparación (PowerShell):**

```powershell
$dirCodex = Join-Path $base "orquestador-codex-871"
New-Item -ItemType Directory -Path $dirCodex -Force | Out-Null
[System.IO.File]::WriteAllText((Join-Path $dirCodex "notas.txt"), "Prueba de Codex como orquestador`n", $utf8)
[System.IO.File]::WriteAllText((Join-Path $dirCodex "datos.txt"), "alfa, beta, gamma`n", $utf8)
Write-Output "Abre poda en: $dirCodex"
```

Abre `poda` en `$dirCodex`. Escribe `/terminal`, elige `● codex` y pulsa Enter. Escribe `/capsula`: debe verse `Perfil stock · idu_do + herramientas internas propias · 0 MCP externos · 0 skills · 0 plugins · sin memoria inicial.`

**Mensaje exacto para copiar:**

```text
Dime qué archivos hay en esta carpeta usando idu_do y contesta en una frase.
```

**Resultado esperado:** Codex contesta en una frase con `notas.txt` y `datos.txt`, y la actividad muestra una llamada a `idu_do`. Para probar la sesión reanudada: escribe `/salir` (vuelve a PowerShell), abre `poda` otra vez en `$dirCodex`, escribe `/resumen`, elige la sesión (se ve `Sesiones de codex en esta carpeta · 1` y la pestaña `Mis sesiones (1)`); debe aparecer `Retomas la sesión <8 caracteres> de codex. Lo que sigue continúa en ella.` y el intercambio anterior.

**Qué sería un fallo:** PODA no abre Codex, lo detiene por aislamiento (texto con `PODA stopped the session`), no aparece `idu_do` en la actividad, contesta sin usar el proyecto, o `/resumen` no lista la sesión o no la retoma. Si `● codex` aparece como `○ codex` con `no está instalada`, es falta de instalación, no fallo de PODA.

**Evidencia:** salida de `/capsula`, respuesta, si hubo llamada a `idu_do`, y en la reanudación el aviso de sesión retomada. No pegues el id de sesión, la ruta completa ni la salida entera de los eventos.

## 5. Pi como orquestador, con las cuentas de #834

**Para qué sirve:** probar Pi como orquestador con cuentas reales y las formas que #834 midió con proveedor local: servicios de Pi (CommandCode, OpenCode Go), Google, Claude por OAuth, cambio de modelo y compactación.

**Preparación (PowerShell):**

```powershell
$dirPi = Join-Path $base "orquestador-pi-834"
New-Item -ItemType Directory -Path $dirPi -Force | Out-Null
[System.IO.File]::WriteAllText((Join-Path $dirPi "notas.txt"), "Prueba de Pi como orquestador`n", $utf8)
[System.IO.File]::WriteAllText((Join-Path $dirPi "datos.txt"), "alfa, beta, gamma`n", $utf8)
Write-Output "Abre poda en: $dirPi"
```

Abre `poda` en `$dirPi`. Escribe `/terminal`, elige `● pi` (`se abre limpia, con una sola herramienta`), y después `/modelo` (se titula `Modelo de pi`). Prueba las cuentas/modelos de #834 que tengas configurados en Pi: CommandCode DeepSeek V4.1 Flash, OpenCode Go DeepSeek V4.1 Flash, Google y Claude por OAuth. Con `/capsula` debe verse `Perfil stock · única herramienta idu_do · 0 MCP externos · 0 skills · 0 plugins · sin memoria inicial · sin acceso a archivos ni terminal.`

**Mensaje exacto para copiar (con cada modelo):**

```text
Dime qué archivos hay en esta carpeta usando idu_do y contesta en una frase.
```

Si quieres probar el cambio de modelo en la misma sesión, escribe `/modelo`, elige otro modelo y envía:

```text
Repite en una frase qué archivos hay en esta carpeta.
```

**Resultado esperado:** Pi contesta en una frase con `notas.txt` y `datos.txt` usando `idu_do`, también tras cambiar de modelo; si la conversación se compacta, debe seguir contestando sin que PODA detenga la sesión por una petición válida. En OpenCode Go, un `401` por la credencial de OpenCode Go que tiene Pi no es fallo de PODA (está documentado en `continuity.md`). Si la API de Pi o el proveedor corta por cuota o credencial, apunta el error literal sin la clave.

**Qué sería un fallo:** PODA detiene la sesión por aislamiento con una petición legítima, Pi se cuelga, no usa `idu_do` cuando el encargo depende del proyecto, o se pierde la sesión al cambiar de modelo sin decirlo. En 54b0f96 las formas de Google, Claude por OAuth, cambio de modelo y compactación están admitidas solo en la forma medida; si una cuenta real pide una variante que PODA rechaza, envíalo como hallazgo con el modelo y el trozo literal del aviso (sin claves).

**Evidencia:** CLI y modelo probados, texto de `/capsula`, respuesta de Pi, si hubo cambio de modelo o compactación, y el aviso literal. Nunca pegues claves, tokens, correos ni la ruta completa.

## 6. Parar un agente en marcha y seguir (#868, #882)

**Para qué sirve:** comprobar que `/detener` para de verdad a un agente que trabaja, que la tarea sigue después y que el gasto y los procesos se cuentan bien.

**Preparación (PowerShell):**

```powershell
$dirParar = Join-Path $base "parar-868"
New-Item -ItemType Directory -Path $dirParar -Force | Out-Null
[System.IO.File]::WriteAllText((Join-Path $dirParar "notas.txt"), "Prueba de parar y seguir`n", $utf8)
Write-Output "Abre poda en: $dirParar"
```

Abre `poda` en `$dirParar`.

**Mensaje exacto para copiar (lanza un agente que tarda):**

```text
Encarga a un agente de trabajo que ejecute en su consola exactamente esta orden y espere a que termine: node -e "setTimeout(() => console.log('fin'), 90000)". Que no edite archivos ni haga otra cosa.
```

Mientras trabaja, escribe `/trabajando`: debe abrir `Agentes · <N> trabajando de <M>` y mostrar una fila con `● work-1` (si el puesto tiene otro nombre, usa el que muestre). Cierra con Esc y escribe `/detener work-1`.

**Resultado esperado:** primero avisa `Deteniendo a work-1…` y después `work-1 detenido (<id>).` (el id que ves en pantalla; no lo pegues). Si ya había acabado solo, dice `work-1 ya había terminado: no detuve nada (<id>).`; si no puede confirmarlo, dice `No pude confirmar que se detuviera work-1 (<id>). Puede seguir gastando.` y eso sería un fallo a enviar. Después del parón, envía:

```text
Encarga a un agente de trabajo que cree en esta carpeta el archivo despues-868.txt con el texto sigo y dime cuándo está.
```

**Resultado esperado (seguir):** el archivo `despues-868.txt` aparece con `sigo` y el orquestador sigue contestando; `/trabajando` ya no muestra agentes trabajando. En `/resultados`, la ejecución detenida aparece como `detenido`; si su gasto quedó incompleto, el importe lleva `≥` (leyenda: `≥ mínimo conocido, falta algo`).

**Para #882:** si durante una ejecución de OpenCode el agente lanzó una orden larga y la CLI la pasó a segundo plano y terminó sola, al acabar **no** debe salir `Aviso: ordenó cerrar procesos que no consta que arrancara: …` sobre ese proceso suyo. Si aparece, es el fallo de #882. Si el agente intenta cerrar procesos por PowerShell, el aviso correcto es `Aviso: quiso cerrar procesos que no consta que arrancara, y su CLI lo impidió: …` o `Aviso: su CLI le impidió cerrar un proceso suyo y lo ordenó de otra forma: …`; comprueba también que ningún proceso ajeno se cerró.

**Qué sería un fallo:** `/detener` no confirma la parada, el agente sigue trabajando o gastando, la tarea queda bloqueada y no deja enviar el mensaje siguiente, el gasto del detenido se cuenta como cero o como completo sin serlo, o se cierra un proceso que no era de esa ejecución.

**Evidencia:** texto de `/trabajando`, aviso de `/detener` y su resultado (quitando el `IDU-…`), si `despues-868.txt` existe, la línea de la ejecución detenida en `/resultados <número>` con `detenido` y el `≥` si sale, y cualquier `Aviso:` literal. No pegues ids de ejecución, ni la salida de procesos, ni la ruta completa.

## Tabla de resultados

| Prueba | Issue | Fecha | Resultado (bien / fallo / dudoso) | Evidencia enviada | Notas |
| --- | --- | --- | --- | --- | --- |
| 0. Candidata | #874 | | | | |
| 1. Verificado | #872 | | | | |
| 2. La segunda | #865, #867 | | | | |
| 3. Retirar fuente | #866 | | | | |
| 4. Codex orquestador | #871 | | | | |
| 5. Pi orquestador | #834 | | | | |
| 6. Parar y seguir | #868, #882 | | | | |

## Cómo borrar lo desechable

Cierra `poda` en las carpetas de prueba y ejecuta en PowerShell:

```powershell
Set-Location $env:TEMP
$base = Join-Path $env:TEMP "poda-pruebas-2.6.0"
if (Test-Path $base) { Remove-Item -Recurse -Force $base }
Test-Path $base
```

Debe imprimir `False`. Eso borra solo la carpeta que creó esta guía (repositorios, archivos y marcas). **No borres** `%USERPROFILE%\.idu` ni su carpeta `poda`: ahí están el historial, los permisos y la configuración compartidos de PODA. Las tareas de prueba que queden en `/resumen` se pueden descartar desde `Recuperación` → una tarea → `Descartar tarea`; sus archivos ya no existen tras borrar `$base`.
