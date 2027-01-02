<p align="center">
  <img src="icon.png" alt="Doramasia" width="160">
</p>

<h1 align="center">Doramasia para Kino TV</h1>

<p align="center">
  Doramas, películas y variedades de <a href="https://doramasia.com/">doramasia.com</a> dentro de Kino, en el celular y en la TV.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licencia-Apache%202.0-blue" alt="Licencia Apache 2.0"></a>
  <img src="https://img.shields.io/badge/Kino-0.9.96%20o%20superior-EC6D0C" alt="Kino 0.9.96 o superior">
</p>

> Plugin no oficial, hecho por Fullangel. No está afiliado a Doramasia ni a Kino.

## Qué incluye

- **Portada propia** con destacados y pestañas de Inicio, Doramas, Películas, Variedades y Calendario.
- **Calendario semanal** de las series en emisión: qué toca hoy y los seis días siguientes, lo que sale a diario y lo que no tiene día fijo. No muestra las que ya están completas o en pausa. Es la previsión de Doramasia: un capítulo puede tardar en subirse.
- **Seguir viendo, Top 10** en el Inicio y en cada sección, y tarjetas con los datos de cada título, en el celular y en la TV.
- **Finalizados**, al final del Inicio. Mantén pulsada una tarjeta de Seguir viendo (OK en la TV) para quitarla o marcarla como finalizada.
- **Próximos estrenos** marcados en su tarjeta, con un aviso que explica que aún no se pueden ver.
- **En la TV**, el fondo, el título y la sinopsis cambian con la tarjeta seleccionada.
- **Filas en el Inicio de Kino** con los últimos episodios y estrenos. Si doramasia.com no responde, se muestra la última portada guardada.
- **Secciones para el Inicio del celular** (Kino 1.2.0 o superior): Nuevos capítulos, Top 10, En emisión, Películas y una portada de Destacados. Se agregan desde el editor del Inicio.
- **Widget para la pantalla de Android** con los capítulos más recientes.
- **Avisos de capítulos nuevos** en la campanita de Kino, de las series que ves o guardas en favoritos. Al tocarlos se abre Doramasia con un acceso a la serie. Se apagan en los ajustes del plugin. En los celulares con Kino 1.3.0 o superior avisa el propio Kino.
- **Aviso del día**: una vez al día, la campanita dice qué series tuyas tienen capítulo previsto. Al tocarlo se abre el calendario. Las que salen a diario no avisan. Se apaga en los ajustes del plugin.
- **Descargas** en el celular, para ver sin conexión los videos cuyo servidor lo permita.
- **Buscador** de series y películas.
- **Filtros** en Doramas, Películas y Variedades: todos los géneros, país y año, combinables, con la cantidad de títulos y cuatro formas de ordenar.
- **Categorías** por género, para doramas y películas, y títulos en emisión.
- **Fichas completas:** sinopsis, géneros, temporadas y capítulos disponibles. Kino añade la nota, el reparto, la dirección y la clasificación por edad cuando TMDB las tiene.
- **Títulos +18 ocultos** hasta que se desbloquea el código +18 de Kino (**Ajustes > Control parental**).
- **Varios servidores de video:** si uno falla, el plugin prueba el siguiente. Entre los del mismo idioma empieza por el de mejor calidad (1080p si lo hay, luego 720p). El menú Servidor indica el idioma del audio de cada uno y, cuando se conoce, su calidad.

No pide cuenta ni necesita configuración.

## Instalación

Necesitas Kino 0.9.96 o superior.

1. En Kino, abre **Plugins** (en la TV, **Ajustes > Plugins**).
2. Toca **+** (en la TV, **Agregar**).
3. Escribe `Fullangel/Doramasia_KinoTv` y confirma.
4. Revisa los permisos y toca **Instalar**.

Kino busca las versiones nuevas por su cuenta. Si una pide permisos adicionales, te preguntará antes de instalarla.

## Permisos

| Permiso | Para qué se usa |
| --- | --- |
| Abrir páginas web ocultas | Algunos servidores arman la dirección del video con sus propios scripts, y hay que abrir su página para obtenerla. |
| Reproducir video desde cualquier servidor | Los servidores cambian con frecuencia el dominio desde el que entregan el video. |
| Leer lo que has visto y guardado en Kino | Mostrar en **Seguir viendo** el capítulo y el avance exactos, aunque salgas sin pausar, y saber de qué favoritos avisar. El plugin no envía tu lista a ningún sitio; para buscar capítulos nuevos solo consulta esas series en Doramasia. |
| Descargar videos | Guardar capítulos y películas en el celular. |
| Trabajar en segundo plano | Buscar capítulos nuevos y mirar qué toca hoy cada seis horas; la frecuencia se puede cambiar. |
| Mostrar avisos en la campanita | Avisar de los capítulos nuevos y de lo que toca cada día. |

## Problemas conocidos

- Algunos títulos no tienen un servidor compatible, o su video fue borrado del servidor.
- No todos los videos se pueden descargar: voe entrega el audio aparte y Kino no lo guarda. Si el título está en otro servidor, Kino puede usar esa copia.
- No se admiten los servidores que piden un captcha o una verificación del navegador.
- Un cambio en doramasia.com puede dejar de mostrar contenido hasta que se actualice el plugin.

Si algo falla, [abre un issue](https://github.com/Fullangel/Doramasia_KinoTv/issues) con el título y el capítulo, tu versión de Kino, el dispositivo y el registro de errores del plugin.

## Desarrollo

El plugin es un solo archivo, sin dependencias ni compilación. El repositorio incluye el SDK de Kino para probarlo con Node 18 o superior:

```sh
node sdk/validate.mjs .                          # revisa el manifiesto y el código
node --test test/plugin.test.mjs                 # pruebas del plugin, sin red
node scripts/revisar.mjs                         # comprueba el plugin contra el sitio real
node sdk/run.mjs . home                          # filas del Inicio
node sdk/run.mjs . search "love"                 # búsqueda
node sdk/run.mjs . episodes liao-zhai            # capítulos de una serie
node sdk/run.mjs --state '{"tab":"inicio"}' . screen   # portada propia
```

La reproducción (`resolve`) usa el navegador oculto de Kino, así que solo se puede probar por completo en la app.

| Archivo | Contenido |
| --- | --- |
| `kino-plugin.json` | Manifiesto: versión, permisos y servidores |
| `plugin.js` | Código del plugin |
| `test/`, `scripts/` | Pruebas del plugin y revisión diaria |
| `icon.png`, `menu-icon.png` | Iconos de la tienda y del menú |
| `sdk/`, `examples/`, `fixtures/`, `contract.json`, `kino.d.ts` | SDK de Kino, de [kinotvapp](https://github.com/kinotvapp/kino-plugin-sdk) |

Para publicar un cambio hay que subir `version` en `kino-plugin.json`; sin eso, Kino no lo ofrece como actualización. La referencia completa está en la [documentación de plugins de Kino](https://kinotvapp.github.io/kino-plugins/).

## Aviso legal

Este plugin no aloja, sube ni distribuye videos: solo enlaza contenido publicado por terceros en doramasia.com y en servidores externos. Cada persona es responsable de usarlo conforme a las leyes de su país. Los reclamos sobre un video deben dirigirse al sitio que lo aloja.

El nombre y el logo de Doramasia pertenecen a sus dueños.

## Licencia

[Apache License 2.0](LICENSE). Copyright 2026 Fullangel. El SDK de Kino incluido es copyright 2026 de kinotvapp, bajo la misma licencia; consulta [NOTICE](NOTICE).
