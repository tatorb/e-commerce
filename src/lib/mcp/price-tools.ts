import { z } from 'zod';
import { CHANNEL_STATUS_LABEL } from '@/domain/channel-status';
import { loadOptionTable, type OptionTable } from '@/lib/option-table';
import { campaignPriceForMargin, resultAt } from '@/domain/option-table';
import { ConnectError } from '@/channels/connect';
import type { FaceField } from '@/domain/channel-sync';
import { measuresText } from '@/domain/costs';
import {
  installmentCostPct,
  isInstallmentPlan,
  LOW_INTEREST_PLAN,
  marginLevel,
  marginOf,
  planLabel,
  PRICING_KEYS,
  PRICING_LABEL,
  references,
  resolvePricing,
  simulate,
  type InstallmentPlan,
  type MarginLevel,
  type PricingKey,
  type PricingParams,
} from '@/domain/pricing';
import { campaignOutcomeState, campaignPrice, campaignRevenue, combinedBounds, discountOptions, type CampaignOutcomeState } from '@/domain/promotions';
import { logActivity } from '@/lib/activity';
import { readPromotions, type PromotionsResult } from '@/lib/channel-promotions';
import { CampaignError, cancelPendingCampaigns, campaignText, familyCampaignAction, matchesCampaign, optionsCampaignAction, pendingCampaigns, type CampaignOutcome } from '@/lib/channel-campaigns';
import { familyCampaigns, membersText, splitText } from '@/domain/family-campaigns';
import { measuresOf } from '@/lib/media';
import { pushDrafts, PushError } from '@/lib/channel-push';
import { loadPricingSettings, loadPriceStep, PricingError, saveFlatPrice, saveOptionPrice, savePriceDecision, savePricingSettings, type PriceGroupData } from '@/lib/pricing';
import { listToPush } from '@/lib/queries/sync';
import { priceRiseRisks, priceRiskText } from '@/lib/promo/price-risk';
import { replanChangedPrices } from '@/lib/promo/plan';
import { McpToolError, accountArg, defineTool, findPublication, publicationArg, resolveAccount, resolvePublication, type McpContext } from './tool';

// El precio desde Claude: lo mismo que el paso Precio y Ajustes > Precios, con
// los mismos permisos. Guardar un precio lo deja en Por subir, como la
// pantalla; push_prices lo manda al canal como el botón de Por subir, pero
// solo el precio, las cuotas y el descuento.

/** Cómo se llama cada costo del precio para Claude, en lo que lee y en lo que manda. */
export const PRICING_NAME: Record<PricingKey, string> = {
  channelFeePct: 'cargo_del_canal_pct',
  taxesPct: 'impuestos_pct',
  vatRatePct: 'iva_pct',
  installmentsLowPct: 'cuota_promocionada_pct',
  installments3Pct: 'cuotas_3_pct',
  installments6Pct: 'cuotas_6_pct',
  installments9Pct: 'cuotas_9_pct',
  installments12Pct: 'cuotas_12_pct',
  adsPct: 'publicidad_pct',
  returnsPct: 'devoluciones_pct',
  shipping: 'envio',
  packaging: 'embalaje',
  minMarginPct: 'margen_minimo_pct',
  targetMarginPct: 'margen_objetivo_pct',
};

const OPTIONAL: PricingKey[] = ['installmentsLowPct', 'installments3Pct', 'installments6Pct', 'installments9Pct', 'installments12Pct'];

/** Los costos como los ve Claude, con su nombre. Null en un plan de cuotas es sin cargar. */
export function pricingForClaude(values: Partial<PricingParams>): Record<string, number | null> {
  return Object.fromEntries(PRICING_KEYS.filter((k) => k in values).map((k) => [PRICING_NAME[k], values[k] as number | null]));
}

/** Los costos que manda Claude: cada uno opcional; null lo vuelve al de abajo (en un producto, al de la cuenta). */
const pricingArgs = z
  .object(
    Object.fromEntries(
      PRICING_KEYS.map((k) => [
        PRICING_NAME[k],
        z
          .number()
          .min(0)
          .max(k === 'shipping' || k === 'packaging' ? 100_000_000 : k === 'minMarginPct' || k === 'targetMarginPct' ? 1000 : 99)
          .nullable()
          .optional()
          .describe(`${PRICING_LABEL[k]}${k === 'shipping' || k === 'packaging' ? ', en pesos' : ', en %'}.`),
      ]),
    ) as Record<string, z.ZodOptional<z.ZodNullable<z.ZodNumber>>>,
  )
  .strict();

