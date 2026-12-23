import { heldMeasures } from '@/lib/held-measures';
import { setPiecesPerUnit } from '@/lib/pieces';
import { solePiece } from '@/domain/combo-inherit';
import { OWN_STEPS } from '@/domain/photo-copy';
import { copyPhotosToProduct, movePhotosToProduct, PhotoCopyError } from '@/lib/photo-copy';
import { PhotoError } from '@/lib/photos';
import { DriveError } from '@/lib/drive';
import { CatalogError } from '@/domain/catalog-data';
import { z } from 'zod';
import { noteTitleNotPushed } from '@/lib/title-push-state';
import { logActivity } from '@/lib/activity';
import { todayIn } from '@/domain/applications';
import { COMPETITOR_SELECT, competitorsSchema, INSTALLMENT_OPTIONS, MAX_COMPETITORS, storedCompetitor, updateCompetitors, type CompetitorChange } from '@/domain/competitors';
import { competitorOwner, loadCompetitors, saveCompetitorsFrom, sharedText } from '@/lib/competitors';
import {
  addToPipeline,
  advanceStep,
  backStep,
  completePipeline,
  jumpToStep,
  PIPELINE_REMOVALS,
  PIPELINE_REMOVAL_LABEL,
  PIPELINE_STEPS,
  PIPELINE_STEP_LABEL,
  pipelineLabel,
  PipelineError,
  removeFromPipeline,
} from '@/domain/pipeline';
import { productInfoSchema, updateProductInfo } from '@/domain/product-info';
import { TRAIN_BOT } from '@/domain/access';
import { MediaError, measuresOf } from '@/lib/media';
import { VideoError } from '@/lib/videos';
import { copyMedia } from './media-tools';
import { MAX_COMBO_ITEMS, MAX_COMBO_QUANTITY, setComboItems, setProductKind } from '@/domain/combos';
import type { Prisma } from '@/generated/prisma/client';
import { loadCombo } from '@/lib/queries/combos';
import {
  addInsight,
  manufacturerSchema,
  markdownToRichText,
  MAX_INSIGHTS,
  questionsSchema,
  replaceInsights,
  ResearchError,
  saveQuestions,
  updateResearch,
} from '@/domain/research';
import { titleRulesInputSchema } from '@/domain/title-rules';
import {
  approveTitle,
  decideLock,
  MAX_MAIN_SEARCHES,
  MAX_PAGES,
  MAX_PROPOSALS,
  savePosition,
  saveProposals,
  saveSeeds,
  saveSuggestions,
  setMainSearches,
  setWordStatus,
} from '@/domain/title-work';
import { checkTitle, parsePastedSuggestions, wordKey } from '@/domain/titles';
import { resolveExternalIds } from '@/lib/catalog';
import { createPipelinePublication } from '@/domain/pipeline-publications';
import { addFamilyMeasures, familyByMeasure, FamilyMeasureError, familyOf } from '@/lib/families';
import { savePublicationCode } from '@/lib/publication-code';
import { QaError, saveQaTexts, setAutoAnswer } from '@/lib/publication-qa';
import { loadSaleOptions, SaleOptionError, setMainOption } from '@/lib/sale-options';
import { familyMemberIds } from '@/domain/family-members';
import { getChannelQuestions } from '@/channels/questions';
import { applyPendingCatalog, loadCatalogData, saveCatalogData, savePendingByMeasure } from '@/lib/catalog-data';
import { loadTitleContext } from '@/lib/queries/title-step';
import { loadTitleRules } from '@/lib/title-rules';
import { mergeSpecs, MAX_SPECS } from '@/domain/technical-sheet';
import { parseNameValueList } from '@/domain/name-value';
import { writeContentField } from '@/domain/content';
import { technicalSheetState } from '@/lib/technical-sheet';
import {
  McpToolError,
  accountArg,
  appLink,
  defineTool,
  publicationArg,
  resolveAccount,
  resolvePublication,
  type AccountRef,
  type McpContext,
} from './tool';
import { catalogForClaude } from './catalog';

// Las herramientas que cambian cosas. Usan la misma lógica que las pantallas,
// con las mismas reglas y avisos, y cada cambio queda a nombre de la persona
// que conectó a Claude.

const asEnum = <T extends string>(values: readonly T[]) => z.enum(values as [T, ...T[]]);
const labels = (entries: [string, string][]) => entries.map(([v, l]) => `${v} = ${l}`).join('; ');

const stepArg = asEnum(PIPELINE_STEPS).describe(
  `El paso en que está ahora la publicación, para no moverla dos veces: ${labels(PIPELINE_STEPS.map((s) => [s, PIPELINE_STEP_LABEL[s]]))}.`,
);

async function target(ctx: McpContext, args: { cuenta?: string; publicacion: string }) {
  const account = await resolveAccount(ctx, args.cuenta);
  const id = await resolvePublication(ctx, account.id, args.publicacion);
  return { account, id };
}

/** Cómo quedó la publicación después del cambio. */
async function stateOf(ctx: McpContext, account: AccountRef, id: string) {
  const p = await ctx.db.publication.findUniqueOrThrow({
    where: { id },
    select: { externalId: true, title: true, pipelineStatus: true, pipelineStep: true, pipelineRemoval: true },
  });
  return { codigo: p.externalId, titulo: p.title, pipeline: pipelineLabel(p), link_app: appLink(ctx, account, id) };
}

async function titleTarget(ctx: McpContext, args: { cuenta?: string; publicacion: string }) {
  const { account, id } = await target(ctx, args);
  const tc = await loadTitleContext(ctx.db, account.id, id);
  if (!tc) throw new McpToolError('La publicación no está en la cuenta.');
  return { account, id, tc };
}

// ───────────────────────────── Pipeline ─────────────────────────────

const addToPipelineTool = defineTool({
  name: 'add_to_pipeline',
  section: ['publicaciones', 'pipeline'],
  title: 'Agregar al pipeline',
  description:
    'Agrega publicaciones al pipeline, estén publicadas o no. Entran en Información; una descartada retoma el paso donde estaba. Si alguna es del mismo producto o tiene el mismo título que otra del pipeline, entra igual y vuelve un aviso: contáselo a la persona.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z
      .array(z.string().min(1))
      .min(1)
      .max(50)
      .describe('Ids, códigos del canal o links de las publicaciones, hasta 50. Las que no están publicadas se buscan por id.'),
  }),
  readOnly: false,
  destructive: false,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const ids: string[] = [];
    const notFound: string[] = [];
    const invalid: string[] = [];
    for (const ref of args.publicaciones) {
      const text = ref.trim();
      const byId = await ctx.db.publication.findFirst({ where: { id: text, product: { accountId: account.id } }, select: { id: true } });
      if (byId) {
        if (!ids.includes(byId.id)) ids.push(byId.id);
        continue;
      }
      const r = await resolveExternalIds(ctx.db, account.id, text);
      for (const id of r.ids) if (!ids.includes(id)) ids.push(id);
      notFound.push(...r.notFound);
      invalid.push(...r.invalid);
    }
    const extra = {
      ...(notFound.length > 0 ? { no_estan_en_el_catalogo: notFound } : {}),
      ...(invalid.length > 0 ? { no_se_entienden: invalid } : {}),
    };
    if (ids.length === 0) throw new McpToolError(`No encontré ninguna de esas publicaciones en la cuenta. ${JSON.stringify(extra)}`);
    const r = await ctx.db.$transaction((tx) => addToPipeline(tx, { accountId: account.id, publicationIds: ids, userId: ctx.userId }));
    return {
      listo: true,
      agregadas: r.added,
      retomadas: r.resumed,
      ya_estaban: r.alreadyIn,
      ...(r.related.length > 0
        ? {
            avisos: r.related.map((d) => ({
              codigo: d.externalId,
              titulo: d.title,
              motivo: d.reason === 'product' ? 'Es del mismo producto que otra' : 'Tiene el mismo título que otra',
              la_otra: { codigo: d.other.externalId, titulo: d.other.title, ya_en_el_pipeline: d.other.inPipeline },
            })),
          }
        : {}),
      ...extra,
    };
  },
});

const moveStepTool = defineTool({
  name: 'move_pipeline_step',
  section: 'pipeline',
  title: 'Mover de paso',
  description:
    'Avanza una publicación al paso siguiente, la vuelve al anterior, la lleva a cualquier paso saltando los del medio o, en el último paso, la marca como corregida. Los pasos son una guía: no hace falta terminar uno para pasar a otro. Hay que decir en qué paso está ahora: si cambió mientras tanto, no se mueve. marcar_corregida acepta una familia con medidas sin código cuando son las que get_create_step marca «no se crea» (sin stock para una unidad de venta o sin fotos propias) y hay al menos una publicada: medidas_sin_publicar dice cuáles quedaron y por qué. Quedan en la app como «Sin publicar, pendiente» (así las muestra search_catalog), sin archivar; brand_checklist y media_audit no las cuentan, y cuando tengan stock y fotos propias sale una tarea para publicarlas en la misma familia.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    desde_paso: stepArg,
    accion: z
      .enum(['avanzar', 'volver', 'mover', 'marcar_corregida'])
      .describe(
        'avanzar = al paso siguiente; volver = al anterior; mover = al paso de a_paso, saltando los del medio; marcar_corregida = solo en el último paso, termina el pipeline.',
      ),
    a_paso: asEnum(PIPELINE_STEPS).optional().describe('Solo con mover: el paso al que va.'),
  }),
  readOnly: false,
  destructive: false,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const move = { publicationId: id, expected: args.desde_paso, userId: ctx.userId };
    // Las medidas que no se crean (sin stock para una unidad de venta o sin fotos propias) no frenan a la familia.
    const held = args.accion === 'marcar_corregida' ? await heldMeasures(ctx.db, { accountId: account.id, publicationId: id }) : [];
    let left: typeof held = [];
    await ctx.db.$transaction(async (tx) => {
      if (args.accion === 'avanzar') await advanceStep(tx, move);
      else if (args.accion === 'volver') await backStep(tx, move);
      else if (args.accion === 'mover') {
        if (!args.a_paso) throw new PipelineError('Para mover, decí a qué paso con a_paso.');
        await jumpToStep(tx, { ...move, to: args.a_paso });
      }
      else left = (await completePipeline(tx, { ...move, held })).held;
    });
    return {
      listo: true,
      ...(left.length > 0
        ? {
            medidas_sin_publicar: left.map((h) => ({ medida: h.label, motivo: h.why })),
            que_pasa_con_ellas: 'Quedan en la app como sin publicar, pendiente, sin archivar. Cuando tengan stock para una unidad de venta y fotos propias sale una tarea para publicarlas en la misma familia.',
          }
        : {}),
      ...(await stateOf(ctx, account, id)),
    };
  },
});

