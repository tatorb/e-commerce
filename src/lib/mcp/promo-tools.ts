import { z } from 'zod';
import { layerFloor, type LayerFloors, type PromoLayer } from '@/domain/promo/rules';
import { planLabel } from '@/domain/pricing';
import { EVENT_TIERS, EVENT_TIER_LABEL, hasNoEnd, LAYER_LABEL, TARGET_WHY_LABEL, TARGET_WHY_TEXT } from '@/domain/promo/plan';
import { COMPETITION_LABEL, LIFECYCLE_LABEL, OBJECTIVE_LABEL, PRIORITY_LABEL, tagsText, type Competition, type Lifecycle, type Priority, type PromoTags, type TagGroup } from '@/domain/promo/tags';
import { applyDue, confirmBigDiscounts, dueActions, failedDiscountSwaps, pendingConfirmations, putBack, takeOut, type AppliedAction, type DueAction } from '@/lib/promo/apply';
import { BIG_DISCOUNT_PCT, brandKey, paramsProblem, patchParams, readParams, type ParamsPatch, type PromoParams, type ResolvedParams } from '@/domain/promo/params';
import { listBrandParams, saveAccountParams, saveBrandParams, saveProductParams } from '@/lib/promo/params';
import { previewPlan, type PlanPreview } from '@/lib/promo/preview';
import { ITEM_STATE_LABEL } from '@/lib/promo/plan';
import { OUT_REASON_LABEL } from '@/domain/promo/entry';
import { classifiedText, classifyAccount, classifySummary } from '@/lib/promo/classify';
import { cancelSlot, deleteEvent, listEvents, saveEvent, saveManualSlot } from '@/lib/promo/manual';
import { loadLog, measureDue } from '@/lib/promo/measure';
import { loadOverview, OVERVIEW_STATES, overviewProductIds, type OverviewFilter } from '@/lib/promo/overview';
import { enrollManual, quoteEnroll, repriceManual } from '@/lib/promo/enroll';
import { modeConflicts, setMode } from '@/lib/promo/mode';
import { generatePlan } from '@/lib/promo/plan';
import { productOfPublication } from '@/lib/promo/product';
import { loadPromoSettings, PromoError, savePromoSettings } from '@/lib/promo/settings';
import { kickPromotions } from '@/lib/promo/kick';
import { lastRuns } from '@/lib/promo/run';
import { refreshPublications, sweepInvitations } from '@/lib/promo/sweep';
import { setOptionsExcluded, setPromoTags } from '@/lib/promo/tags';
import { loadProductGrid, type GridColumn, type ProductGrid } from '@/lib/promo/view';
import { rulesPatchSchema } from '@/domain/promo/rules';
import { fromZonedInput } from '@/lib/zoned-input';
import { McpToolError, accountArg, defineTool, findPublication, resolveAccount, when, type AccountRef, type McpContext } from './tool';

// Promociones desde Claude: las etiquetas de cada producto, el almanaque de
// ofertas, las invitaciones del canal, el calendario de eventos y las reglas.
// Todo lo que cambia algo en el canal muestra antes qué va a hacer y pide la
// confirmación de la persona.

const BUDGET_MS = 40_000;
// Cambiar el modo de un producto lleva varios segundos: se corta antes para que la respuesta llegue.
const MODE_BUDGET_MS = 25_000;
const CONFIRM = 'Antes, mostrale a la persona exactamente qué vas a hacer y esperá que confirme.';

const LIFECYCLE_IN = { nueva: 'NEW', en_crecimiento: 'GROWING', madurada: 'MATURE', a_liquidar: 'CLEARANCE' } as const;
const COMPETITION_IN = { pelea_por_precio: 'PRICE_FIGHT', sin_competencia: 'NO_COMPETITION' } as const;
const PRIORITY_IN = { empujar: 'PUSH', estacional: 'SEASONAL' } as const;
const GROUP_IN = { ciclo_de_vida: 'lifecycle', competencia: 'competition' } as const;
const TIER_IN = { t1: 'T1', t2: 'T2', potencia_tus_ventas: 'BOOST', ofertas_compartidas: 'SHARED', fecha_propia: 'OWN' } as const;
const keyOf = <T extends Record<string, string>>(map: T, value: string | null) => (Object.entries(map).find(([, v]) => v === value)?.[0] ?? null) as keyof T | null;

async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof PromoError) throw new McpToolError(e.message);
    throw e;
  }
}

const filterArg = z
  .object({
    modo: z.enum(['manual', 'automatico']).optional(),
    ciclo_de_vida: z.enum(['nueva', 'en_crecimiento', 'madurada', 'a_liquidar', 'sin_etiqueta']).optional(),
    competencia: z.enum(['pelea_por_precio', 'sin_competencia']).optional(),
    prioridad: z.enum(['empujar', 'estacional']).optional(),
    control_de_stock: z.boolean().optional(),
    marca: z.string().max(80).optional(),
    estado: z.enum(OVERVIEW_STATES).optional().describe('sin_etiquetas: sin ciclo de vida. con_ofertas: con alguna prendida. por_entrar: con alguna por entrar. con_afuera: con formas de cobro afuera. con_errores: con alguna que no se pudo. sin_almanaque: con etiquetas y sin almanaque.'),
    buscar: z.string().max(80).optional().describe('Un texto del nombre del producto, o el código de una publicación.'),
  })
  .describe('Qué productos: los que cumplen todo lo que se pide.');

const toFilter = (f: z.infer<typeof filterArg> | undefined): OverviewFilter => ({
  mode: f?.modo === 'automatico' ? 'AUTO' : f?.modo === 'manual' ? 'MANUAL' : undefined,
  lifecycle: f?.ciclo_de_vida === 'sin_etiqueta' ? 'none' : f?.ciclo_de_vida ? LIFECYCLE_IN[f.ciclo_de_vida] : undefined,
  competition: f?.competencia ? COMPETITION_IN[f.competencia] : undefined,
  priority: f?.prioridad ? PRIORITY_IN[f.prioridad] : undefined,
  stockControl: f?.control_de_stock,
  brand: f?.marca,
  state: f?.estado,
  query: f?.buscar,
});

const productsArg = {
  publicaciones: z.array(z.string().min(1)).min(1).max(100).optional().describe('Una publicación de cada producto: su id en la app, su código en el canal o su link. Vale cualquiera de sus formas de cobro: las etiquetas y el almanaque son del producto.'),
  filtro: filterArg.optional(),
  todos: z.boolean().optional().describe('true = todos los productos de la cuenta con publicaciones en el canal.'),
};

/** Los productos pedidos, por sus publicaciones, por un filtro o todos. */
async function resolveProducts(ctx: McpContext, account: AccountRef, args: { publicaciones?: string[]; filtro?: z.infer<typeof filterArg>; todos?: boolean }): Promise<string[]> {
  if (args.publicaciones) {
    const ids: string[] = [];
    for (const ref of args.publicaciones) {
      const productId = await productOfPublication(ctx.db, account.id, await findPublication(ctx.db, account.id, ref));
      if (productId && !ids.includes(productId)) ids.push(productId);
    }
    return ids;
  }
  if (args.filtro || args.todos) return overviewProductIds(ctx.db, account.id, args.todos ? {} : toFilter(args.filtro));
  throw new McpToolError('Decí de qué productos: con publicaciones, con filtro o con todos.');
}

const tagsOut = (t: PromoTags) => ({
  ciclo_de_vida: t.lifecycle ? LIFECYCLE_LABEL[t.lifecycle] : null,
  competencia: t.competition ? COMPETITION_LABEL[t.competition] : null,
  control_de_stock: t.stockControl,
  prioridad: t.priority ? PRIORITY_LABEL[t.priority] : null,
});

const round = (n: number | null) => (n === null ? null : Math.round(n * 100) / 100);

function columnOut(grid: ProductGrid, c: GridColumn, account: AccountRef, detail: boolean) {
  const option = new Map(grid.measures.flatMap((m) => m.options.map((o) => [o.publicationId, { ...o, measure: m.measure }] as const)));
  return {
    franja: c.slotId,
    campana: c.group,
    capa: LAYER_LABEL[c.layer],
    oferta: c.name,
    tipo: c.kind === 'OWN_DISCOUNT' ? 'Descuento propio' : (c.campaignKind ?? 'Campaña del canal'),
    desde: when(c.start, account),
    hasta: when(c.finish, account),
    rentabilidad_buscada_pct: c.targetMarginPct,
    ...(c.targetWhy ? { rentabilidad_buscada_por: TARGET_WHY_LABEL[c.targetWhy], rentabilidad_buscada_explicacion: TARGET_WHY_TEXT[c.targetWhy] } : {}),
    origen: c.source === 'PLAN' ? 'almanaque' : c.source === 'MANUAL' ? 'a_mano' : 'canal_sin_franja',
    ...(c.cancelled ? { no_va: true } : {}),
    ...(c.note ? { nota: c.note } : {}),
    cuentas: { adentro_o_por_entrar: c.counts.in, de_esas_al_tope: c.counts.capped, afuera: c.counts.out, no_se_pudo: c.counts.failed },
    ...(detail
      ? {
          casilleros: c.cells.map((cell) => {
            const o = option.get(cell.publicationId);
            return {
              casillero: cell.itemId,
              publicacion: o?.externalId ?? cell.publicationId,
              ...(o?.measure ? { medida: o.measure } : {}),
              forma_de_cobro: o?.planLabel,
              estado: cell.label,
              ...(cell.blockedBy ? { lo_frena_la_campana: cell.blockedBy } : {}),
              ...(cell.price !== null ? { precio_para_el_comprador: cell.price } : {}),
              ...(cell.discountPct !== null ? { descuento_pct: cell.discountPct } : {}),
              ...(cell.price !== null && o?.listPrice ? { descuento_sobre_el_publicado_pct: Math.round((1 - cell.price / o.listPrice) * 10_000) / 100 } : {}),
              ...(cell.confirm ? { espera_confirmacion: true } : {}),
              ...(cell.marginPct !== null ? { rentabilidad_pct: cell.marginPct } : {}),
              // En una campaña del canal: lo que buscó para esta forma de cobro y de dónde sale.
              ...(c.kind === 'CAMPAIGN' && c.layer === 'EVENT' && c.targetWhy ? { rentabilidad_buscada_pct: c.targetMarginPct, buscada_por: TARGET_WHY_LABEL[c.targetWhy] } : {}),
              ...(cell.text ? { motivo: cell.text } : {}),
              ...(cell.lastError ? { ultimo_error: cell.lastError } : {}),
            };
          }),
        }
      : {}),
  };
}


/** Los parámetros que valen para un producto, con el nivel de donde sale cada uno. */
const paramsOut = (p: ResolvedParams) => ({
  tope_de_descuento_pct: p.maxDiscountPct.value === null ? { valor: null, sale_de: null, nota: `Sin tope: una oferta con más de ${BIG_DISCOUNT_PCT} % de descuento espera confirmación.` } : { valor: p.maxDiscountPct.value, sale_de: p.maxDiscountPct.from },
  rentabilidad_saludable_pct: { valor: p.healthyMarginPct.value, sale_de: p.healthyMarginPct.from },
  piso_pct: { valor: p.floorMarginPct.value, sale_de: p.floorMarginPct.from },
  precio_lleno: { valor: p.fullPrice.value, sale_de: p.fullPrice.from },
  ...(p.floorNote ? { aviso_del_piso: p.floorNote } : {}),
});

/** El piso que vale para cada capa del almanaque y de dónde sale: el de la capa (reglas.floors) o el general. */
const layerFloorsOut = (floors: LayerFloors | undefined, generalPct: number, generalFrom: string) => {
  const one = (layer: PromoLayer, key: string) => {
    const f = layerFloor(floors, layer, generalPct);
    return { piso_pct: f.value, sale_de: f.from === 'capa' ? `reglas.floors.${key}` : generalFrom };
  };
  return {
    que_es: 'El piso de rentabilidad de cada capa. El piso general (piso_pct de la cuenta, o el propio del producto o de su marca) es el mínimo absoluto. Cada capa puede tener el suyo más alto en reglas.floors (basePct, eventPct, peakPct); en null, o más bajo que el general, vale el general. Las capas se apilan: pico por encima de evento por encima de base. Una relámpago o una oferta del día tiene que mejorar por lo menos un 5 % lo que el comprador paga hoy por la base o por el evento en el que está, y dejar su piso o más; cuando termina, la forma de cobro sigue en el evento, que nunca salió, o en la base si no hay evento.',
    base: one('BASE', 'basePct'),
    evento: one('EVENT', 'eventPct'),
    pico: one('PEAK', 'peakPct'),
  };
};

/** Lo guardado en un nivel, con los nombres de la herramienta. */
const levelOut = (p: PromoParams | null) =>
  p && Object.keys(p).length > 0
    ? {
        ...(p.maxDiscountPct !== undefined ? { tope_de_descuento_pct: p.maxDiscountPct } : {}),
        ...(p.healthyMarginPct !== undefined ? { rentabilidad_saludable_pct: p.healthyMarginPct } : {}),
        ...(p.floorMarginPct !== undefined ? { piso_pct: p.floorMarginPct } : {}),
        ...(p.fullPrice !== undefined ? { precio_lleno: p.fullPrice } : {}),
      }
    : null;

