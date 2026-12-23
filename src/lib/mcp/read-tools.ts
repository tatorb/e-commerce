import { piecesForClaude } from './piece-tools';
import { insurDataForClaude } from './insur-tools';
import { flexLabel } from '@/domain/flex';
import { branchStockText } from '@/lib/branches';
import { flexPlans } from '@/lib/branch-flex';
import { competitorOwner, loadCompetitors } from '@/lib/competitors';
import { z } from 'zod';
import { parseWarranty, warrantyLabel } from '@/domain/warranty';
import { CHANNEL_STATUS_LABEL, channelStatusLabel } from '@/domain/channel-status';
import { COMPETITOR_SELECT, offerOf, offerPrices, storedCompetitor } from '@/domain/competitors';
import { LATEST_MEASUREMENTS, METRICS, formatMetric, isMetricKey, latestMetrics, type Metrics } from '@/domain/measurements';
import { parseNameValueList, type NameValue } from '@/domain/name-value';
import {
  PIPELINE_EXIT_LABEL,
  PIPELINE_REMOVAL_LABEL,
  PIPELINE_STATUSES,
  PIPELINE_STATUS_LABEL,
  PIPELINE_STEPS,
  PIPELINE_STEP_LABEL,
  pipelineLabel,
} from '@/domain/pipeline';
import { richTextToMarkdown, withoutPrices } from '@/domain/research';
import { titleLockText, type TitleLock } from '@/domain/title-lock';
import { structureFor } from '@/domain/title-rules';
import { checkTitle, titleCoverage } from '@/domain/titles';
import type { PipelineStep } from '@/generated/prisma/enums';
import {
  BANDS,
  CHANNEL_STATUSES,
  LOCK_OPTIONS,
  SALES_OPTIONS,
  SORTS,
  VISIT_RANGES,
  encodeProductType,
  filterPublications,
  parsePublicationSearch,
} from '@/lib/queries/catalog-filters';
import { listBoard, listPipelineMovements } from '@/lib/queries/pipeline';
import { listScoredPublications, type ScoredPublication } from '@/lib/queries/scoring';
import { matchTypes, optionKey } from '@/domain/product-options';
import { appProductsByInsurCode, latestStockBrands, matchBrand } from '@/lib/insur-stock';
import { PLAN_SELECT, productStockOf, productStockUnits } from '@/lib/stock-plan';
import { PRODUCT_ORIGINS, productOrigins } from '@/lib/product-origin';
import { parseRemovedAttributes, returnedAttributes } from '@/domain/removed-attributes';
import { KIND_OPTIONS, parseKinds } from '@/lib/queries/catalog-filters';
import { NEW_PHOTOS_OPTIONS, NEW_VIDEO_OPTIONS } from '@/domain/new-media';
import { fileHref } from '@/lib/file-rules';
import { loadKnowledge, loadResearch } from '@/lib/queries/research';
import { loadCombo } from '@/lib/queries/combos';
import { comboForAi, comboParts, PRODUCT_KIND_LABEL } from '@/domain/combos';
import { loadCatalogData, loadPendingByMeasure } from '@/lib/catalog-data';
import { plannedText, plansFor } from '@/lib/stock-plan';
import { COST_SELECT, costLines, costsForClaude } from '@/lib/costs';
import { planLabel } from '@/domain/pricing';
import { decisionForClaude } from './price-tools';
import { stockSlots, stockText } from '@/domain/stock';
import { owedText } from '@/domain/stock-cushion';
import { fieldLabel, kindLabel } from '@/domain/sync-log';
import { catalogForClaude } from './catalog';
import { loadTitleContext, RECEIVED_QUESTIONS } from '@/lib/queries/title-step';
import { familyMeasures, familyOf } from '@/lib/families';
import { buyerForClaude, buyerKey, loadBuyerFacts } from '@/lib/buyers';
import { loadVisits } from '@/lib/visits';
import { unitsLast90 } from '@/lib/sales/units';
import { visitsForClaude } from '@/domain/visits';
import { loadSaleOptions, type SaleOptions } from '@/lib/sale-options';
import { listNotes, notesByCard, type NoteView } from '@/lib/publication-notes';
import { titlesNotPushed, type TitleNotPushed } from '@/lib/title-push-state';
import { packageState } from '@/lib/package-check';
import { packageText } from '@/domain/package';
import { compatibilityGaps, gapText } from '@/lib/compatibility-gap';

// Las notas del equipo que se muestran en una publicación, las más nuevas.
const NOTES_SHOWN = 30;

/** Las notas del equipo, como las ve Claude: lo que pasó y lo que falta, de la familia. */
function notesForClaude(notes: NoteView[], account: { timezone: string }) {
  return {
    que_son:
      'Lo que el equipo anotó sobre esta publicación y su familia: qué pasó, qué falta o por qué se frenó. Leelas antes de trabajarla, para seguir donde quedó. Se escriben con add_note.',
    notas: notes.map((n) => ({
      id: n.id,
      texto: n.text,
      quien: n.author,
      cuando: when(n.createdAt, account),
      ...(n.stepLabel ? { en_el_paso: n.stepLabel } : {}),
      ...(n.writtenOn ? { desde: n.writtenOn.externalId ?? n.writtenOn.title } : {}),
      ...(n.editedBy ? { editada_por: n.editedBy, editada: when(n.editedAt, account) } : {}),
    })),
  };
}
import {
  McpToolError,
  accountArg,
  appLink,
  daysSince,
  defineTool,
  publicationArg,
  resolveAccount,
  resolvePublication,
  when,
  type AccountRef,
  type McpContext,
} from './tool';

// Cuántos movimientos del Registro ve Claude en una publicación.
const LOG_SHOWN = 15;

// Las herramientas que solo leen. Son una capa fina sobre las mismas
// consultas que usan las pantallas. Muestran el precio de la publicación y el
// costo del producto, pero nunca datos de proveedores ni nada de las
// conexiones con los canales.

const LOCK_DECISION_LABEL = { KEEP: 'Mantener el título', TRY_IN_COPY: 'Probar el título nuevo en la copia con cuotas' };
const WORD_STATUS_LABEL = { use: 'usar', discard: 'descartar' } as const;
const MAX_WORDS = 150;

// Por las dudas: en la ficha técnica y los atributos, ningún dato con nombre
// de precio, costo o proveedor sale de la app: puede ser una lista del proveedor.
const CONFIDENTIAL = /precio|costo|price|cost|proveedor|supplier/i;
const safeList = (list: NameValue[]) => list.filter((nv) => !CONFIDENTIAL.test(nv.name));

const labels = (entries: [string, string][]) => entries.map(([v, l]) => `${v} = ${l}`).join('; ');
const num = (d: { toString(): string } | null) => (d === null ? null : Number(d));

// Una publicación de la competencia, con su precio final y el valor de la cuota si tiene precio.
function competitorOut(c: Parameters<typeof storedCompetitor>[0]) {
  const row = storedCompetitor(c);
  const offer = offerOf(c);
  const prices = offer ? offerPrices(offer, 0) : null;
  return {
    titulo: row.title,
    vendidos: row.soldQuantity,
    link: row.url,
    vendedor: row.sellerName,
    marca: row.brand,
    precio_de_lista: row.listPrice,
    descuento_pct: row.discountPct,
    cuotas_sin_interes: row.installments,
    envio_gratis: row.freeShipping,
    piezas_que_vende: row.pieces,
    relevado: row.surveyedAt,
    notas: row.notes,
    precio_final: prices ? Math.round(prices.finalPrice * 100) / 100 : null,
    valor_cuota: prices?.installmentValue ? Math.round(prices.installmentValue * 100) / 100 : null,
  };
}
const asEnum = <T extends string>(values: readonly T[]) => z.enum(values as [T, ...T[]]);

function lockValue(lock: TitleLock) {
  return {
    bloqueado: lock.locked === null ? 'sin dato' : lock.locked ? 'sí' : 'no',
    texto: titleLockText(lock),
  };
}

/** Lo que se muestra de una publicación en las listas. */
function summary(ctx: McpContext, account: AccountRef, p: ScoredPublication) {
  return {
    id: p.id,
    codigo: p.externalId,
    titulo: p.title,
    tienda: `${p.channelName} · ${p.storeName}`,
    individual_o_combo: PRODUCT_KIND_LABEL[p.kind],
    tipo_de_producto: p.productType,
    puntaje: p.score,
    visitas_90d: p.visits,
    ventas_90d: p.sales,
    titulo_bloqueado: lockValue(p.titleLock).bloqueado,
    pipeline: pipelineLabel(p),
    estado_en_canal: p.publishHeld ? 'Sin publicar, pendiente' : channelStatusLabel(p.channelStatus, p.closedByChannel, p.channelName),
    ...(p.publishHeld ? { sin_publicar_pendiente: p.publishHeld, no_cuenta_como_faltante: 'Su familia está corregida: esta medida se publica cuando tenga stock para una unidad de venta y fotos propias.' } : {}),
    ...(p.statusReason && p.channelStatus !== 'ACTIVE' ? { motivo_del_estado: p.statusReason } : {}),
    link_canal: p.url,
    link_app: appLink(ctx, account, p.id),
  };
}

function metricsOf(metrics: Metrics): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(metrics)) {
    if (isMetricKey(key) && value !== undefined) out[METRICS[key].label] = formatMetric(key, value);
  }
  return out;
}

