import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= process.env.TEST_DATABASE_URL ?? 'postgresql://localhost/sin-base';
});
import { PrismaClient } from '@/generated/prisma/client';
import { descriptionRejected, rejectionMessage } from '@/channels/mercadolibre/publish';
import { MercadoLibreRequestError } from '@/channels/mercadolibre/http';
import { faceSummary, faceValues, fingerprint, fingerprintsOf } from '@/domain/channel-sync';
import { DraftError, pushDrafts, PushError, renewDiscounts, saveDraft } from '@/lib/channel-push';
import { discardDrafts, readOne, runSyncStep, startSync } from '@/lib/channel-sync';
import { listToPush } from '@/lib/queries/sync';
import { saveCatalogData } from '@/lib/catalog-data';
import { encrypt } from '@/lib/crypto';
import { savePriceDecision } from '@/lib/pricing';
import { readPromotions } from '@/lib/channel-promotions';
import { cancelCampaign, familyCampaignAction, queueCampaign, sendCampaignNow } from '@/lib/channel-campaigns';
import { familyCampaigns, splitText } from '@/domain/family-campaigns';
import { variantKey } from '@/domain/media';
import { formatPrice } from '@/domain/money';
import { saveQuantities } from '@/lib/quantities';
import { advanceStep } from '@/domain/pipeline';
import { resetVisitsTogether } from '@/channels/mercadolibre/listings';
import type { McpContext } from '@/lib/mcp/tool';

// Subir al canal el borrador de una publicación, contra un Mercado Libre
// simulado. Los datos son de prueba.

describe('por qué Mercado Libre no aceptó un cambio', () => {
  it('en la descripción, siempre el pedido, el código HTTP y la respuesta completa', () => {
    const body = { message: 'Validation error', error: 'validation_error', status: 400, cause: [{ code: 'item.description.invalid', message: 'Invented reason' }] };
    const e = descriptionRejected('PUT', '/items/MLA1/description?api_version=2', new MercadoLibreRequestError('x', 400, body)) as Error;
    expect(e.message).toBe(
      `Mercado Libre no aceptó la descripción: Invented reason. Pedido: PUT /items/MLA1/description?api_version=2. Código HTTP 400. Respuesta: ${JSON.stringify(body)}`,
    );
    const post = descriptionRejected('POST', '/items/MLA1/description', new MercadoLibreRequestError('x', 403, null), 'Antes, PUT respondió 404.') as Error;
    expect(post.message).toBe('Mercado Libre no dejó cambiar la descripción. Pedido: POST /items/MLA1/description. Código HTTP 403. Respuesta: sin cuerpo Antes, PUT respondió 404.');
  });

  it('explica los motivos conocidos en castellano', () => {
    expect(rejectionMessage(400, { cause: [{ code: 'item.title.not_modifiable', message: 'Title is not modifiable' }] })).toBe(
      'Mercado Libre no deja cambiar el título: Title is not modifiable Respuesta completa: {"cause":[{"code":"item.title.not_modifiable","message":"Title is not modifiable"}]}',
    );
    // El título rechazado lleva el motivo exacto y la respuesta completa.
    expect(rejectionMessage(400, { message: 'Validation error', error: 'validation_error', cause: [{ code: 'item.title.invalid', message: 'Title is generated from family_name' }] })).toBe(
      'Mercado Libre no aceptó el título: Title is generated from family_name Respuesta completa: {"message":"Validation error","error":"validation_error","cause":[{"code":"item.title.invalid","message":"Title is generated from family_name"}]}',
    );
    expect(rejectionMessage(400, { cause: [{ code: 'item.title.length.invalid' }] })).toContain('más largo');
    expect(rejectionMessage(403, {})).toContain('permiso para modificar');
    expect(rejectionMessage(404, {})).toContain('no encontró');
    expect(rejectionMessage(400, { cause: [{ code: 'item.variations.attribute_combinations.invalid', message: 'Medida no válida' }] })).toBe(
      'Mercado Libre no aceptó las medidas: Medida no válida',
    );
    expect(
      rejectionMessage(400, {
        cause: [
          {
            code: 'item.attributes.missing_required',
            message: "The attributes [VALUE_ADDED_TAX,IMPORT_DUTY] are required for category [MLA373289]. Check the attribute is present in the attributes list or in all variation's attributes_combination or attributes",
          },
        ],
      }),
    ).toMatch(/^Mercado Libre pide datos de catálogo que faltan: The attributes \[VALUE_ADDED_TAX,IMPORT_DUTY\]/);
    expect(
      rejectionMessage(400, {
        cause: [{ code: 'item.attributes.invalid', message: 'The attributes [seller_package_height, seller_package_weight] are all required' }],
      }),
    ).toBe('Mercado Libre pide datos de catálogo que faltan: The attributes [seller_package_height, seller_package_weight] are all required');
    expect(rejectionMessage(400, { message: 'Algo raro' })).toBe('Mercado Libre no lo aceptó: Algo raro Respuesta completa: {"message":"Algo raro"}');
    expect(rejectionMessage(500, null)).toBe('Mercado Libre no lo aceptó (código 500).');
  });
});

const url = process.env.TEST_DATABASE_URL;

type Attribute = { id: string; name: string; value_name: string | null; values?: { name: string }[] };
type Item = {
  title: string;
  description: string | null;
  sold: number;
  last_updated: string;
  attributes?: Attribute[];
  category_id?: string;
  price?: number;
  variations?: { id: number; price: number; quantity?: number; measure?: string }[];
  // La cantidad disponible; sin cargar, 5.
  quantity?: number;
  // En Full: el stock lo maneja Mercado Libre.
  full?: boolean;
  // De una familia: Mercado Libre muestra el título con la medida al final, y el título se cambia con el nombre de la familia.
  familyName?: string;
  familyMeasure?: string;
  listing_type_id?: string;
  tags?: string[];
  // El descuento puesto: el precio con descuento.
  deal?: { price: number; finish: string } | null;
  // El canal acepta el descuento pero todavía no lo muestra.
  dealLater?: boolean;
  // El canal no acepta descuentos: el motivo.
  dealRejected?: string;
  // El canal dice que tiene un descuento que ya no está: al sacarlo, no lo encuentra.
  dealStale?: boolean;
  // El precio con descuento más alto que acepta; si no, el 95 % del precio.
  dealMaxPrice?: number;
  // Las campañas que informa, tal cual las manda.
  campaigns?: Record<string, unknown>[];
  // Lo que dice cada campaña de esta publicación: el rango de precio o el código de la oferta.
  campaignDetails?: Record<string, Record<string, unknown>>;
  // El canal no acepta sumarla a una campaña: el motivo.
  campaignRejected?: string;
  // El canal acepta sumarla pero todavía no lo muestra.
  campaignLater?: boolean;
  // El canal no acepta la descripción: el motivo.
  descriptionRejected?: string;
  // El estado en el canal, cuando no deja cambiar la descripción por el estado.
  statusNow?: { status: string; sub_status: string[] };
  // Los términos de venta, como la garantía, tal cual los manda.
  saleTerms?: Record<string, unknown>[];
};

const variationBody = (v: NonNullable<Item['variations']>[number]) => ({
  id: v.id,
  price: v.price,
  available_quantity: v.quantity,
  attribute_combinations: v.measure ? [{ id: 'SIZE', value_name: v.measure }] : [],
});

