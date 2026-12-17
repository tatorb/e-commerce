import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { parseListing, parseListingQuestions } from '@/channels/mercadolibre/competitors';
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
});

describe.skipIf(!url)('search_channel_competitors', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  let server: http.Server;
  const seen: string[] = [];
  let busy = 0;
  let blockSearch = false;
  let longQuestions = false;
  let userId = '';

  const item = (id: string, seller: number, brand: string | null, part: string | null, extra: Record<string, unknown> = {}) => ({
    id,
    title: `Juego de juntas ${id}`,
    permalink: `https://articulo.mercadolibre.com.ar/${id}`,
    price: 1000,
    original_price: null,
    seller: { id: seller, nickname: `VENDEDOR_${seller}` },
    installments: { quantity: 3, rate: 0 },
    shipping: { free_shipping: false },
    // En la búsqueda viene solo la marca; el resto, en el detalle.
    attributes: brand ? [{ id: 'BRAND', name: 'Marca', value_name: brand }] : [],
    _detail: [
      ...(brand ? [{ id: 'BRAND', name: 'Marca', value_name: brand }] : []),
      ...(part ? [{ id: 'PART_NUMBER', name: 'Número de pieza', value_name: part }] : []),
      { id: 'OEM', name: 'Código OEM', value_name: 'OEM-9' },
      { id: 'ORIGIN', name: 'Origen', value_name: 'Argentina' },
      { id: 'INCLUDES_BOLTS', name: 'Tornillos de tapa incluidos', value_name: 'No' },
    ],
    ...extra,
  });
  const listings = [
    item('MLA10', 7, 'Sabó', '74040', {}),
    item('MLA11', 20, 'Sabo', '74.040', { price: 900, original_price: 1200 }),
    item('MLA12', 21, 'Ciccarelli', 'C-55'),
    item('MLA13', 22, null, null),
    item('MLA14', 23, 'Sabó', '99999'),
  ];

  beforeAll(async () => {
    process.env.CHANNEL_TOKEN_KEY = 'clave-de-prueba-para-cifrar';
    server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      const json = (status: number, body: unknown, headers: Record<string, string> = {}) => res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
      if (req.headers.authorization !== 'Bearer llave') return json(401, {});
      seen.push(`${u.pathname}${u.search}`);
      if (u.pathname === '/sites/MLA/search') {
        if (blockSearch) return json(403, { message: 'forbidden' });
        // Pide esperar una vez: se reintenta.
        if (busy-- > 0) return json(429, {}, { 'retry-after': '0' });
        return json(200, { results: listings.map(({ _detail, ...l }) => l) });
      }
      if (u.pathname === '/items/bulk') {
        const ids = (u.searchParams.get('ids') ?? '').split(',');
        return json(200, listings.filter((l) => ids.includes(l.id)).map((l) => ({ code: 200, body: { id: l.id, sold_quantity: 40, attributes: l._detail } })));
      }
      if (u.pathname === '/questions/search') {
        const text = longQuestions ? 'x'.repeat(2500) : '¿Sirve para el Endura?';
        return json(200, { questions: Array.from({ length: longQuestions ? 10 : 1 }, () => ({ text, date_created: '2026-12-10T12:00:00Z', answer: { text: 'Sí, le sirve.', date_created: '2026-12-10T13:00:00Z' } })) });
      }
      return json(404, {});
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    process.env.MERCADOLIBRE_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.close();
    delete process.env.MERCADOLIBRE_API_URL;
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE competitor_listings, channel_connections, publications, products, stores, channels, accounts, users CASCADE');
    seen.length = 0;
    busy = 0;
    blockSearch = false;
    longQuestions = false;
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    const account = await db.account.create({ data: { slug: 'prueba', name: 'Cuenta de prueba' } });
    const store = await db.store.create({ data: { accountId: account.id, channelId: channel.id, name: 'TIENDA', externalSellerId: '7' } });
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
    competitorPace.sleep = async () => undefined;
    const ctx = { db, userId, access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    const r = (await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_channel_competitors', arguments: args } }, ctx as never)) as { result: { content: { text: string }[]; isError?: boolean } };
    const text = r.result.content[0].text;
    return { text, isError: r.result.isError === true, data: r.result.isError ? null : JSON.parse(text) };
  };

  it('busca con lo de la ficha, saca la tienda propia, marca lo que coincide y sigue aunque una búsqueda falle', async () => {
    busy = 1;
    const r = await call({ busquedas: [{ publicacion: 'MLA1' }, { publicacion: 'MLA2' }, { publicacion: 'MLA404' }], por_busqueda: 3 });
    expect(r.isError).toBe(false);
    const [first, second, third] = r.data.busquedas;
    // Sin texto, se arma con el tipo, la marca y el número de pieza. Mercado Libre pidió esperar y se reintentó.
    expect(first.se_busco).toBe('Juego de juntas Sabó 74040');
    expect(seen.filter((s) => s.startsWith('/sites/MLA/search'))).toHaveLength(2);
    expect(first).toMatchObject({ encontrados_en_el_canal: 5, de_la_tienda_propia_que_se_sacaron: 1 });
    expect(first.resultados.map((x: { link: string }) => x.link.split('/').pop())).toEqual(['MLA11', 'MLA12', 'MLA13']);
    expect(first.resultados[0]).toEqual({
      titulo: 'Juego de juntas MLA11',
      link: 'https://articulo.mercadolibre.com.ar/MLA11',
      vendedor: 'VENDEDOR_20',
      precio: 900,
      precio_antes_del_descuento: 1200,
      cuotas_sin_interes: 3,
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
    // Las que no se pueden buscar traen su motivo, y las demás siguen.
    expect(second.error).toContain('No hay qué buscar');
    expect(third).toMatchObject({ publicacion: 'MLA404' });
    expect(third.error).toBeTruthy();
    // No guarda nada.
    expect(await db.competitorListing.count()).toBe(0);
  });

  it('con marca o número de pieza deja solo los que coinciden, y trae las preguntas si se piden', async () => {
    const r = await call({ busquedas: [{ publicacion: 'MLA1', texto: 'juntas endura', marca: 'sabo', numero_de_pieza: '74040', categoria: 'MLA47093' }], con_preguntas: 'true' });
    const [only] = r.data.busquedas;
    expect(only.se_busco).toBe('juntas endura 74040');
    expect(seen[0]).toContain('category=MLA47093');
    expect(only).toMatchObject({ filtros: { marca: 'sabo', numero_de_pieza: '74040' }, descartados_por_no_coincidir: 3 });
    expect(only.resultados).toHaveLength(1);
    expect(only.resultados[0].preguntas).toEqual([{ fecha: '2026-12-10', pregunta: '¿Sirve para el Endura?', respuesta: 'Sí, le sirve.', respondida: '2026-12-10' }]);
    expect(seen.filter((s) => s.startsWith('/questions/search'))).toHaveLength(1);
  });

  it('si la respuesta se pasa del largo, corta las preguntas y lo avisa; si el canal no deja buscar, lo dice en esa búsqueda', async () => {
    longQuestions = true;
    const long = await call({ busquedas: [{ publicacion: 'MLA1' }], con_preguntas: true });
    expect(long.text.length).toBeLessThan(30_000);
    expect(long.data.preguntas_cortadas).toContain('se sacaron las preguntas de 4 resultados');
    expect(long.data.busquedas[0].resultados).toHaveLength(4);
    expect(long.data.busquedas[0].resultados[0]).not.toHaveProperty('preguntas');

    blockSearch = true;
    const blocked = await call({ busquedas: [{ publicacion: 'MLA1' }] });
    expect(blocked.isError).toBe(false);
    expect(blocked.data.busquedas[0].error).toContain('código 403');
  });
});