// ───────────────────────────── Cuentas ─────────────────────────────

const listAccounts = defineTool({
  name: 'list_accounts',
  title: 'Ver cuentas',
  description:
    'Lista las cuentas de clientes, con sus tiendas y cuántas publicaciones hay en cada estado y paso del pipeline. Conviene usarla primero para saber el código de cada cuenta.',
  input: z.object({}),
  readOnly: true,
  async run(ctx) {
    const [user, accounts] = await Promise.all([
      ctx.db.user.findUnique({ where: { id: ctx.userId }, select: { name: true } }),
      ctx.db.account.findMany({
        // Solo las que ve la persona.
        where: ctx.access.isAdmin ? {} : { id: { in: [...ctx.access.accountIds] } },
        orderBy: { name: 'asc' },
        select: { id: true, slug: true, name: true, stores: { select: { name: true, channel: { select: { name: true } } } } },
      }),
    ]);
    const cuentas = await Promise.all(
      accounts.map(async (a) => {
        const [byStatus, byStep] = await Promise.all([
          ctx.db.publication.groupBy({ by: ['pipelineStatus'], where: { product: { accountId: a.id } }, _count: true }),
          ctx.db.publication.groupBy({
            by: ['pipelineStep'],
            where: { product: { accountId: a.id }, pipelineStatus: 'IN_PIPELINE' },
            _count: true,
          }),
        ]);
        const status = new Map(byStatus.map((r) => [r.pipelineStatus, r._count]));
        const step = new Map(byStep.map((r) => [r.pipelineStep, r._count]));
        return {
          cuenta: a.slug,
          nombre: a.name,
          tiendas: a.stores.map((s) => `${s.channel.name} · ${s.name}`),
          publicaciones: byStatus.reduce((n, r) => n + r._count, 0),
          pipeline: Object.fromEntries(PIPELINE_STATUSES.map((s) => [PIPELINE_STATUS_LABEL[s], status.get(s) ?? 0])),
          en_cada_paso: Object.fromEntries(PIPELINE_STEPS.map((s) => [PIPELINE_STEP_LABEL[s], step.get(s) ?? 0])),
        };
      }),
    );
    return { conectado_como: user?.name ?? null, cuentas };
  },
});

// ───────────────────────────── Publicaciones ─────────────────────────────

// Un valor suelto, o varios separados por coma, valen como lista: hay clientes que mandan texto donde va una lista.
const oneOrMany = (v: unknown) => {
  if (typeof v !== 'string') return v;
  if (v.trim().startsWith('[')) {
    try {
      return JSON.parse(v);
    } catch {
      // No era una lista escrita: sigue como texto.
    }
  }
  return v.split(',').map((x) => x.trim()).filter(Boolean);
};