/** La vista previa del almanaque: cada franja con el precio para el comprador de cada forma de cobro y su descuento sobre el publicado. */
function previewOut(v: PlanPreview, account: AccountRef) {
  if (v.skipped) return { producto: v.name, no_se_armo: v.skipped, parametros: paramsOut(v.params) };
  const lowest = v.slots.flatMap((s) => s.items).filter((i) => i.price !== null && i.plan === 0);
  return {
    producto: v.name,
    parametros: paramsOut(v.params),
    franjas_que_se_irian: v.removed,
    ...(v.toConfirm > 0 ? { por_confirmar: v.toConfirm, aviso_de_descuento_grande: `${v.toConfirm} forma${v.toConfirm === 1 ? '' : 's'} de cobro ${v.toConfirm === 1 ? 'queda' : 'quedan'} con más de ${BIG_DISCOUNT_PCT} % de descuento y el producto no tiene tope: no se manda${v.toConfirm === 1 ? '' : 'n'} sin confirmación (apply_promotion_changes con confirmar_descuentos_grandes).` } : {}),
    ...(lowest.length > 0 ? { precio_mas_bajo_sin_cuotas: Math.min(...lowest.map((i) => i.price!)) } : {}),
    almanaque: v.slots.map((s) => ({
      oferta: s.name,
      capa: LAYER_LABEL[s.layer],
      tipo: s.kind === 'OWN_DISCOUNT' ? 'Descuento propio' : s.kind === 'VOLUME' ? 'Descuento por cantidad' : 'Campaña del canal',
      desde: when(s.start, account),
      hasta: hasNoEnd(s.finish) ? 'sin fin' : when(s.finish, account),
      rentabilidad_buscada_pct: s.targetMarginPct,
      ...(s.why ? { rentabilidad_buscada_por: TARGET_WHY_LABEL[s.why] } : {}),
      que_pasaria: s.change === 'nueva' ? 'se crea' : s.change === 'cambia' ? 'cambia' : 'sigue como está',
      formas_de_cobro: s.items.map((i) => ({
        publicacion: i.externalId ?? i.publicationId,
        ...(i.measure ? { medida: i.measure } : {}),
        forma_de_cobro: i.plan === null ? 'sin leer' : planLabel(i.plan),
        precio_publicado: i.listPrice,
        estado: i.state === 'OUT' ? `Afuera${i.reason ? `: ${OUT_REASON_LABEL[i.reason].toLowerCase()}` : ''}` : ITEM_STATE_LABEL[i.state],
        ...(i.price !== null ? { precio_para_el_comprador: i.price, descuento_sobre_el_publicado_pct: i.discountPct } : {}),
        ...(i.marginPct !== null ? { rentabilidad_pct: i.marginPct } : {}),
        ...(i.big ? { espera_confirmacion: true } : {}),
        ...(i.text ? { motivo: i.text } : {}),
      })),
    })),
  };
}

const getPromotions = defineTool({
  name: 'get_promotions',
  section: 'promociones',
  title: 'Ver las promociones',
  description:
    'Promociones de la cuenta, como la sección Promociones. Sin publicacion: la lista de productos con publicaciones en el canal, cada uno con sus etiquetas (ciclo de vida, competencia, control de stock, prioridad), su objetivo y cuántas formas de cobro tiene adentro, por entrar, afuera y con error, con filtros. Con publicacion: el producto de esa publicación, con la grilla de medidas por formas de cobro (cada forma de cobro es una publicación con su código, su precio de hoy y lo que deja hoy) y, por cada franja del almanaque y cada campaña del canal, qué pasa en cada casillero: adentro, por entrar, al tope o afuera y por qué (no invitada, bajo el piso, prohibida, en revisión, poco stock, sin costo), con el precio para el comprador y la rentabilidad que deja; y la bitácora. parametros: los parámetros de promoción que valen para el producto (tope de descuento sobre el precio publicado, rentabilidad saludable, piso y precio lleno) y de qué nivel sale cada uno (producto, marca o cuenta); parametros_guardados: lo cargado en cada nivel. Se cambian con set_promotion_params. Un casillero con espera_confirmacion es un descuento grande que no se manda hasta confirmarlo. La rentabilidad es sobre el costo, por forma de cobro, con el costo de sus cuotas. Las invitaciones salen de la copia que la app lee del canal: invitaciones_leidas dice de cuándo es; para leerlas de nuevo, review_invitations. En las campañas del canal, cada franja y cada casillero dicen la rentabilidad que buscó (rentabilidad_buscada_pct) y de dónde sale (buscada_por): techo, competencia o piso. Con la ventana de piso y techo, buscada_por dice techo (no hay competencia que empuje), competencia o piso. Si la campaña pide bajar más que lo buscado, la forma de cobro entra a lo más alto que acepte mientras deje el piso.',
  input: z.object({
    cuenta: accountArg,
    publicacion: z.string().min(1).optional().describe('Una publicación del producto: su id en la app, su código en el canal o su link.'),
    filtro: filterArg.optional(),
    limite: z.number().int().min(1).max(200).optional().describe('Cuántos productos traer en la lista. Sin decir, 50.'),
    desde: z.number().int().min(0).optional().describe('Desde qué producto de la lista, para seguir.'),
    solo_franjas: z.boolean().optional().describe('Con publicacion: true = las franjas con sus cuentas, sin el detalle de cada casillero.'),
  }),
  readOnly: true,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      if (!args.publicacion) {
        const settings = await loadPromoSettings(ctx.db, account.id);
        const o = await loadOverview(ctx.db, account.id, { ...toFilter(args.filtro), limit: args.limite, offset: args.desde });
        return {
          cuenta: account.slug,
          rentabilidad: { saludable_pct: settings.thresholds.healthyMarginPct, piso_pct: settings.thresholds.floorMarginPct },
          freno_de_emergencia: settings.paused,
          invitaciones_leidas: when(settings.sweptAt, account),
          totales: { productos: o.totals.products, en_automatico: o.totals.auto, con_ciclo_de_vida: o.totals.tagged, formas_de_cobro_adentro: o.totals.on, por_entrar: o.totals.planned, afuera: o.totals.out, no_se_pudo: o.totals.failed },
          encontrados: o.total,
          marcas: o.brands,
          productos: o.rows.map((r) => ({
            producto: r.name,
            marca: r.brand,
            publicacion: r.publicationId,
            modo: r.mode === 'AUTO' ? 'automatico' : 'manual',
            etiquetas: tagsText(r.tags),
            objetivo: r.objective ? OBJECTIVE_LABEL[r.objective] : null,
            formas_de_cobro: r.options,
            adentro: r.on,
            por_entrar: r.planned,
            afuera: r.out,
            no_se_pudo: r.failed,
            proxima_franja: r.next ? `${r.next.name}, ${when(r.next.start, account)}` : null,
            almanaque_armado: when(r.plannedAt, account),
          })),
        };
      }
      const publicationId = await findPublication(ctx.db, account.id, args.publicacion);
      const productId = (await productOfPublication(ctx.db, account.id, publicationId))!;
      const grid = (await loadProductGrid(ctx.db, account.id, productId))!;
      const ids = grid.measures.flatMap((m) => m.options.map((o) => o.publicationId));
      const logs = await loadLog(ctx.db, { accountId: account.id, publicationIds: ids, limit: 20 });
      return {
        producto: grid.name,
        marca: grid.brand,
        etiquetas: tagsOut(grid.tags),
        puestas_a_mano: grid.manual.map((g) => keyOf(GROUP_IN, g) ?? g),
        por_que: grid.why,
        objetivo: grid.objective ? OBJECTIVE_LABEL[grid.objective] : 'Sin ciclo de vida: todavía no tiene almanaque.',
        rentabilidad: { saludable_pct: grid.thresholds.healthyMarginPct, piso_pct: grid.thresholds.floorMarginPct },
        pisos_por_capa: layerFloorsOut((await loadPromoSettings(ctx.db, account.id)).rules.floors, grid.params.floorMarginPct.value, `piso_pct ${grid.params.floorMarginPct.from === 'cuenta' ? 'de la cuenta' : grid.params.floorMarginPct.from === 'marca' ? 'de la marca' : 'del producto'}`),
        parametros: paramsOut(grid.params),
        parametros_guardados: { del_producto: levelOut(grid.paramLevels.product), de_la_marca: levelOut(grid.paramLevels.brand), de_la_cuenta: levelOut(grid.paramLevels.account) },
        modo: grid.mode === 'AUTO' ? 'automatico' : 'manual',
        freno_de_emergencia: grid.paused,
        almanaque_armado: when(grid.plannedAt, account),
        invitaciones_leidas: when(grid.invitationsAt, account),
        competidor_mas_barato: grid.competitor ? { precio: grid.competitor.price, de: grid.competitor.seller, relevado: grid.competitor.surveyedAt?.toISOString().slice(0, 10) ?? null } : null,
        medidas: grid.measures.map((m) => ({
          medida: m.measure,
          stock: m.stock,
          formas_de_cobro: m.options.map((o) => ({
            publicacion: o.externalId ?? o.publicationId,
            forma_de_cobro: o.plan === null ? o.planLabel : planLabel(o.plan),
            estado_en_el_canal: o.status,
            precio_publicado: o.listPrice,
            descuento_propio_hoy_pct: o.discountNow,
            rentabilidad_hoy_pct: round(o.marginNow),
            ...(o.cost === null ? { aviso: 'Sin costo cargado: no se puede sacar la rentabilidad.' } : {}),
            ...(o.excluded ? { prohibida: o.excludedWhy ?? true } : {}),
            ...(o.noOffer ? { sin_promocion_vigente: o.noOffer } : {}),
          })),
        })),
        franjas: grid.columns.map((c) => columnOut(grid, c, account, !args.solo_franjas)),
        ...(grid.columns.length === 0 ? { aviso: 'No tiene franjas ni invitaciones del canal. Las publicaciones nuevas o recreadas no reciben invitaciones a los eventos: si esperabas alguna, hay que decidirlo a mano.' } : {}),
        bitacora: logs.map((l) => ({ cuando: when(l.createdAt, account), publicacion: l.publication.externalId, que: l.text, ...(l.auto ? { lo_hizo: 'la app, por el almanaque' } : {}) })),
      };
    }),
});

const getSettings = defineTool({
  name: 'get_promotion_settings',
  section: 'promociones',
  title: 'Ver los ajustes de promociones',
  description:
    'Los ajustes de promociones de la cuenta: la rentabilidad saludable y el piso (sobre el costo, en %), si está puesto el freno de emergencia (freno_de_emergencia: mientras está puesto la app no prende ni apaga nada en el canal, y no borra nada), las reglas (la receta del almanaque de cada ciclo de vida, los números con los que la regla propone las etiquetas y los tiempos), las últimas corridas automáticas (corridas_automaticas: cuándo corrió, qué tocaba, qué hizo y qué quedó) y el calendario de eventos. La ventana de piso y techo: saludable_pct es el techo de la cuenta. Toda promoción (descuento propio, eventos, relámpago y oferta del día) busca el techo y solo baja si la competencia o las reglas de la promoción en el canal no dejan llegar, nunca debajo del piso de su capa. La competencia cuenta solo con la etiqueta Pelea por precio y un competidor más barato que el precio publicado: ahí queda a competitorOverPct por encima de él. La etapa del producto ya no pone otro número: baseMarginPct, baseSteps, eventMarginPct y peakMarginPct de las recetas ya no se usan. Las recetas solo dicen qué promociones lleva cada etapa. Con la prioridad Empujar, los picos buscan pushStepPct puntos menos. Si una campaña pide bajar más que lo buscado, entra a lo más alto que acepte mientras deje el piso.',
  input: z.object({ cuenta: accountArg }),
  readOnly: true,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      const s = await loadPromoSettings(ctx.db, account.id);
      const events = await listEvents(ctx.db, account.id, { from: new Date() });
      const runs = await lastRuns(ctx.db, account.id);
      return {
        cuenta: account.slug,
        rentabilidad: { saludable_pct: s.thresholds.healthyMarginPct, piso_pct: s.thresholds.floorMarginPct },
        pisos_por_capa: layerFloorsOut(s.rules.floors, s.thresholds.floorMarginPct, 'piso_pct de la cuenta'),
        freno_de_emergencia: s.paused,
        parametros_de_la_cuenta: levelOut(readParams((await ctx.db.promotionSettings.findUnique({ where: { accountId: account.id }, select: { params: true } }))?.params)) ?? 'Sin tope de descuento ni precio lleno.',
        marcas_con_parametros: (await listBrandParams(ctx.db, account.id)).map((b) => ({ marca: b.brand, ...levelOut(b.params) })),
        reglas: s.rules,
        como_leer_las_reglas:
          'floors: el piso de cada capa por encima del piso general (basePct, eventPct, peakPct; null es el general): ver pisos_por_capa. recipes: la receta de cada ciclo de vida (NEW nueva, GROWING en crecimiento, MATURE madurada, CLEARANCE a liquidar): base (descuento propio), baseMarginPct, baseSteps (a tantos días o menos del próximo evento, esa rentabilidad), events (always, with_sales, never), eventMarginPct, peaks (relámpago y oferta del día), peakMarginPct, volume (por cantidad). Una rentabilidad en null es la saludable. classify: los números de la regla que propone etiquetas (newDays, matureUnits90, matureGrowthPct, growingMinUnits90: con menos ventas que esas en 90 días queda sin ciclo de vida; clearanceAuto: si la regla propone a liquidar; clearanceDays, priceFightPct, competitorDays; competitorBrands: por marca del producto, la de la ficha, las marcas de la competencia que cuentan, por ejemplo {"RIK": ["Mahle", "Perfect Circle", "NPR", "Centrinel"]}: con lista, la regla de competencia y el precio a igualar de Pelea por precio miran solo los competidores cargados con esas marcas; si ninguno es de esas marcas, propone Sin competencia; una marca sin lista usa todos. Al cambiarlo se manda el objeto entero, con todas las marcas; competitorOverPct: el margen sobre el competidor, en %: con Pelea por precio, la franja base deja la forma sin cuotas a ese % por encima del competidor más barato, sin bajar del piso de rentabilidad (por defecto 10; 0 es igualarlo), y las otras formas de cobro salen de la misma rentabilidad; competitorOverByBrand: ese margen para algunas marcas del producto, por ejemplo {\"Valeo\": 5}, las demás usan el general; se manda el objeto entero). timing: horizonDays, baseDays, pushStepPct, baseOverEventPct, stockMin, joinLeadDays, measureDays, reclassifyDays.',
        invitaciones_leidas: when(s.sweptAt, account),
        ultima_clasificacion: when(s.classifiedAt, account),
        corridas_automaticas: {
          que_son: 'Las últimas corridas del proceso que prende y apaga solo, de la más nueva a la más vieja. Corre varias veces por día y cada vez que queda algo sin mandar, y sigue sola hasta terminar. Cada una queda anotada, haya hecho algo o no.',
          corridas: runs.map((r) => ({
            empezo: when(r.startedAt, account),
            termino: r.finishedAt ? when(r.finishedAt, account) : 'en curso o cortada',
            la_pidio: r.trigger,
            con_freno: r.paused,
            tocaba: r.due,
            hechos: r.applied,
            no_se_pudo: r.failed,
            no_entraron: r.skipped,
            quedan: r.remaining,
            invitaciones_leidas: r.swept,
            almanaques_armados: r.planned,
            medidas: r.measured,
            ...(r.note ? { nota: r.note } : {}),
          })),
        },
        calendario: events.map((e) => ({ evento: e.id, nombre: e.name, tipo: keyOf(TIER_IN, e.tier), desde: when(e.start, account), hasta: when(e.finish, account), texto_de_la_campana: e.match, notas: e.notes })),
      };
    }),
});

