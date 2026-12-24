// El fondo de la extensión: recibe el pedido de la app, abre la publicación en
// Mercado Libre, le pasa el archivo del clip a esa pestaña de a pedazos y le
// cuenta a la app cómo va. No guarda contraseñas ni lee nada de Mercado Libre
// fuera de la pestaña que abrió para subir el clip.

const LISTADO = 'https://www.mercadolibre.com.ar/publicaciones/listado?search=';
const CODIGO = /^M[A-Z]{2}\d{6,}$/;
const ID = /^[A-Za-z0-9_-]{6,64}$/;
// Los orígenes de la app que pueden pedir una subida: los mismos del manifiesto.
const APPS = chrome.runtime.getManifest().content_scripts[0].matches.map((m) => new URL(m.replace('/*', '/')));
const esDeLaApp = (origen) => {
  try {
    const u = new URL(origen);
    return APPS.some((a) => a.protocol === u.protocol && a.hostname === u.hostname);
  } catch {
    return false;
  }
};

const clave = (tabId) => `trabajo:${tabId}`;
const leer = async (tabId) => (await chrome.storage.session.get(clave(tabId)))[clave(tabId)] ?? null;
const guardar = (trabajo) => chrome.storage.session.set({ [clave(trabajo.pestana)]: trabajo });
const borrar = (tabId) => chrome.storage.session.remove(clave(tabId));

function avisar(trabajo, datos) {
  // Un clip de la cola no tiene una pestaña de la app esperándolo: el resultado va a la app.
  if (trabajo.deCola) {
    if (datos.error || datos.subido) terminarDeCola(trabajo, datos);
    return;
  }
  chrome.tabs.sendMessage(trabajo.pestanaApp, { tipo: 'avance', publicacion: trabajo.publicacion, video: trabajo.video, ...datos }).catch(() => {});
}

async function empezar(pedido, sender) {
  const origen = sender.origin ?? (sender.url ? new URL(sender.url).origin : null);
  if (!sender.tab || !origen || !esDeLaApp(origen)) return { ok: false, error: 'Este pedido no viene de la app.' };
  return abrir(pedido, { origen, pestanaApp: sender.tab.id, deCola: false });
}

// Abre la publicación en Mercado Libre y deja anotado el trabajo de esa pestaña.
async function abrir(pedido, de) {
  const origen = de.origen;
  const codigo = String(pedido.codigo ?? '').trim().toUpperCase();
  if (!CODIGO.test(codigo)) return { ok: false, error: 'El código de la publicación no vale.' };
  if (!ID.test(String(pedido.video ?? '')) || !ID.test(String(pedido.publicacion ?? ''))) return { ok: false, error: 'El pedido no vale.' };
  // Un clip de la cola se sube en una ventana aparte que no toma el foco: así no
  // interrumpe a la persona, y la página se dibuja entera, cosa que no pasa en una pestaña de fondo.
  const url = LISTADO + encodeURIComponent(codigo);
  const pestana = de.deCola ? (await chrome.windows.create({ url, focused: false, type: 'normal', width: 1200, height: 850 })).tabs[0] : await chrome.tabs.create({ url, active: true });
  await guardar({
    pestana: pestana.id,
    pestanaApp: de.pestanaApp,
    deCola: de.deCola,
    origen,
    codigo,
    publicacion: pedido.publicacion,
    video: pedido.video,
    nombre: String(pedido.nombre ?? 'clip.mp4').slice(0, 200),
    tipoDeArchivo: String(pedido.tipoDeArchivo ?? 'video/mp4').slice(0, 60),
    // Si el video se ve en todas las medidas del producto o solo en la de esta publicación.
    todas: pedido.todasLasVariantes !== false,
    // Las publicaciones de la misma medida, según la app: por cuál buscar si esta no aparece.
    codigosDeLaMedida: (Array.isArray(pedido.codigosDeLaMedida) ? pedido.codigosDeLaMedida : [])
      .map((c) => String(c).trim().toUpperCase())
      .filter((c) => CODIGO.test(c))
      .slice(0, 30),
    probados: [codigo],
    etapa: 'listado',
  });
  return { ok: true, pestana: pestana.id };
}