const searchCatalog = defineTool({
  name: 'search_catalog',
  section: ['publicaciones', 'pipeline'],
  title: 'Buscar en Publicaciones',
  description:
    'Busca en la lista de Publicaciones de una cuenta, con los mismos filtros de la pantalla. Devuelve título, código, si es individual o combo, familia (familia_id y es_principal), producto (producto_id, nombre, número de pieza, si está optimizado y origen_del_producto: importado del canal si alguna de sus publicaciones ya estaba en el canal cuando se trajo a la app, creado en la app si todas las que tiene en el canal las creó la app), marca, medida, stock del producto (lo que alcanza para vender: con unidades por venta, stock / unidades), cantidad en el canal, puntaje, visitas y ventas de 90 días, si el título está bloqueado, el estado en el pipeline, y fotos_nuevas y video_nuevo: si las fotos del protocolo corregidas en el paso Fotos están en el canal en sus medidas publicadas (en el canal, en parte, sin subir, no) y si el producto tiene un clip subido o un video editado sin subir. Los filtros con varios valores aceptan cualquiera de ellos.',
  input: z.object({
    cuenta: accountArg,
    texto: z.string().optional().describe('Busca en el título, el código del canal y los SKU.'),
    pipeline: z
      .array(asEnum(PIPELINE_STATUSES))
      .optional()
      .describe(`Estado en el pipeline: ${labels(PIPELINE_STATUSES.map((s) => [s, PIPELINE_STATUS_LABEL[s]]))}.`),
    paso: z
      .array(asEnum(PIPELINE_STEPS))
      .optional()
      .describe(`Paso, para las que están en el pipeline: ${labels(PIPELINE_STEPS.map((s) => [s, PIPELINE_STEP_LABEL[s]]))}.`),
    individual_o_combo: z
      .array(asEnum(KIND_OPTIONS.map((o) => o.value)))
      .optional()
      .describe('individual = productos individuales; combo = combos armados con productos individuales.'),
    tipo_de_producto: z
      .array(z.string())
      .optional()
      .describe('Tipo de producto, por ejemplo "Kit de embrague". Primero el exacto, sin importar mayúsculas ni acentos; si no hay ninguno exacto, los tipos que lo contienen. tipos_usados dice cuáles tomó.'),
    visitas: z
      .array(asEnum(VISIT_RANGES.map((r) => r.value)))
      .optional()
      .describe(`Visitas en 90 días: ${labels(VISIT_RANGES.map((r) => [r.value, r.label]))}.`),
    ventas: z
      .array(asEnum(SALES_OPTIONS.map((o) => o.value)))
      .optional()
      .describe(`Ventas en 90 días: ${labels(SALES_OPTIONS.map((o) => [o.value, o.label]))}.`),
    bloqueado: z
      .array(asEnum(LOCK_OPTIONS.map((o) => o.value)))
      .optional()
      .describe(`Título bloqueado por ventas: ${labels(LOCK_OPTIONS.map((o) => [o.value, o.label]))}.`),
    puntaje: asEnum(BANDS.filter((b) => b.value).map((b) => b.value))
      .optional()
      .describe(`Rango de puntaje: ${labels(BANDS.filter((b) => b.value).map((b) => [b.value, b.label]))}.`),
    estado_en_canal: z
      .array(asEnum(CHANNEL_STATUSES))
      .optional()
      .describe(`Estado en el canal: ${labels(CHANNEL_STATUSES.map((s) => [s, CHANNEL_STATUS_LABEL[s]]))}.`),
    orden: asEnum(SORTS.map((s) => s.value))
      .optional()
      .describe(`Orden: ${labels(SORTS.map((s) => [s.value, s.label]))}. Sin orden, menor puntaje primero.`),
    limite: z.number().int().min(1).max(200).optional().describe('Cuántas devolver, hasta 200. Sin límite, 50.'),
    desde: z.number().int().min(0).optional().describe('Cuántas saltear, para ver las siguientes.'),
    marca: z
      .array(z.string())
      .optional()
      .describe('Marca del repuesto, de la ficha. Sin importar mayúsculas ni acentos.'),
    agrupar_por_familia: z
      .boolean()
      .optional()
      .describe('true = una sola fila por familia, la principal, y el total cuenta familias. Una publicación sin familia cuenta como una familia.'),
    agrupar_por_producto: z
      .boolean()
      .optional()
      .describe('true = una sola fila por producto, y el total cuenta productos. La fila es su publicación más avanzada, así su pipeline es el del producto: primero una Corregida, después la del paso más adelantado y al final una Sin tocar; nunca una finalizada, eliminada o descartada si el producto tiene otra viva.'),
    stock: z
      .array(asEnum(['con', 'sin', 'sin-dato']))
      .optional()
      .describe('Stock del producto para la medida de la publicación: con = más de 0; sin = 0; sin-dato = el producto no tiene stock en la app o no se sabe qué medida vende.'),
    cantidad_distinta_al_stock: z
      .boolean()
      .optional()
      .describe('true = solo las publicaciones cuya cantidad en el canal no coincide con el stock del producto; si vende de a varias unidades, con stock / unidades por venta. Las que no tienen uno de los dos datos no entran.'),
    producto_optimizado: z
      .boolean()
      .optional()
      .describe('true = solo las de productos con alguna publicación Corregida o en el paso Publicación; false = solo las de productos sin ninguna.'),
    origen_del_producto: z
      .preprocess(oneOrMany, z.array(asEnum(PRODUCT_ORIGINS)).optional())
      .describe('De dónde salió el producto. importado del canal = alguna de sus publicaciones ya estaba en el canal cuando se trajo a la app; creado en la app = todas las que tiene en el canal las creó la app (en el Registro, "Publicación · Se creó en el canal"), o todavía no tiene ninguna en el canal.'),
    titulo_sin_subir: z
      .boolean()
      .optional()
      .describe('true = solo las que tienen el último título aprobado en el paso Título distinto del que está en el canal: sin subir o rechazado por el canal. titulo_sin_subir dice cuál y por qué.'),
    fotos_nuevas: z
      .preprocess(oneOrMany, z.array(asEnum(NEW_PHOTOS_OPTIONS.map((o) => o.value))).optional())
      .describe('Fotos nuevas del producto: las corregidas en el paso Fotos que salieron de un paso del protocolo (las sueltas no cuentan), mirando cada medida publicada. en el canal = todas las medidas publicadas que tienen fotos las tienen en el canal; en parte = unas medidas sí y otras no; sin subir = ninguna; no = no hay fotos del protocolo para ninguna medida publicada. El detalle por medida, con media_audit.'),
    video_nuevo: z
      .preprocess(oneOrMany, z.array(asEnum(NEW_VIDEO_OPTIONS.map((o) => o.value))).optional())
      .describe('Video del producto: clip en el canal = tiene un clip subido al canal; editado sin subir = tiene un video editado por el editor y ninguno subido como clip; no = ninguno.'),
    incluir_tipos: z
      .boolean()
      .optional()
      .describe('Suma la lista de tipos de producto con cuántas publicaciones tiene cada uno, con los filtros de la búsqueda. Agrupando por familia, cuenta familias; por producto, productos.'),
    incluir_marcas: z.boolean().optional().describe('Suma la lista de marcas con cuántas familias tiene cada una, con los filtros de la búsqueda. Las que no tienen marca en la ficha van como "Sin marca": el filtro marca no las trae.'),
  }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const all = await listScoredPublications(account.id, {}, ctx.db);
    const types = [...new Set(all.flatMap((p) => (p.productType ? [p.productType] : [])))];

    // Cada tipo pedido: el exacto, sin importar mayúsculas ni acentos, o si no hay, los que lo contienen.
    const wantedTypes = matchTypes(types, args.tipo_de_producto ?? []);
    if ((args.tipo_de_producto ?? []).length > 0 && wantedTypes.length === 0) {
      throw new McpToolError(`No hay publicaciones del tipo ${args.tipo_de_producto!.join(', ')}. Usá incluir_tipos para ver cuáles hay.`);
    }

    const join = (list: string[] | undefined) => (list && list.length > 0 ? list.join(',') : undefined);
    const filters = parsePublicationSearch({
      q: args.texto,
      pipeline: join(args.pipeline),
      tipoProducto: join(wantedTypes.map(encodeProductType)),
      tipo: join(args.individual_o_combo),
      visitas: join(args.visitas),
      ventas: join(args.ventas),
      bloqueado: join(args.bloqueado),
      puntaje: args.puntaje,
      estado: join(args.estado_en_canal),
      orden: args.orden,
    });
    const steps = new Set<PipelineStep>(args.paso ?? []);
    const brands = new Set((args.marca ?? []).map(optionKey).filter(Boolean));
    // Un producto optimizado: alguna de sus publicaciones está Corregida o en el paso Publicación.
    const optimized = new Set(all.filter((p) => p.pipelineStatus === 'CORRECTED' || (p.pipelineStatus === 'IN_PIPELINE' && p.pipelineStep === 'PUBLISH')).map((p) => p.productId));
    const notPushed = args.titulo_sin_subir === undefined ? null : await titlesNotPushed(ctx.db, { accountId: account.id });
    const origins = await productOrigins(ctx.db, account.id);
    const originOf = (p: ScoredPublication) => origins.get(p.productId) ?? 'creado en la app';
    const filtered = filterPublications(all, filters).filter(
      (p) =>
        (steps.size === 0 || (p.pipelineStatus === 'IN_PIPELINE' && p.pipelineStep !== null && steps.has(p.pipelineStep))) &&
        (brands.size === 0 || (p.brand !== null && brands.has(optionKey(p.brand)))) &&
        (args.producto_optimizado === undefined || optimized.has(p.productId) === args.producto_optimizado) &&
        (!args.origen_del_producto?.length || args.origen_del_producto.includes(originOf(p))) &&
        (!args.fotos_nuevas?.length || args.fotos_nuevas.includes(p.newPhotos)) &&
        (!args.video_nuevo?.length || args.video_nuevo.includes(p.newVideo)) &&
        (notPushed === null || notPushed.has(p.id) === args.titulo_sin_subir),
    );
    // El stock del producto para la medida de cada una, como lo calcula la app.
    const stockOf = new Map(
      (await ctx.db.publication.findMany({ where: { id: { in: filtered.map((p) => p.id) } }, select: PLAN_SELECT })).map((r) => [
        r.id,
        { sets: productStockOf(r), units: productStockUnits(r), perSale: r.unitsPerSale },
      ]),
    );
    const stockWanted = new Set(args.stock ?? []);
    const differs = (p: ScoredPublication) => {
      // Contra lo que alcanza el stock: con unidades por venta, stock / unidades.
      const stock = stockOf.get(p.id)?.sets ?? null;
      return stock !== null && p.quantity.channel !== null && stock !== p.quantity.channel;
    };
    const matching = filtered.filter((p) => {
      const stock = stockOf.get(p.id)?.sets ?? null;
      const band = stock === null ? 'sin-dato' : stock > 0 ? 'con' : 'sin';
      return (stockWanted.size === 0 || stockWanted.has(band)) && (!args.cantidad_distinta_al_stock || differs(p));
    });
    // Una publicación sin familia es una familia sola.
    const familyOf = (p: ScoredPublication) => p.familyId ?? p.id;
    // Agrupando, una fila por familia: la principal o, si no pasa los filtros, la primera que sí.
    const leads = new Map<string, ScoredPublication>();
    for (const p of matching) {
      const seen = leads.get(familyOf(p));
      if (!seen || (p.familyLeadId === p.id && seen.familyLeadId !== seen.id)) leads.set(familyOf(p), p);
    }
    const byFamily = args.agrupar_por_familia || args.agrupar_por_producto ? matching.filter((p) => leads.get(familyOf(p)) === p) : matching;
    // Por producto, una fila: su publicación más avanzada, para que el pipeline de la fila sea el del producto.
    // Primero una viva (ni finalizada, ni eliminada, ni descartada); entre ellas una Corregida, después la del paso
    // más adelantado y al final las Sin tocar. A igual avance, la principal de la medida y la principal de la familia.
    const advance = (p: ScoredPublication) => {
      const dead = p.channelStatus === 'CLOSED' || p.channelStatus === 'DELETED' || p.pipelineStatus === 'DISCARDED';
      const stage = p.pipelineStatus === 'CORRECTED' ? 100 : p.pipelineStatus === 'IN_PIPELINE' ? 1 + (p.pipelineStep ? PIPELINE_STEPS.indexOf(p.pipelineStep) : 0) : 0;
      return (dead ? 0 : 100_000) + stage * 100 + (p.mainOptionId === null ? 10 : 0) + (p.familyLeadId === p.id ? 1 : 0);
    };
    const products = new Map<string, ScoredPublication>();
    for (const p of matching) {
      const seen = products.get(p.productId);
      if (!seen || advance(p) > advance(seen)) products.set(p.productId, p);
    }
    const found = args.agrupar_por_producto ? matching.filter((p) => products.get(p.productId) === p) : byFamily;
    const unit = args.agrupar_por_producto ? 'productos' : args.agrupar_por_familia ? 'familias' : 'publicaciones';
    const from = args.desde ?? 0;
    const page = found.slice(from, from + (args.limite ?? 50));
    return {
      cuenta: account.slug,
      total: found.length,
      mostrando: page.length > 0 ? `${from + 1} a ${from + page.length}` : 'ninguna',
      ...((args.tipo_de_producto ?? []).length > 0 ? { tipos_usados: wantedTypes } : {}),
      publicaciones: page.map((p) => ({
        ...summary(ctx, account, p),
        familia_id: p.familyId,
        es_principal: p.familyId !== null && p.familyLeadId === p.id,
        marca: p.brand,
        medida: p.measure,
        producto_id: p.productId,
        producto_nombre: p.productName,
        producto_numero_de_pieza: p.partNumber,
        producto_optimizado: optimized.has(p.productId),
        origen_del_producto: originOf(p),
        fotos_nuevas: p.newPhotos,
        video_nuevo: p.newVideo,
        stock_del_producto: stockOf.get(p.id)?.sets ?? null,
        ...((stockOf.get(p.id)?.perSale ?? 1) > 1 ? { unidades_por_venta: stockOf.get(p.id)!.perSale, stock_del_producto_en_unidades: stockOf.get(p.id)!.units } : {}),
        cantidad_en_el_canal: p.quantity.channel,
        ...(notPushed?.has(p.id)
          ? (() => {
              const t = notPushed.get(p.id)!;
              return { titulo_sin_subir: { estado: t.kind === 'rechazado' ? 'rechazado por el canal' : 'sin subir', titulo_aprobado: t.approved, titulo_en_el_canal: t.inChannel, aprobado: when(t.approvedAt, account), ...(t.reason ? { motivo: t.reason } : {}) } };
            })()
          : {}),
      })),
      ...(args.incluir_tipos
        ? {
            tipos_de_producto: countBy(found, (p) => p.productType).map(([tipo, n]) => ({ tipo, [unit]: n })),
          }
        : {}),
      ...(args.incluir_marcas
        ? {
            marcas: countBy([...new Map(matching.map((p) => [familyOf(p), p])).values()], (p) => p.brand ?? 'Sin marca').map(([marca, familias]) => ({
              marca,
              familias,
            })),
          }
        : {}),
    };
  },
});

/** Cuántas hay de cada valor, de más a menos. Las que no tienen valor no cuentan. */
function countBy<T>(rows: T[], key: (row: T) => string | null): [string, number][] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const k = key(r);
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'es'));
}

// ───────────────────────────── Optimización por marca ─────────────────────────────

const LIVE_IN_CHANNEL: (typeof CHANNEL_STATUSES)[number][] = ['ACTIVE', 'PAUSED', 'UNDER_REVIEW', 'INACTIVE'];
const NO_BRAND = 'Sin marca';

