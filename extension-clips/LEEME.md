# Extensión de Chrome: clips a Mercado Libre

Carga en Mercado Libre los clips aprobados en la app, desde tu propio Chrome y con tu sesión de siempre. Mercado Libre no deja subir clips por programa a las cuentas locales, así que la extensión hace lo mismo que harías a mano: abre la publicación, entra por **Crear video** y carga el archivo.

## Instalarla, una sola vez

1. Bajá el proyecto y ubicá la carpeta `extension-clips`.
2. En Chrome, abrí `chrome://extensions`.
3. Arriba a la derecha, prendé **Modo de desarrollador**.
4. Tocá **Cargar descomprimida** y elegí la carpeta `extension-clips`.
5. Recargá la app. En el Pipeline, pestaña **Por subir**, sección **Clips**, tiene que decir que la extensión está instalada.

No muevas ni borres la carpeta después: Chrome la lee de ahí. Para actualizarla, reemplazá la carpeta y tocá la flecha de recargar en `chrome://extensions`.

## Usarla

1. Tené la sesión de Mercado Libre iniciada en ese Chrome.
2. En el Pipeline, pestaña **Por subir**, o en el paso **Publicación**, tocá **Subir a Mercado Libre** en el clip.
3. Se abre una pestaña de Mercado Libre. Si el producto tiene varias medidas, las despliega y entra por la de la publicación. Si la medida no muestra esa publicación, la busca por las otras formas de cobro de la misma medida, y si no la encuentra el error dice qué medidas y qué publicaciones mostró Mercado Libre. Si tiene varias opciones de venta, entra por la de la publicación, o por otra del mismo producto si la suya no está a la vista: el video es del producto y se ve en todas. Un cartel abajo a la derecha cuenta qué va haciendo.
4. Cuando Mercado Libre suma el video a **Tus videos**, la subida terminó: queda en revisión y la app lo marca sola como subido.

## La cola de subida

Para subir en lote, sin tocar cada clip:

1. En el Pipeline, pestaña **Por subir**, sección **Clips**, prendé **Subir sola la cola**. Queda prendido en ese Chrome.
2. Poné clips en la cola: con **Poner todos en la cola**, con **Poner en la cola** de cada uno, o pidiéndoselo a Claude (`queue_clip_uploads`).
3. La extensión le pregunta a la app cada minuto si hay algo en la cola. Sube de a un clip, en una ventana aparte que no te saca el foco, y espera unos dos minutos entre uno y otro.
4. El que se sube sale de la lista. El que falla sale de la cola con su motivo, a la vista en la lista, y la ventana queda abierta para que mires qué pasó.

Hace falta dejar Chrome abierto, con la sesión de la app y la de Mercado Libre iniciadas. Con la cola apagada, nada se sube solo.

## Leer la competencia

Cuando Mercado Libre le muestra su página anti robots al servidor de la app, la app no puede leer la competencia. Este Chrome sí: es el navegador de una persona, con su sesión.

1. Claude pide la lectura con `search_channel_competitors` y `por_el_navegador`. Queda pedida en la app.
2. La extensión le pregunta a la app cada minuto, y también al abrir la app, si hay una lectura pedida. No hay nada que prender.
3. Abre una ventana aparte, que no te saca el foco, y va a cada página que le dice la app: la de resultados, la de cada publicación y la de sus preguntas. Espera de 2 a 3 segundos entre una y otra.
4. De cada página le manda a la app el HTML, tal cual. La app lo lee y arma el resultado, con el mismo formato de siempre.
5. Entre una página y la siguiente espera de 4 a 9 segundos, y entre una búsqueda y la otra descansa 1 o 2 minutos, para no parecer un robot.
6. Al terminar cierra la ventana. Si aparece un captcha o Mercado Libre pide verificar la identidad, la lectura queda en pausa con lo leído guardado y la ventana abierta: cuando lo resolvés ahí, sigue sola desde donde quedó, sin pedirla de nuevo. Si cerrás la ventana, la extensión la retoma a los 10 minutos.

Solo abre páginas públicas de Mercado Libre, las que le dice la app, y solo las lee: no toca ni carga nada.

## Qué hace y qué no

- Solo actúa en la pestaña que abrió ella para subir un clip. En tus otras pestañas de Mercado Libre no hace nada.
- Solo toca el menú de la publicación, el link **Crear video** y el campo del archivo.
- No hay nada que confirmar: al cargar el archivo, Mercado Libre lo pone en revisión. Si el video no aparece en Tus videos, la extensión no lo da por subido.
- Si el listado muestra más de una publicación, si la pantalla cambió, si la sesión está cerrada o aparece un captcha, se frena y avisa. No insiste ni adivina.
- No guarda contraseñas. El clip lo toma de la app con tu sesión de la app.

Usar el sitio con una ayuda automática va por fuera del camino oficial de Mercado Libre: es una decisión de la tienda.

## Probarla sin Mercado Libre

`node extension-clips/prueba/probar.mjs` la carga en un Chrome de verdad contra una app y un Mercado Libre de mentira.