const createPublicationTool = defineTool({
  name: 'create_publication',
  section: ['pipeline', 'publicaciones'],
  title: 'Crear una publicación nueva',
  description:
    'Crea una publicación nueva, todavía sin publicar en el canal, y la deja en el pipeline en Información. Es de un producto que ya está (producto) o de uno nuevo con ficha corta (producto_nuevo), uno de los dos. Si el producto tiene varias medidas, crea una publicación por medida, juntas en su familia. Para sumar una medida nueva a una familia que ya existe, también si ya está publicada en el canal, usá add_family_measure. Antes de crearla, mostrale a la persona qué vas a crear y esperá que confirme. Cuando ya esté publicada, su código se carga con update_publication.',
  input: z.object({
    cuenta: accountArg,
    producto: z
      .string()
      .optional()
      .describe('El producto que ya está: número de pieza, SKU, código de una de sus publicaciones, id o nombre.'),
    producto_nuevo: z
      .object({
        nombre: z.string().describe('El nombre del producto: lo que es y su código, por ejemplo "Subconjunto SP-413". No es el título de la publicación.'),
        tipo: z.string().optional().describe('Tipo de producto, uno de la lista de la cuenta, por ejemplo "Kit de embrague".'),
        individual_o_combo: z.enum(['individual', 'combo']).optional().describe('Sin mandar, individual.'),
      })
      .optional()
      .describe('Ficha corta para un producto que todavía no está en la app. Lo demás se completa después en Información.'),
    tienda: z.string().optional().describe('El nombre de la tienda. Si la cuenta tiene una sola, se puede omitir.'),
    titulo: z
      .string()
      .optional()
      .describe('El título de la publicación, si ya lo tiene. Se chequea igual que con check_title y no se crea si tiene errores. Es de la publicación: no es el nombre del producto.'),
  }),
  readOnly: false,
  destructive: false,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    if (Boolean(args.producto?.trim()) === Boolean(args.producto_nuevo)) {
      throw new McpToolError('Mandá producto o producto_nuevo, uno de los dos.');
    }
    const stores = await ctx.db.store.findMany({
      where: { accountId: account.id },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, channel: { select: { id: true, kind: true, name: true } } },
    });
    const wanted = args.tienda?.trim().toLowerCase();
    const store = wanted ? stores.find((s) => s.name.toLowerCase() === wanted) : stores.length === 1 ? stores[0] : undefined;
    if (!store) {
      throw new McpToolError(
        wanted
          ? `No encontré la tienda «${args.tienda}». Las tiendas son: ${stores.map((s) => s.name).join(', ')}.`
          : `La cuenta tiene varias tiendas: decime en cuál (${stores.map((s) => s.name).join(', ')}).`,
      );
    }
    const title = args.titulo?.trim() || null;
    let titleWarnings: string[] = [];
    if (title) {
      const { rules } = await loadTitleRules(ctx.db, account.id, store.channel);
      const check = checkTitle(title, rules);
      if (check.errors.length > 0) throw new McpToolError(`El título tiene errores: ${check.errors.join(' ')} No se creó la publicación.`);
      titleWarnings = check.warnings;
    }
    const nuevo = args.producto_nuevo;
    const r = await ctx.db.$transaction(async (tx) => {
      const made = await createPipelinePublication(tx, {
        accountId: account.id,
        storeId: store.id,
        productId: args.producto ? (await findProduct(tx, account.id, args.producto)).id : null,
        newProduct: nuevo
          ? { name: nuevo.nombre, productType: nuevo.tipo ?? '', kind: nuevo.individual_o_combo === 'combo' ? 'COMBO' : 'INDIVIDUAL' }
          : null,
        title,
        userId: ctx.userId,
      });
      // Con varias medidas, una publicación por medida, en su familia.
      return { ...made, measures: (await familyByMeasure(tx, { publicationId: made.publicationId, userId: ctx.userId })).length };
    });
    const product = await ctx.db.product.findUniqueOrThrow({ where: { id: r.productId }, select: { name: true } });
    // Los datos de catálogo que estaban guardados por medida pasan a la publicación de cada medida.
    const fromPending = await applyPendingCatalog(ctx.db, r.productId);
    return {
      listo: true,
      producto: product.name,
      tienda: store.name,
      ...(fromPending.length > 0 ? { datos_de_catalogo_por_medida_aplicados: fromPending.map((x) => ({ medida: x.measure, publicaciones: x.publications })) } : {}),
      ...(await stateOf(ctx, account, r.publicationId)),
      ...(titleWarnings.length > 0 ? { avisos_del_titulo: titleWarnings } : {}),
      ...(r.measures > 0 ? { familia: `El producto tiene varias medidas: se creó una publicación por medida, ${r.measures + 1} en total, juntas en su familia.` } : {}),
      ...(r.usedExisting ? { producto_que_ya_existia: `Ya había un producto con esa marca y ese número de pieza, «${r.usedExisting.name}»: no se creó otro, la publicación quedó en ese.` } : {}),
      ...(r.related.length > 0
        ? { aviso: `El producto ya tiene ${r.related.length === 1 ? 'otra publicación' : `${r.related.length} publicaciones`} en el pipeline.` }
        : {}),
    };
  },
});

const addFamilyMeasureTool = defineTool({
  name: 'add_family_measure',
  section: ['pipeline', 'publicaciones'],
  title: 'Sumar una medida nueva a una familia',
  description:
    'Crea la publicación de una medida del producto que todavía no tiene la suya, dentro de la familia de esa publicación, aunque la familia ya esté publicada en el canal. Sirve cuando se agregó una medida nueva a la ficha (por ejemplo 0,60 con su SKU) y hay que publicarla junto a las que ya están. La nueva lleva lo de la familia: título (en el canal, el nombre de la familia), descripción, datos de catálogo, preguntas frecuentes, reglas del bot, precio y el paso del pipeline. Las fotos son las de la familia: las elegidas en la app o, si sigue a las del canal, las que tiene en el canal; se revisan con get_publication_media. Queda sin publicar: después se crea en el canal con create_in_channel pasando la publicación nueva, que crea solo las medidas sin publicar, con el mismo nombre de familia, así el canal las junta en la misma familia. Si la publicación no tenía familia, se arma una con ella. publicacion: cualquiera de la familia. medidas: la medida o el SKU de cada una (por ejemplo "0,60" o "SP-368-60"); sin la lista, todas las que faltan. La medida tiene que estar en la ficha del producto: si no está, primero se agrega en la ficha. Antes de crearla, mostrale a la persona qué medida se suma y a qué familia, y esperá que confirme.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    medidas: z.array(z.string().min(1)).max(10).optional().describe('La medida o el SKU de cada medida a sumar. Sin la lista, todas las que faltan.'),
  }),
  readOnly: false,
  destructive: false,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    let made: { id: string; label: string; sku: string | null }[];
    try {
      made = await ctx.db.$transaction((tx) => addFamilyMeasures(tx, { publicationId: id, measures: args.medidas, userId: ctx.userId }));
    } catch (e) {
      if (e instanceof FamilyMeasureError) throw new McpToolError(e.message);
      throw e;
    }
    const members = await ctx.db.publication.findMany({
      where: { family: { members: { some: { id } } } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, externalId: true, variantKey: true },
    });
    // Los datos de catálogo que estaban guardados por medida pasan a la publicación de cada medida.
    const owner = await ctx.db.publication.findUniqueOrThrow({ where: { id }, select: { productId: true } });
    const fromPending = await applyPendingCatalog(ctx.db, owner.productId);
    return {
      listo: true,
      ...(fromPending.length > 0 ? { datos_de_catalogo_por_medida_aplicados: fromPending.map((x) => ({ medida: x.measure, publicaciones: x.publications })) } : {}),
      creadas: await Promise.all(
        made.map(async (m) => ({ medida: m.label, sku: m.sku, publicacion: m.id, ...(await stateOf(ctx, account, m.id)) })),
      ),
      familia: members.map((m) => ({ publicacion: m.id, codigo: m.externalId ?? 'sin publicar' })),
      siguiente:
        'Revisá las fotos con get_publication_media y la cantidad y el precio con get_create_step. Para publicarla, create_in_channel con la publicación nueva: crea solo las medidas sin publicar, con el nombre de la familia.',
    };
  },
});

const updatePublicationTool = defineTool({
  name: 'update_publication',
  section: ['publicaciones', 'pipeline'],
  title: 'Cargar el código de una publicación',
  description:
    'Carga el código del canal de una publicación que ya se publicó: pegá el código o el link, la app lo limpia y arma el link. Si estaba sin publicar, pasa a activa. Si ya tenía un código, confirmalo con la persona antes de cambiarlo.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    codigo: z.string().min(1).describe('El código o el link de la publicación en el canal.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const r = await savePublicationCode(ctx.db, { accountId: account.id, publicationId: id, raw: args.codigo });
    if (!r.ok) throw new McpToolError(r.error);
    return { listo: true, ...(await stateOf(ctx, account, id)), link_canal: r.url };
  },
});

const removeTool = defineTool({
  name: 'remove_from_pipeline',
  section: ['publicaciones', 'pipeline'],
  title: 'Sacar del pipeline',
  description:
    'Saca una publicación del pipeline con un motivo. No borra nada: si se vuelve a agregar, retoma en el mismo paso. Confirmalo con la persona antes. En una familia el trabajo del pipeline es de todas sus medidas: sacar una saca a la familia entera, sea o no la principal. Por eso, si la publicación es de una familia con más de una publicación, sin alcance no cambia nada: devuelve la vista previa con cuántas y cuáles se sacarían. Con alcance "familia", después de que la persona lo confirme, saca a todas. Con alcance "solo_esta" saca solo esa: sirve si nunca se publicó en el canal, y la archiva (sale de la familia y del pipeline, como archive_unpublished_publication); si tiene código en el canal no se puede separar así y lo dice.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    desde_paso: stepArg,
    motivo: asEnum(PIPELINE_REMOVALS).describe(`Motivo: ${labels(PIPELINE_REMOVALS.map((r) => [r, PIPELINE_REMOVAL_LABEL[r]]))}.`),
    alcance: z.enum(['familia', 'solo_esta']).optional().describe('Solo en una familia: familia = saca a todas sus publicaciones; solo_esta = archiva solo esa, si nunca se publicó. Sin mandarlo, en una familia devuelve la vista previa.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const self = await ctx.db.publication.findUniqueOrThrow({
      where: { id },
      select: { externalId: true, title: true, family: { select: { leadId: true, members: { orderBy: { createdAt: 'asc' }, select: { id: true, externalId: true, title: true, mainOptionId: true } } } } },
    });
    const members = self.family?.members ?? [];
    if (members.length > 1 && !args.alcance) {
      return {
        vista_previa: true,
        aviso: `Es de una familia de ${members.length} publicaciones${self.family!.leadId === id ? '' : ', y no es la principal'}: el trabajo del pipeline es de la familia, así que sacarla saca a las ${members.length}.`,
        se_sacarian: members.map((m) => ({ publicacion: m.externalId ?? m.id, titulo: m.title, ...(m.id === self.family!.leadId ? { principal: true } : {}), ...(m.id === id ? { es_la_pedida: true } : {}), publicada: Boolean(m.externalId) })),
        como_sigue: `No se cambió nada. Mostrale esto a la persona. Para sacar a las ${members.length}, volvé a llamar con alcance "familia". Para sacar solo esta${self.externalId ? ', no se puede: tiene código en el canal' : ', que nunca se publicó, con alcance "solo_esta": se archiva y sale de la familia'}.`,
      };
    }
    if (members.length > 1 && args.alcance === 'solo_esta') {
      const { archiveUnpublished, ArchiveError } = await import('@/lib/publication-archive');
      try {
        await archiveUnpublished(ctx.db, { accountId: account.id, publicationId: id, why: `Se sacó del pipeline sola, sin su familia: ${PIPELINE_REMOVAL_LABEL[args.motivo]}.`, userId: ctx.userId });
      } catch (e) {
        if (e instanceof ArchiveError) throw new McpToolError(`No se puede sacar solo esta: ${e.message} Una publicada comparte el pipeline con su familia: se saca la familia entera, con alcance "familia".`);
        throw e;
      }
      return { listo: true, archivada: true, la_familia_sigue: members.length - 1, ...(await stateOf(ctx, account, id)) };
    }
    await ctx.db.$transaction((tx) =>
      removeFromPipeline(tx, { publicationId: id, expected: args.desde_paso, userId: ctx.userId, reason: args.motivo }),
    );
    return { listo: true, ...(members.length > 1 ? { sacadas: members.length } : {}), ...(await stateOf(ctx, account, id)) };
  },
});

// ───────────────────────────── Información ─────────────────────────────

/**
 * Un producto de la cuenta por número de pieza, SKU, código de publicación o
 * id; si no, por nombre. Si coincide con varios, pide algo más preciso.
 */