const brandOptimizationSummary = defineTool({
  name: 'brand_optimization_summary',
  section: ['publicaciones', 'pipeline'],
  title: 'Ver la optimización por marca',
  description:
    'El avance de la optimización de una cuenta, marca por marca, contando productos (no publicaciones ni medidas: un producto con publicaciones en el canal y también Sin publicar cuenta una vez). universo "publicados": los productos con alguna publicación Activa, Pausada, En revisión o Inactiva. universo "con stock": los productos con stock en alguna de sus medidas, estén publicados o tengan solo publicaciones Sin publicar. Por cada marca: total de productos, optimizados importados del canal, optimizados creados en la app, sin optimizar y cuántos están solo Sin publicar. Optimizado = alguna de sus publicaciones está Corregida o en el paso Publicación, igual que producto_optimizado de search_catalog. El origen es origen_del_producto de search_catalog. Los productos sin marca en la ficha o con "Sin marca" escrito como marca van en la fila "Sin marca", con su lista para corregirlos (update_product_info), así la suma por marca coincide con el total. Las marcas escritas distinto solo en mayúsculas, acentos o espacios cuentan como una. universo "stock de Insur": todos los productos que Insur tiene con stock en Córdoba o Santa Fe (Rosario no cuenta), estén o no en la app, de la última lectura de la extensión de Chrome «Insur → E-commerce», que arma ese resumen en cada corrida, también en las de solo mostrar; devuelve ultima_lectura_de_insur con su fecha. Por marca de Insur: total de productos con stock, en_la_app, optimizados_importados_del_canal, optimizados_creados_en_la_app, sin_optimizar (están en la app y no están optimizados) y no_cargados_en_la_app; total = en_la_app + no_cargados_en_la_app. Un producto de Insur es el precodigo del artículo o, si no lo trae, su código sin la medida del final. Las marcas se cruzan sin importar mayúsculas ni acentos (Sabo = Sabó, LUK = LuK, DEXCO = Dexco) y por su comienzo cuando hay una sola posible (TIK Asia = TIK): marca_en_la_app dice con cuál cruzó, o null. Un producto de Insur está en la app si su código coincide con el número de pieza de un producto, con el SKU de una medida, o tiene un cruce hecho en Sistema de Insur. No hay precios ni cantidades de stock.',
  input: z.object({
    cuenta: accountArg,
    universo: z
      .enum(['publicados', 'con stock', 'stock de Insur'])
      .describe('publicados = productos con alguna publicación Activa, Pausada, En revisión o Inactiva. con stock = productos con stock, publicados o solo Sin publicar. stock de Insur = todos los productos que Insur tiene con stock en Córdoba o Santa Fe, estén o no en la app, de la última lectura de la extensión.'),
  }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const [all, origins] = await Promise.all([listScoredPublications(account.id, {}, ctx.db), productOrigins(ctx.db, account.id)]);
    const optimized = new Set(all.filter((p) => p.pipelineStatus === 'CORRECTED' || (p.pipelineStatus === 'IN_PIPELINE' && p.pipelineStep === 'PUBLISH')).map((p) => p.productId));
    if (args.universo === 'stock de Insur') {
      const read = await latestStockBrands(ctx.db, account.id);
      if (!read) {
        throw new McpToolError('Todavía no hay una lectura del stock de Insur por marca. La arma la extensión de Chrome «Insur → E-commerce» (versión 0.2.0 o más nueva) en cada corrida, también en las de solo mostrar: pedile a la persona que toque Actualizar ahora.');
      }
      const byCode = await appProductsByInsurCode(ctx.db, account.id);
      const appBrands = new Map<string, string>();
      for (const b of await ctx.db.product.findMany({ where: { accountId: account.id, brand: { not: null } }, distinct: ['brand'], select: { brand: true } })) {
        const name = b.brand?.trim();
        if (name && !appBrands.has(optionKey(name))) appBrands.set(optionKey(name), name);
      }
      const keys = [...appBrands.keys()];
      type InsurRow = { marca: string; marca_en_la_app: string | null; articulos_de_insur_con_stock: number; total: number; en_la_app: number; optimizados_importados_del_canal: number; optimizados_creados_en_la_app: number; sin_optimizar: number; no_cargados_en_la_app: number };
      const out: InsurRow[] = read.brands.map((b) => {
        const match = matchBrand(b.brandKey, keys);
        const row: InsurRow = { marca: b.brand, marca_en_la_app: match ? appBrands.get(match)! : null, articulos_de_insur_con_stock: b.articles, total: b.codes.length, en_la_app: 0, optimizados_importados_del_canal: 0, optimizados_creados_en_la_app: 0, sin_optimizar: 0, no_cargados_en_la_app: 0 };
        for (const code of b.codes) {
          const productId = byCode.get(code);
          if (!productId) {
            row.no_cargados_en_la_app++;
            continue;
          }
          row.en_la_app++;
          if (!optimized.has(productId)) row.sin_optimizar++;
          else if ((origins.get(productId) ?? 'creado en la app') === 'importado del canal') row.optimizados_importados_del_canal++;
          else row.optimizados_creados_en_la_app++;
        }
        return row;
      });
      const sum = (pick: (r: InsurRow) => number) => out.reduce((s, r) => s + pick(r), 0);
      return {
        cuenta: account.slug,
        universo: args.universo,
        ultima_lectura_de_insur: when(read.readAt, account),
        ...(read.preview ? { la_lectura_fue: 'de una corrida de solo mostrar' } : {}),
        que_cuenta: 'Productos de Insur con stock en Córdoba o Santa Fe. Rosario no cuenta. Un producto es el precodigo del artículo o, si no lo trae, su código sin la medida del final.',
        total: {
          marcas: out.length,
          articulos_de_insur_con_stock: sum((r) => r.articulos_de_insur_con_stock),
          productos: sum((r) => r.total),
          en_la_app: sum((r) => r.en_la_app),
          optimizados_importados_del_canal: sum((r) => r.optimizados_importados_del_canal),
          optimizados_creados_en_la_app: sum((r) => r.optimizados_creados_en_la_app),
          sin_optimizar: sum((r) => r.sin_optimizar),
          no_cargados_en_la_app: sum((r) => r.no_cargados_en_la_app),
        },
        marcas: out,
      };
    }
    // Las publicaciones que cuentan: las que están en el canal y las Sin publicar. Las finalizadas y las eliminadas no.
    const live = all.filter((p) => LIVE_IN_CHANNEL.includes(p.channelStatus) || p.channelStatus === 'UNPUBLISHED');
    const published = new Set(live.filter((p) => p.channelStatus !== 'UNPUBLISHED').map((p) => p.productId));
    let inUniverse: Set<string>;
    if (args.universo === 'publicados') inUniverse = published;
    else {
      // Con stock: alguna de sus publicaciones vende una medida con más de 0, como el filtro stock "con" de search_catalog.
      const rows = await ctx.db.publication.findMany({ where: { id: { in: live.map((p) => p.id) } }, select: PLAN_SELECT });
      const withStock = new Set(rows.filter((r) => (productStockOf(r) ?? 0) > 0).map((r) => r.id));
      inUniverse = new Set(live.filter((p) => withStock.has(p.id)).map((p) => p.productId));
    }
    type Row = { marca: string; total: number; optimizados_importados_del_canal: number; optimizados_creados_en_la_app: number; sin_optimizar: number; solo_sin_publicar: number };
    const rows = new Map<string, Row>();
    const unbranded: { producto_id: string; producto_nombre: string | null; producto_numero_de_pieza: string | null; marca_en_la_ficha: string | null; publicacion: string; link_app: string }[] = [];
    const seen = new Set<string>();
    for (const p of live) {
      if (!inUniverse.has(p.productId) || seen.has(p.productId)) continue;
      seen.add(p.productId);
      // Sin marca en la ficha, o con "Sin marca" escrito como marca: van juntos en la misma fila.
      const written = p.brand?.trim() || null;
      const brand = written && optionKey(written) !== optionKey(NO_BRAND) ? written : null;
      const key = brand ? optionKey(brand) : '';
      const row = rows.get(key) ?? { marca: brand ?? NO_BRAND, total: 0, optimizados_importados_del_canal: 0, optimizados_creados_en_la_app: 0, sin_optimizar: 0, solo_sin_publicar: 0 };
      rows.set(key, row);
      row.total++;
      if (!optimized.has(p.productId)) row.sin_optimizar++;
      else if ((origins.get(p.productId) ?? 'creado en la app') === 'importado del canal') row.optimizados_importados_del_canal++;
      else row.optimizados_creados_en_la_app++;
      if (!published.has(p.productId)) row.solo_sin_publicar++;
      if (!brand) unbranded.push({ producto_id: p.productId, producto_nombre: p.productName, producto_numero_de_pieza: p.partNumber, marca_en_la_ficha: written, publicacion: p.externalId ?? p.id, link_app: appLink(ctx, account, p.id) });
    }
    const list = [...rows.entries()].sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : b[1].total - a[1].total || a[1].marca.localeCompare(b[1].marca, 'es'))).map(([, r]) => r);
    const total = (pick: (r: Row) => number) => list.reduce((s, r) => s + pick(r), 0);
    return {
      cuenta: account.slug,
      universo: args.universo,
      total: {
        productos: total((r) => r.total),
        optimizados_importados_del_canal: total((r) => r.optimizados_importados_del_canal),
        optimizados_creados_en_la_app: total((r) => r.optimizados_creados_en_la_app),
        sin_optimizar: total((r) => r.sin_optimizar),
        solo_sin_publicar: total((r) => r.solo_sin_publicar),
      },
      marcas: list,
      ...(unbranded.length > 0 ? { productos_sin_marca: unbranded.slice(0, 100), ...(unbranded.length > 100 ? { productos_sin_marca_que_no_entraron: unbranded.length - 100 } : {}) } : {}),
    };
  },
});

