---
tags: [pannier, copias, español]
created: 2026-10-18
---
# Probar la copia de seguridad

Una copia que nadie ha restaurado no es una copia, es una esperanza. Por eso el primer domingo de cada mes hago esta prueba, que dura unos veinte minutos.

## Pasos
1. Descargo la copia nocturna más reciente del almacenamiento de objetos (el fichero se llama `pannier-AAAAMMDD-0230.db.gz`).
2. La descomprimo en `/tmp/prueba/` en el portátil, nunca en el servidor.
3. Ejecuto `sqlite3 pannier.db "PRAGMA integrity_check;"`. Tiene que contestar `ok`.
4. Cuento filas: `SELECT count(*) FROM booking;`. La cifra debe ser parecida a la de producción, con una diferencia de unas 40 reservas como máximo (un día de actividad).
5. Arranco la aplicación con `PANNIER_DB_PATH` apuntando a la copia y miro la vista del día en el puerto 4311.

## Qué anoto
La fecha, el tamaño (ahora unos 38 MB sin comprimir, 9 MB comprimido) y el tiempo total. Si el fichero tiene más de 26 horas, la sonda de salud ya habría avisado con el código PN-5002.

## Pendiente de mejorar
El paso 5 es manual. Me gustaría un script, pero el procedimiento completo está en [[Restore database from backup]] y no quiero duplicarlo aquí. La política de cuántos días se conservan está en [[Database backup retention]].
