# RecDib

Notas a mano con grabación de audio, sincronizadas por cuenta con Supabase.
Vite + TypeScript, sin framework de UI.

## Puesta en marcha

1. Ejecuta `supabase/schema.sql` en el SQL Editor del proyecto (tablas `recdib_notes` y
   `recdib_recordings` con RLS, bucket privado `recdib-recordings`, Realtime en `recdib_notes`).
   Todo lleva el prefijo `recdib`, así que puede convivir con otra app en el mismo proyecto
   sin tocar sus objetos.
2. `cp .env.example .env.local` y rellena `VITE_SUPABASE_URL` y `VITE_SUPABASE_ANON_KEY`.
3. `npm install`
4. `npm run dev`: escritorio, en http://localhost:5173.
   `npm run dev:https`: para teléfonos y tablets en la red local. El micrófono solo
   funciona con HTTPS. Acepta el certificado autofirmado en el dispositivo.
5. `npm run build`: genera `dist/` para desplegar en cualquier hosting estático con HTTPS.

## Cómo cumple la sección "Dispositivos"

| Requisito | Dónde |
|---|---|
| Teléfono: lienzo a pantalla completa y barra compacta abajo; "⋯" abre el resto de herramientas | `src/style.css` (media query de teléfono) |
| Tablet y escritorio: barra completa arriba (en tablet vertical, en dos filas) | `src/style.css` |
| Botones de al menos 44 px | `--tap` en `src/style.css` |
| Pen: dibuja; los dedos solo mueven y hacen zoom; rechazo de palma (pen apoyado o pasando por encima) | `src/input.ts` |
| Sin pen detectado: un dedo dibuja y dos dedos mueven y hacen zoom | `src/input.ts`, `src/device.ts` |
| Toque rápido con dos dedos = deshacer (no se activa al mover ni al hacer zoom) | `src/input.ts` |
| Ratón: dibuja; rueda = desplazar; Ctrl + rueda = zoom; rueda pulsada o Espacio = mover | `src/input.ts` |
| Audio: `isTypeSupported` → `audio/webm;codecs=opus`; si no hay, `audio/mp4` (Safari); el `mime_type` se guarda | `src/audio.ts` |
| Sincronización por cuenta y aviso de conflicto antes de sobrescribir | `src/notes.ts`, `src/editor.ts` |

La detección del pen se recuerda en cada dispositivo. En Ajustes (⚙) se puede volver a
activar "Dibujar con el dedo".

### Conflictos
Cada guardado es `update … where version = <la versión cargada>`. Si otro dispositivo
guardó antes, no se actualiza nada y la app pregunta qué hacer: **cargar la otra versión**,
**guardar la mía como copia**, **sobrescribir** o **decidir más tarde**. Mientras el conflicto
sigue abierto, el autoguardado se detiene.
Realtime avisa al momento si la nota cambia mientras está abierta. Al volver a la pestaña
también se comprueba, porque el canal se cae cuando el teléfono duerme. Si no hay cambios
locales, la nota se actualiza sola.

## Texto

- **Escribir con teclado (T):** toca el lienzo donde quieras escribir. Para editar un texto,
  vuelve a tocarlo con la herramienta T. Si lo dejas vacío, se borra. El color y el grosor
  elegidos fijan el color y el tamaño de la letra.
- **Pasar escritura a mano a texto:** con la herramienta Seleccionar (⬚), encierra la escritura
  en un rectángulo y pulsa **Pasar a texto**. Antes de usar el resultado lo puedes revisar y
  corregir. Después puedes **reemplazar** la escritura por el texto (se deshace con ↶) o
  **copiarlo** al portapapeles.
- El reconocimiento usa **Tesseract.js**: es gratis y funciona en el propio navegador, sin
  cuentas. La primera vez descarga el motor y el idioma español (unos MB que quedan en caché),
  así que hace falta conexión. Está pensado para texto impreso: con letra de imprenta clara
  acierta, pero con cursiva o letra desordenada comete errores.

## Cuaderno o lienzo

Al crear una nota se elige **Cuaderno** (una hoja con renglones a la vez; se pasa a la siguiente como en un cuaderno) o **Lienzo** (espacio libre). Se puede cambiar en ⚙ Ajustes → Tipo de nota.