/** Lo que mandó Claude, por clave de la app. undefined: no se tocó; null: se borra. */
function pricingFrom(args: Record<string, number | null | undefined> | undefined): Partial<Record<PricingKey, number | null>> {
  const out: Partial<Record<PricingKey, number | null>> = {};
  for (const k of PRICING_KEYS) {
    const v = args?.[PRICING_NAME[k]];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Junta lo que había con lo que cambia: null borra, salvo un plan de cuotas en la cuenta, que queda sin cargar. */
function merged(before: Partial<PricingParams>, changes: Partial<Record<PricingKey, number | null>>, keepNull: boolean): Partial<PricingParams> {
  const out: Partial<Record<PricingKey, number | null>> = { ...before };
  for (const [k, v] of Object.entries(changes) as [PricingKey, number | null][]) {
    if (v === null && !(keepNull && OPTIONAL.includes(k))) delete out[k];
    else out[k] = v;
  }
  if (out.minMarginPct !== undefined && out.targetMarginPct !== undefined && (out.targetMarginPct as number) < (out.minMarginPct as number)) {
    throw new McpToolError('El margen objetivo no puede ser menor que el mínimo.');
  }
  return out as Partial<PricingParams>;
}

const LEVEL_TEXT: Record<MarginLevel, string> = { target: 'en el objetivo o arriba', between: 'entre el mínimo y el objetivo', below: 'debajo del mínimo' };

const round = (n: number) => Math.round(n * 100) / 100;

/** El último precio guardado, como lo ve Claude. */
export function decisionForClaude(d: {
  listPrice: number;
  discountPct: number;
  installments: number;
  finalPrice: number;
  marginPct: number;
  minMarginPct: number;
  belowMinConfirmed: boolean;
  decidedAt: Date;
  decidedBy?: string | null;
}) {
  return {
    precio_publicado: d.listPrice,
    descuento_pct: d.discountPct,
    cuotas: planLabel(d.installments),
    precio_final: d.finalPrice,
    margen_pct: d.marginPct,
    margen_minimo_pct: d.minMarginPct,
    ...(d.belowMinConfirmed ? { se_confirmo_debajo_del_minimo: true } : {}),
    fecha: d.decidedAt.toISOString(),
    ...(d.decidedBy ? { quien: d.decidedBy } : {}),
  };
}

/** Las cuotas como las manda Claude. */
const PLAN_ARG: Record<string, InstallmentPlan> = { sin_cuotas: 0, promocionada: LOW_INTEREST_PLAN, '3': 3, '6': 6, '9': 9, '12': 12 };
const planName = (plan: number) => Object.entries(PLAN_ARG).find(([, p]) => p === plan)?.[0] ?? 'sin_cuotas';

/** Una pestaña del paso Precio, como la ve Claude: con el margen de lo que tiene hoy. */
function groupForClaude(g: PriceGroupData, params: PricingParams, ref: (id: string) => string) {
  const plan: InstallmentPlan = g.installments !== null && isInstallmentPlan(g.installments) ? g.installments : 0;
  const discount = g.discount ?? 0;
  const now =
    g.cost !== null && g.price !== null
      ? (() => {
          const s = simulate({ listPrice: g.price, discountPct: discount, plan, cost: g.cost, params });
          return {
            precio_final: round(s.finalPrice),
            margen_pct: round(s.marginPct),
            nivel: LEVEL_TEXT[marginLevel(s.marginPct, params)],
            ganancia_por_venta: round(s.profit),
            ...(installmentCostPct(params, plan) === null ? { aviso: `${planLabel(plan)} no tiene el costo cargado: no se puede guardar así.` } : {}),
          };
        })()
      : null;
  const refs = g.cost !== null ? references(g.price ?? 0, g.cost, params) : null;
  return {
    publicacion_para_guardar: ref(g.anchorId),
    publicaciones: g.publicationIds.map(ref),
    ...(g.measures.length > 0 ? { medidas: g.measures } : {}),
    // El costo de la publicación: el de una unidad por las unidades por venta. Con él se calculan márgenes, precios y campañas.
    costo_de_reposicion_sin_iva: g.cost,
    costo_unitario_sin_iva: g.unitCost,
    unidades_por_venta: g.unitsPerSale,
    de_donde_sale_el_costo: g.cost !== null ? g.costNote : null,
    ...(g.missing.length > 0 && g.measures.length > 0 ? { falta_el_costo_de: g.missing } : {}),
    hoy: {
      precio_publicado: g.price,
      descuento_pct: discount,
      cuotas: planName(plan),
      ...(now ? now : {}),
      ...(g.pricesDiffer ? { aviso_precios: `Hoy ${measuresText(g.measures)} tienen precios distintos: al guardar quedan todas con el mismo.` } : {}),
    },
    en_el_canal: { precio: g.channelPrice, descuento_pct: g.channelDiscount, cuotas: g.channelInstallments === null ? null : planName(g.channelInstallments) },
    precio_piso_sin_cuotas_ni_descuento: refs?.floor != null ? Math.ceil(refs.floor) : null,
    precio_objetivo_sin_cuotas_ni_descuento: refs?.target != null ? Math.ceil(refs.target) : null,
    ultimo_guardado: g.decision ? decisionForClaude(g.decision) : null,
  };
}

const CAMPAIGN_STATUS = { invited: 'la_invitan', scheduled: 'programada', active: 'esta_adentro' } as const;

/** Lo que el canal deja hacer hoy con el descuento de una pestaña, y las campañas de toda la familia, como lo ve Claude. */
function promotionsForClaude(r: PromotionsResult, tabIds: string[], listPrice: number | null, range: { min: number; max: number } | null) {
  if (!r.ok) return { no_se_pudo_consultar: r.error };
  const tab = r.read.filter((x) => tabIds.includes(x.publicationId));
  if (tab.length === 0) return { aviso: `Todavía no está publicada en ${r.channelName}: se consulta cuando esté.` };
  const bounds = combinedBounds(tab.map((x) => x.promotions.discount));
  const options = discountOptions(listPrice ?? 0, bounds, range);
  const current = tab.map((x) => x.promotions.current).find(Boolean) ?? null;
  const measures = [...tab, ...r.read.filter((x) => !tabIds.includes(x.publicationId)), ...r.family];
  const code = new Map(measures.map((m) => [m.publicationId, m.externalId]));
  const several = measures.length > 1;
  return {
    descuento_propio: bounds
      ? {
          se_puede: true,
          precio_con_descuento_desde: bounds.minPrice,
          precio_con_descuento_hasta: bounds.maxPrice,
          precio_con_descuento_sugerido: bounds.suggestedPrice,
          ...(listPrice
            ? {
                sobre_el_precio_publicado: listPrice,
                descuento_pct_mas_chico_que_acepta: options.smallest,
                descuento_pct_mas_grande_que_acepta: options.largest,
                descuento_pct_sugerido: options.suggested,
              }
            : {}),
        }
      : { se_puede: false },
    ...(current ? { descuento_puesto: { precio_para_el_comprador: current.price, programado: current.scheduled } } : {}),
    campanas: familyCampaigns(measures.map((m) => ({ publicationId: m.publicationId, label: m.label, campaigns: m.promotions.campaigns }))).map((g) => {
      const lead = (g.members.find((m) => tabIds.includes(m.publicationId) && m.campaign) ?? g.members.find((m) => m.campaign))!.campaign!;
      return {
        campana: g.key,
        nombre: g.name,
        tipo: g.kind,
        pone_el_canal_pct: lead.channelPct,
        pone_la_tienda_pct: lead.sellerPct,
        desde: lead.start?.toISOString() ?? null,
        hasta: lead.finish?.toISOString() ?? null,
        ...(lead.pausesOwnDiscount ? { frena_el_descuento_propio: true } : {}),
        ...(several ? { estado_por_medida: membersText(g) } : {}),
        ...(g.split ? { familia_partida: true } : {}),
        medidas: g.members.map((m) => {
          const c = m.campaign;
          const queued = r.pending.find((q) => q.publicationId === m.publicationId && (q.ref === c?.ref || (q.name === g.name && q.kind === g.kind)));
          return {
            publicacion: code.get(m.publicationId),
            ...(several ? { medida: m.label, comparte_el_precio_de_esta_pestana: tabIds.includes(m.publicationId) } : {}),
            estado: c ? CAMPAIGN_STATUS[c.status] : 'no_la_invitan',
            ...(c
              ? {
                  precio_para_el_comprador: c.price,
                  como_sumarse: c.join === 'price' ? 'eligiendo_el_precio' : c.join === 'accept' ? 'aceptando' : c.status === 'invited' ? 'desde_el_canal' : null,
                  ...(c.join === 'price' && c.range ? { precio_que_acepta: { desde: c.range.minPrice, hasta: c.range.maxPrice, sugerido: c.range.suggestedPrice } } : {}),
                  se_puede_salir: c.canLeave,
                }
              : {}),
            ...(queued ? { en_por_subir: campaignText(queued), ...(queued.rejection ? { rechazo_anterior: queued.rejection } : {}) } : {}),
          };
        }),
      };
    }),
    ...(r.unpublished > 0 ? { sin_consultar: `${r.unpublished} todavía no están en ${r.channelName}.` } : {}),
  };
}

const getPriceStep = defineTool({
  name: 'get_price_step',
  section: 'pipeline',
  title: 'Ver el paso Precio',
  description:
    'Muestra el paso Precio de una publicación, como la pantalla: una pestaña por costo (si las medidas de una familia cuestan distinto, cada una tiene su precio, sus cuotas y su descuento; si no, hay una sola), con el costo de reposición sin IVA, el precio publicado, el descuento y las cuotas de hoy y el margen que dejan, lo que tiene el canal, los precios piso y objetivo y el último precio guardado. En lo_que_acepta_el_canal, lo que el canal informa hoy, consultado en el momento: si deja poner un descuento propio y entre qué precios con descuento (si queda más caro de lo que acepta, lo rechaza por parecerle chico), el sugerido, y las campañas en las que está o a las que la invitan, con cómo sumarse o salir: eso se pide con choose_campaign y se manda con push_prices. Es lo que muestra la tarjeta Promociones. Antes de proponer un descuento, mirá que entre en ese rango. También los costos del precio: los de la cuenta (Ajustes > Precios), los propios del producto y los que se usan al final. El margen es sobre el costo, sin IVA.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    precio_sin_cuotas: z
      .number()
      .positive()
      .max(999_999_999)
      .optional()
      .describe('Para probar la tabla por modo de compra con este precio sin cuotas, sin guardar nada. Vale para la pestaña de la publicación pedida.'),
    margen_en_campana_pct: z
      .number()
      .min(0)
      .max(200)
      .optional()
      .describe('Para las campañas: en la tabla por modo de compra, el precio para el comprador que deja este margen en cada modo, para sumarse con choose_campaign a ese precio. Por ejemplo 20.'),
  }),
  readOnly: true,
  run: async (ctx, args) => {
    const account = await resolveAccount(ctx, args.cuenta);
    // Entrando por una forma de cobro que no es la principal, se muestra la medida entera desde su principal.
    const askedId = await resolvePublication(ctx, account.id, args.publicacion);
    const via = await mainOf(ctx, askedId);
    const id = via.id;
    const data = (await loadPriceStep(ctx.db, account.id, id))!;
    const asked = args.precio_sin_cuotas ? data.groups.find((g) => g.publicationIds.includes(id)) : undefined;
    const table = await loadOptionTable(ctx.db, {
      accountId: account.id,
      publicationId: id,
      flatPrices: asked ? { [asked.anchorId]: args.precio_sin_cuotas! } : undefined,
    });
    const params = resolvePricing(data.account, data.overrides);
    const codes = new Map(
      (await ctx.db.publication.findMany({ where: { id: { in: data.groups.flatMap((g) => g.publicationIds) } }, select: { id: true, externalId: true } })).map((p) => [
        p.id,
        p.externalId ?? p.id,
      ]),
    );
    // Una sola consulta al canal para todas las pestañas y las demás medidas de la familia.
    const promotions = await readPromotions(ctx.db, { accountId: account.id, publicationIds: data.groups.flatMap((g) => g.publicationIds), family: true });
    const split = promotions.ok
      ? familyCampaigns([...promotions.read, ...promotions.family].map((m) => ({ publicationId: m.publicationId, label: m.label, campaigns: m.promotions.campaigns }))).filter((g) => g.split)
      : [];
    return {
      ...(via.note ? { principal_de_la_medida: via.note } : {}),
      canal: data.channelName,
      ...(split.length > 0
        ? {
            familia_partida: split.map(splitText),
            aviso_familia: 'Las medidas de la familia no están todas en la misma campaña. Para emparejarlas, choose_campaign con esa campaña: se pide para todas las medidas a la vez.',
          }
        : {}),
      ...(data.discountRange ? { descuento_que_acepta_el_canal: { minimo_pct: data.discountRange.min, maximo_pct: data.discountRange.max } } : {}),
      // Lo que recibe el comprador, y la competencia con su precio llevado a esas mismas piezas.
      piezas: { piezas_por_unidad: data.pieces.perUnit ?? 'sin cargar (se toma 1)', unidades_por_venta: data.pieces.unitsPerSale, piezas_que_recibe_el_comprador: data.pieces.buyer },
      ...(data.competitors.length > 0
        ? {
            competencia_por_pieza: data.competitors.map((c) => ({
              vendedor: c.sellerName ?? c.title,
              marca: c.brand,
              piezas_que_vende: c.pieces ?? 'sin cargar (se toma que vende las mismas)',
              precio_de_lista_para_las_mismas_piezas: Math.round(c.offer.listPrice),
              descuento_pct: c.offer.discountPct,
              ...(c.piecesNote ? { aclaracion: c.piecesNote } : {}),
            })),
          }
        : {}),
      pestanas: data.groups.map((g) => ({
        ...groupForClaude(g, params, (x) => codes.get(x) ?? x),
        lo_que_acepta_el_canal: promotionsForClaude(promotions, g.publicationIds, g.price, data.discountRange),
        ...(table ? { tabla_por_modo_de_compra: tableForClaude(table, g.anchorId, args.margen_en_campana_pct) } : {}),
      })),
      costos: {
        de_la_cuenta: pricingForClaude(data.account),
        propios_del_producto: pricingForClaude(data.overrides),
        los_que_se_usan: pricingForClaude(params),
      },
      cuotas_que_se_pueden_usar: Object.keys(PLAN_ARG).filter((k) => installmentCostPct(params, PLAN_ARG[k]) !== null),
    };
  },
});

