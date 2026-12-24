import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { parseItemPage, parseListing, parseListingQuestions, parseQuestionsPage } from '@/channels/mercadolibre/competitors';
import { encrypt } from '@/lib/crypto';

// Buscar la competencia por la API, con Mercado Libre simulado. Datos inventados.

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://sin-base@localhost/sin-base';
});

const url = process.env.TEST_DATABASE_URL;

describe('lo que se lee de una publicación del canal', () => {
  it('precio, descuento, cuotas sin interés, envío y datos de catálogo', () => {
    const l = parseListing({
      id: 'MLA1',
      title: 'Junta',
      permalink: 'https://articulo/MLA1',
      price: 80,
      original_price: 100,
      seller: { id: 5, nickname: 'OTRO' },
      installments: { quantity: 6, rate: 0 },
      shipping: { free_shipping: true },
      sold_quantity: 25,
      attributes: [{ id: 'BRAND', name: 'Marca', value_name: 'Sabó' }, { id: 'X', name: 'Vacío', value_name: null }],
    })!;
    expect(l).toMatchObject({ code: 'MLA1', sellerId: '5', seller: 'OTRO', price: 80, priceBefore: 100, installments: 6, freeShipping: true, sold: 25 });
    expect(l.attributes).toEqual([{ id: 'BRAND', name: 'Marca', value: 'Sabó' }]);
    // Sin descuento y con cuotas con interés, no hay nada que decir.
    expect(parseListing({ id: 'MLA2', price: 100, original_price: null, installments: { quantity: 12, rate: 80 } })).toMatchObject({ priceBefore: null, installments: null, freeShipping: null });
    expect(parseListing({ title: 'sin código' })).toBeNull();
    expect(parseListingQuestions({ questions: [{ text: '¿Sirve?', date_created: '2026-12-01T10:00:00Z', answer: { text: 'Sí.', date_created: '2026-12-01T11:00:00Z' } }, { text: '¿Stock?', answer: null }] })).toEqual([
      { text: '¿Sirve?', askedAt: '2026-12-01T10:00:00Z', answer: 'Sí.', answeredAt: '2026-12-01T11:00:00Z' },
      { text: '¿Stock?', askedAt: null, answer: null, answeredAt: null },
    ]);
  });

  it('de la página pública de una publicación: los datos estructurados, las características, el vendedor y lo vendido', () => {
    const html = `<html><head><script type="application/ld+json">{"@type":"Product","name":"Junta Sab\u00f3","brand":{"name":"Sab\u00f3"},"mpn":"74040","offers":{"price":900}}</script></head>
      <body><span>Nuevo | +100 vendidos</span><p>6 cuotas de $ 150 sin interés</p><p>Envío gratis</p>
      <table><tr><th>Origen</th><td><span>Argentina</span></td></tr><tr><th>Código OEM</th><td>OEM-9</td></tr><tr><th>Tornillos de tapa incluidos</th><td>No</td></tr></table>
      <script>{"seller_name":"OTRO","seller_id":"20","original_price":1200}</script></body></html>`;
    const { listing, found } = parseItemPage(html, 'MLA10000011');
    expect(found).toEqual(['datos estructurados', 'características', 'vendedor', 'vendidos', 'precio']);
    expect(listing).toMatchObject({ title: 'Junta Sabó', seller: 'OTRO', sellerId: '20', price: 900, priceBefore: 1200, installments: 6, freeShipping: true, sold: 100, link: expect.stringContaining('/MLA-10000011') });
    expect(Object.fromEntries(listing.attributes.map((a) => [a.id, a.value]))).toEqual({ BRAND: 'Sabó', PART_NUMBER: '74040', OEM: 'OEM-9', ORIGIN: 'Argentina', HEAD_BOLTS_INCLUDED: 'No' });
    // Una página sin nada reconocible no inventa datos.
    expect(parseItemPage('<html><body>captcha</body></html>', 'MLA1').found).toEqual([]);
    expect(parseQuestionsPage('{"question":{"id":1,"text":"\u00bfSirve?"},"x":1,"answer":{"text":"S\u00ed."}} {"question":{"text":"\u00bfStock?"},"answer":null}')).toEqual([
      { text: '¿Sirve?', askedAt: null, answer: 'Sí.', answeredAt: null },
      { text: '¿Stock?', askedAt: null, answer: null, answeredAt: null },
    ]);
  });
});