En modo cuaderno cada grabación guarda la página visible al empezar a grabar: la hoja muestra «🎙 N grabaciones» y en el panel de grabaciones aparece «Pág. N» (tócalo para ir a esa página). Requiere la columna `page`: ejecuta una vez `supabase/migrations/002_recording_page.sql` en el SQL Editor (sin ella las grabaciones se guardan igual, sin página).

## Seleccionar y mover, tamaños y gestos

- **Seleccionar y mover**: toca un trazo o texto (o rodea varios con un rectángulo) y arrástralo desde dentro de la selección. Se puede deshacer.
- **Tamaño**: el botón del punto (o tocar otra vez la herramienta activa) abre el tamaño del bolígrafo, resaltador, borrador o texto, con vista previa a la escala actual. Con ratón o stylus que pasa por encima se ve un círculo del tamaño real bajo el puntero.
- **Pasar hoja** (cuaderno): botones ‹ ›, deslizar de lado con la hoja entera a la vista, rueda del ratón o flechas ← →.
- **Borrador**: *Por área* borra solo lo que toca el círculo (parte el trazo); *Por trazo* borra el trazo o texto entero. Se elige tocando otra vez el borrador.
- **Dos dedos**: deshacer. **Tres dedos**: rehacer.

## Grupos y colores

En el listado: **Nuevo grupo** crea un grupo (nombre y color). Cada nota tiene un menú ⋯ para cambiarle el color, moverla a un grupo o borrarla. Dentro de un grupo, ⋯ junto al título cambia su nombre y color o lo borra (las notas pasan a «Sin grupo»). Una nota nueva creada dentro de un grupo queda en él.

Requiere ejecutar una vez `supabase/migrations/003_groups_colors.sql` en el SQL Editor; sin ella la lista funciona igual, sin grupos ni colores.

## Formas y líneas rectas

Herramienta **Formas**: línea recta (se ajusta a horizontal, vertical o 45°), flecha, rectángulo, elipse y triángulo, con o sin relleno, en el color y grosor elegidos. Se seleccionan, mueven y deshacen como cualquier trazo. El borrador por área recorta los bordes; una forma rellena se borra entera.

## Exportar grabaciones

En el panel **Grabaciones** (☰), cada audio tiene:

- **Descargar (⤓):** se guarda como `.webm` (grabado en Android/escritorio) o `.m4a`
  (grabado en iPhone), con un nombre legible: `Título de la nota - 2026-12-03 14-05.m4a`.
- **Compartir:** abre el menú del sistema (Guardar en Archivos, Drive, WhatsApp…). Solo
  aparece si el navegador permite compartir archivos. En el iPhone con la app instalada, es la
  forma fiable de guardar el audio.
- **Descargar todas (.zip):** cuando la nota tiene más de una grabación.

## Instalar como app (PWA)

RecDib se instala como una app, con su icono, a pantalla completa y sin barra del navegador:

- **Android (Chrome, Samsung Internet) y escritorio (Chrome, Edge):** botón **Instalar app**
  en la lista de notas, o el aviso/icono de instalación del propio navegador.
- **iPhone / iPad:** Safari no permite instalar desde un botón. **Instalar app** explica los
  pasos: Compartir → «Añadir a pantalla de inicio».
- El botón solo aparece cuando el navegador permite instalar y la app aún no está instalada.

Para instalar hace falta HTTPS: funciona en Vercel o con `npm run dev:https`. El service worker
(`public/sw.js`) solo se activa en el build de producción. Guarda la interfaz para abrirla
rápido, incluso sin conexión. Las notas y el audio siempre se piden a Supabase.

## Pruebas manuales en dispositivos

- **Chrome Android, tablet (Tab S8) y teléfono (S25 Ultra)**: al usar el S Pen por
  primera vez aparece el aviso. Después, la palma no dibuja y dos dedos hacen zoom. El botón
  lateral del S Pen funciona como borrador. Graba audio (WebM/Opus) y reprodúcelo.
- **Safari iOS (iPhone)**: un dedo dibuja. Graba audio (debe guardarse como `audio/mp4`).
  Reproduce también una grabación hecha en Android: si Safari no admite WebM, la lista lo indica.
- **Chrome de escritorio**: ratón, rueda y Ctrl + rueda, Ctrl+Z / Ctrl+Shift+Z / Ctrl+S.
- **Conflicto**: abre la misma nota en dos dispositivos, dibuja en ambos y comprueba el aviso.
