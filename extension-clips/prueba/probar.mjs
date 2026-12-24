// Prueba la extensión en un Chrome de verdad, contra una app y un Mercado Libre
// de mentira. Uso: node extension-clips/prueba/probar.mjs
// Hace falta Playwright y un Chromium (MRB_CHROME, o el de /opt/pw-browsers).
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const AQUI = dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.MRB_CHROME ?? '/opt/pw-browsers/chromium';

const CLIP = randomBytes(9 * 1024 * 1024 + 123);
const HUELLA = createHash('sha256').update(CLIP).digest('hex');
const PEDAZO = 4 * 1024 * 1024;
const SUBIDA = 'https://www.mercadolibre.com.ar/video/creator/upload?item_id=MLA4188931774&user_product_id=MLAU1&origin=syi_dropdown';

const cola = { pendientes: [], preguntas: [], resultados: [] };
// La lectura de competencia que la app tiene pedida: sus pasos, y lo que le mandó la extensión.
const lectura = { pedida: false, pasos: [], recibidos: [], preguntas: 0, captchaResuelto: false, pausaLarga: null };
const relleno = '<!-- ' + 'x'.repeat(3000) + ' -->';
const fila = (opcion = 'Crear video', href = SUBIDA) => `
  <div><button class="sll-list-row-secondary-actions-trigger" aria-label="Acciones secundarias" onclick="this.nextElementSibling.hidden=false"></button>
  <ul hidden><li><a class="sll-list-row-secondary-action__label--link" href="https://www.mercadolibre.com.ar/publicar/kit">Publicar en kit</a></li>
  <li><a class="sll-list-row-secondary-action__label--link" target="_self" href="${href}">${opcion}</a></li></ul></div>`;
// Un producto con dos medidas, como lo muestra Mercado Libre: una fila general con su flechita y,
// al desplegarla, una fila por medida con sus códigos y su propio menú (duplicado, uno escondido).
const menu = (item) => `<button class="sll-list-row-secondary-actions-trigger" style="display:none"></button>
  <button class="sll-list-row-secondary-actions-trigger" onclick="document.querySelectorAll('ul.menu').forEach((u) => u.remove()); document.body.insertAdjacentHTML('beforeend', '<ul class=menu><li><a class=sll-list-row-secondary-action__label--link href=${SUBIDA.replace('MLA4188931774', item)}>Crear video</a></li></ul>')"></button>`;
const medida = (id, nombre, codigos, item = id) => `<div id="${id}" class="sll-list-grid-row sll-list-expanded-row__row sll-list-grid-row--item"><h2>${nombre}</h2>
  ${codigos.map((c) => `<span class="sc-copyable-element__text">#${c}</span>`).join('')}<span class="sc-copyable-element__text">SKU SP-1</span>${menu(item)}</div>`;
const familia = (medidas) => `<div id="TR1" class="sll-list-grid-row sll-list-grid-row--family">
  <button class="sll-list-chevron-button__icon" aria-expanded="false" onclick="this.setAttribute('aria-expanded','true'); document.querySelector('#medidas').hidden=false"></button>${menu('MLA900')}</div>
  <div id="medidas" class="sll-list-expanded-row" hidden>${medidas}</div>`;
// Una publicación con varias opciones de venta, como la muestra Mercado Libre: una fila por opción,
// sin flechita, cada una con su menú. El link de Crear video lleva su publicación y su producto.
const opcionDeVenta = (item, producto = 'MLAU1') => `<div class="sll-list-grid-row"><button class="sll-list-row-secondary-actions-trigger" onclick="document.querySelectorAll('ul.menu').forEach((u) => u.remove()); document.body.insertAdjacentHTML('beforeend', '<ul class=menu><li><a class=sll-list-row-secondary-action__label--link href=${SUBIDA.replace('MLA4188931774', item).replace('MLAU1', producto)}>Crear video</a></li></ul>')"></button></div>`;
const DOS_MEDIDAS = familia(medida('MLA2265591717', '0,60 mm', ['2265591717', '2273471309']) + medida('MLA2265637921', 'STD', ['2265637921', '2273516303']));