const SOURCE_TEXT = {
  pedido: 'el precio sin cuotas pedido',
  ultimo_precio_guardado: 'el margen del último precio guardado',
  margen_objetivo: 'el margen objetivo de la cuenta, porque todavía no se guardó un precio',
} as const;

const LEVEL_SHORT = { target: 'en el objetivo o más', between: 'entre el mínimo y el objetivo', below: 'debajo del mínimo' } as const;

const resultForClaude = (r: { profit: number; marginPct: number | null; level: keyof typeof LEVEL_SHORT | null }) => ({
  ganancia: round(r.profit),
  margen_pct: r.marginPct === null ? null : round(r.marginPct),
  ...(r.level ? { nivel: LEVEL_SHORT[r.level] } : {}),
});

type TableOptionRow = OptionTable['groups'][number]['measures'][number]['unknownPlan'][number];

function optionForClaude(o: TableOptionRow) {
  return {
    codigo: o.externalId,
    estado: CHANNEL_STATUS_LABEL[o.status],
    ...(o.statusReason ? { motivo: o.statusReason } : {}),
    ...(o.blocked ? { frenada_por_el_canal: true } : {}),
    ...(o.main ? { principal: true } : {}),
    ...(o.custom ? { personalizada: true } : {}),
    precio_hoy: o.priceNow,
    ...(o.discountNow ? { descuento_hoy_pct: o.discountNow } : {}),
    ...(o.now ? { hoy: resultForClaude(o.now) } : {}),
    ...(o.campaign ? { campana: { nombre: o.campaign.name, estado: o.campaign.state, precio_comprador: o.campaign.price, ...resultForClaude(o.campaign.result) } } : {}),
  };
}

/** La tabla por modo de compra de una pestaña, como la ve Claude. */
function tableForClaude(table: OptionTable, anchorId: string, campaignMargin?: number) {
  const g = table.groups.find((x) => x.anchorId === anchorId);
  if (!g) return null;
  return {
    que_es:
      'Se parte del precio sin cuotas y cada modo lleva el precio que deja la misma ganancia en pesos, sumando lo que cuesta ofrecer sus cuotas: todos dejan el mismo margen. Cada medida muestra qué publicaciones tiene en cada modo, con su estado, su precio de hoy, su descuento y su campaña. Solo muestra: no guarda nada.',
    precio_sin_cuotas: g.flatPrice,
    sale_de: g.flatSource ? SOURCE_TEXT[g.flatSource] : 'falta el costo de reposición',
    costo_de_reposicion_sin_iva: g.cost,
    precios_por_modo: g.rows.map((r) => ({
      modo: r.label,
      precio: r.price,
      ...(r.installmentValue !== null ? { valor_de_cada_cuota: r.installmentValue } : {}),
      ...(r.price !== null ? resultForClaude({ profit: r.profit!, marginPct: r.marginPct, level: r.level }) : { sin_precio: r.missing }),
      ...(campaignMargin !== undefined && g.cost !== null
        ? (() => {
            const price = campaignPriceForMargin(g.cost, table.params, r.plan, campaignMargin);
            return price === null
              ? {}
              : { en_campana: { margen_pedido_pct: campaignMargin, precio_comprador: price, ...resultForClaude(resultAt(price, g.cost, table.params, r.plan)) } };
          })()
        : {}),
    })),
    medidas: g.measures.map((m) => ({
      medida: m.measure,
      modos: m.modes.map((mode) => ({
        modo: g.rows.find((r) => r.plan === mode.plan)?.label ?? String(mode.plan),
        publicaciones: mode.options.length === 0 ? 'no existe' : mode.options.map(optionForClaude),
      })),
      ...(m.unknownPlan.length > 0 ? { con_forma_de_cobro_sin_leer: m.unknownPlan.map(optionForClaude) } : {}),
    })),
    ...(table.campaignsRead ? {} : { campanas: 'No se pudieron leer las campañas del canal.' }),
  };
}