// Un pedazo del clip, pedido a la app con la sesión de la persona.
async function pedazo(trabajo, desde) {
  const res = await fetch(`${trabajo.origen}/api/drive/videos/${encodeURIComponent(trabajo.video)}`, {
    headers: { Range: `bytes=${desde}-` },
    credentials: 'include',
    cache: 'no-store',
  });
  if (res.status === 401) return { ok: false, error: 'La sesión de la app está cerrada: entrá de nuevo a la app.' };
  if (!res.ok) return { ok: false, error: `La app no entregó el clip (código ${res.status}).` };
  const bytes = new Uint8Array(await res.arrayBuffer());
  const rango = res.headers.get('content-range')?.match(/bytes (\d+)-(\d+)\/(\d+)/);
  const total = rango ? Number(rango[3]) : desde + bytes.length;
  let texto = '';
  for (let i = 0; i < bytes.length; i += 0x8000) texto += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { ok: true, datos: btoa(texto), desde, hasta: desde + bytes.length, total };
}

chrome.runtime.onMessage.addListener((mensaje, sender, responder) => {
  (async () => {
    if (mensaje?.tipo === 'subir') return empezar(mensaje, sender);
    // La app pregunta o cambia si la extensión sube sola la cola.
    if (mensaje?.tipo === 'cola') {
      const origen = sender.origin ?? (sender.url ? new URL(sender.url).origin : null);
      if (!origen || !esDeLaApp(origen)) return { ok: false };
      // La app desde la que se usa, para preguntarle por la cola.
      await chrome.storage.local.set({ origenApp: origen });
      // La lectura de competencia no espera al próximo minuto.
      atenderLectura().catch(() => {});
      if (typeof mensaje.sola === 'boolean') {
        await chrome.storage.local.set({ sola: mensaje.sola, despuesDe: 0 });
        if (mensaje.sola) atenderCola().catch(() => {});
      }
      return { ok: true, sola: (await ajustes()).sola };
    }
    const trabajo = sender.tab ? await leer(sender.tab.id) : null;
    if (mensaje?.tipo === 'trabajo') return trabajo;
    // La página que leyó la ventana de la lectura de competencia.
    if (mensaje?.tipo === 'pagina') {
      if (trabajo?.tipo !== 'lectura') return { ok: false };
      await mandarPagina(trabajo, { html: typeof mensaje.html === 'string' ? mensaje.html : null, captcha: mensaje.captcha === true });
      return { ok: true };
    }
    if (!trabajo) return { ok: false, error: 'Esta pestaña no tiene un clip para subir.' };
    if (mensaje?.tipo === 'pedazo') return pedazo(trabajo, Number(mensaje.desde) || 0);
    // No encontró la medida con este código: se sigue con otra forma de cobro de la misma medida, una sola vez cada una.
    if (mensaje?.tipo === 'buscar') {
      const probados = trabajo.probados ?? [trabajo.codigo];
      const otro = trabajo.etapa === 'listado' ? (trabajo.codigosDeLaMedida ?? []).find((c) => !probados.includes(c)) : null;
      if (!otro) return { ok: false };
      await guardar({ ...trabajo, codigo: otro, probados: [...probados, otro] });
      return { ok: true, codigo: otro };
    }
    if (mensaje?.tipo === 'etapa') {
      await guardar({ ...trabajo, etapa: String(mensaje.etapa) });
      return { ok: true };
    }
    if (mensaje?.tipo === 'avance') {
      avisar(trabajo, { texto: mensaje.texto, error: mensaje.error ?? null, listo: mensaje.listo === true, subido: mensaje.subido === true, informe: mensaje.informe ?? null });
      if (mensaje.error || mensaje.listo) await borrar(trabajo.pestana);
      return { ok: true };
    }
    return { ok: false };
  })()
    .then(responder)
    .catch((e) => responder({ ok: false, error: String(e?.message ?? e) }));
  return true;
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const trabajo = await leer(tabId);
  if (!trabajo) return;
  if (trabajo.tipo === 'lectura') {
    // Se cerró la ventana de la lectura: la app la vuelve a dar en la próxima pregunta.
    await chrome.storage.local.set({ lectura: null });
    return borrar(tabId);
  }
  if (trabajo.etapa !== 'cargado') avisar(trabajo, { texto: null, error: 'Se cerró la pestaña de Mercado Libre antes de terminar.' });
  await borrar(tabId);
});

// ───────────────────────────── La cola de subida ─────────────────────────────
// Con "subir sola la cola" prendido, la extensión le pregunta a la app cada
// minuto si alguien pidió subir un clip (una persona, o Claude). Sube de a uno,
// en una pestaña de fondo, con una pausa entre uno y otro. Hace falta tener
// Chrome abierto, con la sesión de la app y la de Mercado Libre iniciadas.