async function findProduct(tx: Prisma.TransactionClient, accountId: string, ref: string) {
  const term = ref.trim();
  if (!term) throw new McpToolError('Falta el producto.');
  const equals = { equals: term, mode: 'insensitive' as const };
  const select = { id: true, name: true, partNumber: true } as const;
  const exact = await tx.product.findMany({
    where: {
      accountId,
      OR: [{ id: term }, { partNumber: equals }, { variants: { some: { sku: equals } } }, { publications: { some: { externalId: equals } } }],
    },
    select,
    take: 6,
  });
  const found = exact.length > 0 ? exact : await tx.product.findMany({ where: { accountId, name: { contains: term, mode: 'insensitive' } }, select, take: 6 });
  if (found.length === 1) return found[0];
  if (found.length === 0) throw new McpToolError(`No encontré el producto «${term}» en la cuenta.`);
  const names = found.slice(0, 5).map((p) => `${p.name}${p.partNumber ? ` (${p.partNumber})` : ''}`);
  throw new McpToolError(`«${term}» coincide con varios productos: ${names.join('; ')}. Usá el número de pieza o un SKU.`);
}

const optionalText = (what: string) => z.string().optional().describe(`${what}. Vacío lo borra; sin mandar, queda como está.`);

const updateProductInfoTool = defineTool({
  name: 'update_product_info',
  section: ['productos', 'pipeline'],
  title: 'Corregir la ficha',
  description:
    'Corrige la ficha del producto de una publicación: nombre del producto (no el título de la publicación), tipo, marca, número de pieza, línea, origen, garantía, medidas y compatibilidades. También si es individual o combo, y los productos del combo: un combo se arma solo con productos individuales, y un producto que está dentro de un combo no puede ser combo. La ficha es la fuente de verdad y la comparten todas las publicaciones del producto. Lo que no se manda queda como está; las listas reemplazan la lista entera. El tipo y la marca son de listas fijas de la cuenta (Ajustes, Tipos y marcas): tienen que ser uno de la lista; si no está, devuelve las que hay y no se guarda nada. Usá solo datos que te dio la persona o que están en la ficha, nunca supuestos.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    nombre: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .optional()
      .describe('El nombre del producto en la ficha, por ejemplo "Subconjunto SP-413". No es el título de la publicación. Sin mandar, queda como está. Para muchos a la vez, rename_products.'),
    tipo: optionalText('Tipo de producto, uno de la lista de la cuenta, por ejemplo "Kit de embrague"'),
    marca: optionalText('Marca del repuesto, una de la lista de la cuenta'),
    numero_de_pieza: optionalText('Número de pieza u OEM'),
    linea: optionalText('Línea, por ejemplo "Liviano nafta"'),
    origen: optionalText('País de origen, por ejemplo "Argentina"'),
    garantia: z
      .string()
      .max(500)
      .optional()
      .describe(
        'La garantía del producto, en texto, por ejemplo "15 días de garantía de fábrica". Es de la ficha: se usa al crear una publicación que no tiene garantía propia ni de la cuenta. La garantía de cada publicación en el canal (tipo y tiempo) se carga con set_warranty. Vacío la borra; sin mandar, queda como está.',
      ),
    piezas_por_unidad: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .nullable()
      .optional()
      .describe(
        'Cuántas piezas trae una unidad del producto, la unidad en que están su stock y su costo: 1 si el stock es por pieza suelta, 4 si cada unidad del stock es un juego de 4. Con el sistema de Insur tiene que ser igual a las bocas del artículo cruzado. Lo que recibe el comprador es esto por las unidades por venta de la publicación (set_units_per_sale). null lo borra; sin mandar, queda como está.',
      ),
    medidas: z
      .array(z.object({ medida: z.string().optional(), sku: z.string().optional() }))
      .max(100)
      .optional()
      .describe('Las medidas con su SKU, por ejemplo STD, 0.25 o 0.50. Reemplaza la lista entera.'),
    compatibilidades: z
      .array(
        z.object({
          marca: z.string().optional(),
          modelo: z.string().optional(),
          motor: z.string().optional(),
          cilindrada: z.string().optional().describe('Sin mandar, sale del motor.'),
          combustible: z.string().optional().describe('Sin mandar, sale del motor.'),
          potencia: z.string().optional().describe('Por ejemplo "115 cv". Sirve para elegir los vehículos del canal.'),
          versiones_que_no: z.string().optional().describe('Las versiones que no van, separadas por coma, por ejemplo "THP, VTi".'),
          desde: z.number().int().nullable().optional().describe('Año desde.'),
          hasta: z.number().int().nullable().optional().describe('Año hasta.'),
          nota: z.string().optional(),
        }),
      )
      .max(500)
      .optional()
      .describe('Las compatibilidades con vehículos. Reemplaza la lista entera.'),
    individual_o_combo: z
      .enum(['individual', 'combo'])
      .optional()
      .describe('Individual se vende tal cual; combo se arma con productos individuales. Pasar un combo a individual borra su lista de productos.'),
    productos_del_combo: z
      .array(
        z.object({
          producto: z.string().describe('El producto individual: su número de pieza, un SKU, el código de una de sus publicaciones o el nombre.'),
          cantidad: z.number().int().min(1).max(MAX_COMBO_QUANTITY),
        }),
      )
      .max(MAX_COMBO_ITEMS)
      .optional()
      .describe('Solo para combos. Reemplaza la lista entera, en este orden.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const pub = await ctx.db.publication.findUniqueOrThrow({
      where: { id },
      select: {
        productId: true,
        product: {
          select: {
            name: true,
            productType: true,
            brand: true,
            partNumber: true,
            line: true,
            origin: true,
            variants: { orderBy: { position: 'asc' }, select: { id: true, measure: true, sku: true } },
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
          },
        },
      },
    });
    const p = pub.product;
    const pick = (sent: string | undefined, current: string | null) => (sent === undefined ? (current ?? '') : sent);
    const filled = (values: unknown[]) => values.some((v) => v !== null && v !== undefined && String(v).trim() !== '');

    // Cada medida que llega conserva la que ya estaba con el mismo SKU o la misma medida.
    const used = new Set<string>();
    const variants = args.medidas
      ? args.medidas
          .filter((v) => filled([v.medida, v.sku]))
          .map((v) => {
            const same = (a: string | null, b: string | undefined) => Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
            const match =
              p.variants.find((x) => !used.has(x.id) && same(x.sku, v.sku)) ??
              p.variants.find((x) => !used.has(x.id) && !v.sku && same(x.measure, v.medida));
            if (match) used.add(match.id);
            return { id: match?.id ?? null, measure: v.medida ?? '', sku: v.sku ?? '' };
          })
      : p.variants.map((v) => ({ id: v.id, measure: v.measure ?? '', sku: v.sku ?? '' }));
    const compatibilities = args.compatibilidades
      ? args.compatibilidades
          .filter((c) => filled([c.marca, c.modelo, c.motor, c.cilindrada, c.combustible, c.potencia, c.versiones_que_no, c.desde, c.hasta, c.nota]))
          .map((c) => ({
            vehicleBrand: c.marca ?? '',
            model: c.modelo ?? '',
            engine: c.motor ?? '',
            displacement: c.cilindrada,
            fuel: c.combustible,
            power: c.potencia,
            excludedVersions: c.versiones_que_no,
            yearFrom: c.desde ?? null,
            yearTo: c.hasta ?? null,
            note: c.nota ?? '',
          }))
      : p.compatibilities.map((c) => ({
          vehicleBrand: c.vehicleBrand ?? '',
          model: c.model ?? '',
          engine: c.engine ?? '',
          displacement: c.displacement ?? undefined,
          fuel: c.fuel ?? undefined,
          power: c.power ?? undefined,
          excludedVersions: c.excludedVersions ?? undefined,
          yearFrom: c.yearFrom,
          yearTo: c.yearTo,
          note: c.note ?? '',
        }));

    const parsed = productInfoSchema.safeParse({
      productType: pick(args.tipo, p.productType),
      brand: pick(args.marca, p.brand),
      partNumber: pick(args.numero_de_pieza, p.partNumber),
      line: pick(args.linea, p.line),
      origin: pick(args.origen, p.origin),
      variants,
      compatibilities,
    });
    if (!parsed.success) throw new McpToolError(parsed.error.issues[0]?.message ?? 'Revisá los datos.');
    await ctx.db.$transaction(async (tx) => {
      await updateProductInfo(tx, { accountId: account.id, productId: pub.productId, data: parsed.data });
      if (args.garantia !== undefined) await tx.product.update({ where: { id: pub.productId }, data: { warranty: args.garantia.trim() || null } });
      if (args.piezas_por_unidad !== undefined) await setPiecesPerUnit(tx, { accountId: account.id, productId: pub.productId, pieces: args.piezas_por_unidad });
      if (args.nombre !== undefined && args.nombre !== p.name) await tx.product.update({ where: { id: pub.productId }, data: { name: args.nombre } });
      if (args.individual_o_combo) {
        await setProductKind(tx, { accountId: account.id, productId: pub.productId, kind: args.individual_o_combo === 'combo' ? 'COMBO' : 'INDIVIDUAL' });
      }
      if (args.productos_del_combo) {
        const items = [];
        for (const item of args.productos_del_combo) {
          const product = await findProduct(tx, account.id, item.producto);
          items.push({ productId: product.id, quantity: item.cantidad });
        }
        await setComboItems(tx, { accountId: account.id, comboId: pub.productId, items });
      }
    });
    // El cambio de nombre queda en el registro del producto con el nombre anterior.
    if (args.nombre !== undefined && args.nombre !== p.name) {
      await logActivity(ctx.db, {
        userId: ctx.userId,
        accountId: account.id,
        section: 'productos',
        summary: 'Cambió el nombre del producto',
        productId: pub.productId,
        detail: `Antes: ${p.name} · Ahora: ${args.nombre}`,
        via: 'CLAUDE',
      });
    }
    const combo = await loadCombo(ctx.db, pub.productId);
    // Al sacar una medida, las publicaciones sin publicar que la vendían quedan colgadas: se avisa y se ofrece archivarlas.
    const { danglingUnpublished } = await import('@/lib/publication-archive');
    const dangling = args.medidas ? await danglingUnpublished(ctx.db, pub.productId) : [];
    return {
      listo: true,
      mensaje: 'Guardado en la ficha.',
      ...(dangling.length > 0
        ? {
            publicaciones_colgadas: {
              aviso: `${dangling.length === 1 ? 'Quedó 1 publicación sin publicar' : `Quedaron ${dangling.length} publicaciones sin publicar`} que apuntaba${dangling.length === 1 ? '' : 'n'} a una medida que ya no está en la ficha. Mientras sigan en la familia, Organización de multimedia no deja guardar hasta elegirles medida.`,
              publicaciones: dangling.map((d) => ({ publicacion: d.id, titulo: d.title, en_familia: d.inFamily, medida_que_tenia: d.measureWas })),
              como_sigue: 'Si esas medidas ya no van, archivalas con archive_unpublished_publication (primero muestra la vista previa; con la confirmación de la persona, confirmar: true). Si la medida cambió de nombre, elegiles la medida nueva con set_publication_measure.',
            },
          }
        : {}),
      ...(combo?.kind === 'COMBO'
        ? { productos_del_combo: combo.items.map((i) => ({ nombre: i.name, cantidad: i.quantity, numero_de_pieza: i.partNumber })) }
        : {}),
      link_app: appLink(ctx, account, id),
    };
  },
});