const savePriceInput = z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    precio_publicado: z.number().positive().max(999_999_999).optional().describe('El precio publicado, con IVA, en pesos. Mandá este o precio_sin_cuotas.'),
    precio_sin_cuotas: z
      .number()
      .positive()
      .max(999_999_999)
      .optional()
      .describe('El precio sin cuotas y sin descuento, con IVA, en pesos, del que sale el de cada opción de venta. Con este, descuento_pct y cuotas no se usan.'),
    descuento_pct: z.number().min(0).max(99).default(0).describe('El descuento, en %. 0 es sin descuento.'),
    cuotas: z.enum(['sin_cuotas', 'promocionada', '3', '6', '9', '12']).default('sin_cuotas').describe('Las cuotas sin interés, o la cuota promocionada.'),
    costos_propios_del_producto: pricingArgs.optional().describe('Los costos que valen solo para este producto. null vuelve al de la cuenta.'),
    confirmar_debajo_del_minimo: z.boolean().default(false).describe('Guardar aunque el margen quede debajo del mínimo: solo si la persona lo confirmó.'),
    solo_esta_forma_de_cobro: z
      .boolean()
      .default(false)
      .describe('Con precio_publicado y una publicación que no es la principal de su medida: guarda solo esa forma de cobro y la deja personalizada (guardar desde el precio sin cuotas ya no la recalcula). descuento_pct es el suyo; las cuotas son las suyas y no se cambian.'),
    normalizar_todas: z
      .boolean()
      .default(false)
      .describe('Con precio_sin_cuotas: también las formas de cobro personalizadas vuelven a tomar el precio de la tabla.'),
  });

const savePrice = defineTool({
  name: 'save_price',
  section: 'pipeline',
  title: 'Guardar el precio',
  description:
    'Guarda el precio de una pestaña del paso Precio, como el botón Guardar precio: el precio publicado (con IVA), el descuento y las cuotas van a todas las publicaciones de la pestaña y quedan en Por subir; para mandarlos al canal, push_prices. Con precio_sin_cuotas, en lugar de precio_publicado, guarda como la tabla de precios por modo de compra (tabla_por_modo_de_compra de get_price_step): la principal y cada otra opción de venta de la medida quedan con el precio que deja la misma ganancia que ese precio sin cuotas, cada una con su forma de cobro y su descuento propio, que no cambian; las finalizadas y las que frenó el canal no se tocan. Devuelve el precio de cada una. Pasá en publicacion la de publicacion_para_guardar de get_price_step, o cualquiera de esa pestaña. El costo sale de Costo y Stock del producto (set_product_cost). Con costos_propios_del_producto se cambian los costos que valen solo para este producto: los que no se mandan quedan como están y null vuelve al de la cuenta. Si el margen queda debajo del mínimo, no guarda: decíselo a la persona y, si confirma, volvé a llamar con confirmar_debajo_del_minimo. Antes de guardar, mostrale a la persona qué vas a cambiar y esperá que confirme.',
  input: savePriceInput,
  readOnly: false,
  destructive: true,
  run: async (ctx, args) => withReplan(ctx, args, await withPriceRisk(ctx, args, await savePriceRun(ctx, args))),
});

/** Con un precio nuevo, el almanaque de un producto en Automático se rearma solo: sus casilleros quedan decididos con ese precio para la próxima corrida. */
async function withReplan(ctx: McpContext, a: { cuenta?: string; publicacion: string }, result: unknown): Promise<unknown> {
  const account = await resolveAccount(ctx, a.cuenta);
  const id = await findPublication(ctx.db, account.id, a.publicacion).catch(() => null);
  const pub = id ? await ctx.db.publication.findUnique({ where: { id }, select: { productId: true } }) : null;
  if (!pub) return result;
  const n = await replanChangedPrices(ctx.db, { accountId: account.id, productIds: [pub.productId] }).catch(() => 0);
  return n > 0 && result && typeof result === 'object' ? { ...result, almanaque: 'El producto está en Automático: su almanaque de promociones se rearmó con el precio nuevo. Lo vigente lo manda la próxima corrida automática.' } : result;
}

/** La principal de la medida de una publicación: desde ahí se ve y se guarda el precio de todas sus formas de cobro. */
async function mainOf(ctx: McpContext, id: string): Promise<{ id: string; note: string | null }> {
  const p = await ctx.db.publication.findUnique({ where: { id }, select: { externalId: true, mainOptionId: true, mainOption: { select: { externalId: true } } } });
  if (!p?.mainOptionId) return { id, note: null };
  return { id: p.mainOptionId, note: `${p.externalId ?? 'Esta publicación'} es una forma de cobro de ${p.mainOption?.externalId ?? 'otra publicación'}, que es la principal de su medida: se muestra y se guarda desde ahí, con todas las formas de cobro.` };
}

/** Suma el aviso de las campañas que se pierden si el precio guardado, más alto que el del canal, se sube. */
async function withPriceRisk(ctx: McpContext, a: { cuenta?: string; publicacion: string }, result: unknown): Promise<unknown> {
  const account = await resolveAccount(ctx, a.cuenta);
  const id = await findPublication(ctx.db, account.id, a.publicacion).catch(() => null);
  const text = id ? priceRiskText(await priceRiseRisks(ctx.db, account.id, id), 'el canal', true) : null;
  return text && result && typeof result === 'object' ? { ...result, aviso_campanas: text } : result;
}

async function savePriceRun(ctx: McpContext, args: z.output<typeof savePriceInput>): Promise<unknown> {
  {
    const account = await resolveAccount(ctx, args.cuenta);
    const id = await resolvePublication(ctx, account.id, args.publicacion);
    if (args.solo_esta_forma_de_cobro) {
      if (args.precio_publicado === undefined) throw new McpToolError('Con solo_esta_forma_de_cobro, mandá precio_publicado.');
      try {
        const r = await saveOptionPrice(ctx.db, {
          accountId: account.id,
          publicationId: id,
          userId: ctx.userId,
          listPrice: args.precio_publicado,
          discountPct: args.descuento_pct,
          confirmBelowMin: args.confirmar_debajo_del_minimo,
        });
        return {
          guardado: true,
          personalizada: true,
          precio_final: round(r.simulation.finalPrice),
          margen_pct: round(r.simulation.marginPct),
          nivel: LEVEL_TEXT[r.simulation.level],
          ganancia_por_venta: round(r.simulation.profit),
          ...(r.belowMin ? { se_confirmo_debajo_del_minimo: true } : {}),
          queda: 'En Por subir. Guardar desde el precio sin cuotas ya no la recalcula, salvo con normalizar_todas.',
        };
      } catch (e) {
        if (e instanceof PricingError) throw new McpToolError(e.message);
        throw e;
      }
    }
    const before = (await loadPriceStep(ctx.db, account.id, id))!.overrides;
    const overrides = args.costos_propios_del_producto ? merged(before, pricingFrom(args.costos_propios_del_producto), false) : before;
    if ((args.precio_publicado === undefined) === (args.precio_sin_cuotas === undefined)) throw new McpToolError('Mandá precio_publicado o precio_sin_cuotas, uno de los dos.');
    if (args.precio_sin_cuotas !== undefined) {
      try {
        // El precio sin cuotas es de la medida entera: se guarda siempre desde su principal, se entre por la forma de cobro que se entre.
        const via = await mainOf(ctx, id);
        const r = await saveFlatPrice(ctx.db, {
          accountId: account.id,
          publicationId: via.id,
          userId: ctx.userId,
          flatPrice: args.precio_sin_cuotas,
          overrides,
          confirmBelowMin: args.confirmar_debajo_del_minimo,
          resetCustom: args.normalizar_todas,
        });
        const main = await ctx.db.publication.findUnique({ where: { id: r.main.id }, select: { externalId: true } });
        return {
          guardado: true,
          ...(via.note ? { principal_de_la_medida: via.note } : {}),
          precio_sin_cuotas: r.flatPrice,
          ganancia_por_venta: round(r.profit),
          principal: {
            codigo: main?.externalId ?? null,
            forma_de_cobro: r.main.planLabel,
            precio_publicado: r.main.listPrice,
            descuento_pct: r.main.discountPct,
            margen_pct: round(r.simulation.marginPct),
            nivel: LEVEL_TEXT[r.simulation.level],
          },
          ...(r.belowMin ? { se_confirmo_debajo_del_minimo: true } : {}),
          otras_opciones_de_venta: r.options.map((o) => ({
            codigo: o.externalId,
            forma_de_cobro: o.planLabel,
            precio_publicado: o.listPrice,
            ...(o.reason ? { sin_precio: o.reason } : {}),
            ...(o.note ? { aviso: o.note } : {}),
          })),
          queda: 'En Por subir: cada opción se manda al canal con su precio desde la app o con push_prices.',
        };
      } catch (e) {
        if (e instanceof PricingError) throw new McpToolError(e.message);
        throw e;
      }
    }
    try {
      const r = await savePriceDecision(ctx.db, {
        accountId: account.id,
        publicationId: id,
        userId: ctx.userId,
        listPrice: args.precio_publicado!,
        discountPct: args.descuento_pct,
        plan: PLAN_ARG[args.cuotas],
        overrides,
        confirmBelowMin: args.confirmar_debajo_del_minimo,
      });
      return {
        guardado: true,
        precio_final: round(r.simulation.finalPrice),
        margen_pct: round(r.simulation.marginPct),
        nivel: LEVEL_TEXT[r.simulation.level],
        ganancia_por_venta: round(r.simulation.profit),
        ...(r.belowMin ? { se_confirmo_debajo_del_minimo: true } : {}),
        ...(r.options.length > 0
          ? {
              otras_opciones_de_venta: r.options.map((o) => ({
                codigo: o.externalId,
                forma_de_cobro: o.planLabel,
                precio_publicado: o.listPrice,
                ...(o.reason ? { sin_precio: o.reason } : {}),
                ...(o.note ? { aviso: o.note } : {}),
              })),
            }
          : {}),
        queda: 'En Por subir: el precio, las cuotas y el descuento se mandan al canal desde la app o con push_prices.',
      };
    } catch (e) {
      if (e instanceof PricingError) throw new McpToolError(e.message);
      throw e;
    }
  }
}