const version = chrome.runtime.getManifest().version;
const ORIGENES = APPS.map((a) => a.origin);
const ajustes = async () => ({ sola: false, despuesDe: 0, enCurso: null, ...(await chrome.storage.local.get(['sola', 'despuesDe', 'enCurso'])) });

async function terminarDeCola(trabajo, datos) {
  const cuerpo = { publicacion: trabajo.publicacion, video: trabajo.video, todasLasVariantes: trabajo.todas, ok: datos.subido === true, error: datos.error ?? null };
  await fetch(`${trabajo.origen}/api/clips/cola`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo) }).catch(() => {});
  const { pausa = 120 } = await chrome.storage.local.get('pausa');
  await chrome.storage.local.set({ enCurso: null, despuesDe: Date.now() + pausa * 1000 });
  await guardar({ ...trabajo, terminado: true });
  // Lo que salió mal queda a la vista: la pestaña se cierra sola solo si se subió.
  if (datos.subido) chrome.tabs.remove(trabajo.pestana).catch(() => {});
}

async function atenderCola() {
  const a = await ajustes();
  // Una subida colgada más de veinte minutos no frena la cola para siempre.
  if (a.enCurso && Date.now() - a.enCurso < 20 * 60_000) return;
  const { origenApp } = await chrome.storage.local.get('origenApp');
  for (const origen of [...new Set([origenApp, ...ORIGENES].filter(Boolean))]) {
    let res;
    try {
      res = await fetch(`${origen}/api/clips/cola?version=${encodeURIComponent(version)}&sola=${a.sola && Date.now() >= a.despuesDe ? 1 : 0}`, { credentials: 'include', cache: 'no-store' });
    } catch {
      continue;
    }
    if (!res.ok) continue;
    const cola = await res.json().catch(() => null);
    if (typeof cola?.pausa_segundos === 'number') await chrome.storage.local.set({ pausa: cola.pausa_segundos });
    if (!cola?.trabajo) continue;
    await chrome.storage.local.set({ enCurso: Date.now() });
    const r = await abrir(cola.trabajo, { origen, pestanaApp: null, deCola: true });
    if (!r.ok) await terminarDeCola({ ...cola.trabajo, origen, todas: cola.trabajo.todasLasVariantes !== false, pestana: -1 }, { error: r.error });
    return;
  }
}

// ───────────────────────── La lectura de competencia ─────────────────────────
// Cuando Mercado Libre le muestra su página anti robots al servidor de la app,
// la app deja pedida la lectura y la hace este Chrome. La app dice qué página
// abrir en cada paso; la extensión la abre en una ventana aparte, que no toma el
// foco, le manda el HTML y espera lo que diga la app antes de la siguiente: unos
// segundos entre páginas y uno o dos minutos entre una búsqueda y la otra. Si
// aparece un captcha, la lectura queda en pausa con la ventana abierta y, cuando
// la persona lo resuelve, sigue sola desde donde quedó. Solo lee páginas
// públicas: no toca nada de Mercado Libre.

const azar = (min, max) => Math.round(min + Math.random() * (max - min));

async function mandarPagina(trabajo, datos) {
  let res = null;
  try {
    res = await fetch(`${trabajo.origen}/api/competencia/lectura`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lectura: trabajo.lectura, clave: trabajo.clave, html: datos.html ?? null, captcha: datos.captcha === true, error: datos.error ?? null }),
    });
  } catch {
    res = null;
  }
  const r = res?.ok ? await res.json().catch(() => null) : null;
  if (r?.en_pausa) {
    // Un captcha: la lectura queda en pausa en la app, con lo leído guardado. La ventana queda abierta y el trabajo
    // también: cuando la persona lo resuelve, Mercado Libre abre la página que tocaba y la lectura sigue sola.
    await guardar({ ...trabajo, desde: Date.now(), esperaHasta: null });
    await chrome.storage.local.set({ lectura: { pestana: trabajo.pestana, desde: Date.now(), pausada: Date.now() } });
    return;
  }
  if (!r?.paso || !esDeMercadoLibre(r.paso.url)) {
    // Terminó, se frenó o la app no respondió: no se abre nada más.
    await borrar(trabajo.pestana);
    await chrome.storage.local.set({ lectura: null });
    // Con un captcha la ventana queda abierta, para que la persona lo resuelva.
    if (!datos.captcha && !r?.frenada) chrome.tabs.remove(trabajo.pestana).catch(() => {});
    return;
  }
  const pausa = r.pausa_ms ?? { min: 4000, max: 9000 };
  const espera = azar(pausa.min, pausa.max);
  if (espera > PAUSA_LARGA_MS) {
    // El descanso entre una búsqueda y la otra: el fondo de la extensión no vive tanto esperando, así que queda
    // anotado y lo despierta una alarma.
    const hasta = Date.now() + espera;
    await guardar({ ...trabajo, clave: r.paso.clave, url: r.paso.url, desde: Date.now(), esperaHasta: hasta });
    await chrome.storage.local.set({ lectura: { pestana: trabajo.pestana, desde: Date.now() } });
    chrome.alarms.create('lectura-sigue', { when: hasta });
    return;
  }
  await new Promise((listo) => setTimeout(listo, espera));
  await abrirPaso({ ...trabajo, clave: r.paso.clave, url: r.paso.url });
}

