// En la ventana que abrió la extensión para leer la competencia: toma el HTML de
// la página, tal como lo entrega Mercado Libre a este navegador, y se lo pasa al
// fondo, que lo manda a la app. No interpreta nada ni toca nada de la página. Si
// Mercado Libre pide un captcha o verificar la identidad, lo avisa y no sigue.
(async () => {
  const pedir = (mensaje) => chrome.runtime.sendMessage(mensaje);
  const trabajo = await pedir({ tipo: 'trabajo' }).catch(() => null);
  // En cualquier otra pestaña de Mercado Libre, la extensión no hace nada.
  if (!trabajo || trabajo.tipo !== 'lectura') return;

  const cartel = document.createElement('div');
  cartel.id = 'mrb-clips-cartel';
  cartel.style.cssText =
    'position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:360px;padding:12px 14px;border-radius:10px;background:#1f2937;color:#fff;font:14px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35)';
  cartel.textContent = 'Studio MRB · Leyendo la competencia…';
  document.documentElement.appendChild(cartel);

  // Un momento, como quien mira la página.
  await MRB.pausa(1200);
  const persona = MRB.pidePersona();
  if (persona) {
    cartel.style.background = '#991b1b';
    cartel.textContent = 'Studio MRB · Mercado Libre pide verificar que hay una persona. La lectura quedó en pausa: resolvelo acá y sigue sola desde donde quedó.';
    return pedir({ tipo: 'pagina', captcha: true, url: location.href });
  }
  // El HTML como llega del servidor, que es el que la app sabe leer. Si no se puede pedir de nuevo, el de la pantalla.
  let html = '';
  try {
    const res = await fetch(location.href, { credentials: 'include', cache: 'no-store' });
    if (res.ok) html = await res.text();
  } catch {
    // Se usa el de la pantalla.
  }
  if (html.length < 2000) html = document.documentElement.outerHTML;
  await pedir({ tipo: 'pagina', html: html.slice(0, 3_800_000), url: location.href });
})();