describe.skipIf(!url)('subir al canal en la base', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  let server: http.Server;
  const writes: { method: string; path: string; body: unknown }[] = [];
  // Los cambios con su dirección completa, para ver lo que va en la consulta.
  const urls: string[] = [];
  let items: Record<string, Item> = {};
  let accountId = '';
  let storeId = '';
  let productId = '';

  beforeAll(async () => {
    process.env.CHANNEL_TOKEN_KEY = 'clave-de-prueba-para-cifrar';
    server = http.createServer(async (req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      const json = (status: number, body: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      if (req.headers.authorization !== 'Bearer llave') return json(401, {});
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : null;
      if (req.method === 'PUT' || req.method === 'POST' || req.method === 'DELETE') {
        writes.push({ method: req.method, path: u.pathname, body });
        urls.push(`${req.method} ${u.pathname}${u.search}`);
      }

      // Lo que dice una campaña de una publicación.
      const campaignItems = u.pathname.match(/^\/seller-promotions\/promotions\/([\w-]+)\/items$/);
      if (campaignItems) {
        const it = items[u.searchParams.get('item_id') ?? ''];
        const detail = it?.campaignDetails?.[campaignItems[1]];
        return json(200, { results: detail ? [detail] : [], paging: {} });
      }

      const item = u.pathname.match(/^\/items\/(\w+)$/);
      if (item && req.method === 'GET' && items[item[1]]) {
        const it = items[item[1]];
        return json(200, {
          id: item[1],
          variations: (it.variations ?? []).map(variationBody),
          listing_type_id: it.listing_type_id ?? 'gold_special',
          tags: it.tags ?? [],
          shipping: { logistic_type: it.full ? 'fulfillment' : 'cross_docking' },
          sale_terms: it.saleTerms ?? [],
          ...(it.statusNow ?? {}),
        });
      }
      if (item && req.method === 'PUT') {
        const it = items[item[1]];
        if (!it) return json(404, {});
        // La cantidad: sin medidas, la de la publicación; con medidas, la de cada una.
        if (body.available_quantity !== undefined || (body.variations && !body.variations.some((v: { price?: number }) => v.price !== undefined))) {
          if (body.available_quantity !== undefined) it.quantity = body.available_quantity;
          for (const v of body.variations ?? []) {
            const mine = it.variations?.find((x) => x.id === v.id);
            if (mine && v.available_quantity !== undefined) mine.quantity = v.available_quantity;
          }
          it.last_updated = new Date().toISOString();
          return json(200, { id: item[1] });
        }
        if (body.price !== undefined || body.variations) {
          if (body.price !== undefined && it.variations?.length) return json(400, { message: 'Validation error', cause: [{ code: 'item.price.invalid', message: 'Use variations price' }] });
          if (body.price !== undefined) it.price = body.price;
          for (const v of body.variations ?? []) {
            const mine = it.variations?.find((x) => x.id === v.id);
            if (mine) mine.price = v.price;
          }
          it.price = it.variations?.[0]?.price ?? it.price;
          // Al cambiar el precio, Mercado Libre saca el descuento.
          it.deal = null;
          it.last_updated = new Date().toISOString();
          return json(200, { id: item[1] });
        }
        if (body.tags) {
          it.tags = body.tags;
          return json(200, { id: item[1] });
        }
        // Como Mercado Libre: los términos de venta se reemplazan por los que llegan.
        if (body.sale_terms) {
          it.saleTerms = body.sale_terms;
          it.last_updated = new Date().toISOString();
          return json(200, { id: item[1] });
        }
        if (body.attributes) {
          const bad = body.attributes.find((a: Attribute) => a.value_name === 'Usado');
          if (bad) return json(400, { message: 'Validation error', cause: [{ code: 'item.attributes.invalid', message: 'Condición del ítem: el valor Usado no es válido' }] });
          for (const a of body.attributes as Attribute[]) {
            // Inventado: un origen que el canal acepta y deja como estaba.
            if (a.id === 'ORIGIN' && a.value_name === 'Corea') continue;
            // Inventado: un origen que el canal no deja borrar; acepta el pedido y lo deja.
            if (a.id === 'ORIGIN' && a.value_name === null && (it.attributes ?? []).some((x) => x.id === 'ORIGIN' && x.value_name === 'Fijo')) continue;
            // Inventado: un dato que la categoría no deja vaciar; el canal acepta el pedido y lo deja.
            if (a.id === 'CLUTCH_TYPE' && a.value_name === null) continue;
            const list = (it.attributes ??= []);
            const at = list.findIndex((x) => x.id === a.id);
            const next = { id: a.id, name: at >= 0 ? list[at].name : a.id, value_name: a.value_name ?? null, ...(a.values ? { values: a.values } : {}) };
            if (at >= 0) list[at] = next;
            else list.push(next);
          }
          it.last_updated = new Date().toISOString();
          return json(200, { id: item[1] });
        }
        // Como Mercado Libre: el nombre de la familia no va con los datos de la publicación.
        if (body.family_name !== undefined) return json(400, { cause: 374, message: 'BODY_INVALID_FIELDS', error: 'The field family name is invalid', status: 400 });
        // Inventado, con la forma de los rechazos de Mercado Libre.
        if (it.familyName) return json(400, { message: 'Validation error', error: 'validation_error', cause: [{ code: 'item.title.invalid', message: 'Title is generated from family_name' }] });
        if (it.sold > 0) return json(400, { message: 'Validation error', cause: [{ code: 'item.title.not_modifiable', message: 'Not modifiable' }] });
        // A veces el canal guarda el título con algún cambio.
        it.title = String(body.title).replace('Sachs', 'SACHS');
        it.last_updated = new Date().toISOString();
        return json(200, { id: item[1] });
      }
      // El nombre de la familia, en su propia dirección.
      const familyName = u.pathname.match(/^\/items\/(\w+)\/family_name$/);
      if (familyName && req.method === 'PUT') {
        const it = items[familyName[1]];
        if (!it) return json(404, {});
        it.familyName = body.family_name;
        it.title = `${body.family_name} ${it.familyMeasure ?? ''}`.trim();
        it.last_updated = new Date().toISOString();
        return json(200, { id: familyName[1] });
      }
      const type = u.pathname.match(/^\/items\/(\w+)\/listing_type$/);
      if (type && req.method === 'POST') {
        items[type[1]].listing_type_id = body.id;
        return json(200, {});
      }
      const promo = u.pathname.match(/^\/seller-promotions\/items\/(\w+)$/);
      if (promo) {
        const it = items[promo[1]];
        if (!it) return json(404, {});
        if (req.method === 'GET') {
          // Como en Mercado Libre: a la que se le puede poner un descuento, figura como candidata.
          const price = it.price ?? 100;
          const candidate = {
            type: 'PRICE_DISCOUNT',
            status: 'candidate',
            price: 0,
            original_price: price,
            min_discounted_price: Math.round(price * 0.2),
            max_discounted_price: it.dealMaxPrice ?? Math.round(price * 0.95),
            suggested_discounted_price: Math.round(price * 0.88),
          };
          const own = it.deal || it.dealStale ? [{ id: 'P1', type: 'PRICE_DISCOUNT', status: 'started', price: it.deal?.price ?? 0, original_price: price }] : [];
          return json(200, [candidate, ...own, ...(it.campaigns ?? [])]);
        }
        // Una campaña: sumarse o salir.
        const campaignId = req.method === 'DELETE' ? u.searchParams.get('promotion_id') : body?.promotion_id;
        if (campaignId) {
          const entry = (it.campaigns ?? []).find((c) => c.id === campaignId);
          if (req.method === 'DELETE') {
            if (!entry || entry.status === 'candidate') return json(400, { message: 'No offers found for item', cause: [] });
            it.campaigns = it.campaigns!.filter((c) => c !== entry);
            return json(200, {});
          }
          if (!entry || entry.status !== 'candidate') return json(400, { message: 'Item is not a candidate', cause: [] });
          if (it.campaignRejected) return json(400, { message: it.campaignRejected, cause: [] });
          if (it.campaignLater) return json(201, { price: body.deal_price });
          entry.status = 'started';
          entry.ref_id = `OFFER-${promo[1]}-1`;
          if (body.deal_price) entry.price = body.deal_price;
          return json(201, { price: entry.price });
        }
        if (req.method === 'DELETE') {
          if (!it.deal) return json(400, { message: 'No offers found for item', error: 'bad_request', status: 400, cause: [] });
          it.deal = null;
          return json(200, {});
        }
        if (it.dealRejected) return json(400, { message: it.dealRejected, cause: [] });
        if (it.dealMaxPrice && body.deal_price > it.dealMaxPrice) {
          return json(400, {
            message: 'Errors: ERROR_CREDIBILITY_DISCOUNTED_PRICE - The discounted price is not credible.',
            error: 'bad_request',
            status: 400,
            cause: [{ error_code: 'ERROR_CREDIBILITY_DISCOUNTED_PRICE', error_message: 'The discounted price is not credible.' }],
          });
        }
        if (it.deal) return json(400, { message: 'Item already has a PRICE_DISCOUNT' });
        if (!(body.deal_price < (it.price ?? 100))) return json(400, { message: 'deal_price must be lower than price' });
        if (!it.dealLater) it.deal = { price: body.deal_price, finish: body.finish_date };
        return json(201, {});
      }
      const desc = u.pathname.match(/^\/items\/(\w+)\/description$/);
      if (desc && req.method === 'PUT') {
        const it = items[desc[1]];
        if (it?.descriptionRejected) return json(400, { message: 'validation_error', cause: [{ message: it.descriptionRejected }] });
        if (it?.statusNow) return json(400, { cause: [], message: 'To add a description the item status should be one of [active, paused]', error: 'item.status.invalid', status: 400 });
        if (!it || it.description === null) return json(404, { message: 'no description' });
        it.description = body.plain_text;
        return json(200, {});
      }
      if (desc && req.method === 'POST') {
        items[desc[1]].description = body.plain_text;
        return json(201, {});
      }
      if (desc) {
        const it = items[desc[1]];
        return it?.description ? json(200, { plain_text: it.description }) : json(404, {});
      }
      if (u.pathname === '/items/bulk') {
        const wanted = (u.searchParams.get('ids') ?? '').split(',');
        return json(
          200,
          wanted.map((id) => {
            const it = items[id];
            if (!it) return { code: 404, body: {} };
            return {
              code: 200,
              body: {
                id,
                seller_id: 7,
                title: it.title,
                family_name: it.familyName ?? null,
                status: 'active',
                price: it.deal?.price ?? it.price ?? 100,
                original_price: it.deal ? (it.price ?? 100) : null,
                listing_type_id: it.listing_type_id ?? 'gold_special',
                tags: it.tags ?? [],
                available_quantity: it.variations?.some((v) => v.quantity !== undefined) ? it.variations.reduce((sum, v) => sum + (v.quantity ?? 0), 0) : (it.quantity ?? 5),
                shipping: { logistic_type: it.full ? 'fulfillment' : 'cross_docking' },
                ...(it.variations?.some((v) => v.quantity !== undefined) ? { variations: it.variations.map(variationBody) } : {}),
                sold_quantity: it.sold,
                last_updated: it.last_updated,
                category_id: it.category_id ?? 'MLA999',
                attributes: it.attributes ?? [],
                sale_terms: it.saleTerms ?? [],
              },
            };
          }),
        );
      }
      if (u.pathname.startsWith('/categories/')) return json(200, { name: 'Otra categoría' });
      if (u.pathname === '/items/visits') return json(200, (u.searchParams.get('ids') ?? '').split(',').map((id) => ({ item_id: id, total_visits: 10 })));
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
    await db.$executeRawUnsafe(
      'TRUNCATE channel_syncs, channel_copies, channel_sync_changes, channel_applications, channel_connections, measurements, publications, products, stores, channels, accounts, users CASCADE',
    );
    resetVisitsTogether();
    writes.length = 0;
    urls.length = 0;
    items = {
      MLA1: {
        title: 'Kit Embrague Ford Ka',
        description: 'Kit completo.',
        sold: 0,
        last_updated: '2026-10-20T10:00:00.000Z',
        category_id: 'MLA373460',
        attributes: [
          { id: 'BRAND', name: 'Marca', value_name: 'Sachs' },
          { id: 'CLUTCH_TYPE', name: 'Tipo de embrague', value_name: 'Monodisco' },
          { id: 'INCLUDES_DISC', name: 'Incluye disco', value_name: 'No' },
          { id: 'ITEM_CONDITION', name: 'Condición del ítem', value_name: 'Nuevo' },
          { id: 'COLOR', name: 'Color', value_name: 'Gris' },
        ],
      },
      MLA2: { title: 'Bomba de Agua Fiat', description: null, sold: 0, last_updated: '2026-10-20T10:00:00.000Z' },
      MLA3: { title: 'Pistones Tico', description: 'Juego de 3.', sold: 4, last_updated: '2026-10-20T10:00:00.000Z' },
    };
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    const account = await db.account.create({ data: { slug: 'prueba', name: 'Cuenta de prueba' } });
    const store = await db.store.create({ data: { accountId: account.id, channelId: channel.id, name: 'TIENDA' } });
    await db.channelConnection.create({
      data: {
        storeId: store.id,
        appId: '1234567890',
        appSecret: encrypt('secreto-de-prueba'),
        appSecretHint: 'ueba',
        status: 'ACTIVE',
        externalUserId: '7',
        accessToken: encrypt('llave'),
        refreshToken: encrypt('renovar'),
        expiresAt: new Date(Date.now() + 6 * 3600_000),
      },
    });
    const product = await db.product.create({ data: { accountId: account.id, name: 'Kit de embrague PD-1' } });
    accountId = account.id;
    storeId = store.id;
    productId = product.id;
    for (const [externalId, it] of Object.entries(items)) {
      await db.publication.create({ data: { productId, storeId, externalId, title: it.title, description: it.description, attributes: [] } });
    }
    const run = (await startSync(db, { storeId, trigger: 'MANUAL' }))!;
    await runSyncStep(db, run.id, { budgetMs: 30_000 });
  });

  const pub = (externalId: string) => db.publication.findFirstOrThrow({ where: { externalId }, include: { channelCopy: true } });
  const state = async (externalId: string) => {
    const p = await pub(externalId);
    return faceSummary(fingerprintsOf(faceValues(p)), p.channelCopy);
  };

  it('sube el título y la descripción del borrador, y después la publicación queda al día', async () => {
    const p = await pub('MLA1');
    await saveDraft(db, { accountId, publicationId: p.id, field: 'title', value: ' Kit Embrague  Ford Ka 1.6 Sachs' });
    // El título se guarda sin espacios de más.
    expect((await pub('MLA1')).title).toBe('Kit Embrague Ford Ka 1.6 Sachs');
    await saveDraft(db, { accountId, publicationId: p.id, field: 'description', value: 'Kit completo con disco y placa.' });
    expect((await state('MLA1')).draft).toEqual(['title', 'description']);

    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result).toEqual({ sent: ['title', 'description'], rejected: [], confirmed: true, campaigns: [] });
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(['PUT /items/MLA1', 'PUT /items/MLA1/description']);
    expect(items.MLA1.description).toBe('Kit completo con disco y placa.');
    // El canal guardó el título un poco distinto: la lectura de confirmación lo trae.
    expect((await pub('MLA1')).title).toBe('Kit Embrague Ford Ka 1.6 SACHS');
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });

    const sent = await db.channelSyncChange.findMany({ where: { publicationId: p.id, kind: 'SENT' }, orderBy: { field: 'asc' } });
    expect(sent.map((c) => [c.field, c.before])).toEqual([
      ['description', 'Kit completo.'],
      ['title', 'Kit Embrague Ford Ka'],
    ]);
    expect(await db.channelApplication.findFirst({ where: { publicationId: p.id } })).toMatchObject({ method: 'API', fields: ['title', 'description'] });
  });

  it('en una publicación con nombre de familia, el título se compara y se sube como nombre de familia', async () => {
    const p = await pub('MLA2');
    items.MLA2.familyName = 'Bomba de Agua Fiat';
    items.MLA2.familyMeasure = '0.50';
    items.MLA2.title = 'Bomba de Agua Fiat 0.50';
    // La medida que Mercado Libre agrega al final no es un cambio.
    await readOne(db, { accountId, publicationId: p.id });
    expect(await state('MLA2')).toEqual({ draft: [], choose: [], rejected: [] });
    expect((await pub('MLA2')).title).toBe('Bomba de Agua Fiat');

    // El título nuevo va como nombre de la familia, aunque en la app esté sola.
    await saveDraft(db, { accountId, publicationId: p.id, field: 'title', value: 'Bomba de Agua Fiat 1.4 Fire' });
    writes.length = 0;
    expect((await pushDrafts(db, { accountId, publicationId: p.id, userId: null })).sent).toEqual(['title']);
    expect(writes.map((w) => [w.method, w.path, w.body])).toEqual([['PUT', '/items/MLA2/family_name', { family_name: 'Bomba de Agua Fiat 1.4 Fire' }]]);
    expect(items.MLA2.title).toBe('Bomba de Agua Fiat 1.4 Fire 0.50');
    expect(await state('MLA2')).toEqual({ draft: [], choose: [], rejected: [] });
  });

  it('un título para subir que se comparaba con el del canal con la medida sigue para subir, sin pedir elegir', async () => {
    const p = await pub('MLA2');
    items.MLA2.familyName = 'Bomba de Agua Fiat';
    items.MLA2.familyMeasure = '0.50';
    items.MLA2.title = 'Bomba de Agua Fiat 0.50';
    // Como quedó antes: lo acordado era el título del canal con la medida, y la app tiene uno nuevo.
    const copy = (await pub('MLA2')).channelCopy!;
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { agreed: { ...(copy.agreed as Record<string, string>), title: fingerprint('title', 'Bomba de Agua Fiat 0.50') } } });
    await db.publication.update({ where: { id: p.id }, data: { title: 'Bomba de Agua Fiat 1.4 Fire' } });
    await readOne(db, { accountId, publicationId: p.id });
    expect(await state('MLA2')).toEqual({ draft: ['title'], choose: [], rejected: [] });
    expect((await pub('MLA2')).title).toBe('Bomba de Agua Fiat 1.4 Fire');
  });

  it('una marca de elegir que quedó de la comparación vieja se resuelve una sola vez con el título aprobado', async () => {
    const p = await pub('MLA2');
    const stale = async (agreedTitle: string) => {
      const copy = (await pub('MLA2')).channelCopy!;
      await db.channelCopy.update({
        where: { publicationId: p.id },
        data: { agreed: { ...(copy.agreed as Record<string, string>), title: fingerprint('title', agreedTitle) }, details: { ...(copy.details as Record<string, unknown>), titleBasis: null } },
      });
    };
    items.MLA2.familyName = 'Bomba de Agua Fiat';
    items.MLA2.familyMeasure = '0.50';
    items.MLA2.title = 'Bomba de Agua Fiat 0.50';

    // La app tiene el aprobado y el canal otro: el aprobado queda para subir, sin elegir.
    await db.publication.update({ where: { id: p.id }, data: { title: 'Bomba de Agua Fiat 1.4 Fire' } });
    await db.titleApproval.create({ data: { publicationId: p.id, outcome: 'WRITTEN', before: 'Bomba de Agua Fiat', title: 'Bomba de Agua Fiat 1.4 Fire' } });
    await stale('Bomba vieja');
    await readOne(db, { accountId, publicationId: p.id });
    expect(await state('MLA2')).toEqual({ draft: ['title'], choose: [], rejected: [] });
    expect((await pub('MLA2')).title).toBe('Bomba de Agua Fiat 1.4 Fire');

    // El canal tiene el aprobado: la app lo toma, sin elegir.
    await db.titleApproval.create({ data: { publicationId: p.id, outcome: 'WRITTEN', before: 'x', title: 'Bomba de Agua Fiat', createdAt: new Date(Date.now() + 1000) } });
    await stale('Bomba vieja');
    await readOne(db, { accountId, publicationId: p.id });
    expect(await state('MLA2')).toEqual({ draft: [], choose: [], rejected: [] });
    expect((await pub('MLA2')).title).toBe('Bomba de Agua Fiat');

    // Ya se compara con el nombre de la familia: un cambio de verdad en el canal pide elegir.
    await db.publication.update({ where: { id: p.id }, data: { title: 'Bomba de Agua Fiat 1.4 Fire' } });
    items.MLA2.familyName = 'Bomba Fiat Nueva';
    items.MLA2.title = 'Bomba Fiat Nueva 0.50';
    await readOne(db, { accountId, publicationId: p.id });
    expect(await state('MLA2')).toEqual({ draft: [], choose: ['title'], rejected: [] });
    expect(writes).toEqual([]);
  });

  it('si el canal rechaza el título, queda el motivo exacto con la respuesta completa', async () => {
    const p = await pub('MLA2');
    await saveDraft(db, { accountId, publicationId: p.id, field: 'title', value: 'Bomba de Agua Fiat 1.4 Fire' });
    // El canal lo agrupó en una familia después de la última lectura: la app todavía no lo sabe.
    items.MLA2.familyName = 'Bomba de Agua Fiat';
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result.rejected).toEqual([
      {
        field: 'title',
        message:
          'Mercado Libre no aceptó el título: Title is generated from family_name Respuesta completa: {"message":"Validation error","error":"validation_error","cause":[{"code":"item.title.invalid","message":"Title is generated from family_name"}]} Se mandó como título (title).',
      },
    ]);
    expect((await state('MLA2')).rejected).toMatchObject([{ field: 'title', message: expect.stringContaining('Title is generated from family_name') }]);
  });

  it('si la publicación no tenía descripción, la crea', async () => {
    const p = await pub('MLA2');
    await saveDraft(db, { accountId, publicationId: p.id, field: 'description', value: 'Bomba con junta.' });
    expect((await pushDrafts(db, { accountId, publicationId: p.id, userId: null })).sent).toEqual(['description']);
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(['PUT /items/MLA2/description', 'POST /items/MLA2/description']);
    expect(items.MLA2.description).toBe('Bomba con junta.');
  });

  it('lo que el canal no acepta queda con su motivo mientras el borrador sea el mismo', async () => {
    const p = await pub('MLA3');
    // La app todavía no sabe que tiene ventas: la marca a mano dice que no.
    await db.publication.update({ where: { id: p.id }, data: { titleLockedManual: false, title: 'Pistones Daewoo Tico' } });
    await db.measurement.deleteMany({ where: { publicationId: p.id } });
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result.sent).toEqual([]);
    expect(result.rejected).toEqual([
      {
        field: 'title',
        message: 'Mercado Libre no deja cambiar el título: Not modifiable Respuesta completa: {"message":"Validation error","cause":[{"code":"item.title.not_modifiable","message":"Not modifiable"}]} Se mandó como título (title).',
      },
    ]);
    expect((await state('MLA3')).rejected).toMatchObject([{ field: 'title', message: expect.stringContaining('no deja cambiar el título: Not modifiable') }]);
    // El intento queda en el historial, con lo que había y lo que se quiso subir.
    expect(await db.channelSyncChange.findMany({ where: { publicationId: p.id, kind: 'REJECTED' } })).toMatchObject([
      { field: 'title', before: 'Pistones Tico', after: 'Pistones Daewoo Tico', message: expect.stringContaining('no deja cambiar el título') },
    ]);
    // Con otro valor en el borrador, el motivo ya no vale.
    await db.publication.update({ where: { id: p.id }, data: { title: 'Pistones Daewoo Tico 800' } });
    expect((await state('MLA3')).rejected).toEqual([]);
  });

  it('no sube un título bloqueado, uno con errores ni lo que hay que elegir', async () => {
    // Con ventas en la medición, el título está bloqueado.
    const p3 = await pub('MLA3');
    await db.publication.update({ where: { id: p3.id }, data: { title: 'Pistones Daewoo Tico' } });
    expect((await pushDrafts(db, { accountId, publicationId: p3.id, userId: null })).rejected[0].message).toContain('bloqueado');
    await expect(saveDraft(db, { accountId, publicationId: p3.id, field: 'title', value: 'Otro título' })).rejects.toThrow(DraftError);

    const p1 = await pub('MLA1');
    await expect(saveDraft(db, { accountId, publicationId: p1.id, field: 'title', value: 'x'.repeat(80) })).rejects.toThrow('No se guardó');
    // Cambió en los dos lados.
    await db.publication.update({ where: { id: p1.id }, data: { title: 'Kit de la app' } });
    items.MLA1.title = 'Kit de Mercado Libre';
    items.MLA1.last_updated = '2026-10-20T12:00:00.000Z';
    await readOne(db, { accountId, publicationId: p1.id });
    expect((await pushDrafts(db, { accountId, publicationId: p1.id, userId: null })).rejected).toEqual([
      { field: 'title', message: 'Cambió también en Mercado Libre: primero elegí cuál queda.' },
    ]);
    expect(writes).toEqual([]);
    expect((await db.channelSyncChange.findMany({ where: { kind: 'REJECTED' }, orderBy: { id: 'asc' } })).map((c) => c.message)).toEqual([
      expect.stringContaining('bloqueado'),
      'Cambió también en Mercado Libre: primero elegí cuál queda.',
    ]);
  });

  it('descartar el borrador vuelve a lo que está en el canal', async () => {
    const p = await pub('MLA1');
    await saveDraft(db, { accountId, publicationId: p.id, field: 'description', value: 'Otra descripción.' });
    expect(await discardDrafts(db, { accountId, publicationId: p.id, userId: null })).toEqual(['description']);
    expect((await pub('MLA1')).description).toBe('Kit completo.');
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
  });

  it('sin la cara del canal o sin código no sube', async () => {
    const fresh = await db.publication.create({ data: { productId, storeId, externalId: 'MLA9', title: 'Nueva' } });
    await expect(pushDrafts(db, { accountId, publicationId: fresh.id, userId: null })).rejects.toThrow('Primero hay que leerla');
    const unpublished = await db.publication.create({ data: { productId, storeId, title: 'Sin publicar', channelStatus: 'UNPUBLISHED' } });
    await expect(pushDrafts(db, { accountId, publicationId: unpublished.id, userId: null })).rejects.toThrow(PushError);
    await expect(pushDrafts(db, { accountId: 'otra', publicationId: fresh.id, userId: null })).rejects.toThrow('no está en la cuenta');
  });

  it('a una en revisión no se le sube nada, salvo que el canal pida corregirla', async () => {
    const p = await pub('MLA1');
    await saveDraft(db, { accountId, publicationId: p.id, field: 'title', value: 'Kit Embrague Ford Ka 1.6 Sachs' });
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { status: 'UNDER_REVIEW', statusNeedsFix: false } });
    await expect(pushDrafts(db, { accountId, publicationId: p.id, userId: null })).rejects.toThrow('la está revisando');
    expect(writes).toEqual([]);
    // Pausada para que la corrijan: al subir la corrección, el canal la reactiva.
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { statusNeedsFix: true } });
    expect(await pushDrafts(db, { accountId, publicationId: p.id, userId: null })).toMatchObject({ sent: ['title'], rejected: [] });
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(['PUT /items/MLA1']);
  });

  it('sube los datos de catálogo que cambiaron o son nuevos, con el código de cada campo', async () => {
    const p = await pub('MLA1');
    // La primera lectura trajo los datos de catálogo a la app.
    expect(p.attributes).toEqual([
      { name: 'Tipo de embrague', value: 'Monodisco' },
      { name: 'Incluye disco', value: 'No' },
      { name: 'Condición del ítem', value: 'Nuevo' },
      { name: 'Color', value: 'Gris' },
    ]);
    await db.publication.update({
      where: { id: p.id },
      data: {
        attributes: [
          { name: 'Tipo de embrague', value: 'Bidisco' },
          { name: 'Incluye disco', value: 'Sí' },
          { name: 'Condición del ítem', value: 'Nuevo' },
          { name: 'Color', value: 'Gris' },
          { name: 'Código OEM', value: 'AB12, CD34' },
        ],
      },
    });
    expect((await state('MLA1')).draft).toEqual(['attributes']);

    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result).toEqual({ sent: ['attributes'], rejected: [], confirmed: true, campaigns: [] });
    expect(writes).toEqual([
      {
        method: 'PUT',
        path: '/items/MLA1',
        body: {
          attributes: [
            { id: 'CLUTCH_TYPE', value_name: 'Bidisco' },
            { id: 'INCLUDES_DISC', value_name: 'Sí' },
            { id: 'OEM', values: [{ name: 'AB12' }, { name: 'CD34' }] },
          ],
        },
      },
    ]);
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
  });

  it('los campos que el canal no conoce y los que se borraron en la app quedan con su motivo', async () => {
    const p = await pub('MLA1');
    await db.publication.update({
      where: { id: p.id },
      data: {
        attributes: [
          { name: 'Tipo de embrague', value: 'Bidisco' },
          { name: 'Incluye disco', value: 'No' },
          { name: 'Condición del ítem', value: 'Nuevo' },
          { name: 'Largo del cable', value: '1 m' },
        ],
      },
    });
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result.sent).toEqual(['attributes']);
    // Se subió: lo que no fue va como aviso de esa subida, no como un rechazo aparte.
    expect(result.rejected).toEqual([]);
    expect(result.notes?.[0].message).toContain('«Largo del cable» no es un campo de la categoría en Mercado Libre.');
    // «Color» está en el canal y no en la app, y no es del formulario: no frena la subida ni se avisa.
    expect(result.notes?.[0].message).not.toContain('Color');
    // En el Registro, una sola línea: se subió, con el aviso.
    const log = await db.channelSyncChange.findMany({ where: { publicationId: p.id, field: 'attributes', kind: { in: ['SENT', 'REJECTED'] } } });
    expect(log.map((l) => l.kind)).toEqual(['SENT']);
    expect(log[0].message).toContain('No fueron: «Largo del cable»');
    expect(writes.map((w) => w.body)).toEqual([{ attributes: [{ id: 'CLUTCH_TYPE', value_name: 'Bidisco' }] }]);
    // Lo que se subió ya está en los dos lados. Lo que la categoría no tiene y el canal tampoco no se puede subir
    // nunca: al releer se saca de la app, anotado en el Registro, para que no quede una diferencia que no se cierra.
    const after = await state('MLA1');
    expect(after.rejected).toEqual([]);
    expect(((await pub('MLA1')).attributes as { name: string }[]).some((a) => a.name === 'Largo del cable')).toBe(false);
    const pruned = await db.channelSyncChange.findFirst({ where: { publicationId: p.id, message: { startsWith: 'Se sacaron de la app' } } });
    expect(pruned?.message).toContain('«Largo del cable: 1 m»');
    expect((await pub('MLA1')).channelCopy?.attributes).toContainEqual({ name: 'Tipo de embrague', value: 'Bidisco' });
    // Y lo que el canal tiene por su cuenta, que ahora era lo único distinto, lo tomó la app: no queda nada por subir ni para elegir.
    expect((await pub('MLA1')).attributes).toContainEqual({ name: 'Color', value: 'Gris' });
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
  });

  it('si lo único distinto es un dato que el canal pone por su cuenta, no hay nada que subir ni que elegir: la marca se limpia', async () => {
    const p = await pub('MLA1');
    // La app tiene todo lo del canal menos «Color», que no es del formulario, y quedó marcada para elegir.
    const mine = (p.channelCopy!.attributes as { name: string; value: string }[]).filter((a) => a.name !== 'Color');
    await db.publication.update({ where: { id: p.id }, data: { attributes: mine } });
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { agreed: { ...(p.channelCopy!.agreed as object), attributes: 'a2:otra.1' } } });
    expect((await state('MLA1')).choose).toEqual(['attributes']);
    writes.length = 0;
    // Pedida a mano: no se rechaza, no manda nada y deja de figurar.
    const result = await pushDrafts(db, { accountId, publicationId: p.id, fields: ['attributes'], force: ['attributes'], campaigns: false, userId: null });
    expect(result.sent).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(result.notes?.[0].message).toContain('No había nada para subir: lo único distinto era «Color»');
    expect(writes).toEqual([]);
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
    expect((await pub('MLA1')).attributes).toContainEqual({ name: 'Color', value: 'Gris' });
    // Lo mismo pasa solo, con la lectura.
    await db.publication.update({ where: { id: p.id }, data: { attributes: mine } });
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { agreed: { ...(p.channelCopy!.agreed as object), attributes: 'a2:otra.2' } } });
    await readOne(db, { accountId, publicationId: p.id });
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
  });

  it('para elegir es solo cuando cambió en los dos lados: si el canal sigue con lo último acordado, queda por subir', async () => {
    const p = await pub('MLA1');
    // La app cambió un dato y sumó otro; lo acordado guardado ya no se reconoce.
    await saveCatalogData(db, { publicationId: p.id, category: 'MLA373460', values: { CLUTCH_TYPE: 'Bidisco' } });
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { agreed: { ...(p.channelCopy!.agreed as object), attributes: 'a2:otra.1' } } });
    expect((await state('MLA1')).choose).toEqual(['attributes']);
    // En el Registro, lo último que quedó igual en los dos lados es lo que el canal sigue teniendo.
    await db.channelSyncChange.create({ data: { publicationId: p.id, field: 'attributes', kind: 'TAKEN', after: p.channelCopy!.attributes as object } });
    items.MLA1 = { ...items.MLA1, last_updated: '2026-12-04T10:00:00.000Z' };
    await readOne(db, { accountId, publicationId: p.id });
    expect(await state('MLA1')).toMatchObject({ draft: ['attributes'], choose: [] });
    // La app no tomó nada del canal.
    expect((await pub('MLA1')).attributes).toContainEqual({ name: 'Tipo de embrague', value: 'Bidisco' });
  });

  it('guardar los datos de catálogo deja por subir lo que quedó distinto del canal, aunque el valor sea el mismo que ya tenía la app', async () => {
    const p = await pub('MLA1');
    await saveCatalogData(db, { publicationId: p.id, category: 'MLA373460', values: { CLUTCH_TYPE: 'Bidisco' } });
    // Quedó sin estado o para elegir: lo acordado no coincide con ningún lado.
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { agreed: { ...(p.channelCopy!.agreed as object), attributes: 'a2:otra.1' } } });
    expect((await state('MLA1')).choose).toEqual(['attributes']);
    // Guardar otra vez el mismo valor: es decidir que vale lo de la app.
    await saveCatalogData(db, { publicationId: p.id, values: { CLUTCH_TYPE: 'Bidisco' } });
    expect(await state('MLA1')).toMatchObject({ draft: ['attributes'], choose: [] });
    writes.length = 0;
    const r = await pushDrafts(db, { accountId, publicationId: p.id, fields: ['attributes'], userId: null });
    expect(r.sent).toEqual(['attributes']);
    expect(writes.map((w) => w.body)).toEqual([{ attributes: [{ id: 'CLUTCH_TYPE', value_name: 'Bidisco' }] }]);
  });

  it('un valor que la app sabe que no vale no se sube, y lo que el canal rechaza queda con su motivo', async () => {
    const p = await pub('MLA1');
    await db.publication.update({
      where: { id: p.id },
      data: {
        attributes: [
          { name: 'Tipo de embrague', value: 'Tridisco' },
          { name: 'Incluye disco', value: 'No' },
          { name: 'Condición del ítem', value: 'Usado' },
          { name: 'Color', value: 'Gris' },
        ],
      },
    });
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result.sent).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].message).toContain('Mercado Libre no aceptó un dato de catálogo: Condición del ítem: el valor Usado no es válido');
    expect(result.rejected[0].message).toContain('«Tridisco» no es una opción');
    // Tipo de embrague no se mandó: no es una de las opciones.
    expect(writes.map((w) => w.body)).toEqual([{ attributes: [{ id: 'ITEM_CONDITION', value_name: 'Usado' }] }]);
    expect((await state('MLA1')).rejected).toHaveLength(1);
  });
  it('un dato de catálogo sacado en la app se borra en el canal, y si el canal no lo borra lo dice', async () => {
    const p = await pub('MLA1');
    // save_catalog_data con null: queda para borrar.
    await saveCatalogData(db, { publicationId: p.id, category: 'MLA373460', values: { INCLUDES_DISC: null } });
    expect((await state('MLA1')).draft).toEqual(['attributes']);
    writes.length = 0;
    const r = await pushDrafts(db, { accountId, publicationId: p.id, fields: ['attributes'], userId: null });
    expect(r).toMatchObject({ sent: ['attributes'], rejected: [], confirmed: true });
    expect(writes.map((w) => w.body)).toEqual([{ attributes: [{ id: 'INCLUDES_DISC', value_id: null, value_name: null }] }]);
    expect((await pub('MLA1')).channelCopy?.attributes).not.toContainEqual(expect.objectContaining({ name: 'Incluye disco' }));
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });

    // Uno que la categoría no deja vaciar: el canal acepta el pedido y lo deja. Se avisa con el motivo.
    await saveCatalogData(db, { publicationId: p.id, values: { CLUTCH_TYPE: null } });
    const again = await pushDrafts(db, { accountId, publicationId: p.id, fields: ['attributes'], userId: null });
    expect(again.rejected).toEqual([{ field: 'attributes', message: expect.stringContaining('no borró «Tipo de embrague»: sigue «Monodisco»') }]);
  });

  it('un dato de catálogo borrado a propósito que el canal vuelve a poner no se copia a la app: queda por subir y se avisa', async () => {
    const p = await pub('MLA1');
    await saveCatalogData(db, { publicationId: p.id, category: 'MLA373460', values: { INCLUDES_DISC: null } });
    expect((await pub('MLA1')).removedAttributes).toMatchObject([{ name: 'Incluye disco' }]);
    const pushed = await pushDrafts(db, { accountId, publicationId: p.id, fields: ['attributes'], userId: null });
    expect(pushed.sent).toEqual(['attributes']);
    // Al releer ya no está, pero no se da por definitivo.
    expect(pushed.notes?.some((n) => n.message.includes('a veces vuelve a poner'))).toBe(true);
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });

    // El canal lo vuelve a poner por su cuenta, junto con otro cambio suyo.
    const attrs = items.MLA1.attributes as { id: string; name: string; value_name: string }[];
    items.MLA1 = { ...items.MLA1, last_updated: '2026-12-01T16:27:00.000Z', attributes: [...attrs.filter((a) => a.id !== 'INCLUDES_DISC' && a.id !== 'COLOR'), { id: 'INCLUDES_DISC', name: 'Incluye disco', value_name: 'No' }, { id: 'COLOR', name: 'Color', value_name: 'Negro' }] };
    await readOne(db, { accountId, publicationId: p.id });
    const after = await pub('MLA1');
    const mine = after.attributes as { name: string; value: string }[];
    // Lo demás que cambió en el canal sí llega; lo borrado a propósito, no.
    expect(mine).toContainEqual({ name: 'Color', value: 'Negro' });
    expect(mine.some((a) => a.name === 'Incluye disco')).toBe(false);
    expect(after.removedAttributes).toMatchObject([{ name: 'Incluye disco', back: 1, backValue: 'No' }]);
    expect((await state('MLA1')).draft).toEqual(['attributes']);
    const log = await db.channelSyncChange.findFirst({ where: { publicationId: p.id, message: { contains: 'Volvió en' } } });
    expect(log?.message).toContain('«Incluye disco: No»');
    // Se borra otra vez y vuelve otra vez: el canal no lo deja borrado desde la app, queda una tarea para hacerlo a mano.
    await db.user.create({ data: { id: 'u-admin', email: 'admin@ejemplo.com', name: 'Administradora', isAdmin: true } });
    writes.length = 0;
    await pushDrafts(db, { accountId, publicationId: p.id, fields: ['attributes'], userId: null });
    expect(writes.map((w) => w.body)).toEqual([{ attributes: [{ id: 'INCLUDES_DISC', value_id: null, value_name: null }] }]);
    const again = items.MLA1.attributes as { id: string; name: string; value_name: string }[];
    items.MLA1 = { ...items.MLA1, last_updated: '2026-12-01T18:00:00.000Z', attributes: [...again.filter((a) => a.id !== 'INCLUDES_DISC'), { id: 'INCLUDES_DISC', name: 'Incluye disco', value_name: 'No' }] };
    await readOne(db, { accountId, publicationId: p.id });
    expect((await pub('MLA1')).removedAttributes).toMatchObject([{ back: 2 }]);
    const task = await db.task.findFirst({ where: { autoKey: `borrar-dato:${p.id}` } });
    expect(task?.title).toBe('Borrar a mano en Mercado Libre: Incluye disco');
    // Si se vuelve a cargar a propósito, deja de vigilarse.
    await saveCatalogData(db, { publicationId: p.id, values: { INCLUDES_DISC: 'No' } });
    expect((await pub('MLA1')).removedAttributes).toEqual([]);
  });

  it('el título de la app con la medida y el del canal sin ella no es una diferencia: no se toca ningún lado', async () => {
    const p = await pub('MLA1');
    await db.productVariant.create({ data: { productId, sku: 'KA-STD', measure: 'STD', position: 0 } });
    const attrs = items.MLA1.attributes as { id: string; name: string; value_name: string }[];
    items.MLA1 = { ...items.MLA1, last_updated: '2026-12-03T10:00:00.000Z', attributes: [...attrs, { id: 'SELLER_SKU', name: 'SKU', value_name: 'KA-STD' }] };
    await db.publication.update({ where: { id: p.id }, data: { title: 'Kit Embrague Ford Ka Std' } });
    await readOne(db, { accountId, publicationId: p.id });
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
    const after = await pub('MLA1');
    // La app conserva su título y el del canal queda anotado aparte.
    expect(after.title).toBe('Kit Embrague Ford Ka Std');
    expect((after.channelCopy!.details as { titleInChannel: string }).titleInChannel).toBe('Kit Embrague Ford Ka');
    // Con otra medida en el título de la app, sí es diferencia.
    await db.publication.update({ where: { id: p.id }, data: { title: 'Kit Embrague Ford Ka 0.50' } });
    items.MLA1 = { ...items.MLA1, last_updated: '2026-12-03T11:00:00.000Z' };
    await readOne(db, { accountId, publicationId: p.id });
    expect((await state('MLA1')).draft).toEqual(['title']);
    // Con otra palabra cambiada, también.
    await db.publication.update({ where: { id: p.id }, data: { title: 'Kit Embrague Ford Fiesta Std' } });
    items.MLA1 = { ...items.MLA1, last_updated: '2026-12-03T12:00:00.000Z' };
    await readOne(db, { accountId, publicationId: p.id });
    expect((await state('MLA1')).draft).toEqual(['title']);
  });

  it('el aviso automático de título sin subir queda marcado como resuelto cuando el título ya está en el canal', async () => {
    const { settleTitleNotices } = await import('@/lib/title-push-state');
    const p = await pub('MLA1');
    const note = await db.publicationNote.create({ data: { accountId, publicationId: p.id, text: 'Aviso automático: el título aprobado el 30/11/26 salió del paso Título sin subirse al canal. Falta subirlo con push_titles o desde Por subir. Aprobado: «Kit Embrague Ford Ka». En el canal: «Otro».' } });
    await db.channelSyncChange.create({ data: { publicationId: p.id, field: 'title', kind: 'SENT', createdAt: new Date('2026-12-01T14:31:00Z') } });
    expect(await settleTitleNotices(db)).toBe(1);
    const text = (await db.publicationNote.findUniqueOrThrow({ where: { id: note.id } })).text;
    expect(text.startsWith('Resuelto: el título se subió al canal el 01/12/26 11:31.')).toBe(true);
    expect(text).not.toContain('Falta subirlo');
    // No se vuelve a tocar.
    expect(await settleTitleNotices(db)).toBe(0);
  });

  it('desde Claude: lo guardado en la app no pisa lo leído del canal, y cada campo dice si es distinto, hasta que se sube', async () => {
    const p = await pub('MLA1');
    await db.user.create({ data: { id: 'u-catalogo', email: 'catalogo@ejemplo.com', name: 'Persona de prueba', isAdmin: true } });
    const ctx: McpContext = { db, userId: 'u-catalogo', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    const { WRITE_TOOLS } = await import('@/lib/mcp/write-tools');
    const { READ_TOOLS } = await import('@/lib/mcp/read-tools');
    const { PUSH_TOOLS } = await import('@/lib/mcp/push-tools');
    const tools = [...WRITE_TOOLS, ...READ_TOOLS, ...PUSH_TOOLS];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (name: string, args: Record<string, unknown>): Promise<any> => {
      const t = tools.find((x) => x.name === name)!;
      return t.run(ctx, t.input.parse({ cuenta: 'prueba', ...args }));
    };
    const value = (list: { name: string; value: string }[]) => list.find((a) => a.name === 'Tipo de embrague')?.value;
    const field = (got: { datos_de_catalogo: { campos: { campo: string }[] } }) => got.datos_de_catalogo.campos.find((c) => c.campo === 'CLUTCH_TYPE');

    // Se guarda en la app, sin subir.
    await run('save_catalog_data', { publicacion: p.id, categoria: 'MLA373460', valores: { CLUTCH_TYPE: 'Bidisco' } });
    const saved = await run('get_publication', { publicacion: p.id });
    // En el canal sigue lo de antes, con la fecha en que se leyó.
    expect(value(saved.atributos_en_el_canal)).toBe('Monodisco');
    expect(saved.atributos_en_el_canal_leidos).toBeTruthy();
    expect(value(saved.atributos_en_la_app)).toBe('Bidisco');
    expect(field(saved)).toMatchObject({ valor: 'Bidisco', valor_en_el_canal: 'Monodisco', distinto_del_canal: true });
    expect(saved.datos_de_catalogo.campos_distintos_del_canal).toContain('CLUTCH_TYPE');
    expect(saved.datos_de_catalogo.leido_del_canal).toBeTruthy();

    // Al subirlo, el canal pasa a tener lo de la app y ya no es distinto.
    const pushed = await run('push_catalog_data', { publicaciones: [p.id] });
    expect(JSON.stringify(pushed)).toContain('confirmado_en_el_canal');
    const after = await run('get_publication', { publicacion: p.id });
    expect(value(after.atributos_en_el_canal)).toBe('Bidisco');
    expect(field(after)).toMatchObject({ valor: 'Bidisco', valor_en_el_canal: 'Bidisco' });
    expect(field(after)).not.toHaveProperty('distinto_del_canal');
    expect(after.datos_de_catalogo.campos_distintos_del_canal).not.toContain('CLUTCH_TYPE');
  });

  it('desde Claude: por_medida guarda en cada medida de la familia, sea o no la principal, también en sus opciones de venta, y al subir va a cada una el suyo', async () => {
    // MLA1 es la STD y la principal; MLA3 es la 0,50; MLA2 es una opción de venta de la 0,50.
    await db.productVariant.createMany({ data: [{ productId, measure: 'STD', position: 0 }, { productId, measure: '0,50', position: 1 }] });
    for (const code of ['MLA2', 'MLA3']) Object.assign(items[code], { category_id: 'MLA373460', attributes: [{ id: 'CLUTCH_TYPE', name: 'Tipo de embrague', value_name: 'Monodisco' }], last_updated: '2026-11-21T10:00:00.000Z' });
    const [std, option, half] = [await pub('MLA1'), await pub('MLA2'), await pub('MLA3')];
    await db.publication.update({ where: { id: std.id }, data: { variantKey: variantKey({ sku: null, measure: 'STD' }) } });
    await db.publication.update({ where: { id: half.id }, data: { variantKey: variantKey({ sku: null, measure: '0,50' }) } });
    await db.publication.update({ where: { id: option.id }, data: { variantKey: variantKey({ sku: null, measure: '0,50' }), mainOptionId: half.id } });
    await db.listingFamily.create({ data: { storeId, productId, channelFamilyId: 'FAM-M', leadId: std.id, members: { connect: [{ id: std.id }, { id: half.id }, { id: option.id }] } } });
    for (const x of [option, half]) await readOne(db, { accountId, publicationId: x.id });
    await db.user.create({ data: { id: 'u-medidas', email: 'medidas@ejemplo.com', name: 'Persona de prueba', isAdmin: true } });
    const ctx: McpContext = { db, userId: 'u-medidas', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    const { WRITE_TOOLS } = await import('@/lib/mcp/write-tools');
    const { READ_TOOLS } = await import('@/lib/mcp/read-tools');
    const { PUSH_TOOLS } = await import('@/lib/mcp/push-tools');
    const tools = [...WRITE_TOOLS, ...READ_TOOLS, ...PUSH_TOOLS];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (name: string, args: Record<string, unknown>): Promise<any> => {
      const t = tools.find((x) => x.name === name)!;
      return t.run(ctx, t.input.parse({ cuenta: 'prueba', ...args }));
    };
    const saved = async (code: string) => (await pub(code)).attributes as { name: string; value: string }[];
    const clutch = async (code: string) => (await saved(code)).find((a) => a.name === 'Tipo de embrague')?.value ?? null;

    // Una medida que no es de la familia: lo dice y no guarda nada, tampoco la que sí está.
    await run('save_catalog_data', { publicacion: half.id, categoria: 'MLA373460' });
    await expect(
      run('save_catalog_data', { publicacion: half.id, por_medida: [{ medida: 'STD', valores: { CLUTCH_TYPE: 'Bidisco' } }, { medida: '1,00', valores: { CLUTCH_TYPE: 'Bidisco' } }] }),
    ).rejects.toThrow('La familia no tiene la medida «1,00». Tiene STD, 0,50. No se guardó nada.');
    expect(await clutch('MLA1')).toBe('Monodisco');

    // Pedido desde la 0,50, que no es la principal: guarda las dos medidas, cada una con lo suyo.
    const r = await run('save_catalog_data', {
      publicacion: half.id,
      por_medida: [
        { medida: 'STD', valores: { CLUTCH_TYPE: 'Monodisco', INCLUDES_DISC: 'No' } },
        { medida: '0,50 mm', valores: { CLUTCH_TYPE: 'Bidisco', INCLUDES_DISC: 'Sí' } },
      ],
    });
    expect(r.guardado_por_medida).toEqual([
      { medida: 'STD', publicaciones: ['MLA1'] },
      { medida: '0,50', publicaciones: ['MLA3', 'MLA2'] },
    ]);
    expect(r.datos_de_catalogo.por_medida).toEqual([
      { medida: 'STD', publicacion: 'MLA1', valores: { 'Tipo de embrague': 'Monodisco', 'Incluye disco': 'No' } },
      { medida: '0,50', publicacion: 'MLA3', valores: { 'Tipo de embrague': 'Bidisco', 'Incluye disco': 'Sí' } },
    ]);
    expect([await clutch('MLA1'), await clutch('MLA3'), await clutch('MLA2')]).toEqual(['Monodisco', 'Bidisco', 'Bidisco']);
    // Se lee igual desde cualquier medida.
    expect((await run('get_publication', { publicacion: std.id })).datos_de_catalogo.por_medida).toEqual(r.datos_de_catalogo.por_medida);

    // Guardar el formulario de la principal, que manda todos sus campos, no pisa lo que la otra medida tiene distinto.
    await saveCatalogData(db, { publicationId: std.id, values: { CLUTCH_TYPE: 'Monodisco', INCLUDES_DISC: 'No', SPLINES_NUMBER: '24' }, onlyChanged: true });
    expect([await clutch('MLA1'), await clutch('MLA3'), await clutch('MLA2')]).toEqual(['Monodisco', 'Bidisco', 'Bidisco']);
    // El campo que sí cambió va a todas.
    expect((await saved('MLA3')).some((a) => a.value === '24')).toBe(true);

    // Al subir, a cada publicación le llega el valor de su medida.
    writes.length = 0;
    await run('push_catalog_data', { publicaciones: [std.id] });
    const sent = Object.fromEntries(writes.filter((w) => w.method === 'PUT').map((w) => [w.path, (w.body as { attributes: { id: string; value_name: string }[] }).attributes.find((a) => a.id === 'CLUTCH_TYPE')?.value_name ?? null]));
    // La STD ya tenía Monodisco en el canal: de ese dato no se le manda nada, solo lo que cambió.
    expect(sent).toEqual({ '/items/MLA1': null, '/items/MLA3': 'Bidisco', '/items/MLA2': 'Bidisco' });
    expect((await pub('MLA3')).channelCopy?.attributes).toContainEqual({ name: 'Tipo de embrague', value: 'Bidisco' });
    expect((await pub('MLA1')).channelCopy?.attributes).toContainEqual({ name: 'Tipo de embrague', value: 'Monodisco' });
  });

  it('desde Claude: save_catalog_values carga el mismo dato en varias publicaciones, con una respuesta corta', async () => {
    for (const code of ['MLA2', 'MLA3']) Object.assign(items[code], { category_id: 'MLA373460', attributes: [], last_updated: '2026-11-30T10:00:00.000Z' });
    const [a, b, c] = [await pub('MLA1'), await pub('MLA2'), await pub('MLA3')];
    for (const x of [b, c]) await readOne(db, { accountId, publicationId: x.id });
    await db.user.create({ data: { id: 'u-varias', email: 'varias@ejemplo.com', name: 'Persona de prueba', isAdmin: true } });
    const ctx: McpContext = { db, userId: 'u-varias', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    const { WRITE_TOOLS } = await import('@/lib/mcp/write-tools');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (name: string, args: Record<string, unknown>): Promise<any> => {
      const t = WRITE_TOOLS.find((x) => x.name === name)!;
      return t.run(ctx, t.input.parse({ cuenta: 'prueba', ...args }));
    };
    for (const x of [a, b, c]) await saveCatalogData(db, { publicationId: x.id, category: 'MLA373460', values: {}, onlyThis: true });
    const clutch = async (code: string) => ((await pub(code)).attributes as { name: string; value: string }[]).find((x) => x.name === 'Tipo de embrague')?.value ?? null;

    // A una lista: las dos pedidas, y una que no existe vuelve con su motivo.
    const r = await run('save_catalog_values', { publicaciones: [a.id, b.id, 'MLA9999999999'], valores: { CLUTCH_TYPE: 'Bidisco' } });
    expect(r).toMatchObject({ guardadas: 2, no_se_pudo: 1 });
    expect(r.publicaciones.map((x: { resultado: string }) => x.resultado)).toEqual(['no_se_pudo', 'guardado', 'guardado']);
    expect(Object.keys(r)).not.toContain('datos_de_catalogo');
    expect([await clutch('MLA1'), await clutch('MLA2'), await clutch('MLA3')]).toEqual(['Bidisco', 'Bidisco', null]);
    // A todas las de un producto, con sus opciones de venta.
    const all = await run('save_catalog_values', { producto: productId, valores: { CLUTCH_TYPE: 'Monodisco' } });
    expect(all.guardadas).toBe(3);
    expect([await clutch('MLA1'), await clutch('MLA2'), await clutch('MLA3')]).toEqual(['Monodisco', 'Monodisco', 'Monodisco']);
    // Un valor que no vale: por publicación, por qué no.
    const bad = await run('save_catalog_values', { publicaciones: [a.id], valores: { CLUTCH_TYPE: 'Tridisco' } });
    expect(bad).toMatchObject({ guardadas: 0, publicaciones: [{ resultado: 'no_se_pudo', motivo: expect.stringContaining('no es una opción') }] });
  });

  it('lo único distinto es un dato que la app sacó: si el canal cambia otro, sigue para subir y no para elegir', async () => {
    const p = await pub('MLA1');
    await saveCatalogData(db, { publicationId: p.id, category: 'MLA373460', values: { INCLUDES_DISC: null } });
    // En el canal cambia otro dato, por ejemplo subido desde otra opción de la medida.
    items.MLA1.attributes!.find((a) => a.id === 'COLOR')!.value_name = 'Negro';
    items.MLA1.last_updated = '2026-11-21T10:00:00.000Z';
    await db.publication.update({ where: { id: p.id }, data: { attributes: [{ name: 'Tipo de embrague', value: 'Monodisco' }, { name: 'Condición del ítem', value: 'Nuevo' }, { name: 'Color', value: 'Negro' }] } });
    await readOne(db, { accountId, publicationId: p.id });
    expect(await state('MLA1')).toMatchObject({ draft: ['attributes'], choose: [] });
  });

  it('marca, número de pieza y origen de la ficha van con los datos de catálogo si el canal tiene otro', async () => {
    items.MLA1.attributes!.push({ id: 'ORIGIN', name: 'Origen', value_name: 'Taiwán' });
    const p = await pub('MLA1');
    await readOne(db, { accountId, publicationId: p.id });
    // La marca ya es la misma, sin importar mayúsculas: no se manda.
    await db.product.update({ where: { id: productId }, data: { brand: 'SACHS', origin: 'India', partNumber: 'PD-1' } });
    const row = (await listToPush(accountId, db)).find((r) => r.id === p.id)!;
    expect(row.draft).toEqual(['attributes']);
    expect(row.ficha.map((f) => [f.label, f.from, f.to])).toEqual([
      ['Número de pieza', null, 'PD-1'],
      ['Origen', 'Taiwán', 'India'],
    ]);
    writes.length = 0;
    const result = await pushDrafts(db, { accountId, publicationId: p.id, fields: ['attributes'], userId: null });
    expect(result).toMatchObject({ sent: ['attributes'], rejected: [], confirmed: true });
    expect(writes.map((w) => w.body)).toEqual([{ attributes: [{ id: 'PART_NUMBER', value_name: 'PD-1' }, { id: 'ORIGIN', value_name: 'India' }] }]);
    expect(result.ficha?.notTaken).toEqual([]);
    expect((await listToPush(accountId, db)).some((r) => r.id === p.id)).toBe(false);

    // Si el canal lo acepta y lo deja como estaba, lo dice.
    await db.product.update({ where: { id: productId }, data: { origin: 'Corea' } });
    const again = await pushDrafts(db, { accountId, publicationId: p.id, fields: ['attributes'], userId: null });
    expect(again.rejected).toEqual([{ field: 'attributes', message: 'Mercado Libre no tomó origen «Corea»: sigue «India».' }]);
    expect((await listToPush(accountId, db)).find((r) => r.id === p.id)?.ficha.map((f) => f.to)).toEqual(['Corea']);
  });

  it('el origen vacío en la ficha se borra en el canal; se ve como distinto antes de subir, y si el canal no lo borra lo dice', async () => {
    items.MLA1.attributes!.push({ id: 'ORIGIN', name: 'Origen', value_name: 'Argentina' });
    const p = await pub('MLA1');
    await readOne(db, { accountId, publicationId: p.id });
    // La ficha sin origen y sin marca: el origen se borra allá, la marca no se toca.
    await db.product.update({ where: { id: productId }, data: { origin: null, brand: null } });
    const row = (await listToPush(accountId, db)).find((r) => r.id === p.id)!;
    expect(row.draft).toEqual(['attributes']);
    expect(row.ficha.map((f) => [f.label, f.from, f.to])).toEqual([['Origen', 'Argentina', null]]);
    // En get_publication se ve que falta subir.
    const { loadCatalogData } = await import('@/lib/catalog-data');
    const { catalogForClaude } = await import('@/lib/mcp/catalog');
    await saveCatalogData(db, { publicationId: p.id, category: 'MLA373460', values: {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- lo que devuelve cambia según lo leído
    const view = async (): Promise<any> => catalogForClaude(await loadCatalogData(db, p.id));
    const seen = await view();
    expect(seen.campos_distintos_del_canal).toContain('ORIGIN');
    expect(seen.de_la_ficha.find((f: { campo: string }) => f.campo === 'ORIGIN')).toMatchObject({ valor: null, valor_en_el_canal: 'Argentina', distinto_del_canal: true, al_subir: 'push_catalog_data lo borra en el canal, porque la ficha lo tiene vacío' });

    writes.length = 0;
    const result = await pushDrafts(db, { accountId, publicationId: p.id, fields: ['attributes'], userId: null });
    expect(result).toMatchObject({ sent: ['attributes'], rejected: [], confirmed: true });
    expect(writes.map((w) => w.body)).toEqual([{ attributes: [{ id: 'ORIGIN', value_id: null, value_name: null }] }]);
    expect(items.MLA1.attributes!.find((a) => a.id === 'ORIGIN')?.value_name ?? null).toBeNull();
    expect((await listToPush(accountId, db)).some((r) => r.id === p.id)).toBe(false);
    expect((await view()).campos_distintos_del_canal).not.toContain('ORIGIN');

    // El canal acepta el pedido y deja el origen: lo dice con el motivo.
    items.MLA1.attributes!.find((a) => a.id === 'ORIGIN')!.value_name = 'Fijo';
    items.MLA1.last_updated = '2026-11-30T10:00:00.000Z';
    await readOne(db, { accountId, publicationId: p.id });
    const again = await pushDrafts(db, { accountId, publicationId: p.id, fields: ['attributes'], userId: null });
    expect(again.rejected).toEqual([{ field: 'attributes', message: 'Mercado Libre aceptó el pedido pero no borró origen: sigue «Fijo». La categoría no deja vaciarlo, o el dato viene del catálogo de Mercado Libre.' }]);
  });

  it('un título aprobado que no llegó al canal se avisa en las herramientas, en Por subir y en search_catalog, y deja de avisarse al subirlo', async () => {
    // El canal tiene el título viejo. Datos inventados.
    items.MLA3381569380 = { title: 'Bomba Agua Vieja', description: 'Texto.', sold: 0, last_updated: '2026-11-10T10:00:00.000Z' };
    const p = await db.publication.create({ data: { productId, storeId, externalId: 'MLA3381569380', title: 'Bomba Agua Vieja', attributes: [] } });
    await readOne(db, { accountId, publicationId: p.id });
    await db.user.create({ data: { id: 'u-titulo', email: 'titulo@ejemplo.com', name: 'Persona de prueba', isAdmin: true } });
    const ctx: McpContext = { db, userId: 'u-titulo', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    const { WRITE_TOOLS } = await import('@/lib/mcp/write-tools');
    const { READ_TOOLS } = await import('@/lib/mcp/read-tools');
    const { PUSH_TOOLS } = await import('@/lib/mcp/push-tools');
    const tools = [...WRITE_TOOLS, ...READ_TOOLS, ...PUSH_TOOLS];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (name: string, args: Record<string, unknown>): Promise<any> => {
      const t = tools.find((x) => x.name === name)!;
      return t.run(ctx, t.input.parse({ cuenta: 'prueba', ...args }));
    };

    const approved = await run('approve_title', { publicacion: 'MLA3381569380', titulo: 'Bomba De Agua Fiat Uno Palio 1.4' });
    expect(approved.aviso).toBe('Falta subir el título con push_titles: en el canal sigue «Bomba Agua Vieja». Quedó una nota en la publicación.');
    expect((await db.publicationNote.findFirstOrThrow({ where: { publicationId: p.id } })).text).toContain('salió del paso Título sin subirse al canal');

    const expected = { titulo_aprobado: 'Bomba De Agua Fiat Uno Palio 1.4', titulo_en_el_canal: 'Bomba Agua Vieja' };
    expect((await run('get_publication', { publicacion: 'MLA3381569380' })).titulo_sin_subir).toMatchObject({ aviso: expect.stringContaining('push_titles'), ...expected });
    const workspace = await run('get_title_workspace', { publicacion: 'MLA3381569380' });
    expect(Object.keys(workspace)[0]).toBe('titulo_sin_subir');
    expect(workspace.titulo_sin_subir).toMatchObject(expected);
    const search = await run('search_catalog', { titulo_sin_subir: true });
    expect(search.publicaciones.map((x: { codigo: string }) => x.codigo)).toEqual(['MLA3381569380']);
    expect(search.publicaciones[0].titulo_sin_subir).toMatchObject({ estado: 'sin subir', ...expected });
    const row = (await listToPush(accountId, db)).find((r) => r.id === p.id)!;
    expect(row).toMatchObject({ titleAlert: 'Título aprobado sin subir', draft: expect.arrayContaining(['title']) });

    // Al subirlo, el aviso desaparece de todos lados.
    const pushed = await run('push_titles', { publicaciones: ['MLA3381569380'] });
    expect(pushed.subidas[0]).toMatchObject({ resultado: 'subido', confirmado_en_el_canal: true });
    expect(items.MLA3381569380.title).toBe('Bomba De Agua Fiat Uno Palio 1.4');
    expect((await run('get_publication', { publicacion: 'MLA3381569380' })).titulo_sin_subir).toBeUndefined();
    expect((await run('get_title_workspace', { publicacion: 'MLA3381569380' })).titulo_sin_subir).toBeUndefined();
    expect((await run('search_catalog', { titulo_sin_subir: true })).publicaciones).toEqual([]);
    expect((await listToPush(accountId, db)).find((r) => r.id === p.id)).toBeUndefined();

    // Si el canal lo rechaza, no es "sin subir" sino rechazado, con el motivo.
    const sold = await pub('MLA3');
    await db.titleApproval.create({ data: { publicationId: sold.id, outcome: 'WRITTEN', before: 'Pistones Tico', title: 'Pistones Daewoo Tico 0.8' } });
    await db.publication.update({ where: { id: sold.id }, data: { title: 'Pistones Daewoo Tico 0.8' } });
    await pushDrafts(db, { accountId, publicationId: sold.id, fields: ['title'], userId: null });
    const rejected = (await run('get_publication', { publicacion: sold.id })).titulo_sin_subir;
    expect(rejected).toMatchObject({ aviso: 'Título aprobado rechazado por el canal', motivo_del_rechazo: expect.stringContaining('bloqueado porque la publicación tiene ventas') });
    expect((await listToPush(accountId, db)).find((r) => r.id === sold.id)?.titleAlert).toMatch(/^Título rechazado por el canal: /);
  });

  // ───────────────────────────── Precio ─────────────────────────────

  /** Decide el precio, con el costo cargado en el producto. */
  async function decide(publicationId: string, listPrice: number, extra: Partial<Parameters<typeof savePriceDecision>[1]> = {}) {
    const { productId: id } = await db.publication.findUniqueOrThrow({ where: { id: publicationId }, select: { productId: true } });
    await db.product.update({ where: { id }, data: { replacementCost: 100_000 } });
    return savePriceDecision(db, { accountId, publicationId, userId: null, listPrice, discountPct: 0, plan: 0, overrides: {}, confirmBelowMin: false, ...extra });
  }

  it('la primera lectura toma el precio del canal, y una copia de antes del precio no muestra cambios', async () => {
    expect(Number((await pub('MLA1')).price)).toBe(100);
    const p = await pub('MLA1');
    // Una copia leída antes de que el precio se comparara: sin su huella.
    const strip = (raw: unknown) => Object.fromEntries(Object.entries(raw as Record<string, string>).filter(([k]) => !['price', 'installments', 'discount'].includes(k)));
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { fingerprints: strip(p.channelCopy!.fingerprints), agreed: strip(p.channelCopy!.agreed) } });
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
  });

  it('el precio decidido queda para subir y se sube; con medidas, en cada una', async () => {
    const p = await pub('MLA1');
    const saved = await decide(p.id, 260_000);
    expect(saved.simulation.finalPrice).toBe(260_000);
    expect(Number((await pub('MLA1')).price)).toBe(260_000);
    // Sin cuotas ni descuento, como ya estaba en el canal: solo cambia el precio.
    expect((await state('MLA1')).draft).toEqual(['price']);
    expect(await db.priceDecision.findFirst({ where: { publicationId: p.id } })).toMatchObject({ installments: 0, belowMinConfirmed: false });
    // Con el costo del producto.
    expect(Number((await db.priceDecision.findFirstOrThrow({ where: { publicationId: p.id } })).cost)).toBe(100_000);

    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result).toEqual({ sent: ['price'], rejected: [], confirmed: true, campaigns: [] });
    expect(writes.map((w) => w.body)).toEqual([{ price: 260_000 }]);
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
    expect(await db.channelSyncChange.findFirst({ where: { publicationId: p.id, kind: 'SENT' } })).toMatchObject({ field: 'price', after: '260000' });

    // Con medidas, Mercado Libre pide el precio en cada una.
    items.MLA2.variations = [
      { id: 11, price: 100 },
      { id: 12, price: 100 },
    ];
    const p2 = await pub('MLA2');
    await decide(p2.id, 260_000);
    writes.length = 0;
    expect((await pushDrafts(db, { accountId, publicationId: p2.id, userId: null })).sent).toEqual(['price']);
    expect(writes.map((w) => w.body)).toEqual([{ variations: [{ id: 11, price: 260_000 }, { id: 12, price: 260_000 }] }]);
  });

  // ───────────────────────────── Cuotas y descuento ─────────────────────────────

  const promoWrites = () => writes.filter((w) => w.path.startsWith('/seller-promotions')).map((w) => `${w.method} ${(w.body as { deal_price?: number } | null)?.deal_price ?? ''}`.trim());

  /** Decide 260.000 con 3 cuotas y 10 % de descuento, y lo sube. */
  async function uploadDiscount() {
    const p = await pub('MLA1');
    await decide(p.id, 260_000, { discountPct: 10, plan: 3 });
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    writes.length = 0;
    return { p, result };
  }

  it('las cuotas y el descuento decididos quedan para subir y se suben después del precio', async () => {
    const p = await pub('MLA1');
    // Lo que se leyó del canal: Clásica, sin cuotas ni descuento.
    expect(p).toMatchObject({ installments: 0 });
    expect(Number(p.discount)).toBe(0);
    await decide(p.id, 260_000, { discountPct: 10, plan: 3 });
    expect((await state('MLA1')).draft).toEqual(['price', 'installments', 'discount']);

    const started = Date.now();
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result).toEqual({ sent: ['price', 'installments', 'discount'], rejected: [], confirmed: true, campaigns: [] });
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      'PUT /items/MLA1',
      'POST /items/MLA1/listing_type',
      'PUT /items/MLA1',
      'POST /seller-promotions/items/MLA1',
    ]);
    expect(writes[1].body).toEqual({ id: 'gold_pro' });
    expect(writes[2].body).toEqual({ tags: ['3x_campaign'] });
    expect(writes[3].body).toMatchObject({ promotion_type: 'PRICE_DISCOUNT', deal_price: 234_000 });
    // La lectura de confirmación ya ve las 3 cuotas y el descuento.
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
    const after = await pub('MLA1');
    expect(Number(after.channelCopy!.discount)).toBe(10);
    expect(after.channelCopy!.installments).toBe(3);
    // Dura unos 14 días, y queda anotado cuándo se subió.
    const days = (after.channelCopy!.discountUntil!.getTime() - started) / 86_400_000;
    expect(days).toBeGreaterThan(12.9);
    expect(days).toBeLessThan(14.01);
    expect(after.channelCopy!.discountSentAt).not.toBeNull();
    const sent = await db.channelSyncChange.findMany({ where: { publicationId: p.id, kind: 'SENT' }, orderBy: { createdAt: 'asc' } });
    expect(sent.map((c) => [c.field, c.after])).toEqual([
      ['price', '260000'],
      ['installments', '3'],
      ['discount', '10'],
    ]);
  });

  it('si cambia el precio, el descuento que ya estaba se vuelve a subir sobre el precio nuevo', async () => {
    const { p } = await uploadDiscount();
    await decide(p.id, 280_000, { discountPct: 10, plan: 3 });
    expect((await state('MLA1')).draft).toEqual(['price']);
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result.sent).toEqual(['price', 'discount']);
    expect(promoWrites()).toEqual(['POST 252000']);
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
  });

  it('un descuento que el canal no acepta queda con su motivo, y uno fuera de lo que acepta no se guarda', async () => {
    const p = await pub('MLA1');
    await expect(decide(p.id, 260_000, { discountPct: 3 })).rejects.toThrow('Mercado Libre acepta descuentos de 5 a 80 %, o sin descuento.');
    items.MLA1.dealRejected = 'The seller reputation is not green';
    await decide(p.id, 260_000, { discountPct: 10 });
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result.sent).toEqual(['price']);
    expect(result.rejected).toEqual([{ field: 'discount', message: 'Mercado Libre no aceptó el descuento: The seller reputation is not green' }]);
    expect((await state('MLA1')).rejected).toHaveLength(1);
  });

  it('un descuento candidato no se toma como puesto, y si al sacarlo ya no está, se pone el nuevo igual', async () => {
    // Sin descuento: el canal la muestra como candidata y no hay nada que sacar.
    const { p } = await uploadDiscount();
    expect((await pub('MLA1')).channelCopy!.discountUntil).not.toBeNull();
    // El canal dice que tiene uno, pero al sacarlo no lo encuentra.
    items.MLA1.deal = null;
    items.MLA1.dealStale = true;
    await decide(p.id, 260_000, { discountPct: 8, plan: 3 });
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result).toMatchObject({ sent: ['discount'], rejected: [] });
    expect(promoWrites()).toEqual(['DELETE', 'POST 239200']);
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
  });

  it('lee lo que acepta el canal para el descuento y, si lo rechaza por chico, dice hasta qué precio acepta', async () => {
    const p = await pub('MLA1');
    const nueva = await db.publication.create({ data: { productId, storeId, title: 'Sin publicar', attributes: [], price: 99_000 } });
    items.MLA1.dealMaxPrice = 240_000;
    items.MLA1.campaigns = [
      { id: 'P-MLA9', type: 'DEAL', status: 'candidate', price: 0, original_price: 100, name: 'Hot Sale', finish_date: '2026-11-10T23:59:59-03:00' },
      { id: 'P-MLA8', type: 'SMART', status: 'started', price: 90, original_price: 100, meli_percentage: 4, seller_percentage: 6 },
    ];
    const r = await readPromotions(db, { accountId, publicationIds: [p.id, nueva.id] });
    if (!r.ok) throw new Error(r.error);
    expect(r.unpublished).toBe(1);
    expect(r.read).toHaveLength(1);
    expect(r.read[0]).toMatchObject({ publicationId: p.id, externalId: 'MLA1', promotions: { listPrice: 100, discount: { minPrice: 20, maxPrice: 240_000, suggestedPrice: 88 }, current: null } });
    expect(r.read[0].promotions.campaigns.map((c) => [c.kind, c.status])).toEqual([
      ['Co-fondeada automática', 'active'],
      ['Campaña tradicional', 'invited'],
    ]);
    // No es de la cuenta.
    expect(await readPromotions(db, { accountId, publicationIds: ['otra'] })).toEqual({ ok: false, error: 'La publicación no es de esta cuenta.' });
    // Claude lo ve igual en el paso Precio.
    process.env.DATABASE_URL ??= url;
    const { PRICE_TOOLS } = await import('@/lib/mcp/price-tools');
    const tool = PRICE_TOOLS.find((t) => t.name === 'get_price_step')!;
    await db.user.create({ data: { id: 'u2', name: 'Persona', email: 'persona2@example.com' } });
    const ctx: McpContext = { db, userId: 'u2', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const step: any = await tool.run(ctx, tool.input.parse({ cuenta: 'prueba', publicacion: p.id }));
    expect(step.pestanas[0].lo_que_acepta_el_canal).toMatchObject({
      descuento_propio: { se_puede: true, precio_con_descuento_desde: 20, precio_con_descuento_hasta: 240_000 },
      campanas: [
        expect.objectContaining({ tipo: 'Co-fondeada automática', pone_el_canal_pct: 4, medidas: [expect.objectContaining({ publicacion: 'MLA1', estado: 'esta_adentro' })] }),
        expect.objectContaining({ nombre: 'Hot Sale', hasta: '2026-11-11T02:59:59.000Z', medidas: [expect.objectContaining({ estado: 'la_invitan' })] }),
      ],
    });
    // Solo lee: no cambia nada en el canal.
    expect(writes).toEqual([]);

    // Con 5 % el comprador pagaría 247.000: lo rechaza, con el máximo en el motivo.
    await decide(p.id, 260_000, { discountPct: 5, plan: 3 });
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result.sent).toEqual(['price', 'installments']);
    expect(result.rejected).toEqual([
      {
        field: 'discount',
        message: `Mercado Libre no acepta este descuento porque le parece chico para los precios que tuvo la publicación. El precio con descuento tiene que ser de ${formatPrice(240_000)} o menos.`,
      },
    ]);
  });

  // ───────────────────────────── Campañas ─────────────────────────────

  /** Por subir de la cuenta. Su módulo se conecta a la base al cargarse: se carga con la de prueba. */
  async function listToPush(id: string, base: PrismaClient) {
    process.env.DATABASE_URL ??= url;
    return (await import('@/lib/queries/sync')).listToPush(id, base);
  }

  /** Una invitación a una tradicional, una a una co-fondeada automática, una en la que está y una que se maneja en el canal. */
  function withCampaigns() {
    items.MLA1.campaigns = [
      { id: 'P-DEAL', type: 'DEAL', status: 'candidate', price: 0, original_price: 100, name: 'Semana del repuesto' },
      { id: 'P-SMART', type: 'SMART', status: 'candidate', price: 80, original_price: 100, meli_percentage: 5, seller_percentage: 15, name: 'Compartida' },
      { id: 'P-SMART2', type: 'SMART', status: 'started', ref_id: 'OFFER-MLA1-9', price: 85, original_price: 100, meli_percentage: 5, seller_percentage: 10, name: 'Compartida vieja' },
      { id: 'P-VOL', type: 'VOLUME', status: 'candidate', price: 0, name: '3x2' },
    ];
    items.MLA1.campaignDetails = {
      'P-DEAL': { id: 'MLA1', status: 'candidate', price: 0, original_price: 100, min_discounted_price: 50, max_discounted_price: 90, suggested_discounted_price: 85 },
      'P-SMART': { id: 'MLA1', status: 'candidate', offer_id: 'CANDIDATE-MLA1-7', price: 80, original_price: 100, meli_percentage: 5, seller_percentage: 15 },
    };
  }

  it('lee cómo sumarse a cada campaña: eligiendo el precio, aceptando, o solo desde el canal', async () => {
    const p = await pub('MLA1');
    withCampaigns();
    const r = await readPromotions(db, { accountId, publicationIds: [p.id] });
    if (!r.ok) throw new Error(r.error);
    const byName = Object.fromEntries(r.read[0].promotions.campaigns.map((c) => [c.name, c]));
    expect(byName['Semana del repuesto']).toMatchObject({ status: 'invited', join: 'price', canLeave: false, pausesOwnDiscount: true, range: { minPrice: 50, maxPrice: 90, suggestedPrice: 85 } });
    expect(byName['Compartida']).toMatchObject({ status: 'invited', join: 'accept', range: null, channelPct: 5, sellerPct: 15 });
    expect(byName['Compartida vieja']).toMatchObject({ status: 'active', join: null, canLeave: true });
    expect(byName['3x2']).toMatchObject({ join: null, canLeave: false });
    // La co-fondeada guarda el código de la oferta para sumarse.
    expect(byName['Compartida'].ref).toContain('CANDIDATE-MLA1-7');
    expect(r.pending).toEqual([]);
    // Solo lee.
    expect(writes).toEqual([]);
  });

  it('desde el Pipeline, sumarse y salir quedan en Por subir y se mandan con los demás cambios', async () => {
    const p = await pub('MLA1');
    withCampaigns();
    const read = await readPromotions(db, { accountId, publicationIds: [p.id] });
    if (!read.ok) throw new Error(read.error);
    const ref = (name: string) => read.read[0].promotions.campaigns.find((c) => c.name === name)!.ref!;
    await db.user.create({ data: { id: 'u3', name: 'Persona', email: 'persona3@example.com' } });
    await queueCampaign(db, { accountId, publicationId: p.id, userId: 'u3', choice: { action: 'join', ref: ref('Semana del repuesto'), name: 'Semana del repuesto', kind: 'Campaña tradicional', price: 85 } });
    await queueCampaign(db, { accountId, publicationId: p.id, userId: 'u3', choice: { action: 'join', ref: ref('Compartida'), name: 'Compartida', kind: 'Co-fondeada automática', price: null } });
    await queueCampaign(db, { accountId, publicationId: p.id, userId: 'u3', choice: { action: 'leave', ref: ref('Compartida vieja'), name: 'Compartida vieja', kind: 'Co-fondeada automática', price: null } });
    // Nada llegó al canal todavía.
    expect(writes).toEqual([]);
    const row = (await listToPush(accountId, db)).find((x) => x.id === p.id)!;
    expect(row.draft).toEqual([]);
    expect(row.campaigns.map((c) => c.text)).toEqual([
      `Sumarse a Semana del repuesto (Campaña tradicional), el comprador paga ${formatPrice(85)}`,
      'Sumarse a Compartida (Co-fondeada automática)',
      'Salir de Compartida vieja (Co-fondeada automática)',
    ]);

    // Se suben con el botón de Por subir.
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: 'u3' });
    expect(result.campaigns).toEqual([
      { ref: ref('Semana del repuesto'), name: 'Semana del repuesto', kind: 'Campaña tradicional', action: 'join', price: 85, ok: true },
      { ref: ref('Compartida'), name: 'Compartida', kind: 'Co-fondeada automática', action: 'join', price: null, ok: true },
      { ref: ref('Compartida vieja'), name: 'Compartida vieja', kind: 'Co-fondeada automática', action: 'leave', price: null, ok: true },
    ]);
    expect(writes.map((w) => w.body)).toEqual([{ promotion_id: 'P-DEAL', promotion_type: 'DEAL', deal_price: 85 }, { promotion_id: 'P-SMART', promotion_type: 'SMART', offer_id: 'CANDIDATE-MLA1-7' }, null]);
    expect(urls[2]).toBe('DELETE /seller-promotions/items/MLA1?promotion_type=SMART&promotion_id=P-SMART2&offer_id=OFFER-MLA1-9&app_version=v2');
    expect(await db.campaignRequest.count()).toBe(0);
    // En el Registro, a nombre de la persona.
    const logged = await db.channelSyncChange.findMany({ where: { publicationId: p.id, field: 'campaign' }, orderBy: { id: 'asc' } });
    expect(logged.map((c) => [c.kind, c.after, c.userId])).toEqual([
      ['SENT', `Sumarse a Semana del repuesto (Campaña tradicional), el comprador paga ${formatPrice(85)}`, 'u3'],
      ['SENT', 'Sumarse a Compartida (Co-fondeada automática)', 'u3'],
      ['SENT', 'Salir de Compartida vieja (Co-fondeada automática)', 'u3'],
    ]);
    expect((await listToPush(accountId, db)).find((x) => x.id === p.id)).toBeUndefined();
  });

  it('si el canal no acepta sumarla, el pedido queda en Por subir con el motivo; se puede sacar sin mandarlo', async () => {
    const p = await pub('MLA1');
    withCampaigns();
    items.MLA1.campaignRejected = 'The seller reputation is not green';
    const read = await readPromotions(db, { accountId, publicationIds: [p.id] });
    if (!read.ok) throw new Error(read.error);
    const c = read.read[0].promotions.campaigns.find((x) => x.name === 'Compartida')!;
    const queued = await queueCampaign(db, { accountId, publicationId: p.id, userId: null, choice: { action: 'join', ref: c.ref!, name: 'Compartida', kind: c.kind, price: null } });
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    // Con la respuesta completa del canal, para entender rechazos que no se conocen.
    const rejection = 'Mercado Libre no aceptó la campaña: The seller reputation is not green Respuesta completa: {"message":"The seller reputation is not green","cause":[]}';
    expect(result.campaigns).toEqual([expect.objectContaining({ name: 'Compartida', action: 'join', ok: false, message: rejection })]);
    const row = (await listToPush(accountId, db)).find((x) => x.id === p.id)!;
    expect(row.campaigns).toEqual([{ id: queued.id, ref: queued.ref, name: 'Compartida', text: 'Sumarse a Compartida (Co-fondeada automática)', rejection }]);
    expect(await db.channelSyncChange.findFirst({ where: { publicationId: p.id, field: 'campaign' } })).toMatchObject({ kind: 'REJECTED' });
    await cancelCampaign(db, { accountId, requestId: queued.id });
    expect(await db.campaignRequest.count()).toBe(0);
    await expect(cancelCampaign(db, { accountId, requestId: queued.id })).rejects.toThrow('ya no está en Por subir');
  });

  it('desde la página de la publicación se manda en el momento', async () => {
    const p = await pub('MLA1');
    withCampaigns();
    const read = await readPromotions(db, { accountId, publicationIds: [p.id] });
    if (!read.ok) throw new Error(read.error);
    const deal = read.read[0].promotions.campaigns.find((x) => x.name === 'Semana del repuesto')!;
    // Lo que había quedado pedido para esa campaña deja de estarlo.
    await queueCampaign(db, { accountId, publicationId: p.id, userId: null, choice: { action: 'join', ref: deal.ref!, name: 'Semana del repuesto', kind: deal.kind, price: 80 } });
    const r = await sendCampaignNow(db, { accountId, publicationId: p.id, userId: null, choice: { action: 'join', ref: deal.ref!, name: 'Semana del repuesto', kind: deal.kind, price: 88 } });
    expect(r).toEqual({ ok: true });
    expect(writes.map((w) => w.body)).toEqual([{ promotion_id: 'P-DEAL', promotion_type: 'DEAL', deal_price: 88 }]);
    expect(await db.campaignRequest.count()).toBe(0);
    // Ahora está adentro: se puede salir.
    const again = await readPromotions(db, { accountId, publicationIds: [p.id] });
    if (!again.ok) throw new Error(again.error);
    expect(again.read[0].promotions.campaigns.find((x) => x.name === 'Semana del repuesto')).toMatchObject({ status: 'active', canLeave: true, price: 88 });
    // Un rechazo vuelve con su motivo y queda en el Registro.
    items.MLA1.campaignRejected = 'Campaign finished';
    const smart = again.read[0].promotions.campaigns.find((x) => x.name === 'Compartida')!;
    expect(await sendCampaignNow(db, { accountId, publicationId: p.id, userId: null, choice: { action: 'join', ref: smart.ref!, name: 'Compartida', kind: smart.kind, price: null } })).toEqual({
      ok: false,
      error: expect.stringContaining('Mercado Libre no aceptó la campaña: Campaign finished'),
    });
    expect(await db.channelSyncChange.count({ where: { publicationId: p.id, field: 'campaign', kind: 'REJECTED' } })).toBe(1);
  });

  it('Claude ve cómo sumarse, deja pedido sumarse con un precio que entre y push_prices lo manda', async () => {
    process.env.DATABASE_URL ??= url;
    const { PRICE_TOOLS } = await import('@/lib/mcp/price-tools');
    const tool = (name: string) => PRICE_TOOLS.find((t) => t.name === name)!;
    await db.user.create({ data: { id: 'u4', name: 'Persona', email: 'persona4@example.com' } });
    const ctx: McpContext = { db, userId: 'u4', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (name: string, args: Record<string, unknown>): Promise<any> => tool(name).run(ctx, tool(name).input.parse(args));
    expect(tool('choose_campaign')).toMatchObject({ section: 'pipeline', readOnly: false, destructive: false });
    const p = await pub('MLA1');
    withCampaigns();
    const step = await run('get_price_step', { cuenta: 'prueba', publicacion: p.id });
    const campaigns = step.pestanas[0].lo_que_acepta_el_canal.campanas;
    const deal = campaigns.find((c: { nombre: string }) => c.nombre === 'Semana del repuesto');
    expect(deal).toMatchObject({ frena_el_descuento_propio: true, medidas: [{ estado: 'la_invitan', como_sumarse: 'eligiendo_el_precio', precio_que_acepta: { desde: 50, hasta: 90, sugerido: 85 } }] });
    // Sin familia, no hay estado por medida ni familia partida.
    expect(deal).not.toHaveProperty('estado_por_medida');
    expect(step).not.toHaveProperty('familia_partida');
    expect(campaigns.find((c: { nombre: string }) => c.nombre === '3x2').medidas[0]).toMatchObject({ como_sumarse: 'desde_el_canal' });
    expect(campaigns.find((c: { nombre: string }) => c.nombre === 'Compartida vieja').medidas[0]).toMatchObject({ estado: 'esta_adentro', se_puede_salir: true });

    // Un precio fuera de lo que acepta no queda pedido.
    await expect(run('choose_campaign', { cuenta: 'prueba', publicacion: p.id, campana: deal.campana, accion: 'sumarse', precio: 95 })).rejects.toThrow('Es más alto de lo que acepta el canal.');
    await expect(run('choose_campaign', { cuenta: 'prueba', publicacion: p.id, campana: 'otra', accion: 'sumarse' })).rejects.toThrow('ya no aparece');
    const chosen = await run('choose_campaign', { cuenta: 'prueba', publicacion: p.id, campana: deal.campana, accion: 'sumarse', precio: 85 });
    expect(chosen).toMatchObject({
      en_por_subir: `Sumarse a Semana del repuesto (Campaña tradicional), el comprador paga ${formatPrice(85)}`,
      publicacion: 'MLA1',
      aviso_descuento: expect.stringContaining('frena el descuento propio'),
    });
    expect(writes).toEqual([]);
    // get_price_step lo muestra pedido.
    const after = await run('get_price_step', { cuenta: 'prueba', publicacion: p.id });
    expect(after.pestanas[0].lo_que_acepta_el_canal.campanas.find((c: { nombre: string }) => c.nombre === 'Semana del repuesto').medidas[0].en_por_subir).toContain('Sumarse');

    // push_prices lo manda, aunque no haya precio por subir, y vuelve a consultar al canal: ya está adentro.
    const pushed = await run('push_prices', { cuenta: 'prueba' });
    expect(pushed.subidas).toEqual([
      expect.objectContaining({
        publicacion: 'MLA1',
        se_mando: { campanas: [`Sumarse a Semana del repuesto (Campaña tradicional), el comprador paga ${formatPrice(85)}`] },
        resultado: 'subido',
        subio: [],
        campanas: [{ campana: 'Semana del repuesto', accion: 'sumarse', resultado: 'hecho', estado_en_el_canal: 'activa' }],
        confirmado_en_el_canal: true,
      }),
    ]);
    expect(pushed.subidas[0].aviso).toBeUndefined();
    expect(writes.map((w) => w.body)).toEqual([{ promotion_id: 'P-DEAL', promotion_type: 'DEAL', deal_price: 85 }]);
  });

  /** MLA1 y MLA2 como dos medidas de una familia, STD y 0,50, las dos invitadas a la misma campaña, cada una con su rango. */
  async function familyWithCampaigns() {
    withCampaigns();
    await db.productVariant.createMany({ data: [{ productId, measure: 'STD', position: 0 }, { productId, measure: '0,50', position: 1 }] });
    const [p1, p2] = [await pub('MLA1'), await pub('MLA2')];
    await db.publication.update({ where: { id: p1.id }, data: { variantKey: variantKey({ sku: null, measure: 'STD' }) } });
    await db.publication.update({ where: { id: p2.id }, data: { variantKey: variantKey({ sku: null, measure: '0,50' }) } });
    await db.listingFamily.create({ data: { storeId, productId, channelFamilyId: 'FAM-C', leadId: p1.id, members: { connect: [{ id: p1.id }, { id: p2.id }] } } });
    items.MLA2.campaigns = [{ id: 'P-DEAL', type: 'DEAL', status: 'candidate', price: 0, original_price: 100, name: 'Semana del repuesto' }];
    items.MLA2.campaignDetails = { 'P-DEAL': { id: 'MLA2', status: 'candidate', price: 0, original_price: 100, min_discounted_price: 50, max_discounted_price: 80, suggested_discounted_price: 75 } };
    return [p1, p2];
  }

  it('en una familia, la campaña se pide para cada medida con su propio rango; la que no entra lo dice; push_prices sube las dos', async () => {
    process.env.DATABASE_URL ??= url;
    const { PRICE_TOOLS } = await import('@/lib/mcp/price-tools');
    const tool = (name: string) => PRICE_TOOLS.find((t) => t.name === name)!;
    await db.user.create({ data: { id: 'u7', name: 'Persona', email: 'persona7@example.com' } });
    const ctx: McpContext = { db, userId: 'u7', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (name: string, args: Record<string, unknown>): Promise<any> => tool(name).run(ctx, tool(name).input.parse(args));
    const [p1, p2] = await familyWithCampaigns();

    const step = await run('get_price_step', { cuenta: 'prueba', publicacion: p1.id });
    const deal = step.pestanas[0].lo_que_acepta_el_canal.campanas.find((c: { nombre: string }) => c.nombre === 'Semana del repuesto');
    expect(deal).toMatchObject({
      estado_por_medida: 'STD: la invitan · 0,50: la invitan',
      medidas: [
        { publicacion: 'MLA1', medida: 'STD', estado: 'la_invitan', precio_que_acepta: { desde: 50, hasta: 90 } },
        { publicacion: 'MLA2', medida: '0,50', estado: 'la_invitan', precio_que_acepta: { desde: 50, hasta: 80 } },
      ],
    });
    // La Compartida solo invita a la STD.
    expect(step.pestanas[0].lo_que_acepta_el_canal.campanas.find((c: { nombre: string }) => c.nombre === 'Compartida').medidas[1]).toMatchObject({ medida: '0,50', estado: 'no_la_invitan' });
    // La Compartida vieja tiene solo a la STD adentro: la familia está partida.
    expect(step.familia_partida).toEqual(['Compartida vieja: STD adentro, 0,50 no la invitan']);

    // A $ 85 la 0,50 no entra: queda pedida solo la STD, y lo avisa.
    const chosen = await run('choose_campaign', { cuenta: 'prueba', publicacion: p1.id, campana: deal.campana, accion: 'sumarse', precio: 85 });
    expect(chosen.medidas).toEqual([
      { publicacion: 'MLA1', medida: 'STD', resultado: 'pedido' },
      { publicacion: 'MLA2', medida: '0,50', resultado: 'no_entra', motivo: `Medida 0,50: Es más alto de lo que acepta el canal. Acepta de ${formatPrice(50)} a ${formatPrice(80)}.` },
    ]);
    expect(chosen.aviso).toContain('la familia va a quedar partida en Semana del repuesto');
    // A $ 75 entran las dos, cada una con su pedido.
    const both = await run('choose_campaign', { cuenta: 'prueba', publicacion: p2.id, campana: deal.campana, accion: 'sumarse', precio: 75 });
    expect(both.medidas.map((m: { resultado: string }) => m.resultado)).toEqual(['pedido', 'pedido']);
    expect(both).not.toHaveProperty('aviso');
    const requests = await db.campaignRequest.findMany();
    expect(new Map(requests.map((r) => [r.publicationId, Number(r.price)]))).toEqual(new Map([[p1.id, 75], [p2.id, 75]]));
    expect(writes).toEqual([]);

    // Varias opciones en una sola llamada, cada una con su precio y su resultado.
    await db.campaignRequest.deleteMany();
    const many = await run('choose_campaign', {
      cuenta: 'prueba',
      publicacion: p1.id,
      campana: deal.campana,
      accion: 'sumarse',
      opciones: [
        { publicacion: p1.id, precio: 85 },
        { publicacion: p2.id, precio: 70 },
      ],
    });
    expect(many.opciones.map((o: { publicacion: string; resultado: string; precio?: number }) => [o.publicacion, o.resultado, o.precio])).toEqual([
      ['MLA1', 'pedido', 85],
      ['MLA2', 'pedido', 70],
    ]);
    expect(many.en_por_subir).toBe(2);
    expect(new Map((await db.campaignRequest.findMany()).map((r) => [r.publicationId, Number(r.price)]))).toEqual(new Map([[p1.id, 85], [p2.id, 70]]));
    // Una que no entra lo dice sin frenar a las demás.
    const some = await run('choose_campaign', { cuenta: 'prueba', publicacion: p1.id, campana: deal.campana, accion: 'sumarse', opciones: [{ publicacion: p1.id, precio: 80 }, { publicacion: p2.id, precio: 85 }] });
    expect(some.opciones.map((o: { resultado: string }) => o.resultado)).toEqual(['pedido', 'no_entra']);
    expect(some.opciones[1].motivo).toContain('Es más alto de lo que acepta el canal');
    // Una opción de venta que no es la principal se pide sola, con su precio: las demás no vuelven como otro_precio.
    await db.publication.update({ where: { id: p2.id }, data: { mainOptionId: p1.id } });
    const option = await run('choose_campaign', { cuenta: 'prueba', publicacion: p2.id, campana: deal.campana, accion: 'sumarse', precio: 75 });
    expect(option.opciones).toEqual([expect.objectContaining({ publicacion: 'MLA2', resultado: 'pedido', precio: 75 })]);
    await db.publication.update({ where: { id: p2.id }, data: { mainOptionId: null } });
    await db.campaignRequest.deleteMany();
    await run('choose_campaign', { cuenta: 'prueba', publicacion: p2.id, campana: deal.campana, accion: 'sumarse', precio: 75 });
    expect(writes).toEqual([]);

    // push_prices con una sola medida sube las dos, cada una con su medida. El canal rechaza la 0,50: la familia queda partida.
    items.MLA2.campaignRejected = 'Item is not eligible';
    const pushed = await run('push_prices', { cuenta: 'prueba', publicaciones: [p1.id] });
    expect(pushed.subidas).toEqual([
      expect.objectContaining({ publicacion: 'MLA1', medida: 'STD', resultado: 'subido', campanas: [{ campana: 'Semana del repuesto', accion: 'sumarse', resultado: 'hecho', estado_en_el_canal: 'activa' }] }),
      expect.objectContaining({ publicacion: 'MLA2', medida: '0,50', resultado: 'rechazado', campanas: [expect.objectContaining({ campana: 'Semana del repuesto', resultado: 'rechazado', motivo: expect.stringContaining('Item is not eligible') })] }),
    ]);
    expect(writes.map((w) => `${w.method} ${w.path} ${(w.body as { deal_price?: number }).deal_price}`)).toEqual(['POST /seller-promotions/items/MLA1 75', 'POST /seller-promotions/items/MLA2 75']);
    // Solo avisa de las campañas que se mandaron.
    expect(pushed.familia_partida).toEqual(['Semana del repuesto: STD adentro, 0,50 la invitan']);
    expect(pushed.aviso_familia).toBeTruthy();
    const after = await run('get_price_step', { cuenta: 'prueba', publicacion: p1.id });
    expect(after.pestanas[0].lo_que_acepta_el_canal.campanas.find((c: { nombre: string }) => c.nombre === 'Semana del repuesto')).toMatchObject({
      estado_por_medida: 'STD: adentro · 0,50: la invitan',
      familia_partida: true,
    });
    expect(after.familia_partida).toEqual(['Semana del repuesto: STD adentro, 0,50 la invitan', 'Compartida vieja: STD adentro, 0,50 no la invitan']);

    // Con la 0,50 aceptada, las dos quedan adentro y ya no está partida.
    items.MLA2.campaignRejected = undefined;
    await run('choose_campaign', { cuenta: 'prueba', publicacion: p1.id, campana: deal.campana, accion: 'sumarse', precio: 75 });
    const again = await run('push_prices', { cuenta: 'prueba', publicaciones: [p2.id] });
    expect(again.subidas.map((x: { medida: string; resultado: string }) => [x.medida, x.resultado])).toEqual([['0,50', 'subido']]);
    expect(again.salteadas).toEqual([{ publicacion: 'MLA1', motivo: 'No tiene precio, cuotas, descuento ni campañas por subir.' }]);
    expect(again).not.toHaveProperty('familia_partida');
    const last = await run('get_price_step', { cuenta: 'prueba', publicacion: p1.id });
    expect(last.pestanas[0].lo_que_acepta_el_canal.campanas.find((c: { nombre: string }) => c.nombre === 'Semana del repuesto')).toMatchObject({ estado_por_medida: 'STD: adentro · 0,50: adentro' });
    expect(last.familia_partida).toEqual(['Compartida vieja: STD adentro, 0,50 no la invitan']);
  });

  it('push_prices con solo_estas sube una publicación sola y con campanas manda solo esas; cancel_campaign_request saca pedidos sin mandarlos', async () => {
    process.env.DATABASE_URL ??= url;
    const { PRICE_TOOLS } = await import('@/lib/mcp/price-tools');
    const tool = (name: string) => PRICE_TOOLS.find((t) => t.name === name)!;
    await db.user.create({ data: { id: 'u8', name: 'Persona', email: 'persona8@example.com' } });
    const ctx: McpContext = { db, userId: 'u8', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (name: string, args: Record<string, unknown>): Promise<any> => tool(name).run(ctx, tool(name).input.parse(args));
    const [p1, p2] = await familyWithCampaigns();
    expect(tool('cancel_campaign_request')).toMatchObject({ readOnly: false, destructive: true });

    const step = await run('get_price_step', { cuenta: 'prueba', publicacion: p1.id });
    const campaigns = step.pestanas[0].lo_que_acepta_el_canal.campanas;
    const deal = campaigns.find((c: { nombre: string }) => c.nombre === 'Semana del repuesto');
    const shared = campaigns.find((c: { nombre: string }) => c.nombre === 'Compartida');
    await run('choose_campaign', { cuenta: 'prueba', publicacion: p1.id, campana: deal.campana, accion: 'sumarse', precio: 75 });
    await run('choose_campaign', { cuenta: 'prueba', publicacion: p1.id, campana: shared.campana, accion: 'sumarse', opciones: [{ publicacion: p1.id }] });
    expect(await db.campaignRequest.count()).toBe(3);

    // Sin decir cuáles, no saca nada: muestra lo pedido.
    const listed = await run('cancel_campaign_request', { cuenta: 'prueba', publicaciones: [p1.id, p2.id] });
    expect(listed.sacados).toBe(0);
    expect(listed.pedidos.map((x: { publicacion: string; pedido: string }) => x.publicacion).sort()).toEqual(['MLA1', 'MLA1', 'MLA2']);
    expect(await db.campaignRequest.count()).toBe(3);

    // Solo la STD, y de sus dos campañas solo la tradicional: la otra medida y la Compartida quedan pedidas.
    await expect(run('push_prices', { cuenta: 'prueba', solo_estas: true })).rejects.toThrow('pasá en publicaciones');
    const pushed = await run('push_prices', { cuenta: 'prueba', publicaciones: [p1.id], solo_estas: true, campanas: ['Semana del repuesto'] });
    expect(pushed.subidas.map((x: { publicacion: string; resultado: string }) => [x.publicacion, x.resultado])).toEqual([['MLA1', 'subido']]);
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(['POST /seller-promotions/items/MLA1']);
    const left = await db.campaignRequest.findMany({ orderBy: { createdAt: 'asc' } });
    expect(left.map((r) => [r.publicationId, r.name]).sort()).toEqual([[p1.id, 'Compartida'], [p2.id, 'Semana del repuesto']].sort());

    // El pedido que quedó de más se saca por el nombre de la campaña, sin tocar el canal.
    const gone = await run('cancel_campaign_request', { cuenta: 'prueba', publicaciones: [p1.id, p2.id], campanas: ['compartida'] });
    expect(gone.sacados).toBe(1);
    expect(gone.se_sacaron[0]).toMatchObject({ publicacion: 'MLA1' });
    expect(gone.siguen_pedidos.map((x: { publicacion: string }) => x.publicacion)).toEqual(['MLA2']);
    const all = await run('cancel_campaign_request', { cuenta: 'prueba', publicaciones: [p2.id], todas: true });
    expect(all.sacados).toBe(1);
    expect(await db.campaignRequest.count()).toBe(0);
    expect(writes).toHaveLength(1);
  });

  it('en una familia, mandar ya: si el canal rechaza una medida, la otra queda adentro y la familia queda partida', async () => {
    const [p1, p2] = await familyWithCampaigns();
    items.MLA2.campaignRejected = 'Item is not eligible';
    const read = await readPromotions(db, { accountId, publicationIds: [p1.id], family: true });
    if (!read.ok) throw new Error(read.error);
    // Lee también a la otra medida, con su nombre.
    expect(read.read.map((r) => r.label)).toEqual(['STD']);
    expect(read.family.map((r) => [r.publicationId, r.label])).toEqual([[p2.id, '0,50']]);
    const key = read.read[0].promotions.campaigns.find((c) => c.name === 'Semana del repuesto')!.group!;
    const r = await familyCampaignAction(db, { accountId, publicationIds: [p1.id, p2.id], campaign: key, action: 'join', price: 70, mode: 'now', userId: null });
    expect(r.results.map((x) => [x.label, x.result])).toEqual([
      ['STD', 'hecho'],
      ['0,50', 'rechazado'],
    ]);
    expect(r.results[1].message).toContain('Item is not eligible');
    expect(writes.map((w) => w.path)).toEqual(['/seller-promotions/items/MLA1', '/seller-promotions/items/MLA2']);
    const again = await readPromotions(db, { accountId, publicationIds: [p1.id], family: true });
    if (!again.ok) throw new Error(again.error);
    const groups = familyCampaigns([...again.read, ...again.family].map((m) => ({ publicationId: m.publicationId, label: m.label, campaigns: m.promotions.campaigns })));
    expect(groups.filter((g) => g.split).map(splitText)).toContain('Semana del repuesto: STD adentro, 0,50 la invitan');

    // Salir va para todas las medidas que están adentro.
    const left = await familyCampaignAction(db, { accountId, publicationIds: [p1.id], campaign: key, action: 'leave', price: null, mode: 'queue', userId: null });
    expect(left.results.map((x) => [x.label, x.result])).toEqual([
      ['STD', 'pedido'],
      ['0,50', 'ya_estaba'],
    ]);
  });

  it('Claude: si el canal acepta la campaña pero todavía no la muestra, queda pendiente; el tope con centavos entra redondeado para abajo', async () => {
    process.env.DATABASE_URL ??= url;
    const { PRICE_TOOLS } = await import('@/lib/mcp/price-tools');
    const tool = (name: string) => PRICE_TOOLS.find((t) => t.name === name)!;
    await db.user.create({ data: { id: 'u6', name: 'Persona', email: 'persona6@example.com' } });
    const ctx: McpContext = { db, userId: 'u6', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (name: string, args: Record<string, unknown>): Promise<any> => tool(name).run(ctx, tool(name).input.parse(args));
    const p = await pub('MLA1');
    withCampaigns();
    // El canal informa el tope con centavos: el precio con los mismos centavos entra, redondeado para abajo.
    items.MLA1.campaignDetails!['P-DEAL'].max_discounted_price = 90.56;
    items.MLA1.campaignLater = true;
    const step = await run('get_price_step', { cuenta: 'prueba', publicacion: p.id });
    const deal = step.pestanas[0].lo_que_acepta_el_canal.campanas.find((c: { nombre: string }) => c.nombre === 'Semana del repuesto');
    const chosen = await run('choose_campaign', { cuenta: 'prueba', publicacion: p.id, campana: deal.campana, accion: 'sumarse', precio: 90.56 });
    expect(chosen.en_por_subir).toContain(formatPrice(90));
    const pushed = await run('push_prices', { cuenta: 'prueba' });
    expect(pushed.subidas[0]).toMatchObject({
      resultado: 'subido',
      campanas: [{ campana: 'Semana del repuesto', accion: 'sumarse', resultado: 'hecho', estado_en_el_canal: 'pendiente' }],
      confirmado_en_el_canal: false,
      aviso: expect.stringContaining('todavía no lo muestra'),
    });
    expect(writes.map((w) => w.body)).toEqual([{ promotion_id: 'P-DEAL', promotion_type: 'DEAL', deal_price: 90 }]);
    expect(await db.campaignRequest.count()).toBe(0);
  });

  it('si la campaña pedida frena el descuento propio, el descuento no se manda y queda avisado', async () => {
    const p = await pub('MLA1');
    withCampaigns();
    const read = await readPromotions(db, { accountId, publicationIds: [p.id] });
    if (!read.ok) throw new Error(read.error);
    const deal = read.read[0].promotions.campaigns.find((x) => x.name === 'Semana del repuesto')!;
    await decide(p.id, 260_000, { discountPct: 5, plan: 3 });
    await queueCampaign(db, { accountId, publicationId: p.id, userId: null, choice: { action: 'join', ref: deal.ref!, name: 'Semana del repuesto', kind: deal.kind, price: 85, pausesOwnDiscount: deal.pausesOwnDiscount } });
    writes.length = 0;
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result.sent).toEqual(['price', 'installments']);
    expect(result.rejected).toEqual([{ field: 'discount', message: expect.stringContaining('No se subió el descuento del 5 %: la campaña Semana del repuesto lo frena') }]);
    expect(result.campaigns).toEqual([expect.objectContaining({ name: 'Semana del repuesto', ok: true })]);
    // El descuento no llegó al canal; la campaña sí.
    expect(writes.filter((w) => (w.body as { promotion_type?: string } | null)?.promotion_type === 'PRICE_DISCOUNT')).toEqual([]);
    expect(writes.map((w) => w.body)).toContainEqual({ promotion_id: 'P-DEAL', promotion_type: 'DEAL', deal_price: 85 });
  });

  // ───────────────────────────── Desde Claude ─────────────────────────────

  it('Claude sube solo el precio, las cuotas y el descuento de Por subir; un descuento rechazado no corta el resto', async () => {
    process.env.DATABASE_URL ??= url;
    const { PRICE_TOOLS } = await import('@/lib/mcp/price-tools');
    const tool = PRICE_TOOLS.find((t) => t.name === 'push_prices')!;
    expect(tool).toMatchObject({ section: 'subir', readOnly: false, destructive: true });
    await db.user.create({ data: { id: 'u1', name: 'Persona', email: 'persona@example.com' } });
    const ctx: McpContext = { db, userId: 'u1', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (args: Record<string, unknown>): Promise<any> => tool.run(ctx, tool.input.parse(args));

    // MLA1: precio, 3 cuotas y 10 % de descuento, que el canal rechaza.
    const p1 = await pub('MLA1');
    items.MLA1.dealRejected = 'The seller reputation is not green';
    await decide(p1.id, 260_000, { discountPct: 10, plan: 3 });
    // MLA2: el precio, y un título nuevo en el borrador, que no es del precio.
    const p2 = await pub('MLA2');
    await decide(p2.id, 280_000);
    await saveDraft(db, { accountId, publicationId: p2.id, field: 'title', value: 'Bomba de Agua Fiat Uno' });
    // Una que todavía no está publicada.
    const nueva = await db.publication.create({ data: { productId, storeId, title: 'Bomba nueva', attributes: [], price: 99_000 } });
    writes.length = 0;

    // Por id de la app (los códigos de prueba son más cortos que los del canal) y uno que no está en la cuenta.
    const p3 = await pub('MLA3');
    const r = await run({ cuenta: 'prueba', publicaciones: [p1.id, p2.id, p3.id, nueva.id, 'MLA999999999'] });
    expect(r.subidas).toEqual([
      {
        publicacion: 'MLA1',
        titulo: 'Kit Embrague Ford Ka',
        se_mando: { precio: 260_000, cuotas: '3', descuento_pct: 10 },
        resultado: 'subido_en_parte',
        subio: ['precio', 'cuotas'],
        rechazos: [{ dato: 'descuento', motivo: 'Mercado Libre no aceptó el descuento: The seller reputation is not green' }],
        confirmado_en_el_canal: true,
      },
      { publicacion: 'MLA2', titulo: 'Bomba de Agua Fiat Uno', se_mando: { precio: 280_000 }, resultado: 'subido', subio: ['precio'], confirmado_en_el_canal: true },
    ]);
    expect(r.salteadas).toEqual([
      { publicacion: 'MLA999999999', motivo: 'La publicación MLA999999999 no está en las Publicaciones de la cuenta.' },
      { publicacion: 'MLA3', motivo: 'No tiene precio, cuotas, descuento ni campañas por subir.' },
      { publicacion: nueva.id, motivo: 'Todavía no está publicada en Mercado Libre: primero hay que crearla allá.' },
    ]);
    // El título no se subió: sigue en Por subir.
    expect(writes.some((w) => (w.body as { title?: string } | null)?.title !== undefined)).toBe(false);
    expect((await state('MLA2')).draft).toEqual(['title']);
    expect((await state('MLA1')).draft).toEqual(['discount']);
    // En el historial de cada publicación, a nombre de la persona; en la actividad, hecho por Claude.
    const changes = await db.channelSyncChange.findMany({ where: { publicationId: { in: [p1.id, p2.id] }, kind: { in: ['SENT', 'REJECTED'] } }, orderBy: { createdAt: 'asc' } });
    expect(changes.map((c) => [c.publicationId === p1.id ? 'MLA1' : 'MLA2', c.field, c.kind, c.userId])).toEqual([
      ['MLA1', 'price', 'SENT', 'u1'],
      ['MLA1', 'installments', 'SENT', 'u1'],
      ['MLA1', 'discount', 'REJECTED', 'u1'],
      ['MLA2', 'price', 'SENT', 'u1'],
    ]);
    const activity = await db.activityLog.findMany({ orderBy: { createdAt: 'asc' } });
    expect(activity.map((a) => [a.publicationId, a.summary, a.section, a.via, a.userId])).toEqual([
      [p1.id, 'Subió cambios al canal', 'subir', 'CLAUDE', 'u1'],
      [p2.id, 'Subió cambios al canal', 'subir', 'CLAUDE', 'u1'],
    ]);

    // Sin la lista: las de la cuenta con precio, cuotas o descuento por subir. MLA2 solo tiene el título.
    let again = await run({ cuenta: 'prueba' });
    expect(again.subidas).toEqual([
      expect.objectContaining({ publicacion: 'MLA1', se_mando: { descuento_pct: 10 }, resultado: 'rechazado', subio: [] }),
    ]);
    delete items.MLA1.dealRejected;
    again = await run({ cuenta: 'prueba' });
    expect(again.subidas).toEqual([expect.objectContaining({ publicacion: 'MLA1', resultado: 'subido', subio: ['descuento'] })]);
    expect(await run({ cuenta: 'prueba' })).toEqual({ subidas: [], aviso: 'No hay precios, cuotas, descuentos ni campañas por subir en la cuenta.' });
  });

  it('Claude sube solo el título de Por subir; uno bloqueado por ventas no va, y dice por qué', async () => {
    process.env.DATABASE_URL ??= url;
    const { PUSH_TOOLS } = await import('@/lib/mcp/push-tools');
    const tool = PUSH_TOOLS.find((t) => t.name === 'push_titles')!;
    expect(tool).toMatchObject({ section: 'subir', readOnly: false, destructive: true });
    await db.user.create({ data: { id: 'u7', name: 'Persona', email: 'persona7@example.com' } });
    const ctx: McpContext = { db, userId: 'u7', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (args: Record<string, unknown>): Promise<any> => tool.run(ctx, tool.input.parse(args));
    const [p1, p2, p3] = [await pub('MLA1'), await pub('MLA2'), await pub('MLA3')];
    await saveDraft(db, { accountId, publicationId: p1.id, field: 'title', value: 'Kit Embrague Ford Ka 1.6' });
    // Una descripción nueva, que no es del título.
    await saveDraft(db, { accountId, publicationId: p1.id, field: 'description', value: 'Kit completo con disco y placa.' });
    // Con ventas, el título está bloqueado: cambiado a mano, no sube.
    await db.publication.update({ where: { id: p3.id }, data: { title: 'Pistones Daewoo Tico' } });
    writes.length = 0;

    const r = await run({ cuenta: 'prueba', publicaciones: [p1.id, p2.id, p3.id] });
    expect(r.subidas).toEqual([
      { publicacion: 'MLA1', titulo: 'Kit Embrague Ford Ka 1.6', resultado: 'subido', confirmado_en_el_canal: true },
      { publicacion: 'MLA3', titulo: 'Pistones Daewoo Tico', resultado: 'rechazado', motivo: expect.stringContaining('bloqueado'), confirmado_en_el_canal: false },
    ]);
    expect(r.salteadas).toEqual([{ publicacion: 'MLA2', motivo: 'No tiene el título por subir.' }]);
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(['PUT /items/MLA1']);
    expect(items.MLA1.title).toBe('Kit Embrague Ford Ka 1.6');
    // La descripción no se subió: sigue en Por subir.
    expect((await state('MLA1')).draft).toEqual(['description']);
    expect(await run({ cuenta: 'prueba', publicaciones: [p1.id] })).toEqual({ subidas: [], salteadas: [{ publicacion: 'MLA1', motivo: 'No tiene el título por subir.' }] });
  });

  it('Claude carga la descripción y sube solo esa; en una familia, la de todas sus medidas', async () => {
    process.env.DATABASE_URL ??= url;
    const { DESCRIPTION_TOOLS } = await import('@/lib/mcp/description-tools');
    const { PUSH_TOOLS } = await import('@/lib/mcp/push-tools');
    const tool = (name: string) => [...DESCRIPTION_TOOLS, ...PUSH_TOOLS].find((t) => t.name === name)!;
    expect(tool('push_descriptions')).toMatchObject({ section: 'subir', readOnly: false, destructive: true });
    await db.user.create({ data: { id: 'u5', name: 'Persona', email: 'persona5@example.com' } });
    const ctx: McpContext = { db, userId: 'u5', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (name: string, args: Record<string, unknown>): Promise<any> => tool(name).run(ctx, tool(name).input.parse(args));

    // MLA1 y MLA2 son medidas de la misma familia: la descripción es una sola.
    const [p1, p2, p3] = [await pub('MLA1'), await pub('MLA2'), await pub('MLA3')];
    await db.listingFamily.create({ data: { storeId, productId, channelFamilyId: 'FAM-9', leadId: p1.id, members: { connect: [{ id: p1.id }, { id: p2.id }] } } });
    const saved = await run('save_description', { cuenta: 'prueba', descripciones: [{ publicacion: p1.id, descripcion: 'Kit completo con disco, placa y rulemán.' }] });
    expect(saved.resultados[0]).toMatchObject({ resultado: 'guardada', familia: 'Se guardó en sus 2 medidas.' });
    // Un título nuevo en el borrador, que no es de la descripción.
    await saveDraft(db, { accountId, publicationId: p1.id, field: 'title', value: 'Kit Embrague Ford Ka 1.6' });
    const nueva = await db.publication.create({ data: { productId, storeId, title: 'Kit nuevo', description: 'Kit nuevo.', attributes: [] } });
    writes.length = 0;

    // Con una sola medida de la familia van las dos.
    const r = await run('push_descriptions', { cuenta: 'prueba', publicaciones: [p1.id, p3.id, nueva.id, 'MLA999999999'] });
    expect(r.subidas).toEqual([
      { publicacion: 'MLA1', titulo: 'Kit Embrague Ford Ka 1.6', caracteres: 40, resultado: 'subida', confirmado_en_el_canal: true },
      { publicacion: 'MLA2', titulo: 'Kit Embrague Ford Ka 1.6', caracteres: 40, resultado: 'subida', confirmado_en_el_canal: true },
    ]);
    expect(r.salteadas).toEqual([
      { publicacion: 'MLA999999999', motivo: 'La publicación MLA999999999 no está en las Publicaciones de la cuenta.' },
      { publicacion: 'MLA3', motivo: 'No tiene la descripción por subir.' },
      { publicacion: nueva.id, motivo: 'Todavía no está publicada en Mercado Libre: primero hay que crearla allá.' },
    ]);
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(['PUT /items/MLA1/description', 'PUT /items/MLA2/description', 'POST /items/MLA2/description']);
    expect([items.MLA1.description, items.MLA2.description]).toEqual(['Kit completo con disco, placa y rulemán.', 'Kit completo con disco, placa y rulemán.']);
    // El título no se subió: sigue en Por subir.
    expect((await state('MLA1')).draft).toEqual(['title']);
    const activity = await db.activityLog.findMany({ where: { summary: 'Subió cambios al canal' }, orderBy: { createdAt: 'asc' } });
    expect(activity.map((a) => [a.publicationId, a.section, a.via, a.userId, a.detail])).toEqual([
      [p1.id, 'subir', 'CLAUDE', 'u5', 'Subió la descripción'],
      [p2.id, 'subir', 'CLAUDE', 'u5', 'Subió la descripción'],
    ]);

    // Lo que el canal rechaza vuelve con su motivo y queda en Por subir.
    items.MLA3.descriptionRejected = 'The description contains a phone number';
    await run('save_description', { cuenta: 'prueba', descripciones: [{ publicacion: p3.id, descripcion: 'Juego de 3 pistones con aros.' }] });
    const rejected = await run('push_descriptions', { cuenta: 'prueba' });
    expect(rejected.subidas).toEqual([
      expect.objectContaining({
        publicacion: 'MLA3',
        resultado: 'rechazado',
        motivo:
          'Mercado Libre no acepta links, mails, teléfonos ni etiquetas HTML en la descripción: The description contains a phone number. Pedido: PUT /items/MLA3/description?api_version=2. Código HTTP 400. Respuesta: {"message":"validation_error","cause":[{"message":"The description contains a phone number"}]}',
      }),
    ]);
    expect((await state('MLA3')).draft).toEqual(['description']);
    delete items.MLA3.descriptionRejected;
    // Rechazada por el estado: va el estado que tiene ahora en el canal.
    items.MLA3.statusNow = { status: 'under_review', sub_status: ['forbidden'] };
    const byStatus = await run('push_descriptions', { cuenta: 'prueba' });
    expect(byStatus.subidas[0].motivo).toContain('error":"item.status.invalid"');
    expect(byStatus.subidas[0].motivo).toMatch(/Estado en Mercado Libre ahora: status under_review, sub_status forbidden\.$/);
    delete items.MLA3.statusNow;
    expect((await run('push_descriptions', { cuenta: 'prueba' })).subidas).toEqual([expect.objectContaining({ publicacion: 'MLA3', resultado: 'subida' })]);
    expect(await run('push_descriptions', { cuenta: 'prueba' })).toEqual({ subidas: [], aviso: 'No hay descripciones por subir en la cuenta.' });
  });

  it('antes de que venza, el descuento se renueva solo y queda en el Registro', async () => {
    const { p } = await uploadDiscount();
    const soon = new Date(Date.now() + 12 * 3600_000);
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { discountUntil: soon } });
    expect(await renewDiscounts(db, { budgetMs: 10_000 })).toEqual({ renewed: 1, failed: 0, pending: false });
    // El que estaba se saca y se vuelve a poner.
    expect(promoWrites()).toEqual(['DELETE', 'POST 234000']);
    const copy = (await pub('MLA1')).channelCopy!;
    expect(copy.discountUntil!.getTime()).toBeGreaterThan(soon.getTime() + 10 * 86_400_000);
    expect(await db.channelSyncChange.findFirst({ where: { publicationId: p.id, kind: 'RENEWED' } })).toMatchObject({ field: 'discount', before: '10', after: '10', userId: null });
    // Lo que no está por vencer no se toca.
    writes.length = 0;
    expect(await renewDiscounts(db, { budgetMs: 10_000 })).toEqual({ renewed: 0, failed: 0, pending: false });
    expect(writes).toEqual([]);
  });

  it('no se renueva solo un descuento que se cambió en la app después de subirlo', async () => {
    const { p } = await uploadDiscount();
    await decide(p.id, 260_000, { discountPct: 11, plan: 3 });
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { discountUntil: new Date(Date.now() + 3600_000) } });
    expect(await renewDiscounts(db, { budgetMs: 10_000 })).toEqual({ renewed: 0, failed: 0, pending: false });
    expect(writes).toEqual([]);
    expect((await state('MLA1')).draft).toEqual(['discount']);
  });

  it('un descuento vencido no se pierde: queda para subir y se renueva solo', async () => {
    const { p } = await uploadDiscount();
    items.MLA1.deal = null;
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { discountUntil: new Date(Date.now() - 3600_000) } });
    expect(await readOne(db, { accountId, publicationId: p.id })).not.toContain('discount');
    expect(Number((await pub('MLA1')).discount)).toBe(10);
    expect((await state('MLA1')).draft).toEqual(['discount']);
    expect((await renewDiscounts(db, { budgetMs: 10_000 })).renewed).toBe(1);
    expect(promoWrites()).toEqual(['POST 234000']);
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
  });

  it('recién subido, si el canal todavía no lo muestra se espera; si después lo sacan allá, la app lo toma', async () => {
    items.MLA1.dealLater = true;
    const { p, result } = await uploadDiscount();
    expect(result.sent).toEqual(['price', 'installments', 'discount']);
    expect(Number((await pub('MLA1')).discount)).toBe(10);
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
    // Pasó más de una hora y el canal sigue sin descuento: alguien lo sacó allá.
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { discountSentAt: new Date(Date.now() - 2 * 3600_000) } });
    expect(await readOne(db, { accountId, publicationId: p.id })).toContain('discount');
    const after = await pub('MLA1');
    expect(Number(after.discount)).toBe(0);
    expect(after.channelCopy!.discountUntil).toBeNull();
  });

  // ───────────────────────────── Cantidad ─────────────────────────────

  const clean = { draft: [], choose: [], rejected: [] };

  it('la cantidad sigue a la del canal; cambiada en la app queda para subir y se sube', async () => {
    const p = await pub('MLA1');
    expect(p.channelCopy!.quantity).toBe(5);
    expect(p.quantities).toBeNull();
    // Una venta en el canal: la app la sigue, sin nada para subir ni anotar.
    items.MLA1.quantity = 4;
    items.MLA1.last_updated = new Date().toISOString();
    await readOne(db, { accountId, publicationId: p.id });
    expect(await state('MLA1')).toEqual(clean);
    expect(await db.channelSyncChange.count({ where: { publicationId: p.id, field: 'quantity' } })).toBe(0);

    expect(await saveQuantities(db, { accountId, publicationIds: [p.id], change: { all: 9 } })).toEqual({ saved: [p.id], skipped: [] });
    expect((await state('MLA1')).draft).toEqual(['quantity']);
    const result = await pushDrafts(db, { accountId, publicationId: p.id, userId: null });
    expect(result).toEqual({ sent: ['quantity'], rejected: [], confirmed: true, campaigns: [] });
    expect(writes.map((w) => w.body)).toEqual([{ available_quantity: 9 }]);
    expect(await state('MLA1')).toEqual(clean);
    const after = await pub('MLA1');
    // Ya está en el canal: la app vuelve a seguirlo.
    expect(after.quantities).toBeNull();
    expect(after.channelCopy!.quantity).toBe(9);
    expect(await db.channelSyncChange.findFirst({ where: { publicationId: p.id, kind: 'SENT', field: 'quantity' } })).toMatchObject({
      before: [{ key: '', label: '', quantity: 4 }],
      after: [{ key: '', label: '', quantity: 9 }],
    });
    // Poner lo mismo que ya está en el canal no deja nada para subir.
    await saveQuantities(db, { accountId, publicationIds: [p.id], change: { all: 9 } });
    expect(await state('MLA1')).toEqual(clean);
  });

  it('con medidas, cada una lleva la suya; si se vende mientras tanto, hay que elegir', async () => {
    items.MLA2.variations = [
      { id: 11, price: 100, quantity: 3, measure: 'STD' },
      { id: 12, price: 100, quantity: 2, measure: '0.50' },
    ];
    items.MLA2.last_updated = new Date().toISOString();
    const p = await pub('MLA2');
    await readOne(db, { accountId, publicationId: p.id });
    expect((await pub('MLA2')).channelCopy!.quantity).toBe(5);
    await saveQuantities(db, { accountId, publicationIds: [p.id], change: { byKey: { 'medida:std': 6 } } });
    writes.length = 0;
    expect((await pushDrafts(db, { accountId, publicationId: p.id, userId: null })).sent).toEqual(['quantity']);
    // Van todas las medidas, porque Mercado Libre borra las que faltan: la otra, con la que ya tenía.
    expect(writes.map((w) => w.body)).toEqual([{ variations: [{ id: 11, available_quantity: 6 }, { id: 12, available_quantity: 2 }] }]);
    expect(items.MLA2.variations.map((v) => v.quantity)).toEqual([6, 2]);

    await saveQuantities(db, { accountId, publicationIds: [p.id], change: { byKey: { 'medida:0.50': 0 } } });
    items.MLA2.variations[0].quantity = 5;
    items.MLA2.last_updated = new Date().toISOString();
    await readOne(db, { accountId, publicationId: p.id });
    expect((await state('MLA2')).choose).toEqual(['quantity']);
  });

  it('si el canal maneja el stock, como en Full, no se cambia desde la app', async () => {
    items.MLA3.full = true;
    items.MLA3.last_updated = new Date().toISOString();
    const p = await pub('MLA3');
    await readOne(db, { accountId, publicationId: p.id });
    const r = await saveQuantities(db, { accountId, publicationIds: [p.id], change: { all: 3 } });
    expect(r.saved).toEqual([]);
    expect(r.skipped[0].reason).toContain('Full');
  });

  it('debajo del margen mínimo hay que confirmarlo; sin precio guardado igual se avanza al paso siguiente', async () => {
    const p = await pub('MLA1');
    await expect(decide(p.id, 150_000)).rejects.toThrow(/debajo del mínimo/);
    await expect(decide(p.id, 150_000, { plan: 9, overrides: { installments9Pct: null } })).rejects.toThrow(/costo de 9 cuotas/);
    await decide(p.id, 150_000, { confirmBelowMin: true });
    expect(await db.priceDecision.findFirst({ where: { publicationId: p.id } })).toMatchObject({ belowMinConfirmed: true });

    // Los pasos son una guía: lo que falta lo avisa Publicación.
    const q = await pub('MLA2');
    await db.publication.update({ where: { id: q.id }, data: { pipelineStatus: 'IN_PIPELINE', pipelineStep: 'PRICE' } });
    await db.pipelineMovement.create({ data: { publicationId: q.id, step: 'PRICE' } });
    expect(await db.$transaction((tx) => advanceStep(tx, { publicationId: q.id, expected: 'PRICE', userId: null }))).toEqual({ step: 'PROMOTIONS' });
  });
  it('la garantía: se lee del canal, Claude la carga contando antes, y se sube sin perder los demás términos', async () => {
    process.env.DATABASE_URL ??= url;
    const { WARRANTY_TOOLS } = await import('@/lib/mcp/warranty-tools');
    const { PUSH_TOOLS } = await import('@/lib/mcp/push-tools');
    const tool = (name: string) => [...WARRANTY_TOOLS, ...PUSH_TOOLS].find((t) => t.name === name)!;
    await db.user.create({ data: { id: 'u8', name: 'Persona', email: 'persona8@example.com' } });
    const ctx: McpContext = { db, userId: 'u8', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (name: string, args: Record<string, unknown>): Promise<any> => tool(name).run(ctx, tool(name).input.parse(args));

    // MLA1 tiene 30 días del vendedor y los días de disponibilidad; MLA2 ya tiene 15 días; MLA3, nada.
    items.MLA1.saleTerms = [
      { id: 'WARRANTY_TYPE', value_id: '2230280', value_name: 'Garantía del vendedor' },
      { id: 'WARRANTY_TIME', value_name: '30 días', value_struct: { number: 30, unit: 'días' } },
      { id: 'MANUFACTURING_TIME', value_name: '5 días', value_struct: { number: 5, unit: 'días' } },
    ];
    items.MLA2.saleTerms = [
      { id: 'WARRANTY_TYPE', value_name: 'Garantía del vendedor' },
      { id: 'WARRANTY_TIME', value_name: '15 días' },
    ];
    for (const code of ['MLA1', 'MLA2', 'MLA3']) await readOne(db, { accountId, publicationId: (await pub(code)).id });
    expect((await pub('MLA1')).channelCopy?.warranty).toEqual({ type: 'seller', amount: 30, unit: 'days' });
    expect((await pub('MLA3')).channelCopy?.warranty).toEqual({ type: 'none', amount: null, unit: null });
    // Leerla no cambia nada en la app: sigue a la del canal.
    expect((await state('MLA1')).draft).toEqual([]);

    // Primero cuenta, sin cambiar nada.
    const counted = await run('set_warranty', { cuenta: 'prueba', tipo: 'vendedor', tiempo: 15, unidad: 'dias', solo_contar: true });
    expect(counted).toMatchObject({ garantia: 'Garantía del vendedor, 15 días', solo_contadas: true, publicaciones_miradas: 3, cambiarian: 2, ya_la_tienen: 1 });
    expect(counted.publicaciones.map((x: { publicacion: string; hoy: string }) => [x.publicacion, x.hoy])).toEqual([
      ['MLA1', 'Garantía del vendedor, 30 días'],
      ['MLA3', 'Sin garantía'],
    ]);
    expect((await pub('MLA1')).warranty).toBeNull();

    // Al confirmar, quedan en Por subir; también como la de la cuenta.
    const done = await run('set_warranty', { cuenta: 'prueba', tipo: 'vendedor', tiempo: 15, unidad: 'dias', guardar_en_la_cuenta: true });
    expect(done).toMatchObject({ listo: true, cambiaron: 2 });
    expect((await db.account.findUniqueOrThrow({ where: { id: accountId } })).warranty).toEqual({ type: 'seller', amount: 15, unit: 'days' });
    expect((await state('MLA1')).draft).toEqual(['warranty']);
    expect((await state('MLA2')).draft).toEqual([]);
    writes.length = 0;

    // Claude sube solo la garantía: los días de disponibilidad siguen como estaban.
    const pushed = await run('push_warranties', { cuenta: 'prueba' });
    expect(pushed.subidas).toEqual([
      expect.objectContaining({ publicacion: 'MLA1', garantia: 'Garantía del vendedor, 15 días', resultado: 'subida', confirmado_en_el_canal: true }),
      expect.objectContaining({ publicacion: 'MLA3', resultado: 'subida' }),
    ]);
    expect(writes.find((w) => w.path === '/items/MLA1')?.body).toEqual({
      sale_terms: [
        { id: 'MANUFACTURING_TIME', value_name: '5 días' },
        { id: 'WARRANTY_TYPE', value_name: 'Garantía del vendedor' },
        { id: 'WARRANTY_TIME', value_name: '15 días' },
      ],
    });
    expect((await pub('MLA1')).channelCopy?.warranty).toEqual({ type: 'seller', amount: 15, unit: 'days' });
    expect(await state('MLA1')).toEqual({ draft: [], choose: [], rejected: [] });
    expect(await state('MLA3')).toEqual({ draft: [], choose: [], rejected: [] });
    expect(await run('push_warranties', { cuenta: 'prueba' })).toEqual({ subidas: [], aviso: 'No hay garantías por subir en la cuenta.' });
    const sent = await db.channelSyncChange.findFirstOrThrow({ where: { publicationId: (await pub('MLA1')).id, field: 'warranty', kind: 'SENT' } });
    expect(sent.after).toEqual({ type: 'seller', amount: 15, unit: 'days' });

    // Si después cambia en el canal y la app no la tocó, la app la toma.
    items.MLA1.saleTerms = [{ id: 'WARRANTY_TYPE', value_name: 'Garantía de fábrica' }, { id: 'WARRANTY_TIME', value_name: '6 meses' }];
    items.MLA1.last_updated = '2026-10-29T10:00:00.000Z';
    await readOne(db, { accountId, publicationId: (await pub('MLA1')).id });
    const after = await pub('MLA1');
    expect(after.warranty).toBeNull();
    expect(after.channelCopy?.warranty).toEqual({ type: 'factory', amount: 6, unit: 'months' });
    expect((await state('MLA1')).draft).toEqual([]);
  });

  it('la garantía de la app manda: si el canal la cambió por su cuenta, push_warranties la vuelve a leer y la sube igual', async () => {
    process.env.DATABASE_URL ??= url;
    const { WARRANTY_TOOLS } = await import('@/lib/mcp/warranty-tools');
    const { PUSH_TOOLS } = await import('@/lib/mcp/push-tools');
    await db.user.create({ data: { id: 'u-garantia', name: 'Persona', email: 'garantia@example.com', isAdmin: true } });
    const ctx: McpContext = { db, userId: 'u-garantia', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (name: string, args: Record<string, unknown>): Promise<any> => {
      const t = [...WARRANTY_TOOLS, ...PUSH_TOOLS].find((x) => x.name === name)!;
      return t.run(ctx, t.input.parse({ cuenta: 'prueba', ...args }));
    };
    const p = await pub('MLA1');
    // Sin garantía, puesta en la app y ya en el canal: no hay nada por subir.
    await db.publication.update({ where: { id: p.id }, data: { warranty: { type: 'none', amount: null, unit: null } } });
    await readOne(db, { accountId, publicationId: p.id });
    expect((await state('MLA1')).draft).toEqual([]);
    // El canal le pone otra por su cuenta, y la app todavía no lo leyó.
    items.MLA1.saleTerms = [{ id: 'WARRANTY_TYPE', value_name: 'Garantía de fábrica' }, { id: 'WARRANTY_TIME', value_name: '15 días' }];
    items.MLA1.last_updated = '2026-11-30T10:00:00.000Z';
    writes.length = 0;
    const pushed = await run('push_warranties', { publicaciones: [p.id] });
    expect(pushed.distintas_en_el_canal).toBe(1);
    expect(pushed.subidas).toEqual([expect.objectContaining({ publicacion: 'MLA1', garantia: 'Sin garantía', resultado: 'subida', confirmado_en_el_canal: true })]);
    expect(writes.at(-1)!.body).toMatchObject({ sale_terms: expect.arrayContaining([{ id: 'WARRANTY_TYPE', value_name: 'Sin garantía' }]) });
    // La de la app no se perdió, y el canal quedó igual.
    const after = await pub('MLA1');
    expect(after.warranty).toEqual({ type: 'none', amount: null, unit: null });
    expect(after.channelCopy?.warranty).toEqual({ type: 'none', amount: null, unit: null });
    // Otra vez: ya coincide, no sube nada.
    expect((await run('push_warranties', { publicaciones: [p.id] })).salteadas).toEqual([{ publicacion: 'MLA1', motivo: 'No tiene la garantía por subir.' }]);
  });

  it('la garantía en una familia: se carga en todas sus medidas, y sin tiempo no se guarda', async () => {
    process.env.DATABASE_URL ??= url;
    const { setWarranties, clearWarranty } = await import('@/lib/warranty');
    const [p1, p2, p3] = [await pub('MLA1'), await pub('MLA2'), await pub('MLA3')];
    await db.listingFamily.create({ data: { storeId, productId, channelFamilyId: 'FAM-7', leadId: p1.id, members: { connect: [{ id: p1.id }, { id: p2.id }] } } });
    const plan = await setWarranties(db, { accountId, publicationIds: [p2.id], warranty: { type: 'factory', amount: 1, unit: 'years' } });
    expect(plan.changing.map((r) => r.externalId).sort()).toEqual(['MLA1', 'MLA2']);
    expect((await pub('MLA1')).warranty).toEqual({ type: 'factory', amount: 1, unit: 'years' });
    expect((await pub('MLA3')).warranty).toBeNull();
    // Si el canal ya tiene esa misma garantía, no hay nada que subir, pero queda elegida en la app.
    const inChannel = (await pub('MLA3')).channelCopy!.warranty as { type: 'seller' | 'factory' | 'none'; amount: number | null; unit: 'days' | 'months' | 'years' | null };
    const counted = await setWarranties(db, { accountId, publicationIds: [p3.id], warranty: inChannel, dryRun: true });
    expect(counted).toMatchObject({ same: 1, marked: 1, changing: [] });
    expect((await pub('MLA3')).warranty).toBeNull();
    const marked = await setWarranties(db, { accountId, publicationIds: [p3.id], warranty: inChannel });
    expect(marked).toMatchObject({ same: 1, marked: 1, changing: [] });
    expect((await pub('MLA3')).warranty).toEqual(inChannel);
    expect(await state('MLA3')).toEqual({ draft: [], choose: [], rejected: [] });
    // La segunda vez ya estaba elegida.
    expect(await setWarranties(db, { accountId, publicationIds: [p3.id], warranty: inChannel })).toMatchObject({ same: 1, marked: 0 });
    // Volver a la del canal saca la de las dos.
    expect(await clearWarranty(db, { accountId, publicationId: p1.id })).toBe(2);
    expect((await pub('MLA2')).warranty).toBeNull();
    const { warrantyFromInput } = await import('@/domain/warranty');
    expect(() => warrantyFromInput({ type: 'seller' })).toThrow('Falta el tiempo');
    expect(() => warrantyFromInput({ type: 'seller', amount: 0, unit: 'days' })).toThrow('mayor que 0');
    expect(warrantyFromInput({ type: 'none', amount: 15, unit: 'days' })).toEqual({ type: 'none', amount: null, unit: null });
    expect(p3.id).toBeTruthy();
  });
});