// ───────────────────────────── Tablero ─────────────────────────────

const getPipelineBoard = defineTool({
  name: 'get_pipeline_board',
  section: 'pipeline',
  title: 'Ver el tablero del pipeline',
  description:
    'Muestra el tablero del pipeline de una cuenta: cuántas publicaciones hay en cada paso, cuáles son y hace cuántos días esperan en ese paso. Las que esperan hace más van primero. Se puede ver solo individuales o solo combos.',
  input: z.object({
    cuenta: accountArg,
    individual_o_combo: z
      .array(asEnum(KIND_OPTIONS.map((o) => o.value)))
      .optional()
      .describe('individual = productos individuales; combo = combos armados con productos individuales.'),
  }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const now = new Date();
    const kinds = parseKinds(args.individual_o_combo?.join(','));
    const [board, completed] = await Promise.all([
      listBoard(account.id, ctx.db).then(async (b) => ({ items: b, notes: await notesByCard(ctx.db, account.id, b.map((i) => i.id)) })),
      ctx.db.pipelineMovement.count({
        where: {
          exitKind: 'COMPLETED',
          exitedAt: { gte: new Date(now.getTime() - 30 * 24 * 3600_000) },
          publication: { product: { accountId: account.id } },
        },
      }),
    ]);
    const items = kinds.length > 0 ? board.items.filter((i) => kinds.includes(i.kind)) : board.items;
    // Las que tienen ficha con compatibilidades y 0 vehículos en el canal: no pueden terminar el paso Publicación.
    const gaps = await compatibilityGaps(ctx.db, { accountId: account.id });
    const gapById = new Map(gaps.filter((g) => g.loaded !== null).map((g) => [g.publicationId, g]));
    // Las que el canal no tiene sus vehículos no son un pendiente: no hay nada que se pueda subir.
    const pending = items.filter((i) => gapById.has(i.id) && !gapById.get(i.id)!.unavailable);
    return {
      ...(pending.length > 0
        ? {
            compatibilidades_pendientes: {
              cantidad: pending.length,
              que_es: 'Publicaciones del pipeline con ficha con compatibilidades y sin vehículos cargados en el canal: no pueden terminar el paso Publicación. La lista completa de la cuenta, con list_publications_without_vehicles.',
              codigos: pending.slice(0, 50).map((i) => i.externalId),
            },
          }
        : {}),
      cuenta: account.slug,
      en_el_pipeline: items.length,
      terminadas_ultimos_30_dias: completed,
      pasos: PIPELINE_STEPS.map((step) => {
        const inStep = items.filter((i) => i.pipelineStep === step);
        return {
          paso: step,
          nombre: PIPELINE_STEP_LABEL[step],
          cantidad: inStep.length,
          publicaciones: inStep.map((i) => ({
            ...summary(ctx, account, i),
            ...(gapById.has(i.id) ? { compatibilidades_pendientes: gapText(gapById.get(i.id)!, i.channelName) } : {}),
            en_el_paso_desde: when(i.stepSince, account),
            dias_en_el_paso: daysSince(i.stepSince, now),
            ...(board.notes[i.id]
              ? {
                  notas_del_equipo: board.notes[i.id].count,
                  ultima_nota: { texto: board.notes[i.id].last.text, quien: board.notes[i.id].last.author, cuando: when(board.notes[i.id].last.at, account) },
                }
              : {}),
          })),
        };
      }),
    };
  },
});

// ───────────────────────────── Publicación ─────────────────────────────

/** Las opciones de venta de una medida, como las ve Claude. */
function saleOptionsForClaude(data: SaleOptions, currentId: string) {
  return {
    opciones: data.options.map((o) => ({
      codigo: o.externalId,
      forma_de_cobro: o.planLabel,
      precio: o.price,
      descuento_pct: o.discount,
      estado: CHANNEL_STATUS_LABEL[o.status],
      ...(o.statusReason ? { motivo_del_estado: o.statusReason } : {}),
      principal: o.main,
      es_esta: o.id === currentId,
    })),
    ...(data.samePlan.length > 0
      ? { aviso: data.samePlan.map((d) => `${d.codes.join(' y ')} tienen la misma forma de cobro (${d.label}): el canal apaga una.`).join(' ') }
      : {}),
    que_es: 'La misma medida en varias publicaciones del canal, cada una con su forma de cobro y su precio. La principal es la que se trabaja en el pipeline; se cambia con set_main_sale_option.',
  };
}