const CREAR = `<title>Crear clip con IA</title><h1>Crear video</h1><input type="checkbox" id="CHECKBOX_SHOW_VIDEO_IN_ALL_VARIANTS" checked>
  <div class="clip-dropzone" role="button">Subir más<input type="file" class="clip-dropzone__file-input" accept=".mp4,.mpeg,.avi,.mov" style="display:none"></div>
  <div class="clip-preview"><div class="clip-preview__pill">PUBLICADO</div></div>
  <div id="paso"></div>
  <script>document.querySelector('input[type=file]').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await f.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('');
    // Como el de verdad: primero un círculo girando, y recién después lo que sigue.
    document.querySelector('#paso').innerHTML = '<div class="clip-preview"><div class="clip-preview__loading">.</div></div><div class="andes-progress-indicator-circular">.</div>';
    setTimeout(() => { document.querySelector('#paso').innerHTML = (window.rechaza ? '' : '<div class="clip-preview"><div class="clip-preview__pill">EN REVISIÓN</div></div>') + '<p id="dato">' + f.name + '|' + f.type + '|' + f.size + '|' + h + '</p><button onclick="window.tocado=true">Eliminar</button>'; }, 5000);
  });</script>`;

// La app de mentira: la pantalla que pide la subida y el clip de a pedazos, solo con sesión.
const app = createServer((req, res) => {
  if (req.url.startsWith('/a/')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'sesion=1; Path=/; SameSite=Lax; HttpOnly' });
    return res.end(`<h1>Clips por subir</h1><script>
      window.avances = [];
      addEventListener('message', (e) => { if (e.data?.origen === 'mrb-clips') window.avances.push(e.data); });
      window.subir = (codigo) => postMessage({ origen: 'mrb-app', tipo: 'subir', publicacion: 'pub123456', video: 'vid123456', codigo, nombre: 'clip · editado.mp4', tipoDeArchivo: 'video/mp4' }, location.origin);
    </script>`);
  }
  // La lectura de competencia: la app dice qué página abrir y recibe su HTML.
  if (req.url.startsWith('/api/competencia/lectura')) {
    if (!/sesion=1/.test(req.headers.cookie ?? '')) return res.writeHead(401).end();
    const responder = (cuerpo) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(cuerpo));
    const paso = (i) => ({ lectura: 'lec1', paso: lectura.pasos[i], pausa_ms: lectura.pausaLarga && lectura.pasos[i].tipo === 'search' && i > 0 ? lectura.pausaLarga : { min: 50, max: 80 } });
    if (req.method === 'POST') {
      let cuerpo = '';
      req.on('data', (c) => (cuerpo += c));
      req.on('end', () => {
        const dato = JSON.parse(cuerpo);
        lectura.recibidos.push(dato);
        const i = lectura.pasos.findIndex((p) => p.clave === dato.clave);
        // Con un captcha la lectura queda en pausa: no se pierde.
        if (dato.captcha) return responder({ lectura: 'lec1', paso: null, terminada: false, frenada: 'captcha', en_pausa: true });
        return responder(i + 1 < lectura.pasos.length ? paso(i + 1) : { lectura: 'lec1', paso: null, terminada: true, frenada: null });
      });
      return;
    }
    lectura.preguntas++;
    return responder(lectura.pedida && lectura.recibidos.length === 0 ? paso(0) : { lectura: null });
  }
  // La cola de subida: un clip pedido, y lo que la extensión cuenta al terminar.
  if (req.url.startsWith('/api/clips/cola')) {
    if (!/sesion=1/.test(req.headers.cookie ?? '')) return res.writeHead(401).end();
    if (req.method === 'POST') {
      let cuerpo = '';
      req.on('data', (c) => (cuerpo += c));
      req.on('end', () => {
        cola.resultados.push(JSON.parse(cuerpo));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      });
      return;
    }
    cola.preguntas.push(req.url);
    const sola = /sola=1/.test(req.url);
    const trabajo = sola ? cola.pendientes.shift() ?? null : null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ trabajo, pausa_segundos: 1 }));
  }
  if (req.url === '/api/drive/videos/vid123456') {
    if (!/sesion=1/.test(req.headers.cookie ?? '')) return res.writeHead(401).end();
    const desde = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
    const hasta = Math.min(desde + PEDAZO, CLIP.length);
    res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${desde}-${hasta - 1}/${CLIP.length}` });
    return res.end(CLIP.subarray(desde, hasta));
  }
  res.writeHead(404).end();
});
await new Promise((r) => app.listen(0, '127.0.0.1', r));
const APP = `http://localhost:${app.address().port}`;

// Una copia de la extensión que además acepta la app de mentira.
const copia = mkdtempSync(join(tmpdir(), 'mrb-clips-'));
cpSync(join(AQUI, '..'), copia, { recursive: true });
const manifiesto = JSON.parse(readFileSync(join(copia, 'manifest.json'), 'utf8'));
manifiesto.host_permissions.push('http://localhost/*');
manifiesto.content_scripts[0].matches = ['http://localhost/*'];
writeFileSync(join(copia, 'manifest.json'), JSON.stringify(manifiesto));

const contexto = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'mrb-perfil-')), {
  executablePath: CHROME,
  headless: false,
  args: ['--headless=new', '--no-sandbox', `--disable-extensions-except=${copia}`, `--load-extension=${copia}`],
});
let listado = fila();
let listadoPor = null;
let crear = CREAR;
const pedidosML = [];
await contexto.route(/mercadolibre\.com\.ar/, (ruta) => {
  const url = ruta.request().url();
  pedidosML.push(`${ruta.request().method()} ${url}`);
  // Como el de verdad: el listado pasa al sitio de vendedores y pierde el /listado.
  if (url.includes('www.mercadolibre.com.ar/publicaciones/listado')) return ruta.fulfill({ status: 302, headers: { location: url.replace('www.', 'vendedores.').replace('/publicaciones/listado', '/publicaciones') } });
  if (new URL(url).pathname === '/publicaciones') return ruta.fulfill({ contentType: 'text/html; charset=utf-8', body: listadoPor ? listadoPor(new URL(url).searchParams.get('search')) : listado });
  if (url.includes('/video/creator/upload')) return ruta.fulfill({ contentType: 'text/html; charset=utf-8', body: crear });
  // Las páginas públicas que lee la lectura de competencia.
  if (url.includes('listado.mercadolibre.com.ar/')) return ruta.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body><h1>RESULTADOS</h1>${relleno}</body></html>` });
  if (url.includes('articulo.mercadolibre.com.ar/noindex/questions/')) return ruta.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body><h1>PREGUNTAS</h1>${relleno}</body></html>` });
  if (url.includes('articulo.mercadolibre.com.ar/MLA-999') && !lectura.captchaResuelto) return ruta.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body><div id="captcha-box">No sos un robot</div>${relleno}</body></html>` });
  if (url.includes('articulo.mercadolibre.com.ar/MLA-')) return ruta.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body><h1>PUBLICACION</h1>${relleno}</body></html>` });
  return ruta.fulfill({ status: 404, body: '' });
});

