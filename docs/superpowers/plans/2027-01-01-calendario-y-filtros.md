# Calendario y filtros: plan

> Se ejecuta en esta misma sesión con superpowers:executing-plans. Diseño: `docs/superpowers/specs/2027-01-01-calendario-y-filtros-design.md`.

**Objetivo:** calendario rediseñado y filtros con Top 10 en Películas, Doramas y Variedades, en celular y TV.

**Arquitectura:** todo en `plugin.js`. El ref de lista que ya existe (`seccion:genero`) se amplía a `seccion:generos:pais:año:orden` y sirve a la vez de consulta, de clave de la copia en memoria y de destino de «Ver más». El estado guarda solo lo elegido; los títulos quedan en memoria.

**Restricciones:** `apiVersion` 37 (sin hex ni degradados), 600 nodos, profundidad 10, medidas de la escala de Kino, estado de 64 KB. Solo cambia la pantalla con tarjetas propias (`hasCards`); un Kino sin modo inmersivo sigue igual. Sin emojis.

**Casos que más pueden fallar**
1. La API rechaza la consulta al elegir un filtro: se conserva lo elegido y el botón dice «Ver películas».
2. Una combinación sin títulos: se ofrece quitar lo último elegido.
3. Kino cierra el motor con filtros puestos: la pantalla los vuelve a cargar desde el estado.
4. Todos los títulos de una combinación son +18 y el código está bloqueado: se trata como vacía.
5. Kino sin permiso de biblioteca: el calendario sale sin «Tuyas», no falla.

## Tareas

- [ ] **1. Lista filtrada.** `parseList(ref)`, `listPage(ref, page, timeoutMs, limit)` con `count` y `adults`; `browse` valida géneros, país, año y orden. Pruebas: variables enviadas a la API, ref antiguo válido, ref inventado rechazado.
- [ ] **2. Top 10.** Fila `top` en `tabPage` para las tres secciones, 10 títulos después de quitar los +18.
- [ ] **3. Filtros.** `FILTERS[seccion]` con `main`, `rest`, `quick`, `countries`, `old`; estado `{ picks: [[tipo, valor]], sort, pages, panel, decade, missed }`; eventos `genero`, `elegir`, `quitar`, `limpiar`, `orden`, `mas`, `panel`, `decada`, `atras`. Pruebas: sustituir y quitar género, quitar lo último, +18 fuera de listas y cantidades, opciones por sección, año actual, límite de consultas, motor nuevo.
- [ ] **4. Pantallas de filtros.** Franja, panel (hoja en celular, pantalla en TV) y resultados. Prueba: menos de 600 nodos con 80 títulos y el panel abierto.
- [ ] **5. Calendario.** Días, filas «Tuyas / También / A diario / Sin día fijo», portada, lista y ajustes guardados. Pruebas: orden, vacío, ajustes, sin permiso, nodos.
- [ ] **6. Comprobar.** SDK (`run.mjs screen`), emulador en TV con flechas y una copia que fuerza el diseño de celular, firma, validador y subida a `feature-1.8.0`.