const saveCompetitorsTool = defineTool({
  name: 'save_competitors',
  section: 'pipeline',
  title: 'Cargar la competencia',
  description: `Guarda las publicaciones de la competencia que más venden; conviene al menos 3 y no hay un tope práctico. Sus títulos suman palabras al mapa del paso Título, y su precio, descuento, cuotas y envío sirven para comparar precios. Con accion actualizar cambia solo los competidores que mandás, buscándolos por su link, sin reenviar la lista. Sin accion, reemplaza la lista entera; una lista vacía la borra, y lo que no mandes de una publicación queda vacío. Solo publicaciones y precios reales que te pasó la persona o que viste en el canal. Si mandás el precio sin la fecha, queda con la fecha de hoy. Dónde se guarda depende del tipo de producto (Ajustes, Tipos y marcas): si el tipo tiene la competencia "Por producto", la lista es del producto y la comparten todas sus publicaciones (opciones de venta y medidas), así que guardarla desde cualquiera la cambia en todas; si es "Por publicación", es solo de esta. La respuesta dice de quién quedó (competencia_de) y entre cuántas se comparte. La comparación de precios usa siempre el precio y las cuotas de cada publicación.`,
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    accion: z
      .enum(['reemplazar', 'actualizar'])
      .default('reemplazar')
      .describe('reemplazar (de entrada) = la lista que mandás pasa a ser la lista entera. actualizar = cambia solo los competidores que mandás, buscándolos por su link, y de cada uno solo los datos que mandás; los demás competidores y los demás datos quedan como están. Con actualizar el link es obligatorio y el título no; el que no está en la lista vuelve en no_encontrados y no se suma.'),
    competencia: z
      .array(
        z.object({
          titulo: z.string().min(1).optional().describe('Obligatorio al reemplazar.'),
          link: z.string().optional(),
          vendidos: z.number().int().min(0).nullable().optional(),
          vendedor: z.string().optional().describe('El nombre del vendedor.'),
          marca: z
            .string()
            .optional()
            .describe('La marca del producto que vende, por ejemplo Persan o Mahle. Sin ella, comparar el precio dice poco: si no está en el título o en la publicación, dejala vacía.'),
          precio_de_lista: z.number().positive().nullable().optional().describe('El precio antes de cualquier descuento, en pesos.'),
          descuento_pct: z.number().min(0).max(99).optional().describe('El descuento activo en %, por ejemplo 15. 0 si no tiene.'),
          cuotas_sin_interes: z
            .number()
            .int()
            .optional()
            .describe(`Cuántas cuotas sin interés ofrece: ${INSTALLMENT_OPTIONS.join(', ')}. 0 es sin cuotas.`),
          envio_gratis: z.boolean().optional(),
          piezas_que_vende: z
            .number()
            .int()
            .min(1)
            .max(1000)
            .nullable()
            .optional()
            .describe('Cuántas piezas vende esa publicación: 1 si vende la pieza suelta, 4 o 6 si vende el juego. Con este dato el precio se compara por pieza con el nuestro (piezas por unidad del producto por unidades por venta). Sin mandar, se toma que vende las mismas que la nuestra.'),
          relevado: z.string().optional().describe('El día en que se miró el precio, como 2026-10-23.'),
          notas: z.string().optional().describe('Otras promociones, combos u observaciones.'),
        }),
      )
      .max(MAX_COMPETITORS),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    if (args.accion === 'actualizar') {
      const owner = await competitorOwner(ctx.db, id);
      if (!owner) throw new McpToolError('La publicación no existe.');
      const withoutLink = args.competencia.filter((c) => !c.link?.trim()).length;
      if (withoutLink > 0) throw new McpToolError('Para actualizar, cada competidor tiene que venir con su link: es por donde se lo busca.');
      const current = (await loadCompetitors(ctx.db, owner, COMPETITOR_SELECT)).map(storedCompetitor);
      // Solo lo que se mandó: lo que no viene queda como estaba.
      const changes: CompetitorChange[] = args.competencia.map((c) => ({
        url: c.link!.trim(),
        ...(c.titulo !== undefined ? { title: c.titulo } : {}),
        ...(c.vendidos !== undefined ? { soldQuantity: c.vendidos } : {}),
        ...(c.vendedor !== undefined ? { sellerName: c.vendedor || null } : {}),
        ...(c.marca !== undefined ? { brand: c.marca || null } : {}),
        ...(c.precio_de_lista !== undefined ? { listPrice: c.precio_de_lista } : {}),
        ...(c.descuento_pct !== undefined ? { discountPct: c.descuento_pct } : {}),
        ...(c.cuotas_sin_interes !== undefined ? { installments: c.cuotas_sin_interes } : {}),
        ...(c.envio_gratis !== undefined ? { freeShipping: c.envio_gratis } : {}),
        ...(c.piezas_que_vende !== undefined ? { pieces: c.piezas_que_vende } : {}),
        ...(c.relevado !== undefined ? { surveyedAt: c.relevado || null } : {}),
        ...(c.notas !== undefined ? { notes: c.notas || null } : {}),
      }));
      const merged = updateCompetitors(current, changes, todayIn(account.timezone));
      // La lista entera pasa por la misma validación que al reemplazar.
      const checked = competitorsSchema.safeParse(merged.rows.map((r) => ({ ...r, url: r.url ?? '' })));
      if (!checked.success) throw new McpToolError(checked.error.issues[0]?.message ?? 'Revisá los datos.');
      if (merged.updated.length > 0) await ctx.db.$transaction((tx) => saveCompetitorsFrom(tx, id, checked.data));
      return {
        listo: true,
        actualizadas: merged.updated.length,
        en_la_lista: checked.data.length,
        ...(merged.notFound.length > 0 ? { no_encontrados: merged.notFound, aviso: 'Esos links no están en la lista: no se sumaron. Para agregarlos, mandá la lista entera con accion reemplazar.' } : {}),
        competencia_de: owner.scope === 'PRODUCT' ? 'producto' : 'publicacion',
        ...(owner.scope === 'PRODUCT' ? { compartida_por: owner.publications, aviso_de_alcance: sharedText(owner) } : {}),
        link_app: appLink(ctx, account, id),
      };
    }
    if (args.competencia.some((c) => !c.titulo?.trim())) throw new McpToolError('Falta el título de una publicación.');
    const parsed = competitorsSchema.safeParse(
      args.competencia.map((c) => ({
        title: c.titulo,
        url: c.link ?? '',
        soldQuantity: c.vendidos ?? null,
        sellerName: c.vendedor,
        brand: c.marca,
        listPrice: c.precio_de_lista,
        discountPct: c.descuento_pct,
        installments: c.cuotas_sin_interes,
        freeShipping: c.envio_gratis,
        pieces: c.piezas_que_vende,
        surveyedAt: c.relevado,
        notes: c.notas,
      })),
    );
    if (!parsed.success) throw new McpToolError(parsed.error.issues[0]?.message ?? 'Revisá los datos.');
    const owner = await ctx.db.$transaction((tx) => saveCompetitorsFrom(tx, id, parsed.data, todayIn(account.timezone)));
    return {
      listo: true,
      guardadas: parsed.data.length,
      competencia_de: owner.scope === 'PRODUCT' ? 'producto' : 'publicacion',
      ...(owner.scope === 'PRODUCT' ? { compartida_por: owner.publications, aviso: sharedText(owner) } : {}),
      link_app: appLink(ctx, account, id),
    };
  },
});

// ───────────────────────────── Investigación del producto ─────────────────────────────

async function productTarget(ctx: McpContext, args: { cuenta?: string; publicacion: string }) {
  const { account, id } = await target(ctx, args);
  const pub = await ctx.db.publication.findUniqueOrThrow({
    where: { id },
    select: { productId: true, ownQuestions: true, product: { select: { research: true } } },
  });
  return { account, id, productId: pub.productId, ownQuestions: pub.ownQuestions, research: pub.product.research };
}

const keepOr = (sent: string | undefined, current: string | null | undefined) => (sent === undefined ? (current ?? '') : sent);

const saveManufacturerTool = defineTool({
  name: 'save_manufacturer_info',
  section: ['pipeline', 'productos'],
  title: 'Guardar lo del fabricante',
  description:
    'Guarda el sitio del fabricante, la página del producto y el texto del fabricante, en la investigación del producto. Lo comparten todas sus publicaciones. Lo que no se manda queda como está; vacío lo borra. Solo datos reales que te pasó la persona; nunca precios ni costos del proveedor. Los archivos se suben desde la app.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    sitio: z.string().optional().describe('El sitio del fabricante, con https://.'),
    pagina_del_producto: z.string().optional().describe('La página de este producto en el sitio del fabricante, con https://.'),
    texto: z.string().optional().describe('Lo que dice el fabricante: descripción, ficha técnica.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id, productId, research: r } = await productTarget(ctx, args);
    const parsed = manufacturerSchema.safeParse({
      site: keepOr(args.sitio, r?.manufacturerSite),
      productUrl: keepOr(args.pagina_del_producto, r?.manufacturerProductUrl),
      text: keepOr(args.texto, r?.manufacturerText),
    });
    if (!parsed.success) throw new McpToolError(parsed.error.issues[0]?.message ?? 'Revisá los datos.');
    const { site, productUrl, text } = parsed.data;
    await updateResearch(ctx.db, {
      productId,
      userId: ctx.userId,
      data: { manufacturerSite: site, manufacturerProductUrl: productUrl, manufacturerText: text },
    });
    return { listo: true, link_app: appLink(ctx, account, id) };
  },
});

const saveClarificationsTool = defineTool({
  name: 'save_image_clarifications',
  section: ['pipeline', 'productos'],
  title: 'Guardar las aclaraciones para las imágenes',
  description:
    'Guarda las aclaraciones para las imágenes del producto: modelos compatibles, confusiones habituales y lo que tiene que quedar claro. Son del producto: las comparten todas sus publicaciones. Reemplaza el texto entero. Se escribe en Markdown simple: **negrita**, _cursiva_, listas con "- " o "1. ". Usá solo datos de la ficha o que te dio la persona.',
  input: z.object({ cuenta: accountArg, publicacion: publicationArg, texto: z.string().describe('Vacío lo borra.') }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id, productId } = await productTarget(ctx, args);
    await updateResearch(ctx.db, { productId, userId: ctx.userId, data: { clarifications: markdownToRichText(args.texto) } });
    return { listo: true, link_app: appLink(ctx, account, id) };
  },
});

const saveKnowledgeTool = defineTool({
  name: 'save_store_knowledge',
  section: ['pipeline', 'productos'],
  title: 'Guardar lo que sabe la tienda del producto',
  description:
    'Guarda lo que sabe la tienda del producto: contexto, preguntas frecuentes, condiciones que pueden surgir y sus aclaraciones. Es del producto: lo comparten todas sus publicaciones, y lo usan las respuestas a los compradores y la descripción. Reemplaza el texto entero: si querés sumar algo, leé antes lo que hay con get_publication. Se escribe en Markdown simple: **negrita**, _cursiva_, listas con "- " o "1. ". Usá solo lo que te dijo la persona.',
  input: z.object({ cuenta: accountArg, publicacion: publicationArg, texto: z.string().max(50_000).describe('Vacío lo borra.') }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id, productId } = await productTarget(ctx, args);
    await updateResearch(ctx.db, { productId, userId: ctx.userId, data: { storeKnowledge: markdownToRichText(args.texto) } });
    return { listo: true, link_app: appLink(ctx, account, id) };
  },
});

const savePublicationQaTool = defineTool({
  name: 'save_publication_qa',
  section: TRAIN_BOT,
  title: 'Guardar las preguntas frecuentes y las reglas de la publicación',
  description:
    'Guarda el paso Preguntas y respuestas de la publicación: las preguntas frecuentes con la respuesta de la tienda, y las reglas de cuándo responde Claude y cuándo una persona. Son de esta publicación, no del producto, y las lee la IA que responde a los compradores. Lo que no se manda queda como está; vacío lo borra. Reemplaza cada texto entero: si querés sumar algo, leé antes lo que hay con get_publication. Se escribe en Markdown simple: **negrita**, _cursiva_, listas con "- " o "1. ". Usá solo lo que te dijo la persona. Si Claude responde solo se prende y se apaga con set_auto_answer.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    preguntas_frecuentes: z.string().max(50_000).optional().describe('Cada pregunta con su respuesta.'),
    reglas: z.string().max(50_000).optional().describe('Qué preguntas responde Claude y cuáles deja para una persona.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    if (args.preguntas_frecuentes === undefined && args.reglas === undefined) throw new McpToolError('Mandá las preguntas frecuentes, las reglas o las dos.');
    const html = (md: string | undefined) => (md === undefined ? undefined : (markdownToRichText(md) ?? ''));
    try {
      await saveQaTexts(ctx.db, { accountId: account.id, publicationId: id, faq: html(args.preguntas_frecuentes), rules: html(args.reglas) });
    } catch (e) {
      if (e instanceof QaError || e instanceof ResearchError) throw new McpToolError(e.message);
      throw e;
    }
    return { listo: true, link_app: appLink(ctx, account, id) };
  },
});