const getPricingSettings = defineTool({
  name: 'get_pricing_settings',
  section: 'precios',
  title: 'Ver los costos del precio de la cuenta',
  description:
    'Muestra los costos del precio de la cuenta, los de Ajustes > Precios: cargo del canal, impuestos, IVA, el costo de cada plan de cuotas (null es sin cargar: ese plan no se puede usar), publicidad, devoluciones, envío y embalaje por venta, y los márgenes mínimo y objetivo sobre el costo. Los porcentajes son del precio final. Cada producto puede tener los suyos (get_price_step).',
  input: z.object({ cuenta: accountArg }),
  readOnly: true,
  run: async (ctx, args) => {
    const account = await resolveAccount(ctx, args.cuenta);
    const s = await loadPricingSettings(ctx.db, account.id);
    return {
      costos: pricingForClaude(s.params),
      cargados_a_mano: Object.keys(pricingForClaude(s.values)),
      ...(s.updatedAt ? { actualizado: s.updatedAt.toISOString(), ...(s.updatedBy ? { por: s.updatedBy } : {}) } : {}),
    };
  },
});

const updatePricingSettings = defineTool({
  name: 'update_pricing_settings',
  section: 'precios',
  title: 'Cambiar los costos del precio de la cuenta',
  description:
    'Cambia los costos del precio de la cuenta, los de Ajustes > Precios. Valen para todos los productos que no tienen los suyos. Mandá solo los que cambian: los demás quedan como están. null vuelve al valor de partida, salvo el costo de un plan de cuotas, que queda sin cargar y ese plan no se puede usar. Los porcentajes van en %, por ejemplo 14.3; envío y embalaje, en pesos. Antes de cambiarlos, mostrale a la persona qué vas a cambiar y esperá que confirme.',
  input: z.object({ cuenta: accountArg, costos: pricingArgs.describe('Los costos que cambian.') }),
  readOnly: false,
  destructive: true,
  run: async (ctx, args) => {
    const account = await resolveAccount(ctx, args.cuenta);
    const changes = pricingFrom(args.costos);
    if (Object.keys(changes).length === 0) throw new McpToolError('Mandá al menos un costo para cambiar.');
    const before = await loadPricingSettings(ctx.db, account.id);
    const values = merged(before.values, changes, true);
    const resolved = resolvePricing(values);
    if (resolved.targetMarginPct < resolved.minMarginPct) throw new McpToolError('El margen objetivo no puede ser menor que el mínimo.');
    await savePricingSettings(ctx.db, { accountId: account.id, userId: ctx.userId, values });
    return { guardado: true, costos: pricingForClaude(resolvePricing(values)) };
  },
});

// ───────────────────────────── Subir al canal ─────────────────────────────

/** Lo del paso Precio que se sube al canal, con el nombre que ve Claude. */
const PRICE_FIELDS = { price: 'precio', installments: 'cuotas', discount: 'descuento' } as const satisfies Partial<Record<FaceField, string>>;
type PriceField = keyof typeof PRICE_FIELDS;
const isPriceField = (f: FaceField): f is PriceField => f in PRICE_FIELDS;
/** En el orden en que se suben: el precio antes que las cuotas y el descuento. */
const PRICE_ORDER: PriceField[] = ['price', 'installments', 'discount'];
/** Cómo se llama cada valor en lo que devuelve push_prices. */
const SENT_NAME = { price: 'precio', installments: 'cuotas', discount: 'descuento_pct' } as const;

// Cuánto sube en una vuelta: el pedido de Claude a la app tiene 60 segundos, y
// cada publicación tarda unos segundos porque después se vuelve a leer del canal.
// Antes de que se corte la conexión con Claude: lo que no entra vuelve en quedan.
export const PUSH_BUDGET_MS = 25_000;