const updateSettings = defineTool({
  name: 'update_promotion_settings',
  section: 'promociones',
  title: 'Cambiar los ajustes de promociones',
  description: `Cambia los ajustes de promociones de la cuenta: solo lo que viene. saludable_pct y piso_pct son la rentabilidad sobre el costo: piso_pct es el mínimo absoluto, ninguna oferta entra si deja menos. Cada capa puede tener su piso más alto con reglas.floors: { basePct, eventPct, peakPct } (base con el descuento propio, también cuando baja por Pelea por precio; eventos; picos de relámpago y oferta del día); null o un valor menor que piso_pct es el piso general. Por ejemplo, con piso_pct 7 y reglas { floors: { basePct: 10, eventPct: 10 } }, la base y los eventos no bajan de 10 % y un pico puede llegar a 7 %. freno_de_emergencia: true = pausa toda la ejecución de la cuenta: la app no prende ni apaga nada en el canal, en ningún producto, y no borra ni saca nada; false = lo suelta y sigue desde donde estaba. reglas: solo las partes a cambiar, con la misma forma que devuelve get_promotion_settings. Los cambios valen desde el próximo armado del almanaque (generate_promotion_plan): lo que ya está prendido no se toca. ${CONFIRM} La ventana de piso y techo: saludable_pct es el techo de la cuenta. Toda promoción (descuento propio, eventos, relámpago y oferta del día) busca el techo y solo baja si la competencia o las reglas de la promoción en el canal no dejan llegar, nunca debajo del piso de su capa. La competencia cuenta solo con la etiqueta Pelea por precio y un competidor más barato que el precio publicado: ahí queda a competitorOverPct por encima de él. La etapa del producto ya no pone otro número: baseMarginPct, baseSteps, eventMarginPct y peakMarginPct de las recetas ya no se usan. Las recetas solo dicen qué promociones lleva cada etapa. Con la prioridad Empujar, los picos buscan pushStepPct puntos menos. Si una campaña pide bajar más que lo buscado, entra a lo más alto que acepte mientras deje el piso.`,
  input: z.object({
    cuenta: accountArg,
    saludable_pct: z.number().min(0).max(500).optional(),
    piso_pct: z.number().min(0).max(500).optional(),
    freno_de_emergencia: z.boolean().optional(),
    reglas: rulesPatchSchema.optional(),
  }),
  readOnly: false,
  destructive: true,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      const s = await savePromoSettings(ctx.db, { accountId: account.id, userId: ctx.userId, healthyMarginPct: args.saludable_pct, floorMarginPct: args.piso_pct, paused: args.freno_de_emergencia, rules: args.reglas });
      // Al soltar el freno, la app arranca sola con lo que estaba esperando.
      if (args.freno_de_emergencia === false) await kickPromotions({ trigger: 'se soltó el freno' });
      return { guardado: true, rentabilidad: { saludable_pct: s.thresholds.healthyMarginPct, piso_pct: s.thresholds.floorMarginPct }, pisos_por_capa: layerFloorsOut(s.rules.floors, s.thresholds.floorMarginPct, 'piso_pct de la cuenta'), freno_de_emergencia: s.paused, reglas: s.rules };
    }),
});

const setTags = defineTool({
  name: 'set_promotion_tags',
  section: 'promociones',
  title: 'Poner las etiquetas de promociones',
  description: `Pone o corrige a mano las etiquetas de promociones de unos productos: ciclo de vida (nueva, en_crecimiento, madurada, a_liquidar), competencia (pelea_por_precio, sin_competencia), control_de_stock y prioridad (empujar, estacional). Estacional: el producto se anota siempre a las campañas que propone el canal para cada fecha (Hot Sale, Black Friday, Navidad), diga lo que diga la receta de su ciclo de vida. Empujar: además entra a las ofertas relámpago y del día cada vez que aparecen, y en esas busca menos rentabilidad, sin pasar el piso: prioriza lo agresivo sobre lo pasivo. Sin prioridad, sigue su receta. null saca la etiqueta. Solo cambia lo que viene. Control de stock y prioridad son solo a mano. Lo puesto a mano en ciclo de vida y competencia no lo pisa la regla; con soltar, esos grupos vuelven a quedar a cargo de la regla. Las etiquetas son del producto: valen para todas sus medidas y formas de cobro. Con control de stock, la medida que tiene poco stock no entra a ofertas nuevas, y no sale de las que ya está. Las etiquetas se usan en los productos en Automático. Cambiar una etiqueta no cambia el almanaque hasta rearmarlo con generate_promotion_plan (con rearmar: true se rearma en la misma llamada). ${CONFIRM}`,
  input: z.object({
    cuenta: accountArg,
    ...productsArg,
    ciclo_de_vida: z.enum(['nueva', 'en_crecimiento', 'madurada', 'a_liquidar']).nullable().optional(),
    competencia: z.enum(['pelea_por_precio', 'sin_competencia']).nullable().optional(),
    control_de_stock: z.boolean().optional(),
    prioridad: z.enum(['empujar', 'estacional']).nullable().optional(),
    soltar: z.array(z.enum(['ciclo_de_vida', 'competencia'])).max(2).optional().describe('Estos grupos vuelven a quedar a cargo de la regla.'),
    rearmar: z.boolean().optional().describe('true = después rearma el almanaque de esos productos, de hoy en adelante.'),
  }),
  readOnly: false,
  destructive: true,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      const productIds = await resolveProducts(ctx, account, args);
      if (productIds.length === 0) throw new McpToolError('Ningún producto cumple lo pedido.');
      const changed = await setPromoTags(ctx.db, {
        accountId: account.id,
        productIds,
        userId: ctx.userId,
        change: {
          ...(args.ciclo_de_vida !== undefined ? { lifecycle: args.ciclo_de_vida === null ? null : (LIFECYCLE_IN[args.ciclo_de_vida] as Lifecycle) } : {}),
          ...(args.competencia !== undefined ? { competition: args.competencia === null ? null : (COMPETITION_IN[args.competencia] as Competition) } : {}),
          ...(args.control_de_stock !== undefined ? { stockControl: args.control_de_stock } : {}),
          ...(args.prioridad !== undefined ? { priority: args.prioridad === null ? null : (PRIORITY_IN[args.prioridad] as Priority) } : {}),
          ...(args.soltar ? { release: args.soltar.map((g) => GROUP_IN[g] as TagGroup) } : {}),
        },
      });
      const replanned = [];
      if (args.rearmar) {
        const started = Date.now();
        for (const productId of productIds) {
          if (Date.now() - started > BUDGET_MS) break;
          replanned.push(await generatePlan(ctx.db, { accountId: account.id, productId }));
        }
      }
      return {
        productos_cambiados: changed,
        ...(args.rearmar ? { almanaques_rearmados: replanned.length, ...(replanned.length < productIds.length ? { aviso: 'No entraron todos en esta vuelta: seguí con generate_promotion_plan.' } : {}) } : { como_sigue: 'Para que el almanaque tome el cambio, generate_promotion_plan.' }),
      };
    }),
});

const exclude = defineTool({
  name: 'exclude_from_promotions',
  section: 'promociones',
  title: 'Prohibir una forma de cobro en las promociones',
  description: `Decide a mano que unas formas de cobro (publicaciones, cada una por su código) no entren a ninguna oferta, o lo levanta. En la grilla quedan como "Afuera: prohibida", con el motivo. No las saca de las ofertas donde ya están: para eso, apply_promotion_changes con accion sacar. ${CONFIRM}`,
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.array(z.string().min(1)).min(1).max(100).describe('Las formas de cobro: su id en la app, su código en el canal o su link. No se agranda a la familia.'),
    prohibir: z.boolean().describe('true = no entra a ninguna oferta. false = vuelve a decidirse con las reglas.'),
    motivo: z.string().max(300).optional(),
  }),
  readOnly: false,
  destructive: true,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      const ids: string[] = [];
      for (const ref of args.publicaciones) ids.push(await findPublication(ctx.db, account.id, ref));
      const n = await setOptionsExcluded(ctx.db, { accountId: account.id, publicationIds: ids, excluded: args.prohibir, why: args.motivo, userId: ctx.userId });
      // El almanaque de sus productos se vuelve a decidir con el cambio.
      const products = new Set<string>();
      for (const id of ids) {
        const productId = await productOfPublication(ctx.db, account.id, id);
        if (productId) products.add(productId);
      }
      for (const productId of products) await generatePlan(ctx.db, { accountId: account.id, productId });
      return { formas_de_cobro: n, prohibidas: args.prohibir };
    }),
});

const actionOut = (a: DueAction | AppliedAction) => ({
  casillero: a.itemId,
  producto: a.productName,
  publicacion: a.externalId ?? a.publicationId,
  que: a.reprice ? 'bajar el precio, sin sacarla de la campaña' : a.action === 'ON' ? 'prender' : 'apagar',
  ...(a.reprice ? { precio_de_antes: a.repriceFrom ?? null } : {}),
  oferta: a.kind === 'OWN_DISCOUNT' ? `Descuento propio${a.action === 'ON' && a.discountPct !== null ? ` de ${a.discountPct} %` : ''}` : a.name,
  capa: LAYER_LABEL[a.layer as keyof typeof LAYER_LABEL] ?? a.layer,
  ...(a.action === 'ON' && a.price !== null ? { precio_para_el_comprador: a.price } : {}),
  ...(a.action === 'ON' && a.marginPct !== null ? { rentabilidad_pct: a.marginPct } : {}),
  ...(a.action === 'ON' && a.capped ? { al_tope: true } : {}),
  ...(a.action === 'OFF' && a.why ? { se_saca_antes_porque: a.why } : {}),
  ...(a.stock ? { unidades_reservadas: a.stock } : {}),
  ...('ok' in a ? { resultado: a.ok ? 'hecho' : 'no_se_pudo', ...(a.message ? { motivo: a.message } : {}) } : {}),
});