const setAutoAnswerTool = defineTool({
  name: 'set_auto_answer',
  section: ['pipeline', 'publicaciones'],
  title: 'Prender o apagar que Claude responda solo',
  description:
    'Prende o apaga "Responder solo" en una o varias publicaciones: con eso prendido, Claude manda sola la respuesta a las preguntas de los compradores cuando está seguro, después de la espera mínima de la cuenta, y deja para una persona las que no. Es lo mismo que el interruptor del paso Preguntas y respuestas. En una familia, vale para todas sus medidas. No sube nada al canal. Antes de prenderlo, mostrale a la persona en qué publicaciones y esperá que confirme.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.array(z.string().min(1)).min(1).max(100).describe('Código del canal (MLA...), SKU o id de cada publicación. Hasta 100.'),
    prendido: z.boolean().describe('true = Claude responde solo; false = las respuestas las manda una persona.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const listas: { publicacion: string; codigo: string | null; titulo: string | null; medidas_de_la_familia: number; aviso?: string }[] = [];
    const no_encontradas: { publicacion: string; motivo: string }[] = [];
    const seen = new Set<string>();
    for (const ref of args.publicaciones) {
      let id: string;
      try {
        id = await resolvePublication(ctx, account.id, ref);
      } catch (e) {
        if (!(e instanceof McpToolError)) throw e;
        no_encontradas.push({ publicacion: ref, motivo: e.message });
        continue;
      }
      if (seen.has(id)) continue;
      const members = await familyMemberIds(ctx.db, id);
      members.forEach((m) => seen.add(m));
      await setAutoAnswer(ctx.db, { accountId: account.id, publicationId: id, on: args.prendido });
      const p = await ctx.db.publication.findUniqueOrThrow({
        where: { id },
        select: { externalId: true, title: true, store: { select: { channel: { select: { kind: true, name: true } } } } },
      });
      // Por qué todavía no responde, aunque esté prendido: lo mismo que avisa la pantalla.
      const aviso = !args.prendido
        ? undefined
        : !getChannelQuestions(p.store.channel.kind)
          ? `Todavía no se pueden responder preguntas de ${p.store.channel.name} desde la app.`
          : !p.externalId
            ? `Empieza cuando la publicación esté en ${p.store.channel.name}.`
            : undefined;
      listas.push({ publicacion: ref, codigo: p.externalId, titulo: p.title, medidas_de_la_familia: members.length, ...(aviso ? { aviso } : {}) });
    }
    if (listas.length === 0) throw new McpToolError(`No se cambió ninguna. ${no_encontradas.map((n) => `${n.publicacion}: ${n.motivo}`).join(' ')}`);
    return {
      listo: true,
      claude_responde_solo: args.prendido,
      cambiadas: listas,
      ...(no_encontradas.length > 0 ? { no_encontradas } : {}),
    };
  },
});

const setMainSaleOptionTool = defineTool({
  name: 'set_main_sale_option',
  section: ['pipeline', 'publicaciones'],
  title: 'Elegir la opción de venta principal de una medida',
  description:
    'Cuando el canal vende la misma medida en varias publicaciones, cada una con su forma de cobro y su precio (opciones de venta), una es la principal: la que se trabaja en el pipeline. Esta herramienta elige otra. Si la principal vieja tenía el trabajo del pipeline, pasa a la nueva con su contenido: el paso, el título, la descripción, los precios decididos y la competencia; lo que tenía la nueva queda en la vieja. Queda en el registro de las dos. No sube nada al canal. get_publication muestra las opciones de cada medida. Antes de cambiarla, mostrale a la persona cuál queda como principal y esperá que confirme.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg.describe('Cualquier opción de venta de la medida: su código del canal, su link o su id.'),
    principal: z.string().min(1).describe('La opción que queda como principal: su código del canal, su link o su id.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const mainId = await resolvePublication(ctx, account.id, args.principal);
    try {
      const r = await setMainOption(ctx.db, { accountId: account.id, publicationId: id, mainId, userId: ctx.userId, reason: 'Se eligió desde Claude.' });
      const options = await loadSaleOptions(ctx.db, mainId);
      return {
        listo: true,
        cambio: r.changed,
        ...(r.changed ? { principal_anterior: r.from, principal_nueva: r.to } : { aviso: 'Ya era la principal.' }),
        opciones: options?.options.map((o) => ({ codigo: o.externalId, forma_de_cobro: o.planLabel, principal: o.main })) ?? [],
        link_app: appLink(ctx, account, mainId),
      };
    } catch (e) {
      if (e instanceof SaleOptionError) throw new McpToolError(e.message);
      throw e;
    }
  },
});

const saveQuestionsTool = defineTool({
  name: 'save_buyer_questions',
  section: ['pipeline', 'productos'],
  title: 'Guardar las preguntas de los compradores',
  description:
    'Guarda las preguntas de los compradores que te pegó la persona, tal como vienen. Las de la publicación propia quedan solo en esta publicación; las de la competencia son del producto y las comparten todas sus publicaciones. Lo que no se manda queda como está; vacío lo borra.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    propia: z.string().optional().describe('Las preguntas que recibió esta publicación.'),
    competencia: z.string().optional().describe('Las preguntas de las publicaciones de la competencia.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id, productId, ownQuestions, research: r } = await productTarget(ctx, args);
    const parsed = questionsSchema.safeParse({
      own: keepOr(args.propia, ownQuestions),
      competitors: keepOr(args.competencia, r?.competitorQuestions),
    });
    if (!parsed.success) throw new McpToolError(parsed.error.issues[0]?.message ?? 'Revisá los datos.');
    await ctx.db.$transaction((tx) =>
      saveQuestions(tx, { productId, publicationId: id, userId: ctx.userId, own: parsed.data.own, competitors: parsed.data.competitors }),
    );
    return { listo: true, link_app: appLink(ctx, account, id) };
  },
});

const KIND = { dolores: 'PAIN', objeciones: 'OBJECTION' } as const;

const saveInsightsTool = defineTool({
  name: 'save_buyer_insights',
  section: ['pipeline', 'productos'],
  title: 'Guardar dolores u objeciones',
  description: `Agrega a la lista de dolores o de objeciones de los compradores, o la reemplaza entera, hasta ${MAX_INSIGHTS} por lista. Son del producto: las comparten todas sus publicaciones. Cada ítem es una frase corta. Tienen que salir de las preguntas guardadas o de lo que te dijo la persona, no de suposiciones. Para reemplazar, confirmalo con la persona antes.`,
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    lista: z.enum(['dolores', 'objeciones']),
    accion: z.enum(['agregar', 'reemplazar']).describe('agregar suma al final; reemplazar cambia la lista entera, y una lista vacía la borra.'),
    items: z.array(z.string()).max(MAX_INSIGHTS),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id, productId } = await productTarget(ctx, args);
    const kind = KIND[args.lista];
    if (args.accion === 'reemplazar') {
      await ctx.db.$transaction((tx) => replaceInsights(tx, { productId, kind, texts: args.items }));
    } else {
      if (args.items.length === 0) throw new McpToolError('Falta al menos un ítem.');
      await ctx.db.$transaction(async (tx) => {
        for (const text of args.items) await addInsight(tx, { productId, kind, text });
      });
    }
    const list = await ctx.db.buyerInsight.findMany({ where: { productId, kind }, orderBy: { position: 'asc' }, select: { text: true } });
    return { listo: true, [args.lista]: list.map((i) => i.text), link_app: appLink(ctx, account, id) };
  },
});

// ───────────────────────────── Datos de catálogo ─────────────────────────────

const saveCatalogTool = defineTool({
  name: 'save_catalog_data',
  section: ['pipeline', 'publicaciones'],
  title: 'Guardar los datos de catálogo',
  description:
    'Carga los datos de catálogo de la publicación: los campos del formulario del canal para su categoría, por ejemplo "Tipo de embrague" o "Incluye disco". Antes miralos en get_publication, en datos_de_catalogo: cada campo dice su tipo, sus opciones y lo cargado. Los de tipo opción y sí o no solo aceptan sus opciones; los de texto aceptan cualquier texto y sus sugerencias son las que usa el canal. Marca, número de pieza y origen salen de la ficha: se cambian con update_product_info. En una familia, valores va a todas las medidas; los campos que cambian con la medida, como el diámetro externo, van en por_medida. Lo que no se manda queda como está; null o vacío lo borra en la app y lo deja para borrar en el canal: push_catalog_data lo borra allá y, si el canal no lo borra, dice por qué. Usá solo datos de la ficha, del fabricante o que te dio la persona, nunca supuestos.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    categoria: z
      .string()
      .nullable()
      .optional()
      .describe('Para cambiar la categoría: su código o su nombre. Sirve el código de cualquier categoría del canal, por ejemplo MLA458790: si la app todavía no la tiene, la lee del canal, revisa que exista y que no tenga subcategorías, y trae los campos de su formulario. Para resolver el aviso de categoría distinta, mandá la del canal (usar_la_del_canal en get_publication). null vuelve a la que le toca por el tipo de producto. Si el tipo no tiene una, hay que elegirla antes de cargar los campos.'),
    valores: z
      .record(z.string(), z.union([z.string(), z.array(z.string()), z.null()]))
      .optional()
      .describe('Por campo, con su código (por ejemplo CLUTCH_TYPE) o su nombre: el valor. Los de varios valores aceptan una lista. Los números con unidad van con la unidad, por ejemplo "76.5 mm".'),
    por_medida: z
      .array(
        z.object({
          medida: z.string().min(1).describe('La medida de la familia, como en la ficha, por ejemplo "-0,30".'),
          valores: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()])),
        }),
      )
      .max(30)
      .optional()
      .describe('En una familia, los campos que cambian con la medida: el valor de cada medida. Sirve para cualquier campo, por ejemplo el diámetro externo o la sobremedida. Se guarda solo en esa medida, en su publicación y en sus opciones de venta, sea o no la principal de la familia. Si la medida todavía no tiene su publicación (un producto sin publicar con una sola publicación y varias medidas en la ficha), los valores quedan guardados en el producto, por medida de la ficha, y pasan solos a cada publicación cuando create_publication, add_family_measure o create_in_channel crean las medidas; get_publication los muestra en por_medida_pendientes_de_la_familia; create_in_channel y push_catalog_data mandan a cada una el suyo. Si una medida no es de la familia, no se guarda nada y lo dice.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const values = args.valores ?? {};
    if (args.categoria === undefined && Object.keys(values).length === 0 && !args.por_medida?.length) {
      throw new McpToolError('Mandá una categoría, al menos un valor o los valores por medida.');
    }
    // Las medidas, antes de guardar nada: si alguna no está en la familia, no se guarda.
    const perMeasure: { id: string; values: Record<string, string | string[] | null> }[] = [];
    const savedIn: { medida: string; publicaciones: string[] }[] = [];
    // Las medidas de la ficha que todavía no tienen su publicación: quedan guardadas en el producto, por medida.
    const waiting: { measure: string; values: Record<string, string | string[] | null> }[] = [];
    if (args.por_medida?.length) {
      const family = await familyOf(ctx.db, id);
      const p = await ctx.db.publication.findUniqueOrThrow({ where: { id }, select: { product: { select: { variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } } } });
      const measures = measuresOf(p.product.variants);
      const norm = (x: string) => x.replace(/\s+/g, '').replace(/,/g, '.').replace(/mm$/i, '').toLowerCase();
      for (const m of args.por_medida) {
        const measure = measures.find((x) => norm(x.label) === norm(m.medida));
        if (!measure) throw new McpToolError(`La ficha no tiene la medida «${m.medida}». Tiene ${measures.map((x) => x.label).join(', ') || 'ninguna'}. No se guardó nada.`);
        // Todas las publicaciones de esa medida: la de la medida y sus opciones de venta, primero la de la medida.
        const own = family ? family.members.filter((x) => x.variantKey === measure.key).sort((a, b) => Number(a.mainOptionId !== null) - Number(b.mainOptionId !== null)) : [];
        if (own.length === 0) {
          waiting.push({ measure: measure.label, values: m.valores });
          continue;
        }
        for (const member of own) perMeasure.push({ id: member.id, values: m.valores });
        savedIn.push({ medida: measure.label, publicaciones: own.map((x) => x.externalId ?? x.id) });
      }
    }
    if (args.categoria !== undefined || Object.keys(values).length > 0) await saveCatalogData(ctx.db, { publicationId: id, category: args.categoria, values });
    for (const m of perMeasure) await saveCatalogData(ctx.db, { publicationId: m.id, values: m.values, onlyThis: true });
    const pendingSaved = waiting.length > 0 ? await savePendingByMeasure(ctx.db, { publicationId: id, entries: waiting }) : [];
    return {
      listo: true,
      // En qué publicaciones quedó lo de cada medida: la de la medida y sus opciones de venta.
      ...(savedIn.length > 0 ? { guardado_por_medida: savedIn } : {}),
      ...(pendingSaved.length > 0
        ? {
            por_medida_pendientes_de_la_familia: {
              medidas: pendingSaved.map((x) => x.measure),
              aviso: 'Esas medidas todavía no tienen su publicación: los valores quedaron guardados en el producto, por medida de la ficha. Pasan solos a cada publicación cuando se crean las medidas (create_publication, add_family_measure o create_in_channel).',
            },
          }
        : {}),
      datos_de_catalogo: catalogForClaude(await loadCatalogData(ctx.db, id)),
      link_app: appLink(ctx, account, id),
    };
  },
});