const getPublication = defineTool({
  name: 'get_publication',
  section: ['publicaciones', 'pipeline', 'productos'],
  title: 'Ver una publicación',
  description:
    'Muestra todo de una publicación: la ficha del producto (la fuente de verdad), el título y la descripción actuales, los atributos del canal, los datos de catálogo del canal (cada campo del formulario de su categoría, con sus opciones y lo cargado), el precio (el de la app, el que leyó del canal y el último guardado en el paso Precio, con su margen), el puntaje y lo que le falta, la última medición, las visitas por semana (con las de antes y después de corregirla), las unidades vendidas en 90 días, el estado e historial del pipeline, el candado del título, la competencia cargada (de la publicación o, si el tipo de producto la comparte, del producto: competencia_de lo dice), las preguntas frecuentes y las reglas de la publicación (paso Preguntas y respuestas) y la investigación del producto: lo del fabricante, las aclaraciones para las imágenes, las preguntas de los compradores (las que llegaron solas del canal, con su respuesta y quién la hizo: su usuario, de dónde es, cuántas preguntas hizo y si ya compró; y las pegadas) y sus dolores y objeciones. La ficha y la investigación son del producto y las comparten todas sus publicaciones; las preguntas de la publicación propia son solo de esta.',
  input: z.object({ cuenta: accountArg, publicacion: publicationArg }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const id = await resolvePublication(ctx, account.id, args.publicacion);
    const [pub, [scored], movements, research, catalog] = await Promise.all([
      ctx.db.publication.findUniqueOrThrow({
        where: { id },
        select: {
          title: true,
          description: true,
          attributes: true,
          removedAttributes: true,
          ownQuestions: true,
          followsStock: true,
          unitsPerSale: true,
          // Lo último del Registro: lo que se subió, se tomó o no se pudo, con el motivo.
          syncChanges: {
            orderBy: { createdAt: 'desc' },
            take: LOG_SHOWN,
            select: { createdAt: true, field: true, kind: true, message: true, user: { select: { name: true } } },
          },
          channelCopy: { select: { readAt: true, photos: true, price: true, discount: true, installments: true, warranty: true, missingSince: true, flex: true, attributes: true, details: true } },
          warranty: true,
          price: true,
          discount: true,
          installments: true,
          priceDecisions: { orderBy: { decidedAt: 'desc' }, take: 1, include: { decidedBy: { select: { name: true } } } },
          faq: true,
          answerRules: true,
          autoAnswer: true,
          buyerQuestions: {
            where: { status: { in: ['UNANSWERED', 'ANSWERED'] }, text: { not: '' } },
            orderBy: { askedAt: 'desc' },
            take: RECEIVED_QUESTIONS,
            select: { text: true, answer: true, askedAt: true, storeId: true, buyerId: true },
          },
          measurements: { orderBy: { takenAt: 'desc' }, take: LATEST_MEASUREMENTS, select: { takenAt: true, metrics: true } },
          product: {
            select: {
              id: true,
              name: true,
              productType: true,
              brand: true,
              partNumber: true,
              engineSystem: true,
              line: true,
              origin: true,
              warranty: true,
              kitContents: true,
              specs: true,
              variants: { orderBy: { position: 'asc' }, select: { measure: true, sku: true } },
              compatibilities: {
                orderBy: { position: 'asc' },
                select: {
                  vehicleBrand: true,
                  model: true,
                  engine: true,
                  displacement: true,
                  fuel: true,
                  power: true,
                  excludedVersions: true,
                  yearFrom: true,
                  yearTo: true,
                  note: true,
                },
              },
              assets: { select: { kind: true } },
              _count: { select: { publications: true } },
            },
          },
        },
      }),
      listScoredPublications(account.id, { id }, ctx.db),
      listPipelineMovements(id, ctx.db),
      ctx.db.publication.findUniqueOrThrow({ where: { id }, select: { productId: true } }).then((p) => loadResearch(ctx.db, p.productId)),
      loadCatalogData(ctx.db, id),
    ]);
    const product = pub.product;
    const [combo, knowledge, plans, stock, buyers, visits, units, notes, byBranch, flexPlan] = await Promise.all([
      loadCombo(ctx.db, product.id),
      loadKnowledge(ctx.db, product.id),
      plansFor(ctx.db, [id]),
      ctx.db.product.findUniqueOrThrow({
        where: { id: product.id },
        select: { stockSince: true, showMore: true, stock: { select: { key: true, quantity: true, outSince: true } }, ...COST_SELECT },
      }),
      loadBuyerFacts(ctx.db, pub.buyerQuestions),
      loadVisits(ctx.db, id).catch(() => null),
      unitsLast90(ctx.db, [id]),
      listNotes(ctx.db, { accountId: account.id, publicationId: id, take: NOTES_SHOWN }),
      branchStockText(ctx.db, product.id, stockSlots(product.variants)),
      flexPlans(ctx.db, [id]).then((m) => m.get(id) ?? null),
    ]);
    // Lo que dice el sistema de Insur de este producto, solo de referencia.
    const insurData = await insurDataForClaude(ctx.db, { accountId: account.id, productId: product.id });
    // Las piezas: lo que recibe el comprador contra lo que dicen el catálogo, el kit y el título.
    const pieces = await piecesForClaude(ctx.db, account.id, id);
    const plan = plans.get(id) ?? null;
    const planRow = pub.unitsPerSale > 1 ? await ctx.db.publication.findUnique({ where: { id }, select: PLAN_SELECT }) : null;
    const r = research.research;
    const manufacturerText = withoutPrices(r?.manufacturerText ?? null);
    const measurement = pub.measurements[0] ?? null;
    const [family, saleOptions, copyState] = await Promise.all([
      familyOf(ctx.db, id),
      loadSaleOptions(ctx.db, id),
      ctx.db.channelCopy.findUnique({ where: { publicationId: id }, select: { status: true, statusReason: true, readAt: true } }),
    ]);
    const closing = await ctx.db.publication.findUniqueOrThrow({ where: { id }, select: { closeWantedAt: true, closeWantedWhy: true, closeTries: true, closeLastTryAt: true, closeLastError: true, closeManual: true } });
    // La competencia: la de esta publicación o, si el tipo la comparte, la del producto.
    const competitorsOf = (await competitorOwner(ctx.db, id))!;
    const competitors = await loadCompetitors(ctx.db, competitorsOf, COMPETITOR_SELECT);
    // Las otras opciones de venta de cada medida de la familia, sin repetir la medida.
    const familyOptions = family
      ? await Promise.all(familyMeasures(family.members).map(async (m) => [m.id, m.options.length > 0 ? await loadSaleOptions(ctx.db, m.id) : null] as const))
      : [];
    const optionsOf = new Map(familyOptions);
    const notPushed = (await titlesNotPushed(ctx.db, { accountId: account.id, publicationIds: [id] })).get(id);
    const pack = await packageState(ctx.db, id);
    const [vehicleGap] = await compatibilityGaps(ctx.db, { accountId: account.id, publicationIds: [id] });
    const channelNameOfPub = scored.channelName;
    const pendingByMeasure = await loadPendingByMeasure(ctx.db, id).catch(() => []);
    return {
      ...summary(ctx, account, scored),
      ...(pack.loaded || pack.factory
        ? {
            paquete: {
              cargado: pack.loaded ? packageText(pack.loaded) : 'falta cargarlo en los datos de catálogo',
              empaque_de_fabrica_del_canal: pack.factory ? `${packageText(pack.factory)}${pack.from ? `, leído de ${pack.from}` : ''}` : 'el canal no lo informa',
              ...(pack.warning ? { aviso: pack.warning } : {}),
            },
          }
        : {}),
      ...(notPushed ? { titulo_sin_subir: titleNotPushedOut(notPushed, account) } : {}),
      // El estado tal como lo leyó del canal, con el motivo que informa.
      ...(copyState
        ? {
            estado_leido_del_canal: {
              estado: CHANNEL_STATUS_LABEL[copyState.status],
              motivo: copyState.statusReason ?? 'el canal no informa ninguno',
              leido: when(copyState.readAt, account),
            },
          }
        : {}),
      // Anotada por finalizar: cuántas veces se le pidió al canal y qué respondió.
      ...(closing.closeWantedAt
        ? {
            por_finalizar: {
              desde: when(closing.closeWantedAt, account),
              por_que: closing.closeWantedWhy,
              intentos: closing.closeTries,
              ultimo_intento: closing.closeLastTryAt ? when(closing.closeLastTryAt, account) : null,
              respuesta_del_canal: closing.closeLastError,
              como_sigue: closing.closeManual ? 'El canal no deja finalizarla ni eliminarla desde la app: hay que eliminarla a mano en su panel. La app ya no reintenta.' : 'La app lo reintenta cada hora: finalizar y, si el canal no deja, eliminar.',
            },
          }
        : {}),
      // La misma medida en otras publicaciones del canal, cada una con su forma de cobro y su precio.
      ...(saleOptions && !family ? { opciones_de_venta: saleOptionsForClaude(saleOptions, id) } : {}),
      // Las medidas de su familia: lo que es de la familia se guarda en todas.
      ...(family
        ? {
            familia: {
              medidas: familyMeasures(family.members).map((m) => {
                const options = optionsOf.get(m.id) ?? null;
                return {
                  medida: m.measure ?? 'sin elegir',
                  codigo: m.externalId,
                  principal: m.lead,
                  precio_propio: m.ownPrice,
                  es_esta: m.id === id || m.options.some((o) => o.id === id),
                  ...(options ? { opciones_de_venta: saleOptionsForClaude(options, id) } : {}),
                };
              }),
              que_es_de_la_familia:
                'El paso del pipeline, el título, la descripción, los datos de catálogo, las preguntas frecuentes, las reglas del bot, responder solo y el precio, salvo las medidas que cuestan distinto, que llevan su propio precio, cuotas y descuento. Se guardan en todas las medidas a la vez.',
            },
          }
        : {}),
      titulo: pub.title,
      ...(() => {
        // Solo informativo: no es una diferencia ni queda por subir.
        const d = pub.channelCopy?.details;
        const inChannel = d && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>).titleInChannel : null;
        return typeof inChannel === 'string' && inChannel
          ? { aviso_del_titulo: `El título del canal es «${inChannel}»: solo se diferencia del de la app en la medida que vende esta publicación. No es una diferencia: no queda por subir ni se trae del canal.` }
          : {};
      })(),
      ...(vehicleGap ? { compatibilidades_pendientes: `${gapText(vehicleGap, channelNameOfPub)}${vehicleGap.loaded === null || vehicleGap.unavailable ? '' : ' Hasta entonces no se puede terminar el paso Publicación.'}` } : {}),
      descripcion: pub.description,
      // Lo último que se leyó del canal, con su fecha. Guardar datos de catálogo en la app no lo cambia: cambia cuando se suben y se vuelve a leer.
      atributos_en_el_canal: pub.channelCopy && !pub.channelCopy.missingSince ? safeList(parseNameValueList(pub.channelCopy.attributes)) : 'Sin leer del canal',
      atributos_en_el_canal_leidos: pub.channelCopy && !pub.channelCopy.missingSince ? when(pub.channelCopy.readAt, account) : null,
      // Lo que tiene guardado la app, se haya subido o no.
      atributos_en_la_app: safeList(parseNameValueList(pub.attributes)),
      ...(() => {
        // Los datos de catálogo que se borraron a propósito y el canal volvió a poner. La app no los copia.
        const back = pub.channelCopy && !pub.channelCopy.missingSince ? returnedAttributes(parseRemovedAttributes(pub.removedAttributes), parseNameValueList(pub.channelCopy.attributes)) : [];
        return back.length > 0
          ? {
              volvieron_en_el_canal: {
                que_son: 'Datos de catálogo que se borraron a propósito en la app y el canal volvió a poner por su cuenta. La app no los copió: quedan por subir para borrarlos otra vez con push_catalog_data. Si vuelven más de una vez, el canal no los deja borrados desde la app y hay que borrarlos a mano allá, en Modificar, Características secundarias: la app deja una tarea.',
                datos: back.map((b) => ({ dato: b.name, valor_en_el_canal: b.value, se_borro: when(new Date(b.removedAt), account), veces_que_volvio: b.times })),
              },
            }
          : {};
      })(),
      datos_de_catalogo: catalogForClaude(catalog),
      // Lo cargado por medida para medidas que todavía no tienen su publicación: pasa solo cuando se crean.
      ...(pendingByMeasure.length > 0
        ? { por_medida_pendientes_de_la_familia: { que_es: 'Datos de catálogo guardados por medida de la ficha, para medidas que todavía no tienen su publicación. Pasan solos a cada publicación cuando create_publication, add_family_measure o create_in_channel crean las medidas.', medidas: pendingByMeasure.map((x) => ({ medida: x.measure, valores: x.values })) } }
        : {}),
      // Si ofrece Envíos Flex, como lo leyó la app del canal. Se cambia con set_publication_flex.
      envios_flex: pub.channelCopy ? flexLabel(pub.channelCopy.flex) : 'Sin leer del canal',
      // En una cuenta con sucursales: si Flex sigue al stock de las sucursales con Flex y qué le toca.
      ...(flexPlan
        ? {
            flex_por_stock: flexPlan.follows
              ? { sigue_al_stock: true, le_toca: flexLabel(flexPlan.on), motivo: flexPlan.reason }
              : { sigue_al_stock: false, motivo: flexPlan.reason },
          }
        : {}),
      fotos_en_el_canal: pub.channelCopy ? { cantidad: Array.isArray(pub.channelCopy.photos) ? pub.channelCopy.photos.length : 0, leidas: when(pub.channelCopy.readAt, account) } : null,
      registro: pub.syncChanges.map((c) => ({
        fecha: when(c.createdAt, account),
        dato: fieldLabel(c.field),
        que_paso: kindLabel(c.kind),
        ...(c.message ? { motivo: c.message } : {}),
        quien: c.user?.name ?? 'Automático',
      })),
      // La garantía: la que cargó la app (para subir con push_warranties) y la que leyó del canal. Se carga con set_warranty.
      garantia: {
        en_la_app: pub.warranty ? warrantyLabel(parseWarranty(pub.warranty)) : 'Sigue a la del canal',
        en_el_canal: pub.channelCopy?.warranty ? warrantyLabel(parseWarranty(pub.channelCopy.warranty)) : 'Sin leer del canal',
      },
      // De a cuántas unidades del stock vende. Se cambia con set_units_per_sale.
      unidades_por_venta: pub.unitsPerSale,
      ...(pieces ? { piezas: pieces } : {}),
      cantidad_disponible: {
        actualizacion_automatica: pub.followsStock ? 'prendida' : 'apagada',
        ...(pub.unitsPerSale > 1 ? { vende_de_a: pub.unitsPerSale, stock_del_producto_en_unidades: planRow ? productStockUnits(planRow) : null, cantidad_para_el_canal: planRow ? productStockOf(planRow) : null } : {}),
        ...(plan?.managed
          ? { sale_del_stock_del_producto: true, cantidad: plannedText(plan), ...(plan.measure ? { vende_solo_la_medida: plan.measure.label } : {}) }
          : { sale_del_stock_del_producto: false, motivo: plan?.reason ?? null }),
      },
      // El precio de la app (el borrador para subir) y el que leyó del canal. Se decide con get_price_step y save_price.
      precio: (() => {
        const copy = pub.channelCopy && !pub.channelCopy.missingSince ? pub.channelCopy : null;
        const d = pub.priceDecisions[0] ?? null;
        const appPlan = pub.installments;
        const channelPlan = copy?.installments ?? null;
        const stale = d && channelPlan !== null && d.installments !== channelPlan;
        return {
          ...(appPlan !== null && channelPlan !== null && appPlan !== channelPlan
            ? { aviso_de_cuotas: `La app tiene guardado ${planLabel(appPlan).toLowerCase()} y en el canal está con ${planLabel(channelPlan).toLowerCase()}. Si se sube el precio, cambia la forma de cobro en el canal. Si no es lo que querés, guardá el precio de nuevo con la forma de cobro del canal (save_price).` }
            : {}),
          ...(stale ? { aviso_del_ultimo_guardado: `El último precio guardado es de ${planLabel(d.installments).toLowerCase()} y esta publicación está en el canal con ${planLabel(channelPlan!).toLowerCase()}: se guardó para la pestaña cuando su principal tenía esa forma de cobro. No es el precio de esta publicación.` } : {}),
          en_la_app: { precio_publicado: num(pub.price), descuento_pct: num(pub.discount), cuotas: pub.installments === null ? null : planLabel(pub.installments) },
          en_el_canal: copy ? { precio_publicado: num(copy.price), descuento_pct: num(copy.discount), cuotas: copy.installments === null ? null : planLabel(copy.installments) } : null,
          ultimo_guardado: d
            ? decisionForClaude({
                listPrice: Number(d.listPrice),
                discountPct: Number(d.discountPct),
                installments: d.installments,
                finalPrice: Number(d.finalPrice),
                marginPct: Number(d.marginPct),
                minMarginPct: Number(d.minMarginPct),
                belowMinConfirmed: d.belowMinConfirmed,
                decidedAt: d.decidedAt,
                decidedBy: d.decidedBy?.name ?? null,
              })
            : null,
        };
      })(),
      ficha: {
        producto_id: product.id,
        nombre: product.name,
        publicaciones_que_la_comparten: product._count.publications,
        individual_o_combo: combo ? PRODUCT_KIND_LABEL[combo.kind] : null,
        ...(combo?.kind === 'COMBO'
          ? {
              productos_del_combo: combo.items.map((i) => ({
                nombre: i.name,
                cantidad: i.quantity,
                marca: i.brand,
                numero_de_pieza: i.partNumber,
              })),
            }
          : combo && combo.inCombos.length > 0
            ? { forma_parte_de_combos: combo.inCombos.map((c) => ({ nombre: c.name, cantidad: c.quantity })) }
            : {}),
        tipo: product.productType,
        marca: product.brand,
        numero_de_pieza: product.partNumber,
        sistema_del_motor: product.engineSystem,
        linea: product.line,
        origen: product.origin,
        garantia: product.warranty,
        contenido_del_kit: product.kitContents,
        ficha_tecnica: safeList(parseNameValueList(product.specs)),
        variantes: product.variants.map((v) => ({ medida: v.measure, sku: v.sku })),
        // Solo las medidas de la ficha: el stock de una medida que ya no está no lo usa ninguna publicación.
        stock: stock.stockSince
          ? stockText(stockSlots(product.variants).map((s) => ({ label: s.label, quantity: stock.stock.find((x) => x.key === s.key)?.quantity ?? 0 })))
          : 'La app todavía no lleva el stock de este producto.',
        ...(byBranch && stock.stockSince ? { stock_por_sucursal: byBranch } : {}),
        ...(insurData ? { datos_de_insur: insurData } : {}),
        // El costo de reposición sin IVA, el de cada medida si tiene: la base del paso Precio.
        costo_de_reposicion_sin_iva: costsForClaude(costLines(stock).lines),
        // Con la opción, los canales muestran 6 con 5 o menos, también en 0, y cada medida tiene su alarma.
        mostrar_mas_de_5: stock.showMore,
        ...(stock.showMore
          ? {
              alarmas_de_stock: stockSlots(product.variants).flatMap((s) => {
                const row = stock.stock.find((x) => x.key === s.key);
                if (!row || (!row.outSince && row.quantity > 1)) return [];
                const state =
                  row.outSince || row.quantity <= 0
                    ? `sin stock${row.outSince ? ` desde ${row.outSince.toISOString()}` : ''}${row.quantity < 0 ? `, ${owedText(-row.quantity).toLowerCase()}` : ''}`
                    : 'queda 1';
                return [{ ...(s.label ? { medida: s.label } : {}), estado: state }];
              }),
            }
          : {}),
        compatibilidades: product.compatibilities.map((c) => ({
          marca: c.vehicleBrand,
          modelo: c.model,
          motor: c.engine,
          cilindrada: c.displacement,
          combustible: c.fuel,
          ...(c.power ? { potencia: c.power } : {}),
          ...(c.excludedVersions ? { versiones_que_no: c.excludedVersions } : {}),
          desde: c.yearFrom,
          hasta: c.yearTo,
          nota: c.note,
        })),
        fotos: product.assets.filter((a) => a.kind === 'PHOTO').length,
        videos: product.assets.filter((a) => a.kind === 'VIDEO').length,
      },
      puntaje: {
        valor: scored.score,
        le_falta: scored.missing.map((m) => ({ regla: m.name, peso: m.weight, detalle: m.detail })),
      },
      ultima_medicion: measurement ? { fecha: when(measurement.takenAt, account), metricas: metricsOf(latestMetrics(pub.measurements)) } : null,
      // Contadas con las ventas leídas del canal; si la tienda todavía no las tiene, no está.
      ...(units.has(id) ? { unidades_vendidas_90d: units.get(id) } : {}),
      visitas: visitsForClaude(visits),
      titulo_bloqueado: lockValue(scored.titleLock),
      notas_del_equipo: notesForClaude(notes, account),
      pipeline: {
        estado: PIPELINE_STATUS_LABEL[scored.pipelineStatus],
        paso: scored.pipelineStep ? PIPELINE_STEP_LABEL[scored.pipelineStep] : null,
        motivo_de_salida: scored.pipelineRemoval ? PIPELINE_REMOVAL_LABEL[scored.pipelineRemoval] : null,
        historial: movements.map((m) => ({
          paso: PIPELINE_STEP_LABEL[m.step],
          entro: when(m.enteredAt, account),
          entro_por: m.user?.name ?? null,
          salio: when(m.exitedAt, account),
          como_salio: m.exitKind ? PIPELINE_EXIT_LABEL[m.exitKind] : null,
          motivo: m.removal ? PIPELINE_REMOVAL_LABEL[m.removal] : null,
          salio_por: m.exitedBy?.name ?? null,
        })),
      },
      // El paso Preguntas y respuestas: es de la publicación, no del producto.
      preguntas_y_respuestas: {
        preguntas_frecuentes: richTextToMarkdown(pub.faq) || null,
        cuando_responde_una_persona: richTextToMarkdown(pub.answerRules) || null,
        claude_responde_solo: pub.autoAnswer,
      },
      competencia: competitors.map(competitorOut),
      // De quién es la lista: de esta publicación, o del producto y compartida por todas sus publicaciones.
      competencia_de: competitorsOf.scope === 'PRODUCT' ? 'producto' : 'publicacion',
      ...(competitorsOf.scope === 'PRODUCT' ? { competencia_compartida_por: competitorsOf.publications } : {}),
      investigacion: {
        fabricante: {
          sitio: r?.manufacturerSite ?? null,
          pagina_del_producto: r?.manufacturerProductUrl ?? null,
          texto: manufacturerText.text,
          ...(manufacturerText.hidden > 0 ? {
                aviso:
                  manufacturerText.hidden === 1
                    ? 'Se ocultó una línea que parecía un precio.'
                    : `Se ocultaron ${manufacturerText.hidden} líneas que parecían precios.`,
              } : {}),
          archivos: research.files.map((f) => ({
            nombre: f.name,
            tipo: f.kind === 'PDF' ? 'pdf' : 'imagen',
            kb: Math.max(1, Math.round(f.size / 1024)),
            link: `${ctx.baseUrl}${fileHref(f.id)}`,
          })),
        },
        // Contexto, preguntas frecuentes, condiciones y aclaraciones que cargó la tienda.
        lo_que_sabe_la_tienda: richTextToMarkdown(knowledge.own) || null,
        // Un combo hereda lo que se sabe de cada producto que lo forma.
        ...(knowledge.parts.length > 0
          ? { lo_que_sabe_la_tienda_de_sus_productos: knowledge.parts.map((x) => ({ producto: x.name, texto: richTextToMarkdown(x.html) })) }
          : {}),
        aclaraciones_para_imagenes: richTextToMarkdown(r?.clarifications ?? null) || null,
        preguntas: {
          // Las que llegaron solas del canal, con su respuesta si la tiene.
          // Con quién la hizo: su usuario, de dónde es, cuántas preguntas hizo y si ya compró.
          recibidas: pub.buyerQuestions.map((q) => ({
            pregunta: q.text,
            respuesta: q.answer,
            fecha: q.askedAt.toISOString().slice(0, 10),
            ...buyerForClaude(q.buyerId ? buyers.get(buyerKey(q.storeId, q.buyerId)) : undefined),
          })),
          propia: pub.ownQuestions,
          competencia: r?.competitorQuestions ?? null,
        },
        dolores: research.pains.map((i) => i.text),
        objeciones: research.objections.map((i) => i.text),
      },
    };
  },
});