const setModeTool = defineTool({
  name: 'set_promotion_mode',
  section: ['promociones', 'subir'],
  title: 'Pasar un producto a Manual o a Automático',
  description: `Cambia quién arma el almanaque de promociones de unos productos. En los dos modos lo ejecuta la app, sola, en cada fecha. manual (así nacen todos): el almanaque lo arma una persona; nace con las promociones en las que el producto ya está inscripto en el canal y con su descuento propio como una franja sin fin; las etiquetas no se usan. automatico: la regla le pone las etiquetas en ese momento (se pueden cambiar con set_promotion_tags, y al cambiarlas el almanaque se rehace) y las reglas arman el almanaque; el almanaque no se toca a mano. Al pasar a automatico, las franjas armadas a mano que no empezaron se reemplazan por las de las reglas; de lo que ya está prendido o anotado en el canal y las reglas no incluirían hay que preguntarle a la persona: con solo_mostrar devuelve esa lista (hay_que_decidir) sin cambiar nada; después, en sacar_del_canal van las franjas que se sacan ahora, y las demás siguen hasta que terminen. Al pasar a manual, las franjas de las reglas quedan para editarlas; con borrar_lo_planeado se borran las que no empezaron. Nunca saca nada del canal por su cuenta. Trabaja por tandas, también con solo_mostrar: saltea los productos que ya están en el modo pedido y, si no entran todos, devuelve falta: true y productos_que_quedan, con una publicación de cada uno para retomar; volver a llamar con el mismo pedido sigue con los que faltan. ${CONFIRM}`,
  input: z.object({
    cuenta: accountArg,
    ...productsArg,
    modo: z.enum(['manual', 'automatico']),
    solo_mostrar: z.boolean().optional().describe('Al pasar a automatico: true = no cambia nada y devuelve lo que está en el canal y las reglas no incluirían, para preguntarle a la persona, y el almanaque que armarían las reglas: cada franja con sus fechas y, por forma de cobro, el precio para el comprador y el descuento sobre el precio publicado.'),
    sacar_del_canal: z.array(z.string().min(1)).max(50).optional().describe('Al pasar a automatico, con un solo producto: las franja de hay_que_decidir que se sacan del canal ahora.'),
    borrar_lo_planeado: z.boolean().optional().describe('Al pasar a manual: true = borra las franjas que todavía no empezaron.'),
  }),
  readOnly: false,
  destructive: true,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      const productIds = await resolveProducts(ctx, account, args);
      if (productIds.length === 0) throw new McpToolError('Ningún producto cumple lo pedido.');
      if (args.sacar_del_canal?.length && productIds.length > 1) throw new McpToolError('Para sacar franjas del canal al cambiar de modo, hacelo de a un producto.');
      const mode = args.modo === 'automatico' ? 'AUTO' : 'MANUAL';
      const names = new Map((await ctx.db.product.findMany({ where: { id: { in: productIds } }, select: { id: true, name: true } })).map((p) => [p.id, p.name]));
      // Los que ya están en el modo pedido se saltean: así cada vuelta sigue con los que faltan.
      // Todos nacen en Manual. Si además se pide sacar o borrar franjas, se procesan igual.
      const current = new Map((await ctx.db.productPromotion.findMany({ where: { productId: { in: productIds } }, select: { productId: true, mode: true } })).map((r) => [r.productId, r.mode]));
      const force = Boolean(args.sacar_del_canal?.length || args.borrar_lo_planeado);
      const pending = productIds.filter((id) => force || (current.get(id) ?? 'MANUAL') !== mode);
      const already = productIds.length - pending.length;
      /** Lo que falta, con una publicación de cada producto para retomar pasándolas en publicaciones. */
      const leftOut = async (left: string[]) => {
        if (left.length === 0) return {};
        const pubs = await ctx.db.publication.findMany({ where: { productId: { in: left } }, orderBy: [{ mainOptionId: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }], select: { id: true, productId: true, externalId: true } });
        const refOf = (productId: string) => {
          const own = pubs.filter((x) => x.productId === productId);
          const one = own.find((x) => x.externalId) ?? own[0];
          return one ? (one.externalId ?? one.id) : null;
        };
        return {
          falta: true,
          quedan: left.length,
          productos_que_quedan: left.slice(0, 100).flatMap((id) => (refOf(id) ? [{ producto: names.get(id), publicacion: refOf(id) }] : [])),
          aviso: 'No entraron todos en esta vuelta. Volvé a llamar con el mismo pedido, o con publicaciones: las de productos_que_quedan.',
        };
      };
      const started = Date.now();
      if (args.solo_mostrar) {
        const out = [];
        const left: string[] = [];
        for (const productId of pending) {
          // Por tandas, dentro del tiempo: mirar cada producto lleva unos segundos.
          if (Date.now() - started > MODE_BUDGET_MS) {
            left.push(productId);
            continue;
          }
          const conflicts = mode === 'AUTO' ? await modeConflicts(ctx.db, { accountId: account.id, productId }) : [];
          out.push({
            ...(mode === 'AUTO' ? previewOut(await previewPlan(ctx.db, { accountId: account.id, productId, asAuto: true }), account) : {}),
            producto: names.get(productId),
            hay_que_decidir: conflicts.map((c) => ({ franja: c.slotId, oferta: c.name, hasta: c.finish ? when(c.finish, account) : 'sin fin', publicaciones: c.publications.map((x) => x.externalId) })),
          });
        }
        return {
          vista_previa: true,
          modo: args.modo,
          productos_pedidos: productIds.length,
          ya_estaban_en_ese_modo: already,
          productos: out,
          ...(await leftOut(left)),
          como_sigue: 'Mostrale a la persona lo que hay que decidir. Lo que no vaya en sacar_del_canal sigue en el canal hasta que termine.',
        };
      }
      const done = [];
      const left: string[] = [];
      for (const productId of pending) {
        if (Date.now() - started > MODE_BUDGET_MS) {
          left.push(productId);
          continue;
        }
        const r = await setMode(ctx.db, { accountId: account.id, productId, mode, takeOut: args.sacar_del_canal, clear: args.borrar_lo_planeado, userId: ctx.userId });
        done.push({
          producto: names.get(productId),
          franjas_que_se_fueron: r.removed,
          franjas_que_quedaron: r.kept,
          ...(r.takenOut.length > 0 ? { sacadas_del_canal: r.takenOut.map(actionOut) } : {}),
        });
      }
      return { modo: args.modo, productos_pedidos: productIds.length, ya_estaban_en_ese_modo: already, productos: done, ...(await leftOut(left)) };
    }),
});

const BY_IN = { rentabilidad: 'MARGIN', precio: 'PRICE', descuento: 'PCT' } as const;

const enrollTool = defineTool({
  name: 'enroll_in_promotion',
  section: 'promociones',
  title: 'Inscribir publicaciones a una promoción, a mano',
  description: `En un producto en Manual, arma el almanaque: inscribe unas publicaciones (cada forma de cobro por su código) a una promoción, desde una fecha hasta otra, con el precio que se diga. No manda nada al canal: queda en el almanaque y la app lo ejecuta sola en su fecha. tipo descuento_propio: las fechas se eligen; sin hasta, queda sin fin. tipo campana: una campaña a la que el canal invita (campana, de get_promotions); las fechas las pone el canal y solo se puede entrar más tarde o salir antes. tipo reserva: un evento del calendario (evento, de manage_event_calendar) que todavía no tiene invitación; cuando llegue, la app inscribe las publicaciones invitadas con el precio cargado. El precio se carga por rentabilidad sobre el costo, por precio para el comprador o por descuento en % sobre el de lista: uno para todas (precio_por y valor) o uno por publicación (en cada una de publicaciones). En las campañas donde el precio lo pone el canal, no se elige. Debajo del piso avisa y deja seguir. Lo que el canal no va a aceptar (no invitada, fuera del rango, descuento propio menor a 5 %) no entra y vuelve con el motivo. Si se pisa con otra promoción de la misma publicación, no guarda y devuelve con qué se pisa: preguntale a la persona y volvé a llamar con si_se_pisa convivir (las dos quedan, y el canal muestra el descuento más grande) o cortar (la anterior termina cuando empieza esta). Con solo_mostrar no guarda: devuelve cada publicación con su precio, su descuento y lo que deja. Para cambiar el precio de una ya inscripta que todavía no entró, pasá su casillero. ${CONFIRM}`,
  input: z.object({
    cuenta: accountArg,
    publicaciones: z
      .array(
        z.union([
          z.string().min(1),
          z.object({ publicacion: z.string().min(1), precio_por: z.enum(['rentabilidad', 'precio', 'descuento']).optional(), valor: z.number().positive().optional(), unidades: z.number().int().positive().optional().describe('En una oferta relámpago: las unidades reservadas.') }),
        ]),
      )
      .min(1)
      .max(60)
      .optional()
      .describe('Las publicaciones del mismo producto: su código o su id, o un objeto con su propio precio.'),
    tipo: z.enum(['descuento_propio', 'campana', 'reserva']).optional(),
    campana: z.string().max(200).optional(),
    evento: z.string().max(60).optional(),
    desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('El primer día, como 2026-12-01, en la hora de la cuenta.'),
    hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('El último día, incluido.'),
    precio_por: z.enum(['rentabilidad', 'precio', 'descuento']).optional().describe('Para todas las que no traen el suyo.'),
    valor: z.number().positive().optional().describe('La rentabilidad en %, el precio en pesos o el descuento en %.'),
    si_se_pisa: z.enum(['convivir', 'cortar']).optional(),
    solo_mostrar: z.boolean().optional(),
    casillero: z.string().optional().describe('Para cambiar el precio de una ya inscripta que todavía no entró: su casillero de get_promotions. Con precio_por y valor.'),
  }),
  readOnly: false,
  destructive: true,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      if (args.casillero) {
        if (!args.precio_por || args.valor === undefined) throw new McpToolError('Para cambiar el precio, pasá precio_por y valor.');
        const r = await repriceManual(ctx.db, { accountId: account.id, itemId: args.casillero, by: BY_IN[args.precio_por], value: args.valor });
        return { cambiado: true, precio_para_el_comprador: r.price, descuento_pct: r.discountPct, rentabilidad_pct: r.marginPct, ...(r.warning ? { aviso: r.warning } : {}) };
      }
      if (!args.publicaciones || !args.tipo) throw new McpToolError('Pasá las publicaciones y el tipo de promoción.');
      const rows = [];
      let productId: string | null = null;
      for (const p of args.publicaciones) {
        const ref = typeof p === 'string' ? p : p.publicacion;
        const publicationId = await findPublication(ctx.db, account.id, ref);
        const product = await productOfPublication(ctx.db, account.id, publicationId);
        if (productId && product !== productId) throw new McpToolError('Las publicaciones tienen que ser del mismo producto: inscribí cada producto por separado.');
        productId = product;
        const by = (typeof p === 'object' && p.precio_por) || args.precio_por;
        const value = (typeof p === 'object' && p.valor) || args.valor;
        if (!by || value === undefined) throw new McpToolError(`Falta el precio de ${ref}: pasá precio_por y valor.`);
        rows.push({ publicationId, by: BY_IN[by], value, stock: typeof p === 'object' ? (p.unidades ?? null) : null });
      }
      const day = (v: string | undefined, through: boolean) => {
        if (!v) return null;
        const d = fromZonedInput(`${v}T00:00`, account.timezone);
        if (!d) throw new McpToolError(`No se entiende la fecha ${v}.`);
        return through ? new Date(d.getTime() + 86_400_000) : d;
      };
      const input = {
        productId: productId!,
        kind: args.tipo === 'campana' ? ('CAMPAIGN' as const) : args.tipo === 'reserva' ? ('RESERVE' as const) : ('OWN_DISCOUNT' as const),
        group: args.campana ?? null,
        eventId: args.evento ?? null,
        start: day(args.desde, false),
        finish: day(args.hasta, true),
        rows,
        overlap: args.si_se_pisa === 'cortar' ? ('cut' as const) : args.si_se_pisa === 'convivir' ? ('keep' as const) : undefined,
      };
      const rowOut = (r: { externalId: string | null; publicationId: string; problem: string | null; warning: string | null; price: number | null; discountPct: number | null; marginPct: number | null; stock: number | null }) => ({
        publicacion: r.externalId ?? r.publicationId,
        ...(r.problem ? { no_entra: r.problem } : { precio_para_el_comprador: r.price, descuento_pct: r.discountPct, rentabilidad_pct: r.marginPct, ...(r.stock ? { unidades_reservadas: r.stock } : {}), ...(r.warning ? { aviso: r.warning } : {}) }),
      });
      const overlapOut = (o: { externalId: string | null; name: string; start: Date; finish: Date; canCut: boolean }) => ({ publicacion: o.externalId, con: o.name, desde: when(o.start, account), hasta: hasNoEnd(o.finish) ? 'sin fin' : when(o.finish, account), se_puede_cortar: o.canCut });
      if (args.solo_mostrar) {
        const q = await quoteEnroll(ctx.db, { accountId: account.id, input });
        return { vista_previa: true, promocion: q.name, desde: when(q.start, account), hasta: hasNoEnd(q.finish) ? 'sin fin' : when(q.finish, account), publicaciones: q.rows.map(rowOut), se_pisa_con: q.overlaps.map(overlapOut) };
      }
      const r = await enrollManual(ctx.db, { accountId: account.id, input });
      const q = r.quote;
      if (!r.saved) {
        return { guardado: false, promocion: q.name, se_pisa_con: q.overlaps.map(overlapOut), como_sigue: 'No se guardó nada. Preguntale a la persona si conviven o si la anterior se corta, y volvé a llamar con si_se_pisa.' };
      }
      return { guardado: true, franja: r.slotId, promocion: q.name, desde: when(q.start, account), hasta: hasNoEnd(q.finish) ? 'sin fin' : when(q.finish, account), inscriptas: r.enrolled, publicaciones: q.rows.map(rowOut), ...(r.cut > 0 ? { promociones_cortadas: r.cut } : {}), como_sigue: 'La app lo ejecuta sola en su fecha. Para mandarlo ahora, apply_promotion_changes.' };
    }),
});