const saveCatalogBulkTool = defineTool({
  name: 'save_catalog_values',
  section: ['pipeline', 'publicaciones'],
  title: 'Guardar datos de catálogo en varias publicaciones',
  description:
    'Carga los mismos datos de catálogo en varias publicaciones de una sola vez: en una lista de publicaciones, o en todas las publicaciones de un producto con sus opciones de venta. Por ejemplo, la marca de la correa en todas las formas de cobro de un kit. Es save_catalog_data para muchas: los mismos campos y las mismas reglas, y se guarda en cada publicación pedida, sin pasar a las demás de su familia. La respuesta es corta: por publicación, si quedó o por qué no. Lo que no se manda queda como está; null lo borra en la app y lo deja para borrar en el canal. No sube nada: después, push_catalog_data. Para ver el formulario de una categoría, get_publication. Usá solo datos de la ficha, del fabricante o que te dio la persona, nunca supuestos.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.array(z.string().min(1)).min(1).max(100).optional().describe('Las publicaciones: su id en la app, su código en el canal o su link, hasta 100.'),
    producto: z.string().min(1).max(200).optional().describe('En lugar de la lista: un producto, por su id, su número de pieza, un SKU o el código de una de sus publicaciones. Van todas sus publicaciones que no están eliminadas, con sus opciones de venta.'),
    valores: z
      .record(z.string(), z.union([z.string(), z.array(z.string()), z.null()]))
      .describe('Por campo, con su código (por ejemplo TIMING_BELTS_BRAND) o su nombre: el valor, el mismo para todas.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    if (Object.keys(args.valores).length === 0) throw new McpToolError('Mandá al menos un valor.');
    if (!args.publicaciones && !args.producto) throw new McpToolError('Decí en cuáles: con publicaciones o con producto.');
    const out: { publicacion: string; resultado: 'guardado' | 'no_se_pudo'; motivo?: string }[] = [];
    const targets: { id: string; code: string }[] = [];
    if (args.producto) {
      const product = await ctx.db.$transaction((tx) => findProduct(tx, account.id, args.producto!));
      const pubs = await ctx.db.publication.findMany({ where: { productId: product.id, channelStatus: { not: 'DELETED' } }, orderBy: { createdAt: 'asc' }, select: { id: true, externalId: true } });
      for (const p of pubs) targets.push({ id: p.id, code: p.externalId ?? p.id });
    }
    for (const ref of args.publicaciones ?? []) {
      try {
        const id = await resolvePublication(ctx, account.id, ref);
        if (!targets.some((t) => t.id === id)) targets.push({ id, code: ref });
      } catch (e) {
        if (!(e instanceof McpToolError)) throw e;
        out.push({ publicacion: ref, resultado: 'no_se_pudo', motivo: e.message });
      }
    }
    for (const t of targets) {
      try {
        // Solo en esta: la lista dice exactamente cuáles.
        await saveCatalogData(ctx.db, { publicationId: t.id, values: args.valores, onlyThis: true });
        out.push({ publicacion: t.code, resultado: 'guardado' });
      } catch (e) {
        if (!(e instanceof CatalogError)) throw e;
        out.push({ publicacion: t.code, resultado: 'no_se_pudo', motivo: e.message });
      }
    }
    const saved = out.filter((x) => x.resultado === 'guardado').length;
    return { guardadas: saved, no_se_pudo: out.length - saved, publicaciones: out, ...(saved > 0 ? { como_sigue: 'Quedaron en Por subir: push_catalog_data las manda al canal, con la confirmación de la persona.' } : {}) };
  },
});

// ───────────────────────────── Ficha técnica y contenido del kit ─────────────────────────────

async function sheetResult(ctx: McpContext, account: AccountRef, productId: string, publicationId: string) {
  const state = await technicalSheetState(ctx.db, account.id, productId);
  return {
    ficha_tecnica: state.specs.map((s) => ({ nombre: s.name, valor: s.value })),
    datos_cargados: state.specs.length,
    ...(state.minimum !== null ? { minimo_del_estandar: state.minimum } : {}),
    campos_esperados_por_el_tipo:
      state.expected.length > 0
        ? state.expected
        : state.family
          ? `El tipo de producto «${state.family}» no tiene campos esperados en los canales de la cuenta.`
          : 'El producto no tiene tipo cargado: sin tipo no hay campos esperados.',
    link_app: appLink(ctx, account, publicationId),
  };
}

const saveTechnicalSheetTool = defineTool({
  name: 'save_technical_sheet',
  section: ['productos', 'pipeline'],
  title: 'Cargar la ficha técnica',
  description: `Carga o corrige la ficha técnica del producto: datos técnicos como nombre y valor con su unidad, por ejemplo «Diámetro del cilindro: 83,00 mm». Es la que cuenta en el puntaje como «Ficha técnica completa». Es del producto: la comparten todas sus publicaciones. completar cambia los datos que tienen el mismo nombre y suma los nuevos; un valor vacío borra ese dato. reemplazar cambia la ficha técnica entera: confirmalo con la persona antes. Hasta ${MAX_SPECS} datos. Usá solo datos de la ficha, del fabricante o que te dio la persona, nunca supuestos, calculados ni de memoria. La respuesta trae los campos esperados para la familia del producto en cada canal y cuáles faltan.`,
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    accion: z
      .enum(['completar', 'reemplazar'])
      .default('completar')
      .describe('completar cambia o suma dato por dato; reemplazar cambia la ficha técnica entera.'),
    datos: z
      .array(
        z.object({
          nombre: z.string().min(1).describe('Por ejemplo "Diámetro del cilindro".'),
          valor: z.string().nullable().describe('Con su unidad, por ejemplo "83,00 mm". Vacío o null borra ese dato.'),
        }),
      )
      .max(MAX_SPECS),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id, productId } = await productTarget(ctx, args);
    if (args.accion === 'completar' && args.datos.length === 0) throw new McpToolError('Mandá al menos un dato.');
    let wanted: { name: string; value: string }[] = [];
    await ctx.db.$transaction(async (tx) => {
      const product = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { specs: true } });
      const specs = mergeSpecs(
        parseNameValueList(product.specs),
        args.datos.map((d) => ({ name: d.nombre, value: d.valor })),
        args.accion === 'reemplazar' ? 'replace' : 'merge',
      );
      await writeContentField(tx, { productId, publicationId: null }, 'specs', specs);
      wanted = specs;
    });
    const result = await sheetResult(ctx, account, productId, id);
    // Si lo guardado no es lo pedido, no se da por hecho.
    const key = (list: { nombre?: string; name?: string; valor?: string; value?: string }[]) => list.map((x) => `${x.nombre ?? x.name}=${x.valor ?? x.value}`).sort().join('|');
    if (key(result.ficha_tecnica) !== key(wanted)) throw new McpToolError('La ficha técnica no quedó como se pidió: no se guardó el cambio. Avisá, es un error de la app.');
    const piece = await solePiece(ctx.db as never, productId);
    return {
      listo: true,
      ...(piece ? { es_un_combo_de_una_pieza: 'Su ficha técnica parte de la de su pieza: lo que cambiaste vale solo para el combo, y lo que se corrija en la pieza le sigue llegando.' } : {}),
      ...result,
    };
  },
});

const MAX_KIT = 5000;

const saveKitContentsTool = defineTool({
  name: 'save_kit_contents',
  section: ['productos', 'pipeline'],
  title: 'Cargar el contenido del kit',
  description: `Carga qué trae la caja del producto, por ejemplo «4 pistones, 4 juegos de aros, 4 pernos, 8 seguros». Es la que cuenta en el puntaje como «Contenido del kit declarado». Es del producto: la comparten todas sus publicaciones. Reemplaza el texto entero; vacío lo borra. Usá solo datos confirmados: de la ficha, del fabricante o que te dio la persona, nunca supuestos.`,
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    contenido: z.string().max(MAX_KIT).describe('Qué trae la caja, con cantidades. Vacío lo borra.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id, productId } = await productTarget(ctx, args);
    const text = args.contenido.replace(/\r\n?/g, '\n').trim();
    await ctx.db.$transaction((tx) => writeContentField(tx, { productId, publicationId: null }, 'kitContents', text || null));
    return { listo: true, contenido_del_kit: text || null, link_app: appLink(ctx, account, id) };
  },
});

// ───────────────────────────── Título ─────────────────────────────

const saveSeedsTool = defineTool({
  name: 'save_title_seeds',
  section: 'pipeline',
  title: 'Guardar semillas',
  description:
    'Guarda las semillas del paso Título: lo que se escribe en el buscador del canal para ver qué completa. Reemplaza las que había, hasta 20.',
  input: z.object({ cuenta: accountArg, publicacion: publicationArg, semillas: z.array(z.string()).min(1).max(20) }),
  readOnly: false,
  destructive: false,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const seeds = await ctx.db.$transaction((tx) => saveSeeds(tx, id, args.semillas));
    return { listo: true, semillas: seeds, link_app: appLink(ctx, account, id) };
  },
});

const saveSuggestionsTool = defineTool({
  name: 'save_search_suggestions',
  section: 'pipeline',
  title: 'Guardar sugerencias del buscador',
  description:
    'Guarda lo que completó el buscador del canal para una semilla, con la fecha de hoy. Solo sugerencias reales que la persona copió del buscador: nunca inventadas ni supuestas. Sirven para todas las publicaciones de la cuenta con la misma semilla.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    semilla: z.string().min(1).describe('La semilla, por ejemplo "kit embrague gol".'),
    se_escribio: z.string().optional().describe('Lo que se escribió en el buscador, si fue la semilla más una letra. Sin mandar, es la semilla.'),
    sugerencias: z.array(z.string()).min(1).max(200).describe('Las sugerencias, en el orden del buscador.'),
  }),
  readOnly: false,
  destructive: false,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const pub = await ctx.db.publication.findUniqueOrThrow({ where: { id }, select: { store: { select: { channelId: true } } } });
    const suggestions = parsePastedSuggestions(args.sugerencias.join('\n'));
    if (suggestions.length === 0) throw new McpToolError('Falta al menos una sugerencia.');
    const clean = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
    await saveSuggestions(ctx.db, {
      accountId: account.id,
      channelId: pub.store.channelId,
      seed: clean(args.semilla),
      query: clean(args.se_escribio ?? args.semilla),
      suggestions,
      source: 'MANUAL',
      publicationId: id,
    });
    return { listo: true, guardadas: suggestions.length, link_app: appLink(ctx, account, id) };
  },
});

const STATUS = { usar: 'use', descartar: 'discard', sin_marcar: null } as const;