const chooseCampaign = defineTool({
  name: 'choose_campaign',
  section: 'pipeline',
  title: 'Sumarse a una campaña o salir',
  description:
    'Deja en Por subir sumarse a una campaña del canal o salir de una, como los botones de la tarjeta Promociones del paso Precio y de la página de la publicación. La campaña es su campana en lo_que_acepta_el_canal.campanas de get_price_step. En una familia se pide para todas las medidas a la vez, cada una con su propia campaña del canal: en las que se suman eligiendo el precio, para las medidas que comparten el precio de la pestaña de la publicación (las de otro precio se suman pasando una publicación de su pestaña, con su precio), y el precio se revisa contra el rango de cada medida. Las de salir y las que se suman aceptando el precio del canal van para todas. Para sumarse: si como_sumarse es eligiendo_el_precio, mandá precio, el precio para el comprador dentro de precio_que_acepta; si es aceptando, el precio lo pone el canal; si es desde_el_canal, no se puede desde la app. Para salir, se_puede_salir tiene que ser true. Si la publicación es una opción de venta que no es la principal (otra forma de cobro), o hay que pedirla en varias opciones con precios distintos, usá opciones: la lista de publicaciones, cada una con su precio, todas en una sola llamada, con el resultado y el margen de cada una. Devuelve qué pasó con cada medida (pedido, ya_estaba, no_entra con el motivo, otro_precio) y el margen estimado con lo que recibe la tienda, que suma lo que pone el canal. Se manda al canal con push_prices o desde Por subir. Antes, mostrale a la persona la campaña, el precio, las medidas y el margen, y esperá que confirme.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    campana: z.string().min(1).max(500).describe('La campaña: su campana en lo_que_acepta_el_canal.campanas de get_price_step.'),
    accion: z.enum(['sumarse', 'salir']),
    precio: z.number().positive().max(999_999_999).optional().describe('El precio para el comprador, en pesos, en las campañas que se suman eligiendo el precio. Con centavos se redondea para abajo.'),
    opciones: z
      .array(
        z.object({
          publicacion: z.string().min(1).describe('La opción de venta: su código en el canal o su id.'),
          precio: z.number().positive().max(999_999_999).optional().describe('Su precio para el comprador, si la campaña se suma eligiendo el precio.'),
        }),
      )
      .min(1)
      .max(40)
      .optional()
      .describe('Para pedir la misma campaña en varias publicaciones en una sola llamada, cada una con su precio: las opciones de venta de una familia (cada forma de cobro de cada medida). Con esto, la campaña se pide solo en las de la lista y precio no se usa.'),
  }),
  readOnly: false,
  destructive: false,
  run: async (ctx, args) => {
    const account = await resolveAccount(ctx, args.cuenta);
    const id = await resolvePublication(ctx, account.id, args.publicacion);
    // Una opción de venta que no es la principal tiene su forma de cobro y su precio: se pide sola, no con la familia.
    const isOption = !args.opciones?.length && (await ctx.db.publication.findUnique({ where: { id }, select: { mainOptionId: true } }))?.mainOptionId;
    const asked = args.opciones?.length ? args.opciones : isOption ? [{ publicacion: id, precio: args.precio }] : null;
    if (asked) {
      const action = args.accion === 'sumarse' ? 'join' : 'leave';
      const options: { publicationId: string; price: number | null }[] = [];
      for (const o of asked) {
        const publicationId = await resolvePublication(ctx, account.id, o.publicacion);
        if (!options.some((x) => x.publicationId === publicationId)) options.push({ publicationId, price: o.precio ?? null });
      }
      try {
        const r = await optionsCampaignAction(ctx.db, { accountId: account.id, options, also: id, campaign: args.campana, action, mode: 'queue', userId: ctx.userId });
        // El margen de cada una, con su costo y su forma de cobro.
        const margins = new Map<string, number>();
        if (action === 'join') {
          for (const x of r.results) {
            if (x.result !== 'pedido' || !x.campaign) continue;
            const row = await ctx.db.publication.findUnique({ where: { id: x.publicationId }, select: { mainOptionId: true, installments: true, channelCopy: { select: { installments: true } } } });
            // El costo es el de su medida: el de la pestaña de su principal.
            const headId = row?.mainOptionId ?? x.publicationId;
            const step = await loadPriceStep(ctx.db, account.id, headId);
            const group = step?.groups.find((g) => g.publicationIds.includes(headId));
            const revenue = campaignRevenue({ price: x.price ?? x.campaign.price, channelPct: x.campaign.channelPct, listPrice: x.campaign.listPrice });
            const own = row?.channelCopy?.installments ?? row?.installments ?? null;
            if (!step || !group?.cost || revenue === null) continue;
            const margin = marginOf(revenue, group.cost, resolvePricing(step.account, step.overrides), own !== null && isInstallmentPlan(own) ? own : 0);
            if (margin !== null) margins.set(x.publicationId, margin);
          }
        }
        const queued = r.results.filter((x) => x.result === 'pedido');
        if (queued.length === 0) throw new McpToolError(`No quedó nada en Por subir. ${r.results.map((x) => x.message).filter(Boolean).join(' ')}`.trim());
        return {
          campana: r.name,
          en_por_subir: queued.length,
          opciones: r.results.map((x) => ({
            publicacion: x.externalId ?? x.publicationId,
            resultado: x.result,
            ...(x.price !== null ? { precio: x.price } : {}),
            ...(margins.has(x.publicationId) ? { margen_estimado_pct: round(margins.get(x.publicationId)!) } : {}),
            ...(x.message ? { motivo: x.message } : {}),
          })),
          ...(queued.length < r.results.length ? { aviso: 'No todas quedaron pedidas: mirá el motivo de cada una.' } : {}),
          como_sigue: 'Se mandan al canal con push_prices.',
        };
      } catch (e) {
        if (e instanceof CampaignError) throw new McpToolError(e.message);
        throw e;
      }
    }
    const step = await loadPriceStep(ctx.db, account.id, id);
    // Las medidas que comparten el precio de la publicación: su pestaña del paso Precio.
    const group = step?.groups.find((g) => g.publicationIds.includes(id));
    const action = args.accion === 'sumarse' ? 'join' : 'leave';
    try {
      const r = await familyCampaignAction(ctx.db, {
        accountId: account.id,
        publicationIds: group?.publicationIds ?? [id],
        campaign: args.campana,
        action,
        price: args.precio ?? null,
        mode: 'queue',
        userId: ctx.userId,
      });
      const queued = r.results.filter((x) => x.result === 'pedido');
      const several = r.results.length > 1;
      const medidas = r.results.map((x) => ({
        publicacion: x.externalId,
        ...(several ? { medida: x.label } : {}),
        resultado: x.result,
        ...(x.message ? { motivo: x.message } : {}),
      }));
      if (queued.length === 0) {
        const why = r.results.map((x) => x.message).filter(Boolean).join(' ');
        throw new McpToolError(`No quedó nada en Por subir. ${why}`.trim());
      }
      // El margen, con lo que recibe la tienda: lo que paga el comprador más lo que pone el canal.
      let margin: number | null = null;
      const price = queued.length > 0 && action === 'join' && r.lead.join === 'price' ? campaignPrice(args.precio!) : null;
      if (action === 'join') {
        const revenue = campaignRevenue({ price: price ?? r.lead.price, channelPct: r.lead.channelPct, listPrice: r.lead.listPrice });
        if (step && group?.cost && revenue !== null) {
          const plan = group.installments !== null && isInstallmentPlan(group.installments) ? group.installments : 0;
          margin = marginOf(revenue, group.cost, resolvePricing(step.account, step.overrides), plan);
        }
      }
      const missing = r.results.filter((x) => x.result === 'no_entra' || x.result === 'otro_precio');
      return {
        en_por_subir: campaignText({ action, name: r.name, kind: r.kind, price }),
        ...(several ? { medidas } : { publicacion: medidas[0].publicacion }),
        ...(margin !== null ? { margen_estimado_pct: round(margin) } : {}),
        ...(missing.length > 0 ? { aviso: `No todas las medidas quedaron pedidas: la familia va a quedar partida en ${r.name}. ${missing.map((x) => x.message).join(' ')}` } : {}),
        ...(action === 'join' && r.lead.pausesOwnDiscount
          ? { aviso_descuento: `Mientras esté en esta campaña, ${r.channelName} frena el descuento propio: al subir, el descuento propio no se manda y se avisa.` }
          : {}),
      };
    } catch (e) {
      if (e instanceof CampaignError) throw new McpToolError(e.message);
      throw e;
    }
  },
});