const classify = defineTool({
  name: 'classify_promotions',
  section: 'promociones',
  title: 'Proponer las etiquetas de promociones',
  description: `La regla propone el ciclo de vida y la competencia de cada producto y explica por qué, con los números de las reglas de la cuenta (get_promotion_settings): la antigüedad de la publicación, las ventas de 90 y de 30 días, el stock y el precio del competidor más barato contra el sin cuotas. Mira todos los productos con publicaciones activas en el canal, estén en Manual o en Automático: no hace falta costo, ni etiquetas previas, ni que estén en el pipeline. El que no se puede clasificar vuelve igual, con el motivo en no_se_pudo_clasificar. conteo dice cuántos productos se vieron, cuántos se pudieron clasificar y cuántos no por cada motivo, cuántos están en cada modo y cuántos no tienen costo. Aparte de las etiquetas, para_entrar_a_ofertas_falta dice lo que le impide a sus publicaciones entrar a una oferta (sin costo no se sabe cuánto deja). Las etiquetas solo cambian el almanaque de los productos en Automático; en uno en Manual quedan guardadas y se usan si se lo pasa a Automático (set_promotion_mode). Con solo_mostrar (lo de siempre) no cambia nada: devuelve lo propuesto y cuáles cambiarían. Con solo_mostrar: false, lo guarda en los que no están puestos a mano y rearma el almanaque de los que cambiaron y están en Automático. "Sin competencia", control de stock y prioridad no los propone la regla: se ponen con set_promotion_tags. La lista viene de a tandas: limite y desde. ${CONFIRM}`,
  input: z.object({
    cuenta: accountArg,
    ...productsArg,
    solo_mostrar: z.boolean().optional().describe('Sin decir, true: solo muestra. false = guarda lo propuesto.'),
    solo_los_que_cambian: z.boolean().optional().describe('true = devuelve solo los productos a los que les cambiaría alguna etiqueta.'),
    solo_los_que_no_se_pudieron: z.boolean().optional().describe('true = devuelve solo los que no se pudieron clasificar o no pueden entrar a ofertas, con su motivo.'),
    limite: z.number().int().min(1).max(200).optional().describe('Cuántos productos devolver en la lista. Sin decir, 100. El conteo es siempre de todos.'),
    desde: z.number().int().min(0).optional().describe('Desde qué producto de la lista, para seguir.'),
  }),
  readOnly: false,
  destructive: false,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      const productIds = args.todos ? undefined : await resolveProducts(ctx, account, args);
      const apply = args.solo_mostrar === false;
      const r = await classifyAccount(ctx.db, { accountId: account.id, productIds, apply, includeManual: true });
      let replanned = 0;
      if (apply) {
        const started = Date.now();
        // El almanaque de las reglas es de los productos en Automático.
        for (const productId of r.changed.filter((id) => r.products.find((p) => p.productId === id)?.mode === 'AUTO')) {
          if (Date.now() - started > BUDGET_MS) break;
          await generatePlan(ctx.db, { accountId: account.id, productId });
          replanned++;
        }
      }
      const c = classifySummary(r.products);
      const shown = r.products.filter((p) => (!args.solo_los_que_cambian || r.changed.includes(p.productId)) && (!args.solo_los_que_no_se_pudieron || p.unclassified.length > 0 || p.offerBlockers.length > 0));
      const from = args.desde ?? 0;
      const limit = args.limite ?? 100;
      return {
        conteo: {
          productos_vistos: c.seen,
          en_manual: c.manual,
          en_automatico: c.auto,
          clasificables: c.classifiable,
          no_clasificables: c.seen - c.classifiable,
          no_clasificables_por_motivo: c.unclassified,
          sin_poder_decidir_la_competencia: c.competitionUnknown,
          sin_costo_no_pueden_entrar_a_ofertas: c.withoutCost,
        },
        cambian: r.changed.length,
        guardado: apply,
        ...(apply ? { almanaques_rearmados: replanned } : {}),
        encontrados: shown.length,
        propuestas: shown.slice(from, from + limit).map((p) => ({
          producto: p.name,
          modo: p.mode === 'AUTO' ? 'automatico' : 'manual',
          datos: { dias_publicada: p.facts.ageDays, vendidas_90_dias: p.facts.units90, vendidas_30_dias: p.facts.units30, stock: p.facts.stock, precio_sin_cuotas: p.facts.flatPrice, competidor_mas_barato: p.facts.competitorPrice },
          propone: classifiedText(p),
          ...(p.unclassified.length > 0 ? { no_se_pudo_clasificar: p.unclassified } : {}),
          ...(p.competitionUnknown.length > 0 ? { competencia_sin_decidir: p.competitionUnknown } : {}),
          ...(p.offerBlockers.length > 0 ? { para_entrar_a_ofertas_falta: p.offerBlockers } : {}),
          cambia: r.changed.includes(p.productId),
        })),
        ...(shown.length > from + limit ? { quedan: shown.length - from - limit, aviso: 'Hay más: seguí con desde.' } : {}),
        que_hace_falta: 'Para que la regla lo vea: tener al menos una publicación activa o pausada en el canal. Para que la clasificación cambie su almanaque: estar en Automático. Para que sus publicaciones entren a una oferta: tener el costo cargado.',
      };
    }),
});


/** Los descuentos grandes que esperan confirmación. */
const confirmOut = (rows: Awaited<ReturnType<typeof pendingConfirmations>>, account: AccountRef) => ({
  que_son: `Ofertas con más de ${BIG_DISCOUNT_PCT} % de descuento en productos sin tope: la app no las manda hasta que una persona las confirme (apply_promotion_changes, accion confirmar_descuentos_grandes, con estos casilleros). Para que no vuelva a pasar, ponele un tope al producto con set_promotion_params.`,
  casilleros: rows.slice(0, 200).map((r) => ({ casillero: r.itemId, producto: r.product, publicacion: r.externalId, oferta: r.slot, desde: when(r.start, account), precio_publicado: r.listPrice, precio_para_el_comprador: r.price, descuento_sobre_el_publicado_pct: r.discountPct, rentabilidad_pct: r.marginPct })),
  ...(rows.length > 200 ? { hay_mas: rows.length - 200 } : {}),
});

const generate = defineTool({
  name: 'generate_promotion_plan',
  section: 'promociones',
  title: 'Armar el almanaque de promociones',
  description: `Arma o rearma el almanaque de unos productos, de hoy en adelante: las franjas que les tocan por sus etiquetas (la receta de su ciclo de vida), el calendario de eventos y las campañas a las que el canal los invita, y decide para cada forma de cobro de cada medida si entra, a qué precio y con qué rentabilidad, o por qué queda afuera. Las seis formas de cobro siguen el mismo almanaque; la que no puede entrar a una campaña queda afuera de esa, con el motivo. Lo que ya empezó, lo que ya se mandó al canal y lo decidido a mano no se toca. Solo para productos en Automático (set_promotion_mode): en Manual el almanaque lo arma una persona y esto no lo toca. No sube nada al canal en el momento: la app lo ejecuta sola en cada fecha, salvo con el freno de emergencia puesto, y con apply_promotion_changes se manda ahora. Con solo_mostrar, cuenta lo que cambiaría sin guardar y devuelve en vista_previa el almanaque que armaría: cada franja con sus fechas y, por forma de cobro, el precio para el comprador y el descuento en % sobre el precio publicado; cambian_de_rentabilidad son las franjas que mueven el precio. Respeta los parámetros de promoción del producto (set_promotion_params): ninguna oferta baja del tope de descuento, y con precio lleno no lleva descuento propio. Si el producto no tiene tope y una forma de cobro queda con más de 20 % de descuento, no se manda sin confirmación: vuelve en por_confirmar y se confirma con apply_promotion_changes, accion confirmar_descuentos_grandes. Un producto sin ciclo de vida no lleva almanaque.`,
  input: z.object({
    cuenta: accountArg,
    ...productsArg,
    solo_mostrar: z.boolean().optional(),
    reiniciar_base: z
      .preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() === 'true' : v), z.boolean().optional())
      .describe('true = si la franja base que ya está prendida quedaría con otra rentabilidad con las reglas de ahora, la corta y arranca otra desde este momento, para que el precio nuevo valga desde hoy. La app reemplaza el descuento en el canal en su próxima corrida. Sin esto, lo que ya empezó no se toca.'),
    reajustar_eventos: z
      .preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() === 'true' : v), z.boolean().optional())
      .describe('true = mira también los eventos en curso: las formas de cobro que ya están adentro de una campaña del canal y que, con lo que busca hoy la base del producto (quedar arriba del competidor más barato, o la receta si no hay competencia que empuje; nunca menos que la rentabilidad de los eventos), el tope de descuento, el costo y las reglas de ahora, tendrían otro precio. Si la campaña no acepta un precio tan alto, va a lo más alto que acepte. En la campaña tradicional (DEAL) el precio adentro solo se puede bajar: el canal rechaza siempre uno más alto (PRICE_GT_CURRENT). Si el precio de las reglas es más bajo, la app le cambia el precio sin sacarla, en su próxima corrida. Si es más alto, no anota ningún reajuste: saca la forma de cobro de la campaña para volver a evaluarla, igual que apply_promotion_changes con accion sacar_y_reevaluar (no queda como decisión a mano), y la corrida automática la reinscribe al precio de las reglas cuando el canal la invite de nuevo; van aparte en eventos_en_curso.se_sacan_para_subir, con el precio de antes y el buscado. Sin solo_mostrar esa salida se manda al canal en el momento. En las co-fondeadas, las co-fondeadas automáticas y los precios competitivos el precio lo pone el canal y no se puede cambiar: no se tocan, y se dice cuánto dejan. La relámpago y la oferta del día tampoco se tocan. No toca lo armado o decidido a mano. Adentro de la campaña el canal deja de informar entre qué precios acepta: la app usa el rango de la invitación de esa publicación o el de otra publicación del producto en la misma campaña. Si no hay ninguno, nunca baja el precio sin conocer el rango: solo actúa si el precio sube y deja por lo menos 5 % de descuento, y en ese caso la saca para volver a entrar. El reajuste corre solo cuando se pide acá: ni la corrida automática ni lo_que_toca lo calculan por su cuenta, solo mandan lo que este pedido dejó anotado. Un reajuste que deja más de 20 % de descuento en un producto sin tope espera confirmación. Con solo_mostrar, devuelve en eventos_en_curso cada una con el precio de antes y el de después, sin guardar nada.'),
    desde: z.coerce.number().int().min(0).optional().describe('Cuántos productos saltear, para seguir cuando no entraron todos. Con solo_mostrar hace falta: sin guardar, la lista no avanza sola.'),
  }),
  readOnly: false,
  destructive: false,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      const productIds = (await resolveProducts(ctx, account, args)).slice(args.desde ?? 0);
      const started = Date.now();
      // Antes de rearmar se vuelve a mirar la competencia y el ciclo de vida de esos productos, como en la corrida de
      // cada hora: así el motivo de la etiqueta (por_que en get_promotions) sale de los competidores de ahora.
      if (args.solo_mostrar !== true && productIds.length > 0) await classifyAccount(ctx.db, { accountId: account.id, productIds, apply: true });
      const done = [];
      const previews = new Map<string, ReturnType<typeof previewOut>>();
      const left: string[] = [];
      for (const productId of productIds) {
        if (Date.now() - started > BUDGET_MS) {
          left.push(productId);
          continue;
        }
        done.push(await generatePlan(ctx.db, { accountId: account.id, productId, preview: args.solo_mostrar === true, restartBase: args.reiniciar_base === true, readjustEvents: args.reajustar_eventos === true }));
        if (args.solo_mostrar === true) previews.set(productId, previewOut(await previewPlan(ctx.db, { accountId: account.id, productId }), account));
      }
      const waiting = args.solo_mostrar === true ? [] : await pendingConfirmations(ctx.db, { accountId: account.id, productIds: done.map((d) => d.productId) });
      // Los eventos en curso, de todos los productos: lo que cambia, lo que ya está bien y lo que no se toca.
      const events = done.flatMap((r) => (r.readjust ?? []).map((x) => ({ product: r.name, ...x })));
      const changing = events.filter((x) => x.result === 'change');
      // Las que tendrían que subir de precio: adentro de la campaña el canal solo deja bajarlo, así que salen para volver a entrar.
      const leaving = events.filter((x) => x.result === 'leave');
      return {
        guardado: args.solo_mostrar !== true,
        ...(args.reajustar_eventos === true
          ? {
              eventos_en_curso: {
                que_es:
                  args.solo_mostrar === true
                    ? 'Lo que se reajustaría. No se guardó ni se mandó nada.'
                    : 'A las que bajan de precio les quedó anotado el precio nuevo: la app lo manda al canal en su próxima corrida, o ahora con apply_promotion_changes, accion lo_que_toca. Las que tenían que subir se sacaron de la campaña para volver a evaluarlas: la corrida automática las reinscribe al precio de las reglas cuando el canal las invite de nuevo.',
                se_reajustan: changing.length,
                // De esas, las que el canal no informa entre qué precios acepta: se mandan igual porque suben el precio.
                de_esas_sin_rango_informado: changing.filter((x) => x.range === 'sin rango').length,
                productos_con_reajuste: new Set(changing.map((x) => x.product)).size,
                ya_estan_bien: events.filter((x) => x.result === 'same').length,
                no_se_tocan: events.filter((x) => x.result === 'untouched').length,
                // Adentro de una campaña el canal solo deja bajar el precio. Estas tendrían que subir: salen y vuelven a entrar.
                ...(leaving.length > 0
                  ? {
                      se_sacan_para_subir: {
                        cuantas: leaving.length,
                        productos: new Set(leaving.map((x) => x.product)).size,
                        que_pasa: args.solo_mostrar === true ? 'Se sacarían de la campaña para volver a evaluarlas, sin quedar como decisión a mano.' : 'Se sacaron de la campaña para volver a evaluarlas, sin quedar como decisión a mano.',
                        ...(args.solo_mostrar === true ? {} : { sacadas: leaving.filter((x) => x.left?.ok).length, no_se_pudo_sacar: leaving.filter((x) => x.left && !x.left.ok).length }),
                        detalle: leaving.slice(0, 300).map((x) => ({
                          producto: x.product,
                          publicacion: x.externalId ?? x.publicationId,
                          campana: x.slot,
                          tipo_de_campana: x.kind,
                          precio_de_antes: x.before.price,
                          rentabilidad_de_antes_pct: x.before.marginPct,
                          precio_buscado: x.after?.price ?? null,
                          rentabilidad_buscada_pct: x.after?.marginPct ?? x.sought.marginPct,
                          ...(x.sought.why ? { buscada_por: TARGET_WHY_LABEL[x.sought.why] } : {}),
                          ...(x.left ? { resultado: x.left.ok ? 'sacada' : 'no_se_pudo', ...(x.left.message ? { motivo: x.left.message } : {}) } : {}),
                        })),
                      },
                    }
                  : {}),
                detalle: events
                  .filter((x) => x.result !== 'same' && x.result !== 'leave')
                  .slice(0, 300)
                  .map((x) => ({
                    producto: x.product,
                    publicacion: x.externalId ?? x.publicationId,
                    campana: x.slot,
                    tipo_de_campana: x.kind,
                    que_pasa: x.result === 'change' ? 'se le baja el precio, sin sacarla' : 'no se toca',
                    precio_de_antes: x.before.price,
                    rentabilidad_de_antes_pct: x.before.marginPct,
                    rentabilidad_buscada_pct: x.sought.marginPct,
                    ...(x.sought.why ? { buscada_por: TARGET_WHY_LABEL[x.sought.why] } : {}),
                    ...(x.after ? { precio_de_despues: x.after.price, rentabilidad_de_despues_pct: x.after.marginPct } : {}),
                    ...(x.confirm ? { espera_confirmacion: true } : {}),
                    ...(x.result === 'change' ? (x.range === 'sin rango' ? { sin_rango_informado: true } : x.range !== 'canal' ? { rango_tomado_de: x.range === 'invitación' ? 'la invitación de esta publicación' : 'otra publicación del producto en la misma campaña' } : {}) : {}),
                    ...(x.why ? { motivo: x.why } : {}),
                  })),
              },
            }
          : {}),
        ...(waiting.length > 0 ? { por_confirmar: confirmOut(waiting, account) } : {}),
        productos: done.map((r) => ({ producto: r.name, ...(previews.has(r.productId) && !r.skipped ? { vista_previa: previews.get(r.productId) } : {}), ...(r.skipped ? { no_se_armo: r.skipped } : { franjas: r.slots, nuevas: r.created, cambiadas: r.updated, cambian_de_rentabilidad: r.repriced, sacadas: r.removed, ...(r.restarted ? { base_en_curso: args.solo_mostrar === true ? 'se cortaría y arrancaría otra desde ahora' : 'cortada: arranca otra desde ahora' } : {}) }) })),
        ...(left.length > 0 ? { quedan: left.length, seguir_desde: (args.desde ?? 0) + done.length, aviso: 'No entraron todos en esta vuelta: volvé a llamar con el mismo pedido y desde = seguir_desde.' } : {}),
      };
    }),
});