const setWordsTool = defineTool({
  name: 'set_title_words',
  section: 'pipeline',
  title: 'Tildar palabras',
  description:
    'Marca palabras del mapa de palabras del paso Título como para usar o para descartar, o les saca la marca. Solo palabras que están en el mapa (get_title_workspace).',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    palabras: z.array(z.string().min(1)).min(1).max(100),
    estado: z.enum(['usar', 'descartar', 'sin_marcar']),
  }),
  readOnly: false,
  destructive: false,
  async run(ctx, args) {
    const { account, id, tc } = await titleTarget(ctx, args);
    const inMap = new Map(tc.words.map((w) => [w.key, w.word]));
    const found = args.palabras.filter((w) => inMap.has(wordKey(w)));
    const missing = args.palabras.filter((w) => !inMap.has(wordKey(w)));
    if (found.length === 0) throw new McpToolError(`Ninguna de esas palabras está en el mapa: ${missing.join(', ')}.`);
    await ctx.db.$transaction(async (tx) => {
      for (const w of found) await setWordStatus(tx, id, w, STATUS[args.estado]);
    });
    return {
      listo: true,
      marcadas: found.map((w) => inMap.get(wordKey(w))),
      ...(missing.length > 0 ? { no_estan_en_el_mapa: missing } : {}),
      link_app: appLink(ctx, account, id),
    };
  },
});

const setMainSearchesTool = defineTool({
  name: 'set_main_searches',
  section: 'pipeline',
  title: 'Elegir búsquedas principales',
  description: `Elige las búsquedas principales del paso Título, hasta ${MAX_MAIN_SEARCHES}: las que se usan para medir la posición antes y después. Reemplaza las que había.`,
  input: z.object({ cuenta: accountArg, publicacion: publicationArg, busquedas: z.array(z.string()).max(MAX_MAIN_SEARCHES) }),
  readOnly: false,
  destructive: false,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const searches = await ctx.db.$transaction((tx) => setMainSearches(tx, id, args.busquedas));
    return { listo: true, busquedas_principales: searches, link_app: appLink(ctx, account, id) };
  },
});

const savePositionTool = defineTool({
  name: 'save_search_position',
  section: 'pipeline',
  title: 'Cargar una posición',
  description: `Guarda en qué página y posición aparece la publicación al buscar algo, con la fecha de hoy. Sin página: no aparece en las primeras ${MAX_PAGES}. Solo datos reales que te pasó la persona.`,
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    busqueda: z.string().min(1),
    pagina: z.number().int().min(1).max(MAX_PAGES).nullable().describe(`De 1 a ${MAX_PAGES}, o null si no aparece.`),
    posicion: z.number().int().min(1).max(100).nullable().optional().describe('La posición dentro de la página.'),
  }),
  readOnly: false,
  destructive: false,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    await savePosition(ctx.db, { publicationId: id, query: args.busqueda, page: args.pagina, position: args.posicion ?? null, source: 'MANUAL' });
    return { listo: true, link_app: appLink(ctx, account, id) };
  },
});

const decideLockTool = defineTool({
  name: 'decide_title_lock',
  section: 'pipeline',
  title: 'Decidir sobre el título bloqueado',
  description:
    'Para un título bloqueado por ventas, en el paso Título: mantener el título (completa el paso sin cambios y pasa a Imágenes) o probar el título nuevo en la copia con cuotas (sigue en el paso). deshacer quita la decisión de probar en la copia. Confirmalo con la persona antes.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    decision: z.enum(['mantener', 'probar_en_copia', 'deshacer']),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const decision = args.decision === 'mantener' ? 'KEEP' : args.decision === 'probar_en_copia' ? 'TRY_IN_COPY' : null;
    await ctx.db.$transaction((tx) => decideLock(tx, { publicationId: id, decision, userId: ctx.userId }));
    return { listo: true, ...(await stateOf(ctx, account, id)) };
  },
});

const saveProposalsTool = defineTool({
  name: 'save_title_proposals',
  section: 'pipeline',
  title: 'Guardar propuestas de título',
  description: `Guarda hasta ${MAX_PROPOSALS} propuestas de título con su motivo, para que la persona las vea y elija en el paso Título de la app. Reemplazan las que había. Chequealas antes con check_title.`,
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    propuestas: z
      .array(z.object({ titulo: z.string().min(1), motivo: z.string().describe('Por qué este título, en una frase.') }))
      .min(1)
      .max(MAX_PROPOSALS),
  }),
  readOnly: false,
  destructive: false,
  async run(ctx, args) {
    const { account, id, tc } = await titleTarget(ctx, args);
    const saved = await ctx.db.$transaction((tx) =>
      saveProposals(
        tx,
        id,
        args.propuestas.map((p) => ({ title: p.titulo, reason: p.motivo })),
      ),
    );
    const usable = tc.words.filter((w) => w.status === 'use').map((w) => w.word);
    return {
      listo: true,
      propuestas: saved.map((p) => {
        const check = checkTitle(p.title, tc.rules, usable.length > 0 ? { usableWords: usable } : {});
        return { titulo: p.title, se_puede_aprobar: check.errors.length === 0, errores: check.errors, avisos: check.warnings };
      }),
      link_app: appLink(ctx, account, id),
    };
  },
});

const approveTitleTool = defineTool({
  name: 'approve_title',
  section: 'pipeline',
  title: 'Aprobar el título',
  description:
    'Aprueba el título en el paso Título: lo escribe en la publicación (o lo deja para la copia con cuotas si se decidió así) y pasa a Imágenes. No lo sube al canal: eso va con push_titles. Si el canal tiene otro, la respuesta trae aviso y queda una nota automática en la publicación. No deja aprobar un título con errores, ni uno bloqueado sin decidir antes. Confirmalo con la persona antes.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    titulo: z.string().min(1),
    propuesta_elegida: z.string().optional().describe('La propuesta guardada de la que sale el título, si salió de una.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id, tc } = await titleTarget(ctx, args);
    const r = await ctx.db.$transaction((tx) =>
      approveTitle(tx, {
        publicationId: id,
        title: args.titulo,
        aiTitle: args.propuesta_elegida ?? null,
        locked: tc.titleLock.locked,
        rules: tc.rules,
        userId: ctx.userId,
      }),
    );
    // El título queda en la app: al canal va con push_titles. Si no está allá, queda una nota.
    const notPushed = r.outcome === 'WRITTEN' ? await noteTitleNotPushed(ctx.db, { accountId: account.id, publicationId: id, userId: ctx.userId, viaClaude: true, timeZone: account.timezone }) : null;
    return {
      listo: true,
      mensaje: r.outcome === 'COPY' ? 'Título guardado para la copia con cuotas.' : 'Título aprobado y escrito en la publicación.',
      ...(notPushed ? { aviso: `Falta subir el título con push_titles: en el canal sigue «${notPushed.inChannel ?? 'sin título'}». Quedó una nota en la publicación.` } : {}),
      ...(await stateOf(ctx, account, id)),
    };
  },
});

const setTitleTool = defineTool({
  name: 'set_publication_title',
  section: ['pipeline', 'publicaciones'],
  title: 'Poner el título sin aprobarlo',
  description:
    'Pone o corrige el título de una publicación sin aprobarlo y sin mover el paso del pipeline: sirve para cargar un título provisorio o corregir uno. Usa el mismo chequeo que check_title (largo, signos y palabras no permitidas) y no guarda un título con errores. El título es de la publicación, no el nombre del producto. Si la publicación tiene ventas, el canal no deja cambiar el título: eso se decide en el paso Título. Para aprobarlo y pasar a Imágenes, usá approve_title.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    titulo: z.string().min(1).describe('El título nuevo.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id, tc } = await titleTarget(ctx, args);
    const title = args.titulo.trim();
    if (tc.titleLock.locked && tc.publication.title?.trim()) {
      throw new McpToolError(
        'El título está bloqueado porque la publicación tiene ventas: el canal no deja cambiarlo. Para probar uno nuevo, decidí en el paso Título si se prueba en la copia con cuotas (decide_title_lock).',
      );
    }
    const usable = tc.words.filter((w) => w.status === 'use').map((w) => w.word);
    const check = checkTitle(title, tc.rules, usable.length > 0 ? { usableWords: usable } : {});
    if (check.errors.length > 0) throw new McpToolError(`No se guardó: ${check.errors.join(' ')}`);
    const before = tc.publication.title;
    await ctx.db.$transaction((tx) => writeContentField(tx, { productId: tc.publication.productId, publicationId: id }, 'title', title));
    return {
      listo: true,
      antes: before,
      ...(await stateOf(ctx, account, id)),
      caracteres: check.length,
      ...(check.warnings.length > 0 ? { avisos: check.warnings } : {}),
    };
  },
});

// ───────────────────────────── Copiar entre publicaciones ─────────────────────────────

const COPYABLE = {
  competencia: 'la competencia',
  preguntas_propias: 'las preguntas propias',
  busquedas_principales: 'las búsquedas principales',
  semillas: 'las semillas',
  fotos: 'las fotos elegidas, en su orden y con sus medidas',
  clips: 'los clips',
} as const;
type Copyable = keyof typeof COPYABLE;

// Hay clientes que mandan texto donde va una lista o un sí o no. Una lista escrita ("[...]") se lee como lista;
// si no, es un solo valor: los títulos de los pasos llevan comas.
const textAsList = (v: unknown) => {
  if (typeof v !== 'string') return v;
  if (v.trim().startsWith('[')) {
    try {
      return JSON.parse(v);
    } catch {
      // No era una lista escrita: sigue como un solo valor.
    }
  }
  return [v];
};
const textAsBoolean = (v: unknown) => (v === 'true' ? true : v === 'false' ? false : v);