const pushPrices = defineTool({
  name: 'push_prices',
  section: 'subir',
  title: 'Subir precios al canal',
  description:
    'Manda al canal el precio publicado, el descuento y las cuotas sin interés que quedaron en Por subir, y sumarse o salir de las campañas pedidas (choose_campaign), como el botón de subir de Por subir, pero solo eso: lo demás que esté por subir (título, descripción, fotos) queda donde está; la descripción se sube con push_descriptions y el título con push_titles. Se mandan los valores del último precio guardado (save_price). En publicaciones pasá ids de la app o códigos del canal (por ejemplo MLA123456789), hasta 100; sin la lista, van todas las de la cuenta que tienen precio, cuotas o descuento por subir. Saltea las que todavía no están publicadas en el canal y las que no tienen esos cambios pendientes, y dice por qué. Si cambia el precio, el descuento se vuelve a mandar, porque el canal lo calcula sobre el precio. Por cada una devuelve qué se mandó y si quedó bien, o el motivo exacto del rechazo del canal; si el canal rechaza el descuento, lo dice y sigue con lo demás. Después de mandar una campaña vuelve a consultar al canal: confirmado_en_el_canal es true solo si ya figura programada o activa (o fuera, al salir); si el canal todavía no lo muestra, la campaña queda como pendiente, suele tardar unos minutos, y se vuelve a mirar con get_price_step. Si la publicación tiene descuento propio pendiente y la campaña lo frena, el descuento no se manda y se avisa. Si una publicación es de una familia, sube todas sus medidas, cada una con su medida en el resultado. Si una medida se vende en varias opciones de venta, sube también las otras, cada una con el precio que le toca a su forma de cobro; su forma de cobro no se cambia. Si después de mandar una campaña las medidas quedaron en estados distintos lo dice en familia_partida. Si son muchas, sube las que entran en una vuelta (unos 25 segundos) y devuelve en quedan las que faltan: volvé a llamar con esa lista. Cambia la publicación en el canal de verdad: antes de subir, mostrale a la persona qué se va a mandar y esperá que confirme.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z
      .array(z.string().min(1))
      .min(1)
      .max(100)
      .optional()
      .describe('Las publicaciones: su id en la app o su código en el canal, hasta 100. Sin la lista, todas las de la cuenta con precio, cuotas o descuento por subir.'),
    solo_estas: z
      .boolean()
      .optional()
      .describe('true = sube solo las publicaciones de la lista, cada una por su código, sin sumar las demás medidas de la familia ni las otras opciones de venta. Para subir una forma de cobro sola. Pide la lista en publicaciones.'),
    campanas: z
      .array(z.string().min(1).max(500))
      .min(1)
      .max(20)
      .optional()
      .describe('De las campañas pedidas, manda solo estas, por su nombre o su campana; las demás quedan en Por subir. Sin decirlo, van todas las pedidas de cada publicación.'),
  }),
  readOnly: false,
  destructive: true,
  logsItself: true,
  run: async (ctx, args) => {
    const account = await resolveAccount(ctx, args.cuenta);
    const started = Date.now();
    const pending = new Map((await listToPush(account.id, ctx.db)).map((r) => [r.id, r]));
    // Lo que tiene para subir del precio: lo que cambió en la app, y lo que cambió también en el canal, que avisa que hay que elegir.
    const priceFields = (id: string) => {
      const row = pending.get(id);
      return row ? [...new Set([...row.draft, ...row.choose])].filter(isPriceField) : [];
    };
    // Sumarse o salir de campañas, pedido desde el Pipeline.
    const campaignsOf = (id: string) => (pending.get(id)?.campaigns ?? []).filter((c) => !args.campanas || matchesCampaign(c, args.campanas)).length;

    const salteadas: { publicacion: string; motivo: string }[] = [];
    let ids: string[] = [];
    if (args.publicaciones) {
      for (const ref of args.publicaciones) {
        try {
          const id = await findPublication(ctx.db, account.id, ref);
          if (!ids.includes(id)) ids.push(id);
        } catch (e) {
          if (!(e instanceof McpToolError)) throw e;
          salteadas.push({ publicacion: ref, motivo: e.message });
        }
      }
    } else ids = [...pending.keys()].filter((id) => priceFields(id).length > 0 || campaignsOf(id) > 0);

    if (args.solo_estas && !args.publicaciones) throw new McpToolError('Con solo_estas, pasá en publicaciones cuáles subir.');
    // En una familia van todas sus medidas, cada una después de la anterior: el precio y las campañas son de la familia.
    const families = args.solo_estas ? [] : await ctx.db.publication.findMany({ where: { id: { in: ids }, familyId: { not: null } }, select: { id: true, familyId: true } });
    if (families.length > 0) {
      const members = await ctx.db.publication.findMany({
        where: { familyId: { in: families.map((f) => f.familyId!) } },
        orderBy: { createdAt: 'asc' },
        select: { id: true, familyId: true },
      });
      const expanded: string[] = [];
      for (const id of ids) {
        const fam = families.find((f) => f.id === id)?.familyId;
        for (const m of fam ? [id, ...members.filter((x) => x.familyId === fam).map((x) => x.id)] : [id]) if (!expanded.includes(m)) expanded.push(m);
      }
      ids = expanded;
    }
    // Las otras opciones de venta de cada medida van detrás de su principal, cada una con su propio precio.
    const options = args.solo_estas ? [] : await ctx.db.publication.findMany({ where: { mainOptionId: { in: ids } }, orderBy: { createdAt: 'asc' }, select: { id: true, mainOptionId: true } });
    if (options.length > 0) {
      const withOptions: string[] = [];
      for (const id of ids) for (const m of [id, ...options.filter((o) => o.mainOptionId === id).map((o) => o.id)]) if (!withOptions.includes(m)) withOptions.push(m);
      ids = withOptions;
    }

    const pubs = new Map(
      (
        await ctx.db.publication.findMany({
          where: { id: { in: ids } },
          select: {
            id: true,
            externalId: true,
            title: true,
            price: true,
            installments: true,
            discount: true,
            familyId: true,
            variantKey: true,
            product: { select: { variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } },
            store: { select: { channel: { select: { name: true } } } },
          },
        })
      ).map((p) => [p.id, p]),
    );
    // La medida, en una familia.
    const measureOf = (p: { familyId: string | null; variantKey: string | null; product: { variants: { sku: string | null; measure: string | null }[] } }) =>
      p.familyId && p.variantKey ? (measuresOf(p.product.variants).find((m) => m.key === p.variantKey)?.label ?? null) : null;
    // Las familias a las que se les mandó alguna campaña, para ver al final si quedaron partidas.
    const sentToFamily = new Map<string, Set<string>>();

    const subidas: unknown[] = [];
    const quedan: string[] = [];
    for (const id of ids) {
      const p = pubs.get(id)!;
      const code = p.externalId ?? id;
      if (!p.externalId) {
        salteadas.push({ publicacion: code, motivo: `Todavía no está publicada en ${p.store.channel.name}: primero hay que crearla allá.` });
        continue;
      }
      const fields = priceFields(id);
      if (fields.length === 0 && campaignsOf(id) === 0) {
        salteadas.push({ publicacion: code, motivo: 'No tiene precio, cuotas, descuento ni campañas por subir.' });
        continue;
      }
      if (Date.now() - started > PUSH_BUDGET_MS) {
        quedan.push(code);
        continue;
      }
      const value: Record<PriceField, unknown> = {
        price: p.price === null ? null : Number(p.price),
        installments: p.installments === null ? null : planName(p.installments),
        discount: p.discount === null ? null : Number(p.discount),
      };
      const measure = measureOf(p);
      const base = { publicacion: code, ...(measure ? { medida: measure } : {}), titulo: p.title };
      try {
        const r = await pushDrafts(ctx.db, { accountId: account.id, publicationId: id, fields, campaigns: true, onlyCampaigns: args.campanas, userId: ctx.userId });
        const tried = [...r.sent, ...r.rejected.map((x) => x.field)].filter(isPriceField);
        const sent = r.sent.filter(isPriceField);
        const failed = r.rejected.length + r.campaigns.filter((c) => !c.ok).length;
        const done = sent.length + r.campaigns.filter((c) => c.ok).length;
        // Las campañas que se mandaron: se vuelve a consultar al canal para ver cómo quedaron.
        const states = await campaignStates(ctx.db, account.id, id, r.campaigns);
        if (p.familyId && r.campaigns.some((c) => c.ok)) {
          const names = sentToFamily.get(id) ?? new Set<string>();
          for (const c of r.campaigns) if (c.ok) names.add(c.name);
          sentToFamily.set(id, names);
        }
        const pendingCampaigns = r.campaigns.filter((c) => c.ok && states.get(c.ref) === 'pendiente').map((c) => c.name);
        subidas.push({
          ...base,
          se_mando: {
            ...Object.fromEntries(PRICE_ORDER.filter((f) => tried.includes(f)).map((f) => [SENT_NAME[f], value[f]])),
            ...(r.campaigns.length > 0 ? { campanas: r.campaigns.map(campaignText) } : {}),
          },
          resultado: failed === 0 ? 'subido' : done > 0 ? 'subido_en_parte' : 'rechazado',
          subio: sent.map((f) => PRICE_FIELDS[f]),
          ...(r.rejected.length > 0 ? { rechazos: r.rejected.map((x) => ({ dato: isPriceField(x.field) ? PRICE_FIELDS[x.field] : x.field, motivo: x.message })) } : {}),
          ...(r.campaigns.length > 0
            ? {
                campanas: r.campaigns.map((c) => ({
                  campana: c.name,
                  accion: c.action === 'join' ? 'sumarse' : 'salir',
                  resultado: c.ok ? 'hecho' : 'rechazado',
                  ...(c.ok ? { estado_en_el_canal: states.get(c.ref) ?? 'pendiente' } : {}),
                  ...(c.message ? { motivo: c.message } : {}),
                })),
              }
            : {}),
          // Lo del precio, releído después de subir; lo de las campañas, consultado al canal.
          confirmado_en_el_canal: (sent.length === 0 || r.confirmed) && done > 0 && pendingCampaigns.length === 0,
          ...(pendingCampaigns.length > 0
            ? { aviso: `${p.store.channel.name} aceptó ${pendingCampaigns.join(', ')} pero todavía no lo muestra: suele tardar unos minutos. Volvé a mirar con get_price_step.` }
            : {}),
        });
        // Como el botón de Por subir: queda en la actividad de la persona, hecho por Claude.
        await logActivity(ctx.db, {
          userId: ctx.userId,
          accountId: account.id,
          section: 'subir',
          summary: 'Subió cambios al canal',
          publicationId: id,
          detail:
            [
              sent.length > 0 ? `Subió ${sent.map((f) => PRICE_FIELDS[f]).join(', ')}` : null,
              ...r.campaigns.map((c) => (c.ok ? `${c.action === 'join' ? 'Se sumó a' : 'Salió de'} ${c.name}` : `${c.name}: ${c.message}`)),
              ...r.rejected.map((x) => x.message),
            ]
              .filter(Boolean)
              .join('. ') || null,
          via: 'CLAUDE',
        });
      } catch (e) {
        if (!(e instanceof PushError || e instanceof ConnectError)) {
          console.error('push_prices: no se pudo subir', e instanceof Error ? e.message : e);
        }
        subidas.push({
          ...base,
          se_mando: Object.fromEntries(PRICE_ORDER.filter((f) => fields.includes(f)).map((f) => [SENT_NAME[f], value[f]])),
          resultado: 'error',
          error: e instanceof PushError || e instanceof ConnectError ? e.message : 'No se pudo subir: hubo un error en la app. Probá de nuevo.',
        });
      }
    }
    // Después de mandar campañas a una familia: si sus medidas quedaron en estados distintos, se avisa.
    const familia_partida: string[] = [];
    const checked = new Set<string>();
    for (const [id, names] of sentToFamily) {
      const fam = pubs.get(id)!.familyId!;
      if (checked.has(fam)) continue;
      checked.add(fam);
      const read = await readPromotions(ctx.db, { accountId: account.id, publicationIds: [id], family: true, light: true });
      if (!read.ok) continue;
      const groups = familyCampaigns([...read.read, ...read.family].map((m) => ({ publicationId: m.publicationId, label: m.label, campaigns: m.promotions.campaigns })));
      for (const g of groups) if (g.split && names.has(g.name)) familia_partida.push(splitText(g));
    }
    return {
      subidas,
      ...(familia_partida.length > 0
        ? {
            familia_partida,
            aviso_familia: 'Después de mandar, las medidas de la familia no quedaron todas en la misma campaña. Si recién se mandó, el canal puede tardar unos minutos en mostrarlo: volvé a mirar con get_price_step.',
          }
        : {}),
      ...(salteadas.length > 0 ? { salteadas } : {}),
      ...(quedan.length > 0 ? { quedan, aviso: 'No entraron todas en esta vuelta: volvé a llamar con la lista de quedan.' } : {}),
      ...(ids.length === 0 && salteadas.length === 0 ? { aviso: 'No hay precios, cuotas, descuentos ni campañas por subir en la cuenta.' } : {}),
    };
  },
});