// ───────────────────────────── Título ─────────────────────────────

async function titleContext(ctx: McpContext, args: { cuenta?: string; publicacion: string }) {
  const account = await resolveAccount(ctx, args.cuenta);
  const id = await resolvePublication(ctx, account.id, args.publicacion);
  const tc = await loadTitleContext(ctx.db, account.id, id);
  if (!tc) throw new McpToolError('La publicación no está en la cuenta.');
  return { account, tc };
}

const getTitleWorkspace = defineTool({
  name: 'get_title_workspace',
  section: 'pipeline',
  title: 'Ver el trabajo del título',
  description:
    'Muestra el paso Título de una publicación: el candado y la decisión tomada, las reglas y la estructura sugerida, las semillas, las sugerencias del buscador guardadas con su fecha, el mapa de palabras con las tildadas, las búsquedas principales y sus posiciones, las propuestas guardadas, la competencia y el último título aprobado. Si el producto es un combo, trae los productos que lo forman: el título tiene que dejar claro que trae varios.',
  input: z.object({ cuenta: accountArg, publicacion: publicationArg }),
  readOnly: true,
  async run(ctx, args) {
    const { account, tc } = await titleContext(ctx, args);
    const combo = await loadCombo(ctx.db, tc.publication.productId);
    const current = tc.publication.title ?? '';
    const usable = tc.words.filter((w) => w.status === 'use').map((w) => w.word);
    const notPushed = (await titlesNotPushed(ctx.db, { accountId: account.id, publicationIds: [tc.publication.id] })).get(tc.publication.id);
    return {
      ...(notPushed ? { titulo_sin_subir: titleNotPushedOut(notPushed, account) } : {}),
      publicacion: {
        id: tc.publication.id,
        codigo: tc.publication.externalId,
        titulo_actual: tc.publication.title,
        pipeline: pipelineLabel({ ...tc.publication, pipelineRemoval: null }),
        link_app: appLink(ctx, account, tc.publication.id),
      },
      canal: tc.channel.name,
      titulo_bloqueado: lockValue(tc.titleLock),
      decision_del_bloqueo: tc.lockDecision ? LOCK_DECISION_LABEL[tc.lockDecision] : null,
      ficha: {
        nombre: tc.product.name,
        ...comboForAi(comboParts(combo)),
        tipo: tc.product.productType,
        marca: tc.product.brand,
        numero_de_pieza: tc.product.partNumber,
        linea: tc.product.line,
        variantes: tc.product.variants.map((v) => ({ medida: v.measure, sku: v.sku })),
        compatibilidades: tc.product.compatibilities.map((c) => ({
          marca: c.vehicleBrand,
          modelo: c.model,
          motor: c.engine,
          cilindrada: c.displacement,
          combustible: c.fuel,
          desde: c.yearFrom,
          hasta: c.yearTo,
          nota: c.note,
        })),
      },
      reglas: {
        largo_maximo: tc.rules.maxLength,
        signos_no_permitidos: tc.rules.forbiddenChars,
        palabras_no_permitidas: tc.rules.forbiddenWords,
        estructura_sugerida: structureFor(tc.rules, tc.product.productType),
        son_de_la_cuenta: tc.customRules,
      },
      semillas: tc.seeds,
      semillas_guardadas: tc.seedsSaved,
      sugerencias_del_buscador: tc.captures.map((c) => ({
        semilla: c.seed,
        se_escribio: c.query,
        sugerencias: c.suggestions,
        origen: c.source === 'AUTO' ? 'leído por la app' : 'cargado a mano',
        fecha: when(c.capturedAt, account),
      })),
      mapa_de_palabras: {
        total: tc.words.length,
        palabras: tc.words.slice(0, MAX_WORDS).map((w) => ({
          palabra: w.word,
          en_sugerencias: w.inSuggestions,
          en_competencia: w.inCompetitors,
          estado: w.status ? WORD_STATUS_LABEL[w.status] : null,
        })),
      },
      palabras_tildadas: usable,
      busquedas_principales: tc.mainSearches,
      posiciones: tc.positions.map((p) => ({
        busqueda: p.query,
        pagina: p.page,
        posicion: p.position,
        paginas_revisadas: p.pagesChecked,
        origen: p.source === 'AUTO' ? 'leído por la app' : 'cargado a mano',
        ...(p.matchedCode ? { aparece_con: p.matchedCode, organico: p.organic } : {}),
        fecha: when(p.checkedAt, account),
      })),
      propuestas: tc.proposals.map((p) => ({ titulo: p.title, motivo: p.reason })),
      propuestas_fecha: when(tc.proposalsAt, account),
      competencia: tc.competitors.map(competitorOut),
      competencia_de: tc.competitorsOwner.scope === 'PRODUCT' ? 'producto' : 'publicacion',
      ...(tc.competitorsOwner.scope === 'PRODUCT' ? { competencia_compartida_por: tc.competitorsOwner.publications } : {}),
      ultimo_titulo_aprobado: tc.lastApproval
        ? {
            resultado: tc.lastApproval.outcome,
            antes: tc.lastApproval.before,
            titulo: tc.lastApproval.title,
            por: tc.lastApproval.user?.name ?? null,
            fecha: when(tc.lastApproval.createdAt, account),
          }
        : null,
      chequeo_del_titulo_actual: current ? checkTitle(current, tc.rules, usable.length > 0 ? { usableWords: usable } : {}) : null,
    };
  },
});