const review = defineTool({
  name: 'review_invitations',
  section: 'promociones',
  title: 'Leer las invitaciones del canal',
  description:
    'Lee del canal las invitaciones a campañas y las compara con el almanaque y con la rentabilidad de cada forma de cobro. Con publicaciones: relee esos productos en el momento y devuelve, por cada campaña, cuántas formas de cobro entran, cuántas al tope y cuántas quedan afuera y por qué. Sin publicaciones: sigue la lectura de toda la cuenta, campaña por campaña, hasta donde alcanza el tiempo (si queda, falta: true y hay que volver a llamar); con desde_cero empieza una lectura nueva. Devuelve también las campañas de la cuenta con cuántas publicaciones invita cada una, y los productos con publicaciones activas a los que el canal no invita a nada: las publicaciones nuevas o recreadas no reciben invitaciones a los eventos y eso se decide a mano. Solo lee del canal: no suma ni saca a nadie.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.array(z.string().min(1)).min(1).max(20).optional().describe('Una publicación de cada producto a releer ahora.'),
    desde_cero: z.boolean().optional(),
  }),
  readOnly: true,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      if (args.publicaciones) {
        const out = [];
        for (const ref of args.publicaciones) {
          const productId = (await productOfPublication(ctx.db, account.id, await findPublication(ctx.db, account.id, ref)))!;
          const before = (await loadProductGrid(ctx.db, account.id, productId))!;
          const ids = before.measures.flatMap((m) => m.options.filter((o) => o.externalId).map((o) => o.publicationId));
          const r = await refreshPublications(ctx.db, { accountId: account.id, publicationIds: ids });
          const grid = (await loadProductGrid(ctx.db, account.id, productId))!;
          out.push({
            producto: grid.name,
            publicaciones_leidas: r.read,
            campanas: grid.columns.filter((c) => c.group).map((c) => columnOut(grid, c, account, true)),
            ...(grid.columns.filter((c) => c.group).length === 0 ? { aviso: 'El canal no lo invita a ninguna campaña.' } : {}),
          });
        }
        return { productos: out };
      }
      const sweep = await sweepInvitations(ctx.db, { accountId: account.id, budgetMs: BUDGET_MS, restart: args.desde_cero });
      const groups = await ctx.db.channelPromotionItem.groupBy({ by: ['group', 'name', 'kind', 'status'], where: { publication: { product: { accountId: account.id } } }, _count: { _all: true }, _min: { start: true }, _max: { finish: true } });
      const byGroup = new Map<string, { campana: string; nombre: string | null; tipo: string; desde: string | null; hasta: string | null; invitadas: number; anotadas: number; adentro: number }>();
      for (const g of groups) {
        const row = byGroup.get(g.group) ?? { campana: g.group, nombre: g.name, tipo: g.kind, desde: when(g._min.start, account), hasta: when(g._max.finish, account), invitadas: 0, anotadas: 0, adentro: 0 };
        if (g.status === 'invited') row.invitadas += g._count._all;
        else if (g.status === 'scheduled') row.anotadas += g._count._all;
        else row.adentro += g._count._all;
        byGroup.set(g.group, row);
      }
      const overview = await loadOverview(ctx.db, account.id, { limit: 500 });
      const invited = new Set((await ctx.db.channelPromotionItem.findMany({ where: { publication: { product: { accountId: account.id } } }, distinct: ['publicationId'], select: { publication: { select: { productId: true } } } })).map((r) => r.publication.productId));
      const without = overview.rows.filter((r) => !invited.has(r.productId));
      const settings = await loadPromoSettings(ctx.db, account.id);
      return {
        lectura: { falta: sweep.pending, termino: sweep.finished, campanas_leidas: sweep.promotions, paginas: sweep.pages, publicaciones_guardadas: sweep.items, ...(sweep.error ? { error: sweep.error } : {}) },
        ultima_lectura_completa: when(settings.sweptAt, account),
        campanas: [...byGroup.values()],
        sin_invitaciones: { productos: without.length, lista: without.slice(0, 60).map((r) => ({ producto: r.name, publicacion: r.publicationId, etiquetas: tagsText(r.tags) })) },
        como_sigue: sweep.pending ? 'Falta leer: volvé a llamar.' : 'Para ver cada forma de cobro de un producto, get_promotions con una publicación suya.',
      };
    }),
});


const applyChanges = defineTool({
  name: 'apply_promotion_changes',
  section: ['promociones', 'subir'],
  title: 'Prender y apagar ofertas',
  description: `Prende y apaga ofertas en el canal, por forma de cobro, cada una con su código. Sin confirmar no hace nada: devuelve la vista previa, con cada cambio, el precio para el comprador y la rentabilidad que deja. accion confirmar_descuentos_grandes: las ofertas con más de 20 % de descuento en productos sin tope de descuento, que la app no manda sola; sin confirmar las lista con su precio y su descuento (con publicaciones, solo las de esos productos), y con confirmar y los casilleros que la persona aceptó quedan por entrar. accion reintentar_cambio_de_descuento: los descuentos propios vigentes que quedaron en «no se pudo» al cambiar un descuento por otro (el canal no acepta el nuevo hasta unos segundos después de sacar el viejo), o porque eran de 5 % justo y el canal pide más de 5 %; sin confirmar dice cuántos son y de qué productos, con confirmar los vuelve a decidir y la app los manda sola, sin pasar casilleros. accion lo_que_toca: lo que el almanaque marca para hoy (las bases que empiezan o terminan, las campañas a las que ya toca entrar, y los reajustes de precio que dejó anotados generate_promotion_plan con reajustar_eventos); con productos se limita a esos. En una campaña tradicional (DEAL) el precio de una publicación que ya está adentro solo se puede bajar: un reajuste figura como «bajar el precio, sin sacarla de la campaña», con el precio de antes, el nuevo y la rentabilidad que deja al precio nuevo; uno que subiría el precio no se manda (el canal lo rechaza con PRICE_GT_CURRENT) y queda en no_entraron con el motivo. prender: los casilleros elegidos que están por entrar, aunque todavía no sea su fecha. sacar: saca los casilleros elegidos de su oferta (si están en el canal, los saca de ahí) y quedan como sacados a mano: el almanaque no los vuelve a meter. volver_a_decidir: deshace lo sacado a mano o lo que no se pudo, y se decide de nuevo con las reglas. Los casilleros son los casillero de get_promotions. Antes de prender, la app vuelve a sacar la rentabilidad con el costo del momento: si ya no deja el piso, no entra y lo dice. Una oferta del día o una relámpago que ya empezó no se puede sacar: solo pausando la publicación. Lo que el canal rechaza queda como no se pudo, con el motivo, y no se vuelve a mandar en ninguna corrida ni con lo_que_toca: solo se reintentan solas las fallas pasajeras del canal (errores 500, demasiados pedidos, cortes de conexión). Un rechazo se vuelve a evaluar cuando cambia el precio o se rearma el almanaque del producto (generate_promotion_plan), o a mano con volver_a_decidir; antes de anotar en una campaña relee del canal su ventana de precios: si el precio de las reglas no entra en ella, o el canal no informa la ventana, no se manda y queda afuera con el motivo; y si aun así el canal pide más descuento, queda afuera sin reintentos. Trabaja varios productos a la vez; si no entran todos en una llamada, con lo_que_toca la app sigue sola hasta terminar. Manda solo lo de esta llamada: lo que haya en Por subir no se toca. ${CONFIRM} accion sacar_y_reevaluar: saca casilleros de una campaña del canal sin que quede como decisión a mano; cuando el canal vuelve a invitar a esa publicación y el precio de las reglas entra en lo que acepta la campaña, la corrida automática la vuelve a inscribir sola, sin pedir volver_a_decidir. Sirve para salir de una campaña y volver a entrar con el precio de las reglas de ahora, que adentro el canal no deja subir. No vale para el descuento propio ni para una franja puesta a mano.`,
  input: z.object({
    cuenta: accountArg,
    accion: z.enum(['lo_que_toca', 'prender', 'sacar', 'sacar_y_reevaluar', 'volver_a_decidir', 'reintentar_cambio_de_descuento', 'confirmar_descuentos_grandes']),
    casilleros: z.array(z.string().min(1)).min(1).max(200).optional().describe('Para prender, sacar, sacar_y_reevaluar y volver_a_decidir: los casillero de get_promotions.'),
    publicaciones: z.array(z.string().min(1)).min(1).max(100).optional().describe('Para lo_que_toca: una publicación de cada producto, para limitar a esos.'),
    motivo: z.string().max(200).optional().describe('Para sacar: por qué, queda en la grilla y en la bitácora.'),
    confirmar: z.boolean().optional().describe('true = hacerlo. Sin decirlo, solo muestra la vista previa.'),
  }),
  readOnly: false,
  destructive: true,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      const settings = await loadPromoSettings(ctx.db, account.id);
      if (args.accion === 'reintentar_cambio_de_descuento') {
        const failed = await failedDiscountSwaps(ctx.db, { accountId: account.id });
        const byProduct = new Map<string, number>();
        for (const f of failed) byProduct.set(f.product, (byProduct.get(f.product) ?? 0) + 1);
        const products = [...byProduct.entries()].sort((a, b) => a[0].localeCompare(b[0], 'es', { numeric: true })).map(([producto, casilleros]) => ({ producto, casilleros }));
        if (!args.confirmar) {
          return { vista_previa: true, casilleros: failed.length, productos: products.length, detalle: products, que: 'Son descuentos propios vigentes que quedaron en «no se pudo» al cambiar un descuento por otro. Con confirmar, vuelven a decidirse y la app los manda en su próxima corrida.' };
        }
        let back = 0;
        for (let i = 0; i < failed.length; i += 200) back += await putBack(ctx.db, { accountId: account.id, itemIds: failed.slice(i, i + 200).map((f) => f.id) });
        const alone = back > 0 && !settings.paused && (await kickPromotions({ trigger: 'se reintentan cambios de descuento' }));
        return { vueltos_a_decidir: back, productos: products.length, aviso: alone ? 'La app los manda sola en la corrida que acaba de arrancar.' : 'La app los manda en su próxima corrida.' };
      }
      if (args.accion === 'confirmar_descuentos_grandes') {
        const productIds = args.publicaciones ? await resolveProducts(ctx, account, { publicaciones: args.publicaciones }) : undefined;
        const waiting = (await pendingConfirmations(ctx.db, { accountId: account.id, productIds })).filter((w) => !args.casilleros || args.casilleros.includes(w.itemId));
        if (!args.confirmar) return { vista_previa: true, por_confirmar: confirmOut(waiting, account), como_sigue: waiting.length > 0 ? 'Mostrale a la persona cada precio y su descuento. Con su confirmación, volvé a llamar con confirmar: true y los casilleros que aceptó.' : 'No hay descuentos grandes esperando confirmación.' };
        if (!args.casilleros) throw new McpToolError('Para confirmar, pasá los casilleros que la persona aceptó.');
        const done = await confirmBigDiscounts(ctx.db, { accountId: account.id, productIds, itemIds: args.casilleros });
        return { confirmados: done, aviso: 'Quedaron por entrar: la app los manda sola en su fecha, o ahora con accion lo_que_toca.' };
      }
      const needItems = args.accion !== 'lo_que_toca';
      if (needItems && !args.casilleros) throw new McpToolError('Pasá los casilleros: son los casillero de get_promotions.');
      const productIds = args.accion === 'lo_que_toca' && args.publicaciones ? await resolveProducts(ctx, account, { publicaciones: args.publicaciones }) : undefined;
      if (args.accion === 'volver_a_decidir') {
        if (!args.confirmar) return { vista_previa: true, casilleros: args.casilleros!.length, que: 'Se deshace lo sacado a mano o lo que no se pudo y se decide de nuevo con las reglas.' };
        return { vueltos_a_decidir: await putBack(ctx.db, { accountId: account.id, itemIds: args.casilleros! }) };
      }
      if (args.accion === 'sacar' || args.accion === 'sacar_y_reevaluar') {
        const reevaluate = args.accion === 'sacar_y_reevaluar';
        if (!args.confirmar) {
          const items = await ctx.db.promotionSlotItem.findMany({ where: { id: { in: args.casilleros! }, slot: { accountId: account.id } }, include: { slot: { select: { name: true } }, publication: { select: { externalId: true } } } });
          return { vista_previa: true, se_sacan: items.map((i) => ({ casillero: i.id, publicacion: i.publication.externalId, oferta: i.slot.name, hoy: i.state === 'ON' || i.state === 'SCHEDULED' ? 'está en el canal: se saca de ahí' : 'todavía no entró: no va a entrar' })) };
        }
        const out = await takeOut(ctx.db, { accountId: account.id, itemIds: args.casilleros!, why: args.motivo, userId: ctx.userId, reevaluate });
        return {
          sacados: out.filter((o) => o.ok).length,
          no_se_pudo: out.filter((o) => !o.ok).length,
          detalle: out.map(actionOut),
          ...(reevaluate ? { como_sigue: 'No quedó como decisión a mano. Cuando el canal vuelva a invitar a esas publicaciones y el precio de las reglas entre en lo que acepta la campaña, la corrida automática las vuelve a inscribir sola. Mientras tanto figuran «Afuera: sacada, se vuelve a evaluar».' } : {}),
        };
      }
      const scope = { accountId: account.id, productIds, itemIds: args.accion === 'prender' ? args.casilleros : undefined, force: args.accion === 'prender' };
      if (!args.confirmar) {
        const due = await dueActions(ctx.db, { ...scope, joinLeadDays: settings.rules.timing.joinLeadDays });
        return {
          vista_previa: true,
          cambios: due.length,
          prender: due.filter((d) => d.action === 'ON').length,
          apagar: due.filter((d) => d.action === 'OFF').length,
          detalle: due.slice(0, 200).map(actionOut),
          ...(due.length > 200 ? { aviso: 'Hay más de 200: se muestran las primeras.' } : {}),
          como_sigue: due.length > 0 ? 'Mostrale esto a la persona y, con su confirmación, volvé a llamar con confirmar: true.' : 'No hay nada para hacer ahora.',
        };
      }
      const r = await applyDue(ctx.db, { ...scope, auto: false, userId: ctx.userId, budgetMs: BUDGET_MS });
      // Lo que no entró en esta vuelta lo sigue la app sola, salvo con el freno puesto o si eran casilleros elegidos antes de su fecha.
      const alone = r.pending > 0 && args.accion === 'lo_que_toca' && !settings.paused && (await kickPromotions({ trigger: 'una herramienta dejó cambios sin mandar' }));
      return {
        hechos: r.done.filter((d) => d.ok).length,
        no_se_pudo: r.done.filter((d) => !d.ok).length,
        detalle: r.done.map(actionOut),
        ...(r.skipped.length > 0 ? { no_entraron: r.skipped.map((s) => ({ publicacion: s.externalId, oferta: s.name, motivo: s.why })) } : {}),
        ...(r.pending > 0
          ? { quedan: r.pending, aviso: alone ? 'No entraron todos en esta vuelta: la app sigue sola hasta terminar, sin volver a llamar. Las corridas se ven en corridas_automaticas de get_promotion_settings.' : 'No entraron todos en esta vuelta: volvé a llamar con el mismo pedido.' }
          : {}),
      };
    }),
});