const copyResearchTool = defineTool({
  name: 'copy_publication_data',
  section: ['pipeline', 'publicaciones'],
  title: 'Copiar datos de otra publicación del mismo producto',
  description: `Copia a una publicación los datos que son de cada publicación desde otra del mismo producto, eligiendo qué copiar: ${Object.entries(COPYABLE)
    .map(([k, v]) => `${k} (${v})`)
    .join(', ')}. Lo que se copia reemplaza lo que tenía la de destino; lo que la de origen no tiene no se toca. Las corregidas y las del producto se copian siempre. Las fotos del canal de la otra se copian si esta también las tiene; si esta todavía no está publicada, pasan a ser fotos del producto por su link en el canal, quedan elegidas en el mismo orden y create_in_channel las manda al crear. Las fotos quedan en el borrador hasta que se suben. La ficha y la investigación del producto no hace falta copiarlas: ya las comparten. Confirmalo con la persona antes. Entre productos distintos, solo con permitir_otro_producto: true y solo fotos del paso Fotos: pasos dice de qué pasos del protocolo se copian (sus títulos, "todos" para todos, y "sin paso" para sumar las que no salieron de un paso). Sirve para llevar a un combo las fotos de detalle de la pieza con la que se arma. Cada foto se copia en el Drive a la carpeta del producto de destino, queda allá lista para usar tal cual con su paso del protocolo, elegida en las publicaciones de ese producto en el lugar de su paso, y create_in_channel la manda al crear; una foto ya copiada no se repite. Nunca se copian entre productos los pasos ${OWN_STEPS.map((x) => `"${x}"`).join(' y ')} ni las imágenes con texto, porque dicen cuántas cajas o piezas trae cada uno: cada producto conserva las suyas. mover_fotos pasa al producto de destino fotos que quedaron por error en el de origen (corregida:<id>), de cualquier paso, con su paso del protocolo: dejan de estar en el de origen. La copia y el pase quedan en el registro de la publicación de destino, con el producto del que salieron. El orden final se arma con set_publication_media.`,
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg.describe('La publicación a la que se copia: su id, su código en el canal o su link.'),
    desde: z.string().min(1).describe('La publicación de la que se copia, del mismo producto: su id, su código en el canal o su link.'),
    copiar: z
      .array(z.enum(Object.keys(COPYABLE) as [Copyable, ...Copyable[]]))
      .min(1)
      .optional()
      .describe('Qué copiar. Entre productos distintos, solo "fotos".'),
    permitir_otro_producto: z.preprocess(textAsBoolean, z.boolean().optional()).describe('true para copiar o pasar fotos desde una publicación de otro producto. Sin esto, solo se copia entre publicaciones del mismo producto.'),
    pasos: z
      .preprocess(textAsList, z.array(z.string().min(1)).max(60).optional())
      .describe('Con permitir_otro_producto y "fotos": los pasos del protocolo que se copian, por su título, "todos" para todos, y "sin paso" para las fotos que no salieron de un paso.'),
    mover_fotos: z
      .preprocess(textAsList, z.array(z.string().min(1)).max(60).optional())
      .describe('Con permitir_otro_producto: fotos que quedaron por error en el producto de origen y pasan al de destino, como en get_publication_media (corregida:<id>).'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const fromId = await resolvePublication(ctx, account.id, args.desde);
    if (fromId === id) throw new McpToolError('La publicación de origen y la de destino son la misma.');
    const what = [...new Set(args.copiar ?? [])];
    const move = (args.mover_fotos ?? []).map((f) => f.trim().replace(/^corregida:/, '')).filter(Boolean);
    if (what.length === 0 && move.length === 0) throw new McpToolError('Decí qué copiar, en copiar.');
    if (args.permitir_otro_producto) {
      if (what.some((w) => w !== 'fotos')) throw new McpToolError('Entre productos distintos solo se copian fotos: lo demás es de cada producto.');
      if (what.includes('fotos') && !args.pasos?.length) throw new McpToolError('Decí en pasos de qué pasos del protocolo se copian las fotos, o "todos".');
      try {
        const moved = move.length > 0 ? await movePhotosToProduct(ctx.db, { accountId: account.id, fromPublicationId: fromId, toPublicationId: id, editIds: move, userId: ctx.userId }) : null;
        const copy = what.includes('fotos') ? await copyPhotosToProduct(ctx.db, { accountId: account.id, fromPublicationId: fromId, toPublicationId: id, steps: args.pasos!, userId: ctx.userId }) : null;
        return {
          listo: true,
          desde_el_producto: copy?.fromProduct ?? moved?.fromProduct,
          ...(moved ? { fotos_pasadas: moved.moved.map((m) => ({ foto: `corregida:${m.id}`, paso_del_protocolo: m.step })) } : {}),
          ...(copy
            ? {
                fotos_copiadas: copy.copied.map((c) => ({ foto: `corregida:${c.to}`, copia_de: `corregida:${c.from}`, paso_del_protocolo: c.step })),
                ...(copy.already > 0 ? { ya_estaban_copiadas: copy.already } : {}),
                ...(copy.own.length > 0 ? { no_se_copian_nunca: copy.own, motivo: 'Dicen cuántas cajas o piezas trae cada producto: cada uno conserva las suyas.' } : {}),
              }
            : {}),
          aviso: 'Quedaron en el producto de destino, elegidas en el lugar de su paso. El orden final se arma con set_publication_media y se ve con get_publication_media.',
          link_app: appLink(ctx, account, id),
        };
      } catch (e) {
        if (e instanceof PhotoCopyError || e instanceof PhotoError || e instanceof DriveError) throw new McpToolError(e.message);
        throw e;
      }
    }
    if (move.length > 0 || args.pasos?.length) throw new McpToolError('mover_fotos y pasos son para copiar desde otro producto: hace falta permitir_otro_producto: true.');
    const select = {
      productId: true,
      title: true,
      externalId: true,
      ownQuestions: true,
      titleWork: { select: { seeds: true, mainSearches: true } },
    };
    const [from, to] = await Promise.all([
      ctx.db.publication.findUniqueOrThrow({ where: { id: fromId }, select }),
      ctx.db.publication.findUniqueOrThrow({ where: { id }, select }),
    ]);
    if (from.productId !== to.productId) throw new McpToolError('Solo se copia entre publicaciones del mismo producto. Para llevar fotos del paso Fotos a otro producto, por ejemplo a un combo, va permitir_otro_producto: true con los pasos.');
    // La competencia de cada una: la propia o, si el tipo la comparte, la del producto.
    const [fromOwner, toOwner] = await Promise.all([competitorOwner(ctx.db, fromId), competitorOwner(ctx.db, id)]);
    const fromCompetitors = fromOwner ? await loadCompetitors(ctx.db, fromOwner, COMPETITOR_SELECT) : [];
    const sameList = fromOwner?.scope === 'PRODUCT' && toOwner?.scope === 'PRODUCT';

    const wanted = what;
    const copied: Record<string, unknown> = {};
    const skipped: string[] = [];
    const seeds = Array.isArray(from.titleWork?.seeds) ? (from.titleWork.seeds as string[]) : null;
    const searches = Array.isArray(from.titleWork?.mainSearches) ? (from.titleWork.mainSearches as string[]) : [];
    await ctx.db.$transaction(async (tx) => {
      for (const what of wanted) {
        // Las fotos y los clips se copian después, con las reglas de Organización de multimedia.
        if (what === 'fotos' || what === 'clips') continue;
        if (what === 'competencia') {
          // Con la lista del producto, las dos ya ven la misma: no hay nada que copiar.
          if (sameList) copied.competencia = 'Es la del producto: las dos ya ven la misma lista.';
          else if (fromCompetitors.length === 0) skipped.push(COPYABLE[what]);
          else {
            await saveCompetitorsFrom(tx, id, fromCompetitors.map(storedCompetitor));
            copied.competencia = fromCompetitors.length;
          }
        } else if (what === 'preguntas_propias') {
          if (!from.ownQuestions?.trim()) skipped.push(COPYABLE[what]);
          else {
            await tx.publication.update({ where: { id }, data: { ownQuestions: from.ownQuestions } });
            copied.preguntas_propias = true;
          }
        } else if (what === 'busquedas_principales') {
          if (searches.length === 0) skipped.push(COPYABLE[what]);
          else copied.busquedas_principales = await setMainSearches(tx, id, searches);
        } else if (!seeds || seeds.length === 0) {
          skipped.push(COPYABLE[what]);
        } else {
          copied.semillas = await saveSeeds(tx, id, seeds);
        }
      }
    });
    if (wanted.includes('fotos') || wanted.includes('clips')) {
      try {
        const media = await copyMedia(ctx.db, {
          accountId: account.id,
          fromId,
          toId: id,
          photos: wanted.includes('fotos'),
          clips: wanted.includes('clips'),
          userId: ctx.userId,
        });
        if (media.fotos) copied.fotos = media.fotos;
        else if (wanted.includes('fotos')) skipped.push(COPYABLE.fotos);
        if (media.fotos_que_no_estan_en_esta) copied.fotos_del_canal_de_la_otra_que_esta_no_tiene = media.fotos_que_no_estan_en_esta;
        if (media.fotos_del_canal_que_pasaron_al_producto) {
          copied.fotos_del_canal_que_pasaron_a_fotos_del_producto = media.fotos_del_canal_que_pasaron_al_producto;
          copied.aviso_de_fotos = 'Esta publicación todavía no está en el canal: las fotos del canal de la otra quedaron como fotos del producto y elegidas en el mismo orden. get_publication_media las muestra en para_elegir, del_producto. Al crear la publicación, el canal las toma de su link.';
        }
        if (media.clips) copied.clips = media.clips;
        else if (wanted.includes('clips')) skipped.push(COPYABLE.clips);
      } catch (e) {
        if (e instanceof MediaError || e instanceof VideoError) throw new McpToolError(e.message);
        throw e;
      }
    }
    return {
      listo: Object.keys(copied).length > 0,
      desde: { codigo: from.externalId, titulo: from.title },
      copiado: copied,
      ...(skipped.length > 0 ? { no_se_copio_porque_la_de_origen_no_tiene: skipped } : {}),
      link_app: appLink(ctx, account, id),
    };
  },
});

// ───────────────────────────── Reglas de título ─────────────────────────────

const updateTitleRulesTool = defineTool({
  name: 'update_title_rules',
  section: 'reglas',
  title: 'Editar las reglas de título',
  description:
    'Edita las reglas de título de la cuenta para un canal: largo máximo, signos y palabras no permitidas, y la estructura sugerida por tipo de producto. Lo que no se manda queda como está; las listas reemplazan la lista entera. restablecer vuelve a las reglas del canal. Confirmalo con la persona antes.',
  input: z.object({
    cuenta: accountArg,
    canal: z.string().optional().describe('El canal, por ejemplo "Mercado Libre". Si la cuenta tiene uno solo, se puede omitir.'),
    largo_maximo: z.number().int().nullable().optional().describe('Entre 10 y 500, o null para sin límite.'),
    signos_no_permitidos: z.string().optional().describe('Todos juntos, por ejemplo "!¡*$".'),
    palabras_no_permitidas: z.array(z.string()).max(300).optional(),
    estructuras: z
      .array(z.object({ tipo_de_producto: z.string().describe('Vacío vale para todos los tipos.'), estructura: z.string() }))
      .max(100)
      .optional(),
    restablecer: z.boolean().optional().describe('Borra las reglas de la cuenta y vuelve a las del canal.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const stores = await ctx.db.store.findMany({
      where: { accountId: account.id },
      select: { channel: { select: { id: true, kind: true, name: true } } },
    });
    const channels = [...new Map(stores.map((s) => [s.channel.id, s.channel])).values()];
    const wanted = args.canal?.trim().toLowerCase();
    const channel = wanted
      ? channels.find((c) => c.name.toLowerCase() === wanted || c.kind.toLowerCase() === wanted)
      : channels.length === 1
        ? channels[0]
        : undefined;
    if (!channel) throw new McpToolError(`Decí de qué canal. La cuenta tiene: ${channels.map((c) => c.name).join(', ') || 'ninguno'}.`);

    if (args.restablecer) {
      await ctx.db.titleRuleSet.deleteMany({ where: { accountId: account.id, channelId: channel.id } });
    } else {
      const { rules } = await loadTitleRules(ctx.db, account.id, channel);
      const parsed = titleRulesInputSchema.safeParse({
        maxLength: args.largo_maximo === undefined ? rules.maxLength : args.largo_maximo,
        forbiddenChars: args.signos_no_permitidos ?? rules.forbiddenChars,
        forbiddenWords: args.palabras_no_permitidas ?? rules.forbiddenWords,
        structures: args.estructuras ? args.estructuras.map((s) => ({ family: s.tipo_de_producto, structure: s.estructura })) : rules.structures,
      });
      if (!parsed.success) throw new McpToolError(parsed.error.issues[0]?.message ?? 'Revisá los datos.');
      const data = { ...parsed.data, updatedById: ctx.userId };
      await ctx.db.titleRuleSet.upsert({
        where: { accountId_channelId: { accountId: account.id, channelId: channel.id } },
        update: data,
        create: { ...data, accountId: account.id, channelId: channel.id },
      });
    }
    const { rules, custom } = await loadTitleRules(ctx.db, account.id, channel);
    return {
      listo: true,
      canal: channel.name,
      reglas: {
        largo_maximo: rules.maxLength,
        signos_no_permitidos: rules.forbiddenChars,
        palabras_no_permitidas: rules.forbiddenWords,
        estructuras: rules.structures.map((s) => ({ tipo_de_producto: s.family, estructura: s.structure })),
        son_de_la_cuenta: custom,
      },
    };
  },
});

export const WRITE_TOOLS = [
  saveCatalogBulkTool,
  addToPipelineTool,
  createPublicationTool,
  addFamilyMeasureTool,
  updatePublicationTool,
  moveStepTool,
  removeTool,
  updateProductInfoTool,
  saveCompetitorsTool,
  saveManufacturerTool,
  saveClarificationsTool,
  saveKnowledgeTool,
  savePublicationQaTool,
  setAutoAnswerTool,
  setMainSaleOptionTool,
  saveQuestionsTool,
  saveInsightsTool,
  saveCatalogTool,
  saveTechnicalSheetTool,
  saveKitContentsTool,
  saveSeedsTool,
  saveSuggestionsTool,
  setWordsTool,
  setMainSearchesTool,
  savePositionTool,
  decideLockTool,
  saveProposalsTool,
  approveTitleTool,
  setTitleTool,
  copyResearchTool,
  updateTitleRulesTool,
];