/** El título aprobado que no llegó al canal, para get_publication y get_title_workspace. */
function titleNotPushedOut(t: TitleNotPushed, account: AccountRef) {
  return {
    aviso: t.kind === 'rechazado' ? 'Título aprobado rechazado por el canal' : 'Título aprobado sin subir: falta subirlo con push_titles',
    titulo_aprobado: t.approved,
    titulo_en_el_canal: t.inChannel,
    aprobado: when(t.approvedAt, account),
    ...(t.approvedBy ? { aprobado_por: t.approvedBy } : {}),
    ...(t.kind === 'rechazado' ? { motivo_del_rechazo: t.reason } : {}),
  };
}

const checkTitleTool = defineTool({
  name: 'check_title',
  section: 'pipeline',
  title: 'Chequear un título',
  description:
    'Chequea un título para una publicación con el mismo control de la app: largo, signos y palabras no permitidas, palabras repetidas o sin tildar, y qué búsquedas cubre. Un título con errores no se puede aprobar. Usala antes de proponer un título.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    titulo: z.string().describe('El título a chequear.'),
  }),
  readOnly: true,
  async run(ctx, args) {
    const { tc } = await titleContext(ctx, args);
    const usable = tc.words.filter((w) => w.status === 'use').map((w) => w.word);
    const check = checkTitle(args.titulo, tc.rules, usable.length > 0 ? { usableWords: usable } : {});
    const warnings = [...check.warnings];
    if (tc.titleLock.locked && !tc.lockDecision) {
      warnings.push('El título está bloqueado: antes de aprobar hay que decidir si se mantiene o se prueba en la copia con cuotas.');
    }
    const suggestions = titleCoverage(args.titulo, tc.suggestions);
    const main = titleCoverage(args.titulo, tc.mainSearches);
    return {
      titulo: args.titulo.trim(),
      caracteres: check.length,
      largo_maximo: tc.rules.maxLength,
      se_puede_aprobar: check.errors.length === 0,
      errores: check.errors,
      avisos: warnings,
      estructura_sugerida: structureFor(tc.rules, tc.product.productType),
      busquedas_principales: { cubre: main.covered, no_cubre: main.missing },
      sugerencias_del_buscador: {
        cubre: suggestions.covered.length,
        de: suggestions.covered.length + suggestions.missing.length,
        no_cubre: suggestions.missing.slice(0, 30),
      },
    };
  },
});

export const READ_TOOLS = [listAccounts, searchCatalog, brandOptimizationSummary, getPipelineBoard, getPublication, getTitleWorkspace, checkTitleTool];