const setSlot = defineTool({
  name: 'set_promotion_slot',
  section: 'promociones',
  title: 'Poner o cambiar una franja del almanaque a mano',
  description: `Lo que se decide a mano en el almanaque de un producto, que el almanaque después respeta. accion poner: una franja nueva; con campana (el campana de una franja canal_sin_franja de get_promotions) es de esa campaña del canal, y sin campana es un descuento propio entre desde y hasta. cambiar: cambia las fechas o la rentabilidad buscada de una franja (franja), que pasa a ser a mano. no_va: decide que una franja no va; queda guardada para que el almanaque no la vuelva a armar, y con sacar_ahora además saca del canal lo que ya estaba prendido. vuelve: deshace no_va. La rentabilidad buscada nunca puede ser menor que el piso. No sube nada al canal salvo sacar_ahora: lo demás se manda con apply_promotion_changes. ${CONFIRM}`,
  input: z.object({
    cuenta: accountArg,
    publicacion: z.string().min(1).describe('Una publicación del producto.'),
    accion: z.enum(['poner', 'cambiar', 'no_va', 'vuelve']),
    franja: z.string().optional().describe('Para cambiar, no_va y vuelve: el franja de get_promotions.'),
    campana: z.string().max(200).optional().describe('Para poner: el campana de una campaña del canal.'),
    desde: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/).optional().describe('El día en que empieza, como 2026-12-01, o con hora 2026-12-01T08:00, en la hora de la cuenta.'),
    hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/).optional().describe('El día en que termina (hasta el primer minuto de ese día), o con hora.'),
    rentabilidad_pct: z.number().min(0).max(500).optional().describe('La rentabilidad sobre el costo que busca la franja. Sin decir, la saludable.'),
    nombre: z.string().max(120).optional(),
    motivo: z.string().max(300).optional(),
    sacar_ahora: z.boolean().optional(),
  }),
  readOnly: false,
  destructive: true,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      const productId = (await productOfPublication(ctx.db, account.id, await findPublication(ctx.db, account.id, args.publicacion)))!;
      const date = (v: string | undefined) => {
        if (!v) return undefined;
        const d = fromZonedInput(v.includes('T') ? v : `${v}T00:00`, account.timezone);
        if (!d) throw new McpToolError(`No se entiende la fecha ${v}.`);
        return d;
      };
      if (args.accion === 'no_va' || args.accion === 'vuelve') {
        if (!args.franja) throw new McpToolError('Pasá la franja.');
        const r = await cancelSlot(ctx.db, { accountId: account.id, slotId: args.franja, cancelled: args.accion === 'no_va', takeOutNow: args.sacar_ahora, why: args.motivo, userId: ctx.userId });
        return { franja: args.franja, no_va: args.accion === 'no_va', ...(r.takenOut.length > 0 ? { sacados_del_canal: r.takenOut.map(actionOut) } : {}) };
      }
      if (args.accion === 'cambiar' && !args.franja) throw new McpToolError('Pasá la franja a cambiar.');
      const id = await saveManualSlot(ctx.db, {
        accountId: account.id,
        input: { productId, slotId: args.accion === 'cambiar' ? args.franja : undefined, group: args.campana ?? null, start: date(args.desde), finish: date(args.hasta), targetMarginPct: args.rentabilidad_pct, name: args.nombre, note: args.motivo },
      });
      const grid = (await loadProductGrid(ctx.db, account.id, productId))!;
      const column = grid.columns.find((c) => c.slotId === id);
      return { guardada: true, ...(column ? columnOut(grid, column, account, true) : { franja: id }), como_sigue: 'Para mandarla al canal, apply_promotion_changes.' };
    }),
});

const measure = defineTool({
  name: 'measure_promotion_result',
  section: 'promociones',
  title: 'Medir el resultado de una oferta',
  description:
    'Compara el antes y el después de las ofertas que la app prendió: las ventas, las visitas, la conversión y la posición en búsquedas de los días de antes contra los de después (los días son measureDays de las reglas, 7 de partida), por forma de cobro, y lo escribe en la bitácora. La app lo hace sola cuando a cada oferta le llega el día. Con publicaciones, mide ahora las ofertas prendidas de esas formas de cobro aunque no haya pasado el plazo (los días que falten cuentan como sin ventas), y devuelve su bitácora. Sin publicaciones, mide las que ya cumplieron el plazo en toda la cuenta. La posición sale de las mediciones guardadas: para tener una nueva, measure_search_positions.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.array(z.string().min(1)).min(1).max(50).optional().describe('Las formas de cobro, cada una por su código.'),
  }),
  readOnly: false,
  destructive: false,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      let itemIds: string[] | undefined;
      const ids: string[] = [];
      if (args.publicaciones) {
        for (const ref of args.publicaciones) ids.push(await findPublication(ctx.db, account.id, ref));
        itemIds = (await ctx.db.promotionSlotItem.findMany({ where: { publicationId: { in: ids }, appliedAt: { not: null }, slot: { accountId: account.id } }, orderBy: { appliedAt: 'desc' }, take: 50, select: { id: true } })).map((i) => i.id);
        if (itemIds.length === 0) return { medidas: 0, aviso: 'Esas publicaciones no tienen ofertas prendidas por la app para medir.' };
      }
      const r = await measureDue(ctx.db, { accountId: account.id, budgetMs: BUDGET_MS, itemIds, userId: ctx.userId });
      const codes = new Map((await ctx.db.publication.findMany({ where: { id: { in: r.measured.map((m) => m.publicationId) } }, select: { id: true, externalId: true } })).map((p) => [p.id, p.externalId]));
      const side = (w: { visits: number | null; units: number; conversionPct: number | null; position: number | null }) => ({ ventas: w.units, visitas: w.visits, conversion_pct: w.conversionPct, posicion: w.position });
      return {
        medidas: r.measured.length,
        ...(r.pending ? { falta: true } : {}),
        resultados: r.measured.map((m) => ({ publicacion: codes.get(m.publicationId) ?? m.publicationId, oferta: m.name, desde: m.measurement.from, dias: m.measurement.days, antes: side(m.measurement.before), despues: side(m.measurement.after) })),
        ...(ids.length > 0 ? { bitacora: (await loadLog(ctx.db, { accountId: account.id, publicationIds: ids, limit: 40 })).map((l) => ({ cuando: when(l.createdAt, account), publicacion: l.publication.externalId, que: l.text })) } : {}),
      };
    }),
});

const calendar = defineTool({
  name: 'manage_event_calendar',
  section: 'promociones',
  title: 'Cargar el calendario de eventos',
  description: `El calendario de eventos de promociones de la cuenta, que se carga con anticipación: los del canal (t1: Hot Sale, Black Friday, Cyber Monday; t2; potencia_tus_ventas; ofertas_compartidas) y las fechas propias del rubro (fecha_propia). accion listar los devuelve; guardar crea uno o, con evento, cambia ese; borrar lo saca. El almanaque reconoce la campaña del canal de cada evento por texto_de_la_campana (un texto que aparezca en el nombre de la campaña) o por las fechas, y escalona la capa base hacia el próximo evento. Las fechas propias valen para los productos que llevan eventos y van con el descuento propio. Cambiar el calendario no cambia el almanaque hasta rearmarlo (generate_promotion_plan). ${CONFIRM}`,
  input: z.object({
    cuenta: accountArg,
    accion: z.enum(['listar', 'guardar', 'borrar']),
    evento: z.string().optional().describe('Para cambiar o borrar uno: su evento.'),
    nombre: z.string().max(120).optional(),
    tipo: z.enum(['t1', 't2', 'potencia_tus_ventas', 'ofertas_compartidas', 'fecha_propia']).optional(),
    desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('El primer día, como 2027-05-10.'),
    hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('El último día, incluido.'),
    texto_de_la_campana: z.string().max(120).nullable().optional(),
    notas: z.string().max(500).nullable().optional(),
    tambien_pasados: z.boolean().optional().describe('Para listar: true = también los que ya terminaron.'),
  }),
  readOnly: false,
  destructive: true,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      const out = (e: Awaited<ReturnType<typeof listEvents>>[number]) => ({ evento: e.id, nombre: e.name, tipo: keyOf(TIER_IN, e.tier), que_es: EVENT_TIER_LABEL[e.tier as (typeof EVENT_TIERS)[number]] ?? e.tier, desde: when(e.start, account), hasta: when(e.finish, account), texto_de_la_campana: e.match, notas: e.notes });
      if (args.accion === 'listar') return { calendario: (await listEvents(ctx.db, account.id, args.tambien_pasados ? {} : { from: new Date() })).map(out) };
      if (args.accion === 'borrar') {
        if (!args.evento) throw new McpToolError('Pasá el evento a borrar.');
        await deleteEvent(ctx.db, account.id, args.evento);
        return { borrado: true, evento: args.evento };
      }
      const current = args.evento ? (await listEvents(ctx.db, account.id)).find((e) => e.id === args.evento) : null;
      if (args.evento && !current) throw new McpToolError('Ese evento ya no está en el calendario.');
      const day = (v: string, endOfDay: boolean) => {
        const d = fromZonedInput(`${v}T00:00`, account.timezone);
        if (!d) throw new McpToolError(`No se entiende la fecha ${v}.`);
        return endOfDay ? new Date(d.getTime() + 86_400_000) : d;
      };
      if (!current && (!args.nombre || !args.tipo || !args.desde || !args.hasta)) throw new McpToolError('Para un evento nuevo hacen falta nombre, tipo, desde y hasta.');
      const saved = await saveEvent(ctx.db, account.id, {
        id: current?.id,
        name: args.nombre ?? current!.name,
        tier: args.tipo ? TIER_IN[args.tipo] : (current!.tier as (typeof EVENT_TIERS)[number]),
        start: args.desde ? day(args.desde, false) : current!.start,
        finish: args.hasta ? day(args.hasta, true) : current!.finish,
        match: args.texto_de_la_campana !== undefined ? args.texto_de_la_campana : current?.match,
        notes: args.notas !== undefined ? args.notas : current?.notes,
      });
      return { guardado: true, ...out(saved), como_sigue: 'Para que el almanaque lo tome, generate_promotion_plan.' };
    }),
});