const cancelCampaignRequest = defineTool({
  name: 'cancel_campaign_request',
  section: ['pipeline', 'subir'],
  title: 'Sacar de Por subir un pedido de campaña',
  description:
    'Saca de Por subir lo pedido con choose_campaign (sumarse a una campaña o salir) que todavía no se mandó al canal, sin mandarlo. No cambia nada en el canal: si la publicación ya está en la campaña, sigue adentro. En publicaciones van las publicaciones por su código, cada forma de cobro con el suyo: no se agranda a la familia. Sin campanas ni todas, no saca nada y devuelve lo que cada una tiene pedido, para elegir. Con campanas, saca esas (por su nombre o su campana); con todas, todo lo pedido de esas publicaciones. Antes de sacar, mostrale a la persona qué pedidos se van y esperá que confirme.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.array(z.string().min(1)).min(1).max(100).describe('Las publicaciones: su id en la app, su código en el canal o su link.'),
    campanas: z.array(z.string().min(1).max(500)).min(1).max(20).optional().describe('Las campañas a sacar, por su nombre o su campana.'),
    todas: z.boolean().optional().describe('true = sacar todo lo pedido de esas publicaciones.'),
  }),
  readOnly: false,
  destructive: true,
  run: async (ctx, args) => {
    const account = await resolveAccount(ctx, args.cuenta);
    const ids: string[] = [];
    for (const ref of args.publicaciones) {
      const id = await findPublication(ctx.db, account.id, ref);
      if (!ids.includes(id)) ids.push(id);
    }
    const codes = new Map((await ctx.db.publication.findMany({ where: { id: { in: ids } }, select: { id: true, externalId: true } })).map((p) => [p.id, p.externalId ?? p.id]));
    const out = (r: Awaited<ReturnType<typeof pendingCampaigns>>[number]) => ({
      publicacion: codes.get(r.publicationId),
      pedido: campaignText(r),
      campana: r.ref,
      pedido_el: r.createdAt.toISOString().slice(0, 10),
      ...(r.rejection ? { el_canal_lo_rechazo: r.rejection } : {}),
    });
    if (!args.campanas && !args.todas) {
      return { sacados: 0, pedidos: (await pendingCampaigns(ctx.db, ids)).map(out), como_sigue: 'No se sacó nada. Para sacar, pasá campanas o todas.' };
    }
    const gone = await cancelPendingCampaigns(ctx.db, { accountId: account.id, publicationIds: ids, campaigns: args.todas ? undefined : args.campanas });
    return { sacados: gone.length, se_sacaron: gone.map(out), siguen_pedidos: (await pendingCampaigns(ctx.db, ids)).map(out) };
  },
});

/** Cómo quedó en el canal cada campaña que se mandó bien, por su ref. Si no se puede consultar, quedan como pendientes. */
async function campaignStates(db: McpContext['db'], accountId: string, publicationId: string, outcomes: CampaignOutcome[]): Promise<Map<string, CampaignOutcomeState>> {
  const states = new Map<string, CampaignOutcomeState>();
  const sent = outcomes.filter((c) => c.ok);
  if (sent.length === 0) return states;
  const read = await readPromotions(db, { accountId, publicationIds: [publicationId], light: true });
  const campaigns = read.ok ? (read.read[0]?.promotions.campaigns ?? []) : null;
  for (const c of sent) {
    // Al entrar, el canal puede cambiarle la ref (por ejemplo, sumarle el código de la oferta): también vale el nombre.
    const found = campaigns?.find((x) => x.ref === c.ref) ?? campaigns?.find((x) => x.name !== null && x.name === c.name && x.kind === c.kind) ?? null;
    states.set(c.ref, campaigns === null ? 'pendiente' : campaignOutcomeState(c.action, found?.status ?? null));
  }
  return states;
}

export const PRICE_TOOLS = [getPriceStep, savePrice, getPricingSettings, updatePricingSettings, chooseCampaign, cancelCampaignRequest, pushPrices];