describe.skipIf(!url)('search_channel_competitors', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  let server: http.Server;
  const seen: string[] = [];
  // Qué deja leer la API con la llave: el detalle y las preguntas de publicaciones de otros.
  let apiItems = true;
  let apiQuestions = true;
  let robots = false;
  let longQuestions = false;
  let userId = '';
  const waits: number[] = [];

  type Item = { id: string; seller: number; brand: string | null; part: string | null; price: number; before: number | null; ad?: boolean };
  const listings: Item[] = [
    { id: 'MLA10000090', seller: 30, brand: 'Sabó', part: '74040', price: 500, before: null, ad: true },
    { id: 'MLA10000010', seller: 7, brand: 'Sabó', part: '74040', price: 1000, before: null },
    { id: 'MLA10000011', seller: 20, brand: 'Sabo', part: '74.040', price: 900, before: 1200 },
    { id: 'MLA10000012', seller: 21, brand: 'Ciccarelli', part: 'C-55', price: 1000, before: null },
    { id: 'MLA10000013', seller: 22, brand: null, part: null, price: 1000, before: null },
    { id: 'MLA10000014', seller: 23, brand: 'Sabó', part: '99999', price: 1000, before: null },
  ];
  const attributes = (l: Item) => [
    ...(l.brand ? [{ id: 'BRAND', name: 'Marca', value_name: l.brand }] : []),
    ...(l.part ? [{ id: 'PART_NUMBER', name: 'Número de pieza', value_name: l.part }] : []),
    { id: 'OEM', name: 'Código OEM', value_name: 'OEM-9' },
    { id: 'ORIGIN', name: 'Origen', value_name: 'Argentina' },
    { id: 'HEAD_BOLTS_INCLUDED', name: 'Tornillos de tapa incluidos', value_name: 'No' },
  ];
  const listingPage = () =>
    `<html><script>${listings.map((l) => `{"metadata":{"id":"${l.id}","is_pad":"${l.ad ? 'true' : 'false'}"},"title":{"text":"Juego de juntas ${l.id}"},"price":{"current_price":{"value":${l.price}}}}`).join(',')}</script></html>`;
  const itemPage = (l: Item) =>
    `<html><head><script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: `Juego de juntas ${l.id}`, ...(l.brand ? { brand: { name: l.brand } } : {}), ...(l.part ? { mpn: l.part } : {}), offers: { price: l.price } })}</script></head>
     <body><span>+25 vendidos</span><table><tr><th>Código OEM</th><td>OEM-9</td></tr><tr><th>Origen</th><td>Argentina</td></tr><tr><th>Tornillos de tapa incluidos</th><td>No</td></tr></table>
     <script>{"seller_name":"VENDEDOR_${l.seller}","seller_id":"${l.seller}"${l.before ? `,"original_price":${l.before}` : ''}}</script></body></html>`;

  beforeAll(async () => {
    process.env.CHANNEL_TOKEN_KEY = 'clave-de-prueba-para-cifrar';
    server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      const json = (status: number, body: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      const page = (body: string) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(body);
      seen.push(`${u.pathname}${u.search}`);
      // La búsqueda de la API ya no se puede usar: si alguien la llama, falla la prueba.
      if (u.pathname === '/sites/MLA/search') return json(403, { message: 'forbidden' });
      if (u.pathname === '/items/bulk' || u.pathname === '/items') {
        if (!apiItems) return json(403, { message: 'forbidden' });
        const ids = (u.searchParams.get('ids') ?? '').split(',');
        return json(200, listings.filter((l) => ids.includes(l.id)).map((l) => ({ code: 200, body: { id: l.id, title: `Juego de juntas ${l.id}`, permalink: `https://articulo.mercadolibre.com.ar/${l.id}`, seller_id: l.seller, price: l.price, original_price: l.before, sold_quantity: 40, shipping: { free_shipping: false }, attributes: attributes(l) } })));
      }
      if (u.pathname === '/questions/search') {
        if (!apiQuestions) return json(403, { message: 'forbidden' });
        const text = longQuestions ? 'x'.repeat(2500) : '¿Sirve para el Endura?';
        return json(200, { questions: Array.from({ length: longQuestions ? 10 : 1 }, () => ({ text, date_created: '2026-12-10T12:00:00Z', answer: { text: 'Sí, le sirve.', date_created: '2026-12-10T13:00:00Z' } })) });
      }
      if (robots) return page('<html><body><div class="g-recaptcha"></div>No sos un robot</body></html>');
      if (u.pathname.includes('_NoIndex_True')) return page(listingPage());
      const q = u.pathname.match(/^\/noindex\/questions\/(MLA\d+)$/);
      if (q) return page('{"question":{"text":"¿Viene completo?"},"answer":{"text":"Sí, completo."}}');
      const one = u.pathname.match(/^\/MLA-(\d+)$/);
      const found = one ? listings.find((l) => l.id === `MLA${one[1]}`) : undefined;
      return found ? page(itemPage(found)) : json(404, {});
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.MERCADOLIBRE_API_URL = base;
    process.env.MERCADOLIBRE_LISTING_URL = base;
    process.env.MERCADOLIBRE_ITEM_URL = base;
  });

  afterAll(async () => {
    server.close();
    for (const k of ['MERCADOLIBRE_API_URL', 'MERCADOLIBRE_LISTING_URL', 'MERCADOLIBRE_ITEM_URL']) delete process.env[k];
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE competitor_read_pages, competitor_reads, competitor_listings, channel_connections, publications, products, stores, channels, accounts, users CASCADE');
    seen.length = 0;
    waits.length = 0;
    apiItems = true;
    apiQuestions = true;
    robots = false;
    longQuestions = false;
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    const account = await db.account.create({ data: { slug: 'prueba', name: 'Cuenta de prueba' } });
    const store = await db.store.create({ data: { accountId: account.id, channelId: channel.id, name: 'VENDEDOR_7', externalSellerId: '7' } });
    await db.channelConnection.create({
      data: { storeId: store.id, appId: '1', appSecret: encrypt('secreto'), appSecretHint: 'reto', status: 'ACTIVE', externalUserId: '7', accessToken: encrypt('llave'), refreshToken: encrypt('renovar'), expiresAt: new Date(Date.now() + 6 * 3600_000) },
    });
    const product = await db.product.create({ data: { accountId: account.id, name: 'Juego de juntas 74040', productType: 'Juego de juntas', brand: 'Sabó', partNumber: '74040' } });
    await db.publication.create({ data: { productId: product.id, storeId: store.id, externalId: 'MLA1', title: 'Juego de juntas Endura' } });
    const bare = await db.product.create({ data: { accountId: account.id, name: 'Sin datos' } });
    await db.publication.create({ data: { productId: bare.id, storeId: store.id, externalId: 'MLA2', title: 'Sin datos' } });
    userId = (await db.user.create({ data: { id: 'u1', name: 'Persona', email: 'persona@example.com' } })).id;
  });

  const call = async (args: Record<string, unknown>) => {
    const { handleRpc } = await import('@/lib/mcp/server');
    const { competitorPace } = await import('@/lib/mcp/competitor-search-tools');
    competitorPace.sleep = async (ms) => void waits.push(ms);
    const ctx = { db, userId, access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    const r = (await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_channel_competitors', arguments: args } }, ctx as never)) as { result: { content: { text: string }[]; isError?: boolean } };
    const text = r.result.content[0].text;
    return { text, isError: r.result.isError === true, data: r.result.isError ? null : JSON.parse(text) };
  };
  const codes = (row: { resultados: { link: string }[] }) => row.resultados.map((x) => x.link.split('/').pop()!.replace('-', ''));

  it('busca en la página pública sin las publicidades, lee el detalle por la API y sigue aunque una búsqueda falle', async () => {
    const r = await call({ busquedas: [{ publicacion: 'MLA1' }, { publicacion: 'MLA2' }, { publicacion: 'MLA404' }], por_busqueda: 3 });
    expect(r.isError).toBe(false);
    const [first, second, third] = r.data.busquedas;
    // Sin texto, se arma con el tipo, la marca y el número de pieza. No usa la búsqueda de la API.
    expect(first.se_busco).toBe('Juego de juntas Sabó 74040');
    expect(seen.some((s) => s.startsWith('/sites/MLA/search'))).toBe(false);
    expect(seen[0]).toContain('_NoIndex_True');
    expect(first).toMatchObject({ encontrados_en_la_pagina: 5, publicidades_que_se_saltearon: 1, de_la_tienda_propia_que_se_sacaron: 1 });
    expect(codes(first)).toEqual(['MLA10000011', 'MLA10000012', 'MLA10000013']);
    expect(first.resultados[0]).toEqual({
      titulo: 'Juego de juntas MLA10000011',
      link: 'https://articulo.mercadolibre.com.ar/MLA10000011',
      de_donde: 'api',
      vendedor: '20',
      precio: 900,
      precio_antes_del_descuento: 1200,
      cuotas_sin_interes: null,
      envio_gratis: false,
      vendidos: 40,
      marca: 'Sabo',
      numero_de_pieza: '74.040',
      codigo_oem: 'OEM-9',
      origen: 'Argentina',
      tornillos_de_tapa_incluidos: 'No',
      // Es la misma marca y el mismo número, escritos distinto.
      coincide_marca: true,
      coincide_numero_de_pieza: true,
    });
    expect(first.resultados[1]).toMatchObject({ marca: 'Ciccarelli', coincide_marca: false, coincide_numero_de_pieza: false });
    expect(first.resultados[2]).toMatchObject({ marca: null, coincide_marca: null, coincide_numero_de_pieza: null });
    expect(second.error).toContain('No hay qué buscar');
    expect(third).toMatchObject({ publicacion: 'MLA404' });
    expect(third.error).toBeTruthy();
    expect(await db.competitorListing.count()).toBe(0);
  });

  it('si la API no deja leer el detalle ni las preguntas, los lee de las páginas públicas, con pausas de 2 a 3 segundos', async () => {
    apiItems = false;
    apiQuestions = false;
    const r = await call({ busquedas: [{ publicacion: 'MLA1', texto: 'juntas endura', marca: 'sabo', numero_de_pieza: '74040' }], con_preguntas: 'true' });
    const [only] = r.data.busquedas;
    expect(only.se_busco).toBe('juntas endura 74040');
    expect(only).toMatchObject({ filtros: { marca: 'sabo', numero_de_pieza: '74040' }, descartados_por_no_coincidir: 3, de_la_tienda_propia_que_se_sacaron: 1 });
    expect(codes(only)).toEqual(['MLA10000011']);
    expect(only.resultados[0]).toMatchObject({
      de_donde: 'pagina',
      vendedor: 'VENDEDOR_20',
      precio: 900,
      precio_antes_del_descuento: 1200,
      vendidos: 25,
      marca: 'Sabo',
      numero_de_pieza: '74.040',
      codigo_oem: 'OEM-9',
      origen: 'Argentina',
      tornillos_de_tapa_incluidos: 'No',
      coincide_marca: true,
      preguntas_de_donde: 'pagina',
      preguntas: [{ fecha: null, pregunta: '¿Viene completo?', respuesta: 'Sí, completo.', respondida: null }],
    });
    // A la API le pidió una vez cada cosa, y después fue a las páginas.
    expect(seen.filter((s) => s.startsWith('/items')).length).toBeLessThanOrEqual(2);
    expect(seen.filter((s) => s.startsWith('/questions/search'))).toHaveLength(1);
    expect(seen.filter((s) => /^\/MLA-\d+$/.test(s))).toHaveLength(5);
    const pageWaits = waits.filter((ms) => ms >= 2000);
    expect(pageWaits.length).toBe(6);
    expect(pageWaits.every((ms) => ms >= 2000 && ms <= 3000)).toBe(true);
  });

  it('la página anti robots es el error de esa búsqueda, y las que faltan quedan sin pedirle más', async () => {
    robots = true;
    const r = await call({ busquedas: [{ publicacion: 'MLA1' }, { publicacion: 'MLA1', texto: 'otra' }] });
    expect(r.isError).toBe(false);
    expect(r.data.busquedas).toHaveLength(1);
    expect(r.data.busquedas[0].error).toContain('página anti robots');
    expect(r.data.busquedas[0]).not.toHaveProperty('resultados');
    expect(r.data.quedan).toEqual(['MLA1']);
    expect(r.data.aviso).toContain('probalas más tarde');
    expect(seen.filter((s) => s.includes('_NoIndex_True'))).toHaveLength(1);
  });

  it('con publicaciones del canal ya conocidas no lee la página de resultados: trae su detalle y sus preguntas', async () => {
    robots = true;
    const r = await call({ busquedas: [{ publicacion: 'MLA1', publicaciones_del_canal: ['https://articulo.mercadolibre.com.ar/MLA-10000011-junta', 'MLA10000012'] }], con_preguntas: true });
    const [only] = r.data.busquedas;
    expect(only.publicaciones_pedidas).toBe(2);
    expect(only).not.toHaveProperty('error');
    expect(seen.some((s) => s.includes('_NoIndex_True'))).toBe(false);
    expect(only.resultados.map((x: { marca: string; de_donde: string }) => [x.marca, x.de_donde])).toEqual([['Sabo', 'api'], ['Ciccarelli', 'api']]);
    expect(only.resultados[0].preguntas_de_donde).toBe('api');
    expect((await call({ busquedas: [{ publicacion: 'MLA1', publicaciones_del_canal: ['nada'] }] })).data.busquedas[0].error).toContain('ningún código');
  });

  it('por el navegador: queda pedida, la extensión abre cada página que le dice la app y el resultado sale con el mismo formato', async () => {
    const { claimCompetitorRead, receiveCompetitorPage } = await import('@/lib/competitor-read');
    const accountIds = [(await db.account.findFirstOrThrow()).id];
    // El servidor de la app recibe la página anti robots: la respuesta dice cómo seguir.
    robots = true;
    const blockedRun = await call({ busquedas: [{ publicacion: 'MLA1' }] });
    expect(blockedRun.data.por_el_navegador).toContain('por_el_navegador: true');
    // Pedida por el navegador: no lee nada desde el servidor.
    seen.length = 0;
    const asked = await call({ busquedas: [{ publicacion: 'MLA1', marca: 'Sabó', numero_de_pieza: '74040' }, { publicacion: 'MLA404' }], por_busqueda: 3, con_preguntas: true, por_el_navegador: true });
    expect(asked.data).toMatchObject({ estado: 'pedida', busquedas_pedidas: 1, no_se_pidieron: [expect.objectContaining({ publicacion: 'MLA404' })] });
    expect(seen).toEqual([]);
    const id = asked.data.lectura as string;
    expect((await call({ lectura: id })).data).toMatchObject({ estado: 'pedida, todavía no la tomó la extensión', paginas_leidas: 0 });

    // Lo que hace la extensión: toma la lectura, abre la página que le dicen (en el navegador no hay página anti robots) y manda el HTML.
    robots = false;
    const opened: string[] = [];
    const job = await claimCompetitorRead(db, { accountIds });
    expect(job).toMatchObject({ id, step: { kind: 'search' } });
    let step = job!.step as { key: string; kind: string; url: string } | null;
    let last = { done: false, stopped: null as string | null };
    while (step) {
      opened.push(`${step.kind} ${new URL(step.url).pathname}`);
      const html = await (await fetch(step.url)).text();
      const r = await receiveCompetitorPage(db, { accountIds, readId: id, key: step.key, html });
      step = r.step;
      last = r;
    }
    expect(last).toEqual({ step: null, done: true, stopped: null });
    // Una página de resultados, el detalle de las que hizo falta mirar y las preguntas de las que quedaron.
    expect(opened[0]).toMatch(/^search /);
    expect(opened.filter((o) => o.startsWith('item ')).map((o) => o.split('/MLA-')[1])).toEqual(['10000010', '10000011', '10000012', '10000013', '10000014']);
    expect(opened.filter((o) => o.startsWith('questions '))).toEqual(['questions /noindex/questions/MLA10000011']);

    const done = await call({ lectura: id });
    expect(done.data).toMatchObject({ estado: 'terminada', paginas_leidas: 7, leido_por: expect.stringContaining('extensión de Chrome') });
    const row = done.data.busquedas[0];
    // La publicidad y la de la tienda propia no están; las que no coinciden con los filtros, tampoco.
    expect(row).toMatchObject({ publicacion: 'MLA1', encontrados_en_la_pagina: 5, publicidades_que_se_saltearon: 1, de_la_tienda_propia_que_se_sacaron: 1, descartados_por_no_coincidir: 3 });
    expect(codes(row)).toEqual(['MLA10000011']);
    // El mismo formato que la lectura del servidor.
    expect(row.resultados[0]).toEqual({
      titulo: 'Juego de juntas MLA10000011',
      link: expect.stringContaining('/MLA-10000011'),
      de_donde: 'navegador',
      vendedor: 'VENDEDOR_20',
      precio: 900,
      precio_antes_del_descuento: 1200,
      cuotas_sin_interes: null,
      envio_gratis: null,
      vendidos: 25,
      marca: 'Sabo',
      numero_de_pieza: '74.040',
      codigo_oem: 'OEM-9',
      origen: 'Argentina',
      tornillos_de_tapa_incluidos: 'No',
      coincide_marca: true,
      coincide_numero_de_pieza: true,
      preguntas_de_donde: 'navegador',
      preguntas: [{ fecha: null, pregunta: '¿Viene completo?', respuesta: 'Sí, completo.', respondida: null }],
    });
    // Ya no hay nada para la extensión.
    expect(await claimCompetitorRead(db, { accountIds })).toBeNull();
    // Una lectura de otra cuenta no se puede tocar.
    await expect(receiveCompetitorPage(db, { accountIds: ['otra'], readId: id, key: 'x', html: 'x' })).rejects.toThrow('no es de una cuenta que veas');
  });

  it('por el navegador: con un captcha queda en pausa con lo leído y, cuando se resuelve, sigue sola desde donde quedó; una página que no abre no corta el resto', async () => {
    const { claimCompetitorRead, receiveCompetitorPage } = await import('@/lib/competitor-read');
    const accountIds = [(await db.account.findFirstOrThrow()).id];
    const id = (await call({ busquedas: [{ publicacion: 'MLA1' }], por_busqueda: 2, por_el_navegador: true })).data.lectura as string;
    const job = await claimCompetitorRead(db, { accountIds });
    const first = await receiveCompetitorPage(db, { accountIds, readId: id, key: job!.step.key, html: await (await fetch(job!.step.url)).text() });
    expect(first.step).toMatchObject({ kind: 'item' });
    // Un paso repetido: se le vuelve a decir cuál toca, sin perder nada.
    expect((await receiveCompetitorPage(db, { accountIds, readId: id, key: job!.step.key, html: 'viejo' })).step).toEqual(first.step);
    // Esa publicación no abrió: sigue con la próxima.
    const second = await receiveCompetitorPage(db, { accountIds, readId: id, key: first.step!.key, error: 'La página tardó más de un minuto.' });
    expect(second.step).toMatchObject({ kind: 'item' });
    expect(second.step!.key).not.toBe(first.step!.key);
    // Captcha: queda en pausa, no se pierde.
    const paused = await receiveCompetitorPage(db, { accountIds, readId: id, key: second.step!.key, captcha: true });
    expect(paused).toMatchObject({ step: null, done: false, paused: true });
    expect(paused.stopped).toContain('captcha');
    const seenAfter = await call({ lectura: id });
    expect(seenAfter.data).toMatchObject({ estado: 'en pausa por un captcha', en_pausa_por: expect.stringContaining('captcha'), avance: { busquedas_pedidas: 1, terminadas: 0, faltan: 1 }, tiempo_estimado: expect.stringContaining('minuto') });
    expect(seenAfter.data.como_sigue).toContain('sigue sola desde donde quedó');
    expect(seenAfter.data.busquedas[0]).toMatchObject({ encontrados_en_la_pagina: 5, incompleta: expect.stringContaining('captcha') });
    // Mientras la persona lo resuelve, no se abre otra ventana; si no lo resolvió, se vuelve a dar pasados diez minutos.
    expect(await claimCompetitorRead(db, { accountIds })).toBeNull();
    // La persona lo resuelve: la extensión manda esa misma página y la lectura sigue, sin pedirla de nuevo.
    const resumed = await receiveCompetitorPage(db, { accountIds, readId: id, key: second.step!.key, html: await (await fetch(second.step!.url)).text() });
    expect(resumed.paused).toBeUndefined();
    let step = resumed.step;
    while (step) step = (await receiveCompetitorPage(db, { accountIds, readId: id, key: step.key, html: await (await fetch(step.url)).text() })).step;
    const done = await call({ lectura: id });
    expect(done.data).toMatchObject({ estado: 'terminada', avance: { faltan: 0 } });
    expect(done.data).not.toHaveProperty('se_corto');
    // La que no abrió no ocupa un lugar: los dos resultados son publicaciones leídas.
    expect(done.data.busquedas[0]).toMatchObject({ salteados_por_no_ser_publicaciones: 1 });
    expect(done.data.busquedas[0].resultados).toHaveLength(2);
    expect(done.data.busquedas[0].resultados.every((x: { detalle_no_leido?: boolean }) => x.detalle_no_leido !== true)).toBe(true);
    // Si la persona cerró la ventana sin resolverlo, la extensión la retoma a los diez minutos.
    const again = (await call({ busquedas: [{ publicacion: 'MLA1' }], por_busqueda: 2, por_el_navegador: true })).data.lectura as string;
    const j2 = await claimCompetitorRead(db, { accountIds });
    await receiveCompetitorPage(db, { accountIds, readId: again, key: j2!.step.key, captcha: true });
    expect(await claimCompetitorRead(db, { accountIds })).toBeNull();
    expect(await claimCompetitorRead(db, { accountIds, now: new Date(Date.now() + 11 * 60_000) })).toMatchObject({ id: again, step: { kind: 'search' } });
    await db.competitorRead.update({ where: { id: again }, data: { status: 'DONE' } });
    // La página anti robots en vez de la publicación también la deja en pausa.
    const other = (await call({ busquedas: [{ publicacion: 'MLA1', publicaciones_del_canal: ['MLA10000011'] }], por_el_navegador: true })).data.lectura as string;
    const j = await claimCompetitorRead(db, { accountIds });
    expect(j).toMatchObject({ id: other, step: { kind: 'item' } });
    const robot = await receiveCompetitorPage(db, { accountIds, readId: other, key: j!.step.key, html: '<html><body><div class="g-recaptcha"></div>No sos un robot</body></html>' });
    expect(robot.stopped).toContain('página anti robots');
    expect(robot.paused).toBe(true);
  });

  it('las preguntas mal leídas no se devuelven, y lo dice: nunca el texto de un link', async () => {
    const { cleanQuestions, applyPage, readResult } = await import('@/lib/competitor-read');
    const q = (text: string, answer: string | null) => ({ text, askedAt: null, answer, answeredAt: null });
    expect(cleanQuestions([q('Denunciar', 'Denunciar'), q('¿Sirve para el Gol?', 'Denunciar'), q(' ¿Tenés stock? ', ' Sí. '), q('denunciar', null)])).toEqual({
      list: [q('¿Sirve para el Gol?', null), q('¿Tenés stock?', 'Sí.')],
      bad: 2,
    });
    // En una lectura: si la página traía preguntas y ninguna se pudo leer, se dice, y no es lo mismo que no tener.
    const search = { ref: 'MLA1', base: { publicacion: 'MLA1', ficha: { tipo: null, marca: null, numero_de_pieza: null } }, text: 'juntas', brand: null, part: null, given: ['MLA10000011'], own: [], listed: [{ code: 'MLA10000011', title: 'Junta', link: 'x', price: 10, sponsored: false }], ads: 0, error: null, pages: { MLA10000011: { listing: { code: 'MLA10000011', title: 'Junta', link: 'x', sellerId: '20', seller: 'OTRO', price: 10, priceBefore: null, installments: null, freeShipping: null, sold: null, attributes: [] }, found: ['precio'] } }, unread: [], questions: {} };
    const state = { perSearch: 3, withQuestions: true, searches: [search] };
    const html = '{"question":{"text":"Denunciar"},"answer":{"text":"Denunciar"}} {"question":{"text":"Denunciar"},"answer":null}';
    const applied = applyPage(state, { key: '0:questions:MLA10000011', kind: 'questions', url: 'x' }, { html });
    expect(applied).toEqual({ blocked: null, note: '2 preguntas no se pudieron leer.' });
    const row = readResult(state, 'prueba').busquedas[0] as { preguntas_que_no_se_pudieron_leer: number; resultados: { preguntas?: unknown; preguntas_sin_leer?: string }[] };
    expect(row.preguntas_que_no_se_pudieron_leer).toBe(2);
    expect(JSON.stringify(row)).not.toContain('Denunciar');
    expect(JSON.stringify(row.resultados[0])).toContain('no las pudo leer');
  });

  it('guarda el HTML de las primeras páginas de cada tipo y de las que algo no se pudo leer, y se puede mirar por pedazos', async () => {
    const { claimCompetitorRead, receiveCompetitorPage, dropOldReadPages } = await import('@/lib/competitor-read');
    const accountIds = [(await db.account.findFirstOrThrow()).id];
    const id = (await call({ busquedas: [{ publicacion: 'MLA1' }], por_busqueda: 4, con_preguntas: true, por_el_navegador: true })).data.lectura as string;
    let step = (await claimCompetitorRead(db, { accountIds }))!.step as { key: string; kind: string; url: string } | null;
    while (step) step = (await receiveCompetitorPage(db, { accountIds, readId: id, key: step.key, html: await (await fetch(step.url)).text() })).step;
    const list = (await call({ lectura: id, pagina_guardada: 'lista' })).data.paginas_guardadas as { clave: string; tipo: string; caracteres: number; por_que?: string }[];
    expect(list[0]).toMatchObject({ clave: '0:search', tipo: 'search' });
    // Las publicaciones de prueba no muestran cuotas ni envío: se guardan todas, con el motivo.
    expect(list.filter((p) => p.tipo === 'item').length).toBeGreaterThanOrEqual(2);
    expect(list.find((p) => p.tipo === 'item')!.por_que).toContain('cuotas');
    expect(list.filter((p) => p.tipo === 'questions').length).toBe(2);
    // Un pedazo desde un lugar, y alrededor de un texto.
    const head = (await call({ lectura: id, pagina_guardada: '0:search', desde: 0, largo: 200 })).data;
    expect(head).toMatchObject({ desde: 0, pagina: { clave: '0:search' } });
    expect(head.html).toHaveLength(200);
    const around = (await call({ lectura: id, pagina_guardada: list.find((p) => p.tipo === 'item')!.clave, buscar: 'vendidos', largo: 100 })).data;
    expect(around.apariciones).toBe(1);
    expect(around.se_muestran[0].html).toContain('+25 vendidos');
    expect((await call({ lectura: id, pagina_guardada: 'no-existe' })).isError).toBe(true);
    // A las dos semanas se borran solas.
    expect(await dropOldReadPages(db)).toBe(0);
    expect(await dropOldReadPages(db, new Date(Date.now() + 15 * 86_400_000))).toBe(list.length);
  });

  it('si Mercado Libre frena al servidor, lo que falta queda en una cola que la app reintenta sola, de a una búsqueda, y avisa al terminar', async () => {
    const { serverReadPass, claimCompetitorRead } = await import('@/lib/competitor-read');
    const accountIds = [(await db.account.findFirstOrThrow()).id];
    await db.publication.create({ data: { productId: (await db.product.findFirstOrThrow({ where: { partNumber: '74040' } })).id, storeId: (await db.store.findFirstOrThrow()).id, externalId: 'MLA3', title: 'Otra' } });
    robots = true;
    const cut = await call({ busquedas: [{ publicacion: 'MLA1' }, { publicacion: 'MLA3' }], por_busqueda: 2 });
    expect(cut.data.en_cola).toMatchObject({ busquedas: 2, lectura: expect.any(String) });
    expect(cut.data.en_cola.como_sigue).toContain('No hace falta esperar');
    const id = cut.data.en_cola.lectura as string;
    expect((await call({ lectura: id })).data).toMatchObject({ estado: 'en la cola: la app la lee sola, de a una búsqueda', avance: { busquedas_pedidas: 2, faltan: 2 } });
    // No es para la extensión.
    expect(await claimCompetitorRead(db, { accountIds })).toBeNull();
    const told: { title: string; body: string }[] = [];
    const deps = {
      sleep: async () => undefined,
      notify: async (a: { title: string; body: string }) => void told.push({ title: a.title, body: a.body }),
      fetchPage: async (u: string) => (await fetch(u)).text(),
    };
    const t0 = new Date('2026-12-24T10:00:00Z');
    // Sigue frenado: queda para más tarde, y no insiste enseguida.
    expect(await serverReadPass(db, deps, { budgetMs: 30_000, now: t0 })).toMatchObject({ id, outcome: 'blocked', pages: 0 });
    expect(await serverReadPass(db, deps, { budgetMs: 30_000, now: new Date(t0.getTime() + 10 * 60_000) })).toBeNull();
    expect((await call({ lectura: id })).data).toMatchObject({ intentos_frenados: '1 de 12', ultimo_freno: expect.stringContaining('anti robots') });
    // Pasados 50 minutos Mercado Libre ya deja: lee una búsqueda entera y descansa antes de la otra.
    robots = false;
    const t1 = new Date(t0.getTime() + 51 * 60_000);
    expect(await serverReadPass(db, deps, { budgetMs: 30_000, now: t1 })).toMatchObject({ id, outcome: 'more' });
    expect((await call({ lectura: id })).data.avance).toMatchObject({ terminadas: 1, faltan: 1 });
    expect(await serverReadPass(db, deps, { budgetMs: 30_000, now: new Date(t1.getTime() + 5 * 60_000) })).toBeNull();
    expect(told).toEqual([]);
    expect(await serverReadPass(db, deps, { budgetMs: 30_000, now: new Date(t1.getTime() + 11 * 60_000) })).toMatchObject({ id, outcome: 'done' });
    expect(told).toEqual([{ title: 'Terminó la lectura de competencia que estaba en cola', body: expect.stringContaining(id) }]);
    const done = (await call({ lectura: id })).data;
    expect(done).toMatchObject({ estado: 'terminada', leido_por: expect.stringContaining('cola') });
    expect(done.busquedas.map((b: { resultados: unknown[] }) => b.resultados.length)).toEqual([2, 2]);
    expect(await serverReadPass(db, deps, { budgetMs: 30_000, now: new Date(t1.getTime() + 60 * 60_000) })).toBeNull();
  });

  it('si la respuesta se pasa del largo, corta las preguntas y lo avisa', async () => {
    longQuestions = true;
    const long = await call({ busquedas: [{ publicacion: 'MLA1' }], con_preguntas: true });
    expect(long.text.length).toBeLessThan(30_000);
    expect(long.data.preguntas_cortadas).toContain('se sacaron las preguntas de 4 resultados');
    expect(long.data.busquedas[0].resultados).toHaveLength(4);
    expect(long.data.busquedas[0].resultados[0]).not.toHaveProperty('preguntas');
  });
});