const refreshCompetitors = defineTool({
  name: 'refresh_competitors',
  section: 'promociones',
  title: 'Ver qué competencia hay que volver a relevar',
  description:
    'La lista de productos cuya tabla de competencia hay que actualizar, para hacerlo de forma ordenada: los que no tienen ningún competidor cargado y los que tienen el precio relevado hace más días que competitorDays de las reglas (14 de partida), primero los que pelean por precio. De cada uno devuelve una publicación suya, sus competidores con el link, el precio guardado y cuándo se relevó. Con eso, mirá cada link, tomá el precio de hoy, si tiene oferta prendida y las cuotas, y guardalo con save_competitors (que reemplaza la lista entera: mandá todos, no solo los que cambiaron). Después, classify_promotions vuelve a proponer quién pelea por precio. Esta herramienta solo lee.',
  input: z.object({ cuenta: accountArg, limite: z.number().int().min(1).max(100).optional(), solo_pelea_por_precio: z.boolean().optional() }),
  readOnly: true,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      const settings = await loadPromoSettings(ctx.db, account.id);
      const days = settings.rules.classify.competitorDays;
      const overview = await loadOverview(ctx.db, account.id, { limit: 500, ...(args.solo_pelea_por_precio ? { competition: 'PRICE_FIGHT' as const } : {}) });
      // La competencia de todos en una sola consulta: la guardada en el producto y la guardada en sus publicaciones.
      const productIds = overview.rows.map((r) => r.productId);
      const pubs = await ctx.db.publication.findMany({ where: { productId: { in: productIds } }, select: { id: true, productId: true } });
      const productOf = new Map(pubs.map((p) => [p.id, p.productId]));
      const all = await ctx.db.competitorListing.findMany({
        where: { OR: [{ productId: { in: productIds } }, { publicationId: { in: pubs.map((p) => p.id) } }] },
        orderBy: { position: 'asc' },
        select: { productId: true, publicationId: true, title: true, sellerName: true, brand: true, url: true, listPrice: true, discountPct: true, installments: true, surveyedAt: true },
      });
      const byProduct = new Map<string, typeof all>();
      for (const c of all) {
        const owner = c.productId ?? (c.publicationId ? productOf.get(c.publicationId) : undefined);
        if (owner) byProduct.set(owner, [...(byProduct.get(owner) ?? []), c]);
      }
      const now = Date.now();
      const rows = [];
      for (const r of overview.rows) {
        const listed = byProduct.get(r.productId) ?? [];
        const oldest = listed.map((c) => c.surveyedAt?.getTime() ?? 0).sort((a, b) => a - b)[0];
        const age = listed.length === 0 ? null : Math.floor((now - (oldest ?? 0)) / 86_400_000);
        if (listed.length > 0 && age !== null && age < days && listed.every((c) => c.listPrice !== null)) continue;
        rows.push({
          producto: r.name,
          marca: r.brand,
          publicacion: r.publicationId,
          etiquetas: tagsText(r.tags),
          pelea: r.tags.competition === 'PRICE_FIGHT',
          por_que: listed.length === 0 ? 'No tiene competidores cargados.' : listed.some((c) => c.listPrice === null) ? 'Tiene competidores sin precio.' : `El precio más viejo se relevó hace ${age} días.`,
          competidores: listed.map((c) => ({ vendedor: c.sellerName ?? c.title, marca: c.brand, link: c.url, precio: c.listPrice === null ? null : Number(c.listPrice), descuento_pct: Number(c.discountPct ?? 0), cuotas: c.installments, relevado: c.surveyedAt?.toISOString().slice(0, 10) ?? null })),
        });
      }
      rows.sort((a, b) => Number(b.pelea) - Number(a.pelea));
      const limit = args.limite ?? 30;
      return { cada_cuantos_dias: days, para_actualizar: rows.length, productos: rows.slice(0, limit).map((row) => ({ ...row, pelea: undefined })), ...(rows.length > limit ? { aviso: `Hay ${rows.length - limit} más.` } : {}) };
    }),
});


const pctArg = (what: string) => z.number().min(0).max(500).nullable().optional().describe(what);

const setParams = defineTool({
  name: 'set_promotion_params',
  section: 'promociones',
  title: 'Cambiar los parámetros de promoción de un producto, una marca o la cuenta',
  description: `Cambia los parámetros de promoción, que van en tres niveles: la cuenta, la marca y el producto. Cada producto usa lo suyo si lo tiene; si no, lo de su marca; si no, lo de la cuenta. Cada parámetro se hereda por separado, y vale para todas las medidas y formas de cobro del producto. tope_de_descuento_pct: el tope de descuento sobre el precio publicado: ninguna oferta del almanaque deja al comprador un precio menor que el publicado menos ese %. Si la receta del descuento propio pide más, entra al tope; si una campaña del canal exige bajar más, esa forma de cobro queda afuera con el motivo «supera el tope de descuento»; lo que la persona ya inscribió a mano en el canal no se saca, se avisa. rentabilidad_saludable_pct y piso_pct: reemplazan los de la cuenta para ese producto o esa marca (en la cuenta se cambian con update_promotion_settings). precio_lleno: true = el producto sigue en los eventos que no pasen el tope, pero no lleva descuento propio. Un valor lo pone, null lo saca y vuelve a heredar, y lo que no se manda queda como está. A quién: con publicaciones, a los productos de esas publicaciones; con marca, a esa marca (como está en la ficha, sin importar mayúsculas); con de_la_cuenta, a la cuenta (solo tope y precio lleno). Con solo_mostrar no guarda: con publicaciones devuelve la vista previa del almanaque de cada producto con esos parámetros, cada franja con el precio para el comprador y el descuento sobre el publicado. Al guardar, rearma el almanaque de los productos en Automático que toca (los que entren en el tiempo; si quedan, lo dice). No sube nada al canal en el momento. ${CONFIRM}`,
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.array(z.string().min(1)).min(1).max(100).optional().describe('Una publicación de cada producto: su id, su código en el canal o su link.'),
    marca: z.string().min(1).max(80).optional().describe('La marca, como está en la ficha del producto.'),
    de_la_cuenta: z.boolean().optional().describe('true = los parámetros de la cuenta, que heredan todas las marcas y productos.'),
    tope_de_descuento_pct: z.number().gt(0).lt(100).nullable().optional().describe('El tope de descuento sobre el precio publicado, en %. null = sin tope en este nivel.'),
    rentabilidad_saludable_pct: pctArg('La rentabilidad saludable propia, sobre el costo, en %. null = vuelve a heredar.'),
    piso_pct: pctArg('El piso de rentabilidad propio, sobre el costo, en %. null = vuelve a heredar.'),
    precio_lleno: z.boolean().nullable().optional().describe('true = sin descuento propio. null = vuelve a heredar.'),
    solo_mostrar: z.boolean().optional().describe('true = no guarda nada. Con publicaciones, devuelve la vista previa del almanaque con esos parámetros.'),
  }),
  readOnly: false,
  destructive: false,
  run: (ctx, args) =>
    run(async () => {
      const account = await resolveAccount(ctx, args.cuenta);
      const targets = [args.publicaciones, args.marca, args.de_la_cuenta].filter(Boolean).length;
      if (targets !== 1) throw new McpToolError('Decí a quién: publicaciones, marca o de_la_cuenta, una sola.');
      const patch: ParamsPatch = {
        ...(args.tope_de_descuento_pct !== undefined ? { maxDiscountPct: args.tope_de_descuento_pct } : {}),
        ...(args.rentabilidad_saludable_pct !== undefined ? { healthyMarginPct: args.rentabilidad_saludable_pct } : {}),
        ...(args.piso_pct !== undefined ? { floorMarginPct: args.piso_pct } : {}),
        ...(args.precio_lleno !== undefined ? { fullPrice: args.precio_lleno } : {}),
      };
      if (Object.keys(patch).length === 0) throw new McpToolError('Decí qué parámetro cambiar: tope_de_descuento_pct, rentabilidad_saludable_pct, piso_pct o precio_lleno.');
      if (args.de_la_cuenta && (args.rentabilidad_saludable_pct !== undefined || args.piso_pct !== undefined)) throw new McpToolError('La rentabilidad saludable y el piso de la cuenta se cambian con update_promotion_settings.');
      const productIds = args.publicaciones ? await resolveProducts(ctx, account, { publicaciones: args.publicaciones }) : [];
      if (args.solo_mostrar) {
        // La vista previa valida igual que al guardar: no muestra un almanaque con parámetros que después no se podrían guardar.
        const tried = patchParams({}, patch);
        const problem = paramsProblem(tried) ?? (tried.healthyMarginPct !== undefined && tried.floorMarginPct !== undefined && tried.floorMarginPct > tried.healthyMarginPct ? 'El piso no puede ser más alto que la rentabilidad saludable.' : null);
        if (problem) throw new McpToolError(problem);
        if (!args.publicaciones) return { vista_previa: true, guardado: false, cambiaria: args.marca ? { marca: args.marca } : { cuenta: account.slug }, parametros: levelOut(readParams(Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== null)))), nota: 'Para ver el almanaque con estos parámetros, pasá publicaciones con solo_mostrar.' };
        const started = Date.now();
        const out = [];
        let left = 0;
        for (const productId of productIds) {
          if (Date.now() - started > BUDGET_MS) left++;
          else out.push(previewOut(await previewPlan(ctx.db, { accountId: account.id, productId, asAuto: true, params: patch }), account));
        }
        return { vista_previa: true, guardado: false, productos: out, ...(left > 0 ? { quedan: left, aviso: 'No entraron todos: pasá menos publicaciones.' } : {}) };
      }
      let affected: string[] = productIds;
      let saved: unknown;
      if (args.publicaciones) {
        const rows = [];
        for (const productId of productIds) rows.push(levelOut(await saveProductParams(ctx.db, { accountId: account.id, productId, patch, userId: ctx.userId })));
        saved = { productos: productIds.length, parametros_propios: rows[0] ?? null };
      } else if (args.marca) {
        saved = { marca: args.marca, parametros_de_la_marca: levelOut(await saveBrandParams(ctx.db, { accountId: account.id, brand: args.marca, patch, userId: ctx.userId })) };
        // La marca se compara como al heredar: sin mirar mayúsculas, acentos ni espacios de más.
        const key = brandKey(args.marca);
        affected = (await ctx.db.product.findMany({ where: { accountId: account.id, brand: { not: null } }, select: { id: true, brand: true } })).filter((p) => brandKey(p.brand) === key).map((p) => p.id);
      } else {
        saved = { cuenta: account.slug, parametros_de_la_cuenta: levelOut(await saveAccountParams(ctx.db, { accountId: account.id, patch, userId: ctx.userId })) };
        affected = (await ctx.db.product.findMany({ where: { accountId: account.id }, select: { id: true } })).map((p) => p.id);
      }
      // El almanaque de los que están en Automático se rearma con los parámetros nuevos.
      const auto = (await ctx.db.productPromotion.findMany({ where: { productId: { in: affected }, mode: 'AUTO', lifecycle: { not: null } }, select: { productId: true } })).map((r) => r.productId);
      const started = Date.now();
      let replanned = 0;
      for (const productId of auto) {
        if (Date.now() - started > BUDGET_MS) break;
        await generatePlan(ctx.db, { accountId: account.id, productId });
        replanned++;
      }
      // Los que no entraron en el tiempo quedan marcados: la corrida automática los rearma sola.
      if (auto.length > replanned) await ctx.db.productPromotion.updateMany({ where: { productId: { in: auto.slice(replanned) } }, data: { replanAt: new Date() } });
      const waiting = await pendingConfirmations(ctx.db, { accountId: account.id, productIds: auto.slice(0, replanned) });
      return {
        guardado: true,
        ...(saved as object),
        almanaques_rearmados: replanned,
        ...(auto.length > replanned ? { quedan_por_rearmar: auto.length - replanned, aviso: 'No entraron todos: el resto lo rearma sola la corrida automática, de a varios por vuelta. Para no esperar, generate_promotion_plan.' } : {}),
        ...(waiting.length > 0 ? { por_confirmar: confirmOut(waiting, account) } : {}),
        como_se_ve: 'get_promotions con una publicación del producto muestra los parámetros que le valen y de qué nivel sale cada uno.',
      };
    }),
});

export const PROMO_TOOLS = [getPromotions, getSettings, updateSettings, setModeTool, enrollTool, setTags, exclude, classify, generate, review, applyChanges, setSlot, measure, calendar, refreshCompetitors, setParams];
