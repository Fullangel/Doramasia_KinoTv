# Calendario y filtros: diseño

Versión: 1.8.0 (sin publicar). Estado: aprobado el 2027-01-01.

## Para qué

- El calendario de la 1.8.0 funciona, pero es una lista sin personalidad. Se quiere interactivo, ajustable y con el mismo nivel visual que la portada.
- Películas no tiene Top 10 y solo ofrece 5 géneros. Se quiere encontrar un título por género, país y año sin llenar la pantalla de botones.

Éxito: en el celular y en la TV se llega a una lista filtrada en pocos toques, y el calendario dice de un vistazo qué toca hoy de lo que se sigue.

## Fuera de alcance

- Hora de emisión y número del próximo capítulo: el sitio no los da. Se escribe «2 de 10 ep.», nunca «hoy, capítulo 13».
- Rangos de años y «un género u otro»: la API exige un año exacto y todos los géneros elegidos.
- Cambiar Inicio, la ficha, el reproductor, los avisos o las pantallas de un Kino sin modo inmersivo.

## Enfoques considerados

1. **Solo géneros rápidos.** Simple, pero deja fuera país, año y la mayoría de géneros.
2. **Todos los filtros siempre a la vista.** Completo, pero son más de 40 botones sobre la portada.
3. **Una franja con «Filtrar» y géneros rápidos, y un panel aparte (elegido).** Lo común se resuelve con un toque y lo demás aparece al pedirlo.

Para el calendario se eligió la opción A: portada que sigue a lo elegido, siete días y filas que separan lo propio del resto.

## Calendario

Común: siete días desde hoy, con una marca en los que tienen algo que se sigue. Una serie se sigue si está en favoritos o en progreso (`followedNow`, el mismo criterio que el aviso).

- **Celular:** portada que pasa hasta 6 series del día, las propias primero; días en una fila sin deslizar; «Todas», «Solo las mías» y «Ajustar»; «Tuyas, hoy» y «También hoy» en dos columnas; «A diario» en fila horizontal. «Ajustar» abre una hoja con «Ver como lista, con los días de cada serie», «Solo las mías» y «Mostrar las que salen a diario».
- **TV:** título, datos, sinopsis y «Ver ahora» siguen al foco. Los días van debajo, con «Ajustar» a la derecha. OK en un día cambia las filas.
- **Sin nada:** «Nada tuyo el domingo», con «Mostrar todas».
- Los ajustes se guardan en el aparato. «Sin día fijo» se mantiene al final.

## Filtros en Películas, Doramas y Variedades

**Al entrar:** portada, franja, «Top 10 más populares» con números, las filas de siempre y las de género. «Más recientes» y «En emisión» se conservan.

**Franja:** «Filtrar» y siete géneros rápidos. Un toque aplica el género; otro género lo sustituye; el mismo lo quita. Con varios filtros, la franja muestra cada uno con su × y «Filtrar» indica cuántos hay.

**Panel:** ocho géneros con imagen y cantidad; el resto, más discretos; país; año por década; «Limpiar» y «Ver N películas». Si nada coincide, el botón ofrece quitar lo último elegido.

- Celular: pantalla completa con «Ver N películas» fijo abajo. Se descartó la hoja (`BottomSheet`) al programarlo: la de Kino no admite un botón fijo. Cerrarlo por cualquier vía conserva lo elegido.
- TV: pantalla completa dibujada como estado, no como `BottomSheet`, que allí es un cajón lateral. «Atrás» (`onBack` del `Scaffold`) la cierra y conserva lo elegido. «Ver N películas» va arriba a la derecha y «Limpiar» abajo, para no pulsarlo por error.

**Resultado:** cantidad, menú de orden (Más populares, Mejor valoradas, Recién agregadas, De la A a la Z) y tarjetas 16:9, dos columnas en el celular y cuatro en la TV. En la TV la cabecera se compacta y caben dos filas completas. «Atrás» quita los filtros antes de salir.

**Opciones por sección,** según lo que hay en el catálogo (consultado el 2027-01-01):

| | Con imagen | Resto |
|---|---|---|
| Películas | Drama, Romance, Comedia, Acción, Thriller, Fantasía, Terror, Misterio | Crimen, Aventura, Ciencia ficción, Música, Historia, Familia, Documental, Bélica, Animación, Política, Película de TV, Western |
| Doramas | Drama, Romance, Comedia, Misterio, Fantasía, Crimen, Ciencia ficción, Acción | Thriller, Aventura, Familia, Historia, Música, Política, Animación, Terror, Reality, Bélica, Documental |
| Variedades | Reality, Música, Comedia, Drama, Aventura, Romance, Documental, Misterio | Acción, Familia, Thriller, Crimen, Ciencia ficción, Animación |

Países: los ocho en Películas y Doramas; en Variedades, Corea, Japón, Tailandia, China y Taiwán. Los años empiezan en el actual, no en uno fijo.

## Datos y límites

- Cada combinación es una sola consulta con la cantidad, los títulos y cuántos son +18. Con el código bloqueado, los +18 no aparecen ni cuentan.
- Las combinaciones ya vistas se reutilizan mientras la pantalla siga abierta. Límite de la API: 150 consultas por minuto.
- Las cantidades de los géneros se piden juntas en una consulta y solo se muestran sin filtros puestos. Si falla, las fichas salen sin cantidad.
- Las imágenes de los géneros son direcciones fijas de TMDB en el código.
- Kino admite 600 nodos por pantalla. Los resultados se cargan por partes hasta unos 80 títulos; después, «Ver más» abre la lista de Kino con los mismos filtros.

## Errores

- Límite alcanzado o sin conexión al filtrar: se conserva lo elegido, el botón dice «Ver películas» y un aviso breve explica el fallo.
- Fallo al cargar la sección: la pantalla de error y «Reintentar» actuales.

## Comprobación

- Pruebas en `test/plugin.test.mjs`: combinación de filtros, sustitución de género, quitar lo último, +18 fuera de listas y cantidades, opciones por sección, año actual, ajustes guardados, menos de 600 nodos en cada pantalla y respuesta al límite de consultas.
- Validador del SDK y firma.
- Kino en el emulador de celular y en el de TV con flechas. El control real lo prueba el usuario.

## A criterio de quien programa

Organización interna del código, textos menores y medidas dentro de la escala de Kino. Referencia visual: las maquetas aprobadas `calendario-celular-a2`, `calendario-tv-a1`, `filtros-celular-b1` y `filtros-tv-b1`.
