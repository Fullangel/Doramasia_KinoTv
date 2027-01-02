# Quitar de «Seguir viendo» y «Finalizados»: diseño

Versión: 1.8.3 (sin publicar). Estado: aprobado el 2027-01-01.

## Para qué

A veces se deja un título a medias y no se quiere seguir: hace falta poder retirarlo. Y lo que se termina desaparece sin dejar rastro: se quiere ver en «Finalizados».

## Comportamiento

- **Pulsación larga** en una tarjeta de «Seguir viendo» (OK mantenido en la TV): menú con «Quitar de Seguir viendo» y «Marcar como finalizado».
- **Quitar** olvida el avance en el plugin y deja de avisar de esa serie, salvo que esté en favoritos. Si se reproduce otra vez, vuelve.
- **«Finalizados»**: última fila de Inicio, lo más reciente primero. Se llena al acabar una película o el último capítulo, e incluye lo que ya estaba anotado como acabado. Pulsación larga: «Quitar de Finalizados».
- **Serie en emisión** con todo lo disponible visto: no está finalizada. No sale en ninguna de las dos filas y vuelve a «Seguir viendo» cuando se sube otro capítulo.

## Límites

- El «Seguir viendo» del Inicio de Kino no se puede tocar desde un plugin.
- `kino.progress.list` da 100 títulos como mucho, entre las dos filas.

## Enfoques considerados

1. **Una X en cada tarjeta.** Más visible, pero en la TV añade una parada del control por título y se pulsa sin querer.
2. **Pestaña «Finalizados».** Ya hay cinco y quedaría vacía al principio.
3. **Pulsación larga y fila en Inicio (elegido).**