let fallas = 0;
const comprobar = (que, ok, detalle = '') => {
  console.log(`${ok ? '✓' : '✗'} ${que}${ok ? '' : ` → ${detalle}`}`);
  if (!ok) fallas++;
};

const pagina = await contexto.newPage();
await pagina.goto(`${APP}/a/insur/clips-por-subir`);
await pagina.evaluate(() => postMessage({ origen: 'mrb-app', tipo: 'hola' }, location.origin));
await pagina.waitForFunction(() => window.avances.some((a) => a.tipo === 'hola'), null, { timeout: 10000 });
comprobar('la app ve que la extensión está', (await pagina.evaluate(() => window.avances.find((a) => a.tipo === 'hola').version)) === '0.7.0');

async function correr(codigo) {
  await pagina.evaluate(() => (window.avances = []));
  const espera = contexto.waitForEvent('page', { timeout: 10000 }).catch(() => null);
  await pagina.evaluate((c) => window.subir(c), codigo);
  const ml = await espera;
  await pagina.waitForFunction(() => window.avances.some((a) => a.tipo === "avance" && (a.error || a.listo)), null, { timeout: 60000 });
  return { ml, avances: await pagina.evaluate(() => window.avances) };
}

// 1. El camino feliz: llega hasta cargar el archivo, entero, y no confirma.
{
  const { ml, avances } = await correr('mla3307805900');
  const fin = avances.at(-1);
  comprobar('termina avisando que el clip quedó subido y en revisión', fin.listo === true && fin.subido === true && /quedó subido en Mercado Libre/.test(fin.texto), JSON.stringify(fin).slice(0, 300));
  comprobar('avisa de qué clip y publicación', fin.publicacion === 'pub123456' && fin.video === 'vid123456');
  const dato = await ml.locator('#dato').innerText();
  comprobar('el archivo llega entero, con su nombre y tipo', dato === `clip · editado.mp4|video/mp4|${CLIP.length}|${HUELLA}`, dato);
  comprobar('esperó a que terminara de cargar', !JSON.stringify(fin.informe.despues).includes('clip-preview__loading'));
  comprobar('no tocó ningún botón', (await ml.evaluate(() => window.tocado)) !== true);
  comprobar('buscó por el código y entró por Crear video', pedidosML[0] === 'GET https://www.mercadolibre.com.ar/publicaciones/listado?search=MLA3307805900' && pedidosML.some((p) => p === `GET ${SUBIDA}`), pedidosML.join(' , '));
  comprobar('solo leyó páginas de Mercado Libre', pedidosML.every((p) => p.startsWith('GET ')));
  comprobar('hubo avances del traslado', avances.some((a) => /Trayendo el clip: 100 %/.test(a.texto ?? '')));
  await ml.close();
}
// 1b. Mercado Libre no suma el video: no lo da por subido.
{
  crear = CREAR.replace('<script>', '<script>window.rechaza = true;');
  const { ml, avances } = await correr('MLA1000001');
  const fin = avances.at(-1);
  comprobar('si el video no aparece en Tus videos, no lo da por subido', /no sumó el video/.test(fin.error ?? '') && fin.subido !== true, JSON.stringify(fin).slice(0, 200));
  crear = CREAR;
  await ml.close();
}
// 1c. Un producto con medidas: despliega, entra por la medida de la publicación y, si el clip es solo de esa medida, destilda la casilla.
{
  listado = DOS_MEDIDAS;
  const antes = pedidosML.length;
  await pagina.evaluate(() => (window.subirSolo = (codigo) => postMessage({ origen: 'mrb-app', tipo: 'subir', publicacion: 'pub123456', video: 'vid123456', codigo, nombre: 'clip.mp4', tipoDeArchivo: 'video/mp4', todasLasVariantes: false }, location.origin)));
  await pagina.evaluate(() => (window.avances = []));
  const espera = contexto.waitForEvent('page');
  await pagina.evaluate(() => window.subirSolo('MLA2273516303'));
  const ml = await espera;
  await pagina.waitForFunction(() => window.avances.some((a) => a.tipo === 'avance' && (a.error || a.listo)), null, { timeout: 60000 });
  const fin = await pagina.evaluate(() => window.avances.at(-1));
  comprobar('con medidas, sube por la medida de la publicación', fin.subido === true && pedidosML.slice(antes).some((p) => p.includes('item_id=MLA2265637921')) && !pedidosML.slice(antes).some((p) => p.includes('item_id=MLA2265591717')), JSON.stringify(fin).slice(0, 200) + pedidosML.slice(antes).join(' , '));
  comprobar('y destilda «todas las variantes» cuando el clip es de una sola medida', (await ml.locator('#CHECKBOX_SHOW_VIDEO_IN_ALL_VARIANTS').isChecked()) === false);
  await ml.close();
  // Con el clip para todas las medidas, la casilla queda tildada.
  const r = await correr('MLA2265591717');
  comprobar('y la deja tildada cuando es para todas', r.avances.at(-1).subido === true && (await r.ml.locator('#CHECKBOX_SHOW_VIDEO_IN_ALL_VARIANTS').isChecked()) === true);
  await r.ml.close();
  // El link de la medida apunta a una publicación de otra medida: no sigue.
  listado = familia(medida('MLA2265591717', '0,60 mm', ['2265591717']) + medida('MLA2265637921', 'STD', ['2265637921'], 'MLA2265591717'));
  const mal = await correr('MLA2265637921');
  comprobar('si el link de la medida apunta a otra medida, se frena', /otra medida/.test(mal.avances.at(-1).error ?? ''), JSON.stringify(mal.avances.at(-1)).slice(0, 200));
  await mal.ml.close();
  // La publicación no está en ninguna medida.
  listado = DOS_MEDIDAS;
  const no = await correr('MLA7777777');
  comprobar('si ninguna medida tiene la publicación, se frena', /hay 0 con la publicación MLA7777777: .*Mercado Libre mostró 2 medidas: 0,60 mm \(#2265591717, #2273471309\); STD \(#2265637921, #2273516303\)/.test(no.avances.at(-1).error ?? ''), no.avances.at(-1).error);
  await no.ml.close();
  // La fila de la medida no lista esta publicación, pero sí otra forma de cobro de la misma medida.
  const conOtras = async (codigo, codigosDeLaMedida) => {
    await pagina.evaluate(() => (window.avances = []));
    const espera = contexto.waitForEvent('page');
    await pagina.evaluate(([c, o]) => postMessage({ origen: 'mrb-app', tipo: 'subir', publicacion: 'pub123456', video: 'vid123456', codigo: c, nombre: 'clip.mp4', tipoDeArchivo: 'video/mp4', todasLasVariantes: false, codigosDeLaMedida: o }, location.origin), [codigo, codigosDeLaMedida]);
    const ml = await espera;
    await pagina.waitForFunction(() => window.avances.some((a) => a.tipo === 'avance' && (a.error || a.listo)), null, { timeout: 60000 });
    return { ml, fin: await pagina.evaluate(() => window.avances.at(-1)) };
  };
  let desde = pedidosML.length;
  const otra = await conOtras('MLA4196143870', ['MLA4196143870', 'MLA2273516303']);
  comprobar('si la medida no lista la publicación, entra por otra forma de cobro de la misma medida', otra.fin.subido === true && pedidosML.slice(desde).some((p) => p.includes('item_id=MLA2265637921')) && !pedidosML.slice(desde).some((p) => p.includes('item_id=MLA2265591717')), JSON.stringify(otra.fin).slice(0, 300));
  await otra.ml.close();
  // Las filas no muestran ningún código: se lee el link de Crear video de cada medida.
  listado = familia(medida('MLA1', '0,60 mm', [], 'MLA2265591717') + medida('MLA2', 'STD', [], 'MLA2273516303'));
  desde = pedidosML.length;
  const porLink = await conOtras('MLA4196143870', ['MLA4196143870', 'MLA2273516303']);
  comprobar('sin códigos a la vista, elige la medida por el link de Crear video', porLink.fin.subido === true && pedidosML.slice(desde).some((p) => p.includes('item_id=MLA2273516303')) && !pedidosML.slice(desde).some((p) => p.includes('item_id=MLA2265591717')), JSON.stringify(porLink.fin).slice(0, 300));
  await porLink.ml.close();
  // Buscando por esta publicación el listado no trae su medida: busca por otra forma de cobro.
  listadoPor = (codigo) => (codigo === 'MLA4196143870' ? familia(medida('MLA2265591717', '0,60 mm', ['2265591717'])) : DOS_MEDIDAS);
  desde = pedidosML.length;
  const buscada = await conOtras('MLA4196143870', ['MLA4196143870', 'MLA2273516303']);
  comprobar('si el listado no trae la medida, busca por otra forma de cobro', buscada.fin.subido === true && pedidosML.slice(desde).some((p) => p.includes('search=MLA2273516303')) && pedidosML.slice(desde).some((p) => p.includes('item_id=MLA2265637921')), JSON.stringify(buscada.fin).slice(0, 300) + pedidosML.slice(desde).join(' , '));
  await buscada.ml.close();
  // Ninguna forma de cobro aparece: se frena y cuenta qué vio, sin buscar dos veces por la misma.
  listadoPor = () => familia(medida('MLA2265591717', '0,60 mm', ['2265591717']));
  desde = pedidosML.length;
  const nada = await conOtras('MLA4196143870', ['MLA4196143870', 'MLA2273516303']);
  comprobar('si ninguna forma de cobro aparece, se frena y dice qué medidas vio', /ni con las otras de su medida \(MLA4196143870\).*mostró 1 medidas: 0,60 mm \(#2265591717\)/.test(nada.fin.error ?? '') && new Set(pedidosML.slice(desde).filter((p) => p.includes('search=')).map((p) => p.split('search=')[1])).size === 2, (nada.fin.error ?? '') + pedidosML.slice(desde).join(' , '));
  await nada.ml.close();
  listadoPor = null;
}
// 2. Dos publicaciones de productos distintos en el listado: no elige.
{
  listado = opcionDeVenta('MLA1000001', 'MLAU1') + opcionDeVenta('MLA1000009', 'MLAU2');
  const antes = pedidosML.length;
  const { ml, avances } = await correr('MLA5550000');
  comprobar('con dos publicaciones se frena', /2 publicaciones/.test(avances.at(-1).error ?? ''), JSON.stringify(avances.at(-1)).slice(0, 200));
  comprobar('y no entra a la subida', !pedidosML.slice(antes).some((p) => p.includes('/video/creator')));
  await ml.close();
}
// 2b. Una publicación con varias opciones de venta: entra por la de su código.
{
  listado = opcionDeVenta('MLA2273471717') + opcionDeVenta('MLA2259001059');
  const antes = pedidosML.length;
  const r = await correr('MLA2259001059');
  const nuevos = pedidosML.slice(antes);
  comprobar('con opciones de venta, sube por la de la publicación', r.avances.at(-1).subido === true && nuevos.some((p) => p.includes('item_id=MLA2259001059')) && !nuevos.some((p) => p.includes('item_id=MLA2273471717')), JSON.stringify(r.avances.at(-1)).slice(0, 200) + nuevos.join(' , '));
  await r.ml.close();
  // La de su código no está a la vista: todas son del mismo producto, sube por cualquiera.
  const otra = await correr('MLA2259009999');
  comprobar('si no se ve la suya, sube por otra del mismo producto', otra.avances.at(-1).subido === true, JSON.stringify(otra.avances.at(-1)).slice(0, 200));
  await otra.ml.close();
}
// 3. La pantalla cambió.
{
  listado = fila('Crear video con IA');
  let r = await correr('MLA1000001');
  comprobar('si el menú no ofrece Crear video, se frena con informe', /no ofrece/.test(r.avances.at(-1).error ?? '') && r.avances.at(-1).informe?.botones);
  await r.ml.close();
  listado = fila('Crear video', 'https://www.mercadolibre.com.ar/publicar/kit');
  r = await correr('MLA1000001');
  comprobar('si el link lleva a otro lado, se frena', /no lleva a la subida/.test(r.avances.at(-1).error ?? ''));
  await r.ml.close();
  listado = fila('Crear video', 'https://otro-sitio.example/video/creator/upload?item_id=1');
  r = await correr('MLA1000001');
  comprobar('si el link sale de Mercado Libre, se frena', /no lleva a la subida/.test(r.avances.at(-1).error ?? ''));
  await r.ml.close();
}
// 4. Sesión cerrada.
{
  listado = '<form><input type="password"></form>';
  const { ml, avances } = await correr('MLA1000001');
  comprobar('con la sesión cerrada avisa', /sesión de Mercado Libre está cerrada/.test(avances.at(-1).error ?? ''));
  await ml.close();
}
// 5. Pedidos que no valen, y pestañas que no son de un trabajo.
{
  await pagina.evaluate(() => (window.avances = []));
  await pagina.evaluate(() => window.subir('https://malo.example'));
  await pagina.waitForFunction(() => window.avances.some((a) => a.error), null, { timeout: 10000 });
  comprobar('rechaza un código que no vale', /código/.test((await pagina.evaluate(() => window.avances.at(-1))).error));
  listado = fila();
  const suelta = await contexto.newPage();
  await suelta.goto('https://vendedores.mercadolibre.com.ar/publicaciones?search=MLA1');
  await suelta.waitForTimeout(1500);
  comprobar('en una pestaña de Mercado Libre que no abrió, no hace nada', (await suelta.locator('#mrb-clips-cartel').count()) === 0 && (await suelta.locator('ul').first().isHidden()));
  await suelta.close();
}
// 6. Se cierra la pestaña a mitad.
{
  crear = '<h1>Crear video</h1>';
  listado = fila();
  await pagina.evaluate(() => (window.avances = []));
  const espera = contexto.waitForEvent('page');
  await pagina.evaluate(() => window.subir('MLA1000001'));
  const ml = await espera;
  for (let i = 0; i < 100 && !/creator\/upload/.test(ml.url()); i++) await pagina.waitForTimeout(200);
  await ml.close();
  await pagina.waitForFunction(() => window.avances.some((a) => a.error), null, { timeout: 10000 });
  comprobar('si se cierra la pestaña, avisa', /Se cerró la pestaña/.test((await pagina.evaluate(() => window.avances.at(-1))).error));
}

// 7. La cola: con «subir sola» prendido, toma lo que pidió alguien (o Claude) sin que nadie toque nada.
{
  listado = fila();
  crear = CREAR;
  cola.pendientes.push({ publicacion: 'pub123456', video: 'vid123456', codigo: 'MLA5550001', nombre: 'clip.mp4', tipoDeArchivo: 'video/mp4', todasLasVariantes: true });
  const antes = contexto.pages().length;
  // Apagada, pregunta pero no toma nada.
  await pagina.evaluate(() => postMessage({ origen: 'mrb-app', tipo: 'cola', sola: false }, location.origin));
  await pagina.waitForTimeout(1500);
  comprobar('con la cola apagada no sube nada', cola.pendientes.length === 1 && contexto.pages().length === antes);
  await pagina.evaluate(() => ((window.avances = []), postMessage({ origen: 'mrb-app', tipo: 'cola', sola: true }, location.origin)));
  await pagina.waitForFunction(() => window.avances.some((a) => a.tipo === 'hola' && a.sola === true), null, { timeout: 10000 });
  comprobar('la app ve que la cola quedó prendida', true);
  for (let i = 0; i < 150 && cola.resultados.length === 0; i++) await pagina.waitForTimeout(200);
  comprobar('toma el clip de la cola, lo sube y le cuenta a la app', cola.resultados.length === 1 && cola.resultados[0].ok === true && cola.resultados[0].publicacion === 'pub123456', JSON.stringify(cola.resultados));
  await pagina.waitForTimeout(1500);
  comprobar('y cierra la pestaña que abrió', contexto.pages().length === antes, String(contexto.pages().length - antes));
  comprobar('pregunta con su versión', cola.preguntas.some((u) => u.includes('version=0.7.0')));
  // Uno que no se puede subir: se lo cuenta a la app con el motivo.
  listado = opcionDeVenta('MLA1000001', 'MLAU1') + opcionDeVenta('MLA1000009', 'MLAU2');
  cola.pendientes.push({ publicacion: 'pub123456', video: 'vid123456', codigo: 'MLA5550002', nombre: 'clip.mp4', tipoDeArchivo: 'video/mp4', todasLasVariantes: true });
  await pagina.evaluate(() => postMessage({ origen: 'mrb-app', tipo: 'cola', sola: true }, location.origin));
  for (let i = 0; i < 150 && cola.resultados.length === 1; i++) await pagina.waitForTimeout(200);
  comprobar('si no puede, le cuenta a la app por qué', cola.resultados[1]?.ok === false && /2 publicaciones/.test(cola.resultados[1]?.error ?? ''), JSON.stringify(cola.resultados[1]));
  await pagina.evaluate(() => postMessage({ origen: 'mrb-app', tipo: 'cola', sola: false }, location.origin));
}

// 8. La lectura de competencia: abre cada página que le dice la app, le manda el HTML y cierra la ventana al terminar.
{
  const antes = contexto.pages().length;
  lectura.pasos = [
    { clave: '0:search', tipo: 'search', url: 'https://listado.mercadolibre.com.ar/juego-de-juntas_NoIndex_True' },
    { clave: '0:item:MLA10000011', tipo: 'item', url: 'https://articulo.mercadolibre.com.ar/MLA-10000011' },
    { clave: '0:questions:MLA10000011', tipo: 'questions', url: 'https://articulo.mercadolibre.com.ar/noindex/questions/MLA10000011' },
  ];
  lectura.recibidos = [];
  lectura.pedida = true;
  await pagina.evaluate(() => postMessage({ origen: 'mrb-app', tipo: 'hola' }, location.origin));
  for (let i = 0; i < 150 && lectura.recibidos.length < 3; i++) await pagina.waitForTimeout(200);
  comprobar('lee las tres páginas, en el orden que dice la app', lectura.recibidos.map((r) => r.clave).join(' ') === '0:search 0:item:MLA10000011 0:questions:MLA10000011', JSON.stringify(lectura.recibidos.map((r) => r.clave)));
  comprobar('manda el HTML de cada página, entero', /RESULTADOS/.test(lectura.recibidos[0]?.html ?? '') && /PUBLICACION/.test(lectura.recibidos[1]?.html ?? '') && /PREGUNTAS/.test(lectura.recibidos[2]?.html ?? '') && lectura.recibidos.every((r) => r.html.length > 3000));
  comprobar('avisa de qué lectura es', lectura.recibidos.every((r) => r.lectura === 'lec1' && r.captcha === false));
  await pagina.waitForTimeout(1500);
  comprobar('y cierra la ventana que abrió', contexto.pages().length === antes, String(contexto.pages().length - antes));
  comprobar('solo pidió las páginas que le dijeron', pedidosML.filter((p) => /listado\.|articulo\./.test(p)).every((p) => lectura.pasos.some((s) => p.endsWith(s.url))), JSON.stringify(pedidosML.filter((p) => /listado\.|articulo\./.test(p))));

  // Con un captcha: lo avisa, no manda el HTML, no sigue con la página siguiente y deja la ventana abierta.
  lectura.pasos = [
    { clave: '0:item:MLA999', tipo: 'item', url: 'https://articulo.mercadolibre.com.ar/MLA-999' },
    { clave: '0:item:MLA10000012', tipo: 'item', url: 'https://articulo.mercadolibre.com.ar/MLA-10000012' },
  ];
  lectura.recibidos = [];
  await pagina.evaluate(() => postMessage({ origen: 'mrb-app', tipo: 'hola' }, location.origin));
  for (let i = 0; i < 150 && lectura.recibidos.length < 1; i++) await pagina.waitForTimeout(200);
  await pagina.waitForTimeout(1500);
  comprobar('con un captcha, lo avisa y queda en pausa', lectura.recibidos.length === 1 && lectura.recibidos[0].captcha === true && !lectura.recibidos[0].html, JSON.stringify(lectura.recibidos).slice(0, 300));
  comprobar('no abre la página siguiente', !pedidosML.some((p) => p.includes('MLA-10000012')));
  comprobar('y deja la ventana abierta para resolverlo', contexto.pages().length === antes + 1, String(contexto.pages().length - antes));
  // La persona resuelve el captcha: Mercado Libre muestra la página que tocaba, y la lectura sigue sola desde ahí.
  lectura.captchaResuelto = true;
  const ventana = contexto.pages().find((p) => /MLA-999/.test(p.url()));
  await ventana.reload();
  for (let i = 0; i < 150 && lectura.recibidos.length < 3; i++) await pagina.waitForTimeout(200);
  comprobar('al resolver el captcha sigue sola: manda esa página y abre la siguiente', lectura.recibidos.length === 3 && lectura.recibidos[1].clave === '0:item:MLA999' && /PUBLICACION/.test(lectura.recibidos[1].html ?? '') && lectura.recibidos[2].clave === '0:item:MLA10000012', JSON.stringify(lectura.recibidos.map((r) => [r.clave, r.captcha])).slice(0, 300));
  await pagina.waitForTimeout(1500);
  comprobar('y al terminar cierra la ventana', contexto.pages().length === antes, String(contexto.pages().length - antes));
  lectura.captchaResuelto = false;
  lectura.pedida = false;
  // El descanso largo entre una búsqueda y la otra: no abre la siguiente antes de tiempo, y la abre sola después.
  lectura.pasos = [
    { clave: '0:search', tipo: 'search', url: 'https://listado.mercadolibre.com.ar/juego-de-juntas-uno' },
    { clave: '1:search', tipo: 'search', url: 'https://listado.mercadolibre.com.ar/juego-de-juntas-dos' },
  ];
  lectura.recibidos = [];
  lectura.pausaLarga = { min: 21000, max: 21000 };
  lectura.pedida = true;
  await pagina.evaluate(() => postMessage({ origen: 'mrb-app', tipo: 'hola' }, location.origin));
  for (let i = 0; i < 150 && lectura.recibidos.length < 1; i++) await pagina.waitForTimeout(200);
  await pagina.waitForTimeout(8000);
  comprobar('entre una búsqueda y la otra espera: a los 8 segundos todavía no abrió la segunda', lectura.recibidos.length === 1 && !pedidosML.some((p) => p.includes('juego-de-juntas-dos')), String(lectura.recibidos.length));
  for (let i = 0; i < 300 && lectura.recibidos.length < 2; i++) await pagina.waitForTimeout(200);
  comprobar('y pasado el descanso la abre sola', lectura.recibidos.length === 2 && lectura.recibidos[1].clave === '1:search', JSON.stringify(lectura.recibidos.map((r) => r.clave)));
  lectura.pausaLarga = null;
  lectura.pedida = false;
  await pagina.waitForTimeout(1500);
  // Una dirección que no es de Mercado Libre no se abre aunque la app la pida.
  lectura.pasos = [{ clave: '0:search', tipo: 'search', url: 'https://otro-sitio.example/pagina' }];
  lectura.recibidos = [];
  lectura.pedida = true;
  for (const p of contexto.pages()) if (/mercadolibre/.test(p.url())) await p.close();
  await pagina.waitForTimeout(500);
  const paginas = contexto.pages().length;
  await pagina.evaluate(() => postMessage({ origen: 'mrb-app', tipo: 'hola' }, location.origin));
  await pagina.waitForTimeout(2000);
  comprobar('no abre direcciones que no son de Mercado Libre', lectura.recibidos.length === 0 && contexto.pages().length === paginas, `${lectura.recibidos.length} ${contexto.pages().length - paginas}`);
  lectura.pedida = false;
}

await contexto.close();
app.close();
console.log(fallas === 0 ? '\nTodo bien.' : `\n${fallas} comprobaciones fallaron.`);
process.exit(fallas === 0 ? 0 : 1);