// Una pausa más larga que esto no se espera con el fondo despierto: se deja una alarma.
const PAUSA_LARGA_MS = 20_000;
// Cuánto se espera a que la persona resuelva un captcha antes de soltar la lectura: la app la vuelve a dar después.
const ESPERA_CAPTCHA_MS = 30 * 60_000;

/** Abre en la ventana de la lectura la página que toca. */
async function abrirPaso(trabajo) {
  await guardar({ ...trabajo, desde: Date.now(), esperaHasta: null });
  await chrome.storage.local.set({ lectura: { pestana: trabajo.pestana, desde: Date.now() } });
  await chrome.tabs.update(trabajo.pestana, { url: trabajo.url }).catch(async () => {
    await borrar(trabajo.pestana);
    await chrome.storage.local.set({ lectura: null });
  });
}

const esDeMercadoLibre = (url) => {
  try {
    return /(^|\.)mercadolibre\.com\.ar$/.test(new URL(url).hostname) && new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
};

// Dos avisos casi juntos no abren dos ventanas para la misma lectura.
let buscandoLectura = false;
async function atenderLectura() {
  if (buscandoLectura) return;
  buscandoLectura = true;
  try {
    await buscarLectura();
  } finally {
    buscandoLectura = false;
  }
}

async function buscarLectura() {
  const { lectura = null, origenApp } = await chrome.storage.local.get(['lectura', 'origenApp']);
  if (lectura) {
    const trabajo = await leer(lectura.pestana);
    if (trabajo && lectura.pausada) {
      // En pausa por un captcha: se espera a la persona. Si pasa mucho, se suelta, y la app la vuelve a dar más tarde.
      if (Date.now() - lectura.pausada < ESPERA_CAPTCHA_MS) return;
      await borrar(trabajo.pestana);
      await chrome.storage.local.set({ lectura: null });
      return;
    }
    if (trabajo?.esperaHasta) {
      // El descanso entre búsquedas: si ya pasó y la alarma no llegó, se sigue desde acá.
      if (Date.now() >= trabajo.esperaHasta) await abrirPaso(trabajo);
      return;
    }
    // Una página que no cargó en un minuto: se le dice a la app, que sigue con la próxima.
    if (trabajo && Date.now() - (trabajo.desde ?? 0) > 60_000) await mandarPagina(trabajo, { error: 'La página tardó más de un minuto en cargar.' });
    if (trabajo) return;
    await chrome.storage.local.set({ lectura: null });
  }
  for (const origen of [...new Set([origenApp, ...ORIGENES].filter(Boolean))]) {
    let res;
    try {
      res = await fetch(`${origen}/api/competencia/lectura?version=${encodeURIComponent(version)}`, { credentials: 'include', cache: 'no-store' });
    } catch {
      continue;
    }
    if (!res.ok) continue;
    const r = await res.json().catch(() => null);
    if (!r?.paso) continue;
    // Solo páginas de Mercado Libre: la extensión no abre otra cosa aunque se lo pidan.
    if (!esDeMercadoLibre(r.paso.url)) continue;
    const pestana = (await chrome.windows.create({ url: r.paso.url, focused: false, type: 'normal', width: 1200, height: 850 })).tabs[0];
    await guardar({ tipo: 'lectura', pestana: pestana.id, origen, lectura: r.lectura, clave: r.paso.clave, url: r.paso.url, desde: Date.now() });
    await chrome.storage.local.set({ lectura: { pestana: pestana.id, desde: Date.now() } });
    return;
  }
}

chrome.alarms.create('cola', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarma) => {
  // Terminó el descanso entre una búsqueda y la otra.
  if (alarma.name === 'lectura-sigue') return void atenderLectura().catch(() => {});
  if (alarma.name !== 'cola') return;
  atenderCola().catch(() => {});
  atenderLectura().catch(() => {});
});
