import { measureText, variantKey } from '@/domain/media';
import { measureKeyOf } from '@/lib/media';
import { loadCompatibilitiesOnCreate, type CompatibilitiesOnCreate } from '@/lib/compatibility-on-create';
import { productChannelCategories } from '@/lib/channel-category';
import { Prisma, type PrismaClient } from '@/generated/prisma/client';
import type { ChannelStatus } from '@/generated/prisma/enums';
import { getChannelAdapter } from '@/channels';
import { CHANNEL_STATUS_LABEL, CLOSE_MAX_TRIES, STATUS_ACTIONS } from '@/domain/channel-status';
import { CatalogError, normalizeText } from '@/domain/catalog-data';
import { channelPhotos, parseMedia, type PhotoRef } from '@/domain/media';
import { channelTextMarks } from '@/lib/text-images/channel-codes';
import { planLabel } from '@/domain/pricing';
import { ensureChannelCategory } from '@/lib/catalog-categories';
import { loadCatalogData, saveCatalogData } from '@/lib/catalog-data';
import { parseNameValueList } from '@/domain/name-value';
import { createChecks, createInChannel, sameChannelFamily } from '@/lib/channel-create';
import { changeStatus, takeOffSale } from '@/lib/channel-status';
import { readOne } from '@/lib/channel-sync';
import { listScoredPublications } from '@/lib/queries/scoring';
import { createSaleOption, SaleOptionCopyError } from '@/lib/sale-option-copy';
import { movePipelineWork } from '@/lib/sale-options';
import { setTaskStatus } from '@/lib/tasks';
import { inheritBeforeClose, inheritPromotionPlan, type InheritStep } from '@/lib/recreate-inherit';

// Recrear un producto en otra categoría. Cuando el canal le cambia la
// categoría a una opción de venta, el producto del canal queda con otro tipo y
// no acepta opciones nuevas. La salida es crear el producto de nuevo en la
// categoría que va, como otro producto del canal, con sus formas de cobro y los
// mismos precios; pasarle el trabajo del pipeline, y recién al final finalizar
// las viejas. Las que el canal no deja finalizar (por ejemplo, en revisión)
// quedan pendientes: la tarea de cada hora lo reintenta y hay una tarea que lo
// avisa. Recibe la base por parámetro para poder probarlo.

type Db = PrismaClient;

export class RecreateError extends Error {}

// Las que siguen en el canal: se finalizan al terminar.
const GONE: ChannelStatus[] = ['CLOSED', 'DELETED', 'UNPUBLISHED'];
// Para el precio sin cuotas de la principal nueva.
const NO_INSTALLMENTS = 0;
// La principal nueva se crea sin cuotas, en el tipo de publicación clásico: las cuotas van en sus opciones.
const MAIN_LISTING_TYPE = 'clasica';

export type OldOption = {
  id: string;
  externalId: string;
  plan: number;
  planLabel: string;
  price: number | null;
  status: ChannelStatus;
  statusLabel: string;
  statusReason: string | null;
  visits: number | null;
  sales: number | null;
  main: boolean;
  // Si se va a poder finalizar al terminar; si no, por qué.
  closeBlocked: string | null;
};

export type RecreatePlan = {
  product: { id: string; name: string };
  channelName: string;
  category: { id: string; name: string; path: string | null };
  // La publicación de la app que se crea en el canal como principal nueva. created: hay que crearla en la app copiando la principal vieja.
  newMain: { id: string | null; title: string | null; categoryNow: string | null; created: boolean };
  old: OldOption[];
  toCreate: { plan: number; label: string; price: number | null; main: boolean }[];
  // Lo que falta antes de poder aplicar, de los controles de crear.
  missing: string[];
  notes: string[];
  // La principal vieja: de ella salen las fotos y el trabajo del pipeline.
  oldMainId: string;
  // Con una sola medida: cuál es, y las demás medidas del producto, que no se tocan.
  measure: { key: string; label: string } | null;
  untouched: { measure: string; codes: string[] }[];
  // La categoría destino no se pidió: se propone la que tiene la mayoría de las opciones activas.
  proposedCategory: string | null;
  // Si ya se había empezado y se cortó: la principal nueva ya creada y sus opciones. Se retoma desde ahí.
  resume: { newMainId: string; externalId: string; existing: { id: string; plan: number; externalId: string }[]; adopted?: boolean } | null;
};

async function load(db: Db, accountId: string, publicationId: string) {
  const pub = await db.publication.findFirst({
    where: { id: publicationId, product: { accountId } },
    select: {
      id: true,
      productId: true,
      storeId: true,
      variantKey: true,
      product: { select: { name: true, variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } },
      store: { select: { channel: { select: { kind: true, name: true } } } },
    },
  });
  if (!pub) throw new RecreateError('La publicación no está en la cuenta.');
  const all = await db.publication.findMany({
    where: { productId: pub.productId, storeId: pub.storeId },
    select: {
      id: true,
      externalId: true,
      title: true,
      familyId: true,
      variantKey: true,
      mainOptionId: true,
      recreatedFromId: true,
      media: true,
      channelStatus: true,
      channelCategory: true,
      installments: true,
      price: true,
      createdAt: true,
      channelCopy: { select: { installments: true, price: true, status: true, statusReason: true, missingSince: true, categoryId: true, variations: true, details: true } },
    },
    orderBy: { createdAt: 'asc' },
  });
  // La medida de cada una: la elegida o, si no hay, la que dice su SKU en el canal. Una importada que nadie tocó
  // no tiene medida elegida, pero su SKU la dice.
  const withMeasure = all.map((p) => ({ ...p, variantKey: measureKeyOf(pub.product.variants, p.channelCopy, p.variantKey) }));
  const mine = withMeasure.find((p) => p.id === pub.id);
  return { pub: { ...pub, variantKey: mine?.variantKey ?? pub.variantKey }, all: withMeasure };
}

/** Qué se va a hacer, sin cambiar nada: las opciones vivas, la categoría destino y qué se crea. */
export type RecreateArgs = {
  accountId: string;
  publicationId: string;
  // Sin categoría, se propone la que tiene la mayoría de las opciones activas del producto.
  categoryId?: string | null;
  // Una sola medida, por su nombre ("STD", "0,50"): se recrean solo sus opciones y las demás no se tocan.
  measure?: string | null;
  allPlans: boolean;
  // Para una medida que en el canal quedó suelta: la publicación de otra medida a cuya familia del canal se suma.
  // Se recrea en su misma categoría, con su característica de variante y su nombre de familia.
  joinFamilyOfId?: string | null;
  // Con joinFamilyOfId, las viejas no se finalizan hasta que se pida.
  closeOld?: boolean;
};

const sameMeasure = (a: string | null | undefined, b: string | null | undefined) => measureText(a) !== null && measureText(a) === measureText(b);

export async function planRecreate(db: Db, args: RecreateArgs): Promise<RecreatePlan> {
  const loaded = await load(db, args.accountId, args.publicationId);
  const { pub } = loaded;
  const everything = loaded.all;
  const channelName = getChannelAdapter(pub.store.channel.kind, pub.store.channel.name).name;
  const isLive = (p: (typeof everything)[number]) => Boolean(p.externalId) && !GONE.includes(p.channelCopy?.status ?? p.channelStatus) && !p.channelCopy?.missingSince;
  // Las medidas del producto, y la pedida.
  const measures = pub.product.variants.length >= 2 ? pub.product.variants.map((v) => ({ key: variantKey(v), label: v.measure ?? v.sku ?? '' })).filter((m): m is { key: string; label: string } => Boolean(m.key)) : [];
  let measure: { key: string; label: string } | null = null;
  const whole = args.measure?.trim().toLowerCase() === 'todas';
  // Sin decir la medida, va la de la publicación pedida: las demás no se tocan.
  if (!args.measure?.trim()) measure = measures.find((m) => m.key === pub.variantKey) ?? null;
  else if (!whole) {
    measure = measures.find((m) => sameMeasure(m.label, args.measure) || m.label.trim().toLowerCase() === args.measure!.trim().toLowerCase()) ?? null;
    if (!measure) throw new RecreateError(`El producto no tiene la medida «${args.measure}».${measures.length ? ` Tiene ${measures.map((m) => m.label).join(', ')}.` : ' No tiene medidas.'}`);
  }
  const all = measure ? everything.filter((p) => p.variantKey === measure!.key) : everything;
  if (!measure && everything.some((p) => p.familyId)) {
    throw new RecreateError(`Este producto tiene medidas en familia: se recrea de a una medida. Pasá la medida${measures.length ? ` (${measures.map((m) => m.label).join(', ')})` : ''}.`);
  }
  const untouched = measure
    ? measures
        .filter((m) => m.key !== measure!.key)
        .map((m) => ({ measure: m.label, codes: everything.filter((p) => p.variantKey === m.key && isLive(p)).map((p) => p.externalId!) }))
        .filter((u) => u.codes.length > 0)
    : [];
  // La categoría destino: la pedida, o la que tiene la mayoría de las opciones activas del producto.
  const groups = await productChannelCategories(db, { productId: pub.productId, storeId: pub.storeId });
  // Para sumarla a la familia de otra medida: en la categoría de esa medida.
  const joinRef = args.joinFamilyOfId ? everything.find((p) => p.id === args.joinFamilyOfId) ?? null : null;
  if (args.joinFamilyOfId) {
    if (!joinRef || !isLive(joinRef)) throw new RecreateError('La publicación de la otra medida tiene que ser del mismo producto y estar viva en el canal.');
    if (!measure) throw new RecreateError('Para sumarla a la familia de otra medida, pasá la medida que quedó suelta.');
    if (joinRef.variantKey === measure.key) throw new RecreateError('La publicación de referencia es de la misma medida: tiene que ser de la otra.');
    if (!args.categoryId?.trim() && joinRef.channelCopy?.categoryId) args = { ...args, categoryId: joinRef.channelCopy.categoryId };
  }
  const proposed = !args.categoryId?.trim() ? (groups[0] ?? null) : null;
  if (!args.categoryId?.trim() && !proposed) throw new RecreateError(`No se sabe en qué categoría están las opciones activas del producto en ${channelName}: pasá la categoría destino.`);
  const categoryId = args.categoryId?.trim() || proposed!.categoryId;
  const inTarget = all.filter((p) => isLive(p) && p.channelCopy?.categoryId === categoryId);
  if (!joinRef && measure && inTarget.length > 0 && inTarget.length === all.filter(isLive).length) {
    throw new RecreateError(`Las opciones de ${measure.label} ya están en esa categoría (${categoryId}): no hay nada que recrear.`);
  }
  let category;
  try {
    category = await ensureChannelCategory(db, { storeId: pub.storeId, kind: pub.store.channel.kind, categoryId });
  } catch (e) {
    if (e instanceof CatalogError) throw new RecreateError(e.message);
    throw e;
  }

  const alive = all.filter((p) => p.externalId && !GONE.includes(p.channelCopy?.status ?? p.channelStatus) && !p.channelCopy?.missingSince);
  // Si una vuelta anterior se cortó: la principal nueva ya está en el canal. Las suyas no son viejas.
  const marked = await resumedMain(db, all, alive);
  // O ya hay una viva en la categoría destino, creada por otro camino, mientras las demás siguen en otra categoría:
  // esa es la nueva. No se crea otra principal ni se la finaliza: se le suman las formas de cobro que le faltan.
  const there = marked ? [] : alive.filter((p) => p.channelCopy?.categoryId === categoryId);
  const elsewhere = alive.filter((p) => p.channelCopy?.categoryId !== categoryId);
  const adopted = !marked && !joinRef && there.length > 0 && elsewhere.length > 0 ? (there.find((p) => (p.channelCopy?.installments ?? p.installments ?? NO_INSTALLMENTS) === NO_INSTALLMENTS) ?? there[0]) : null;
  const resumed = marked ?? adopted;
  const fresh = adopted ? there : resumed ? alive.filter((p) => p.id === resumed.id || p.mainOptionId === resumed.id) : [];
  const live = alive.filter((p) => !fresh.includes(p));
  if (live.length === 0 && !resumed) throw new RecreateError(`El producto no tiene publicaciones vivas en ${channelName}: no hay nada que recrear. Creala con create_in_channel.`);
  const figures = new Map((await listScoredPublications(args.accountId, { productId: pub.productId }, db)).map((r) => [r.id, r]));
  const oldMainId = (adopted ? null : resumed?.recreatedFromId) ?? live.find((p) => !p.mainOptionId)?.id ?? live[0]?.mainOptionId ?? live[0]?.id ?? resumed!.id;
  const old: OldOption[] = live.map((p) => {
    const status = p.channelCopy?.status ?? p.channelStatus;
    const plan = p.channelCopy?.installments ?? p.installments ?? NO_INSTALLMENTS;
    const price = p.channelCopy?.price ?? p.price;
    return {
      id: p.id,
      externalId: p.externalId!,
      plan,
      planLabel: planLabel(plan),
      price: price === null ? null : Number(price),
      status,
      statusLabel: CHANNEL_STATUS_LABEL[status],
      statusReason: p.channelCopy?.statusReason ?? null,
      visits: figures.get(p.id)?.visits ?? null,
      sales: figures.get(p.id)?.sales ?? null,
      main: p.id === oldMainId,
      closeBlocked: STATUS_ACTIONS.close.from.includes(status)
        ? null
        : `Está ${CHANNEL_STATUS_LABEL[status].toLowerCase()}: al final se le pide igual a ${channelName} que la finalice. Si no deja, queda pendiente y la app lo reintenta cada hora.`,
    };
  });

  // La principal nueva: la que se pidió, si no está publicada, o una sin publicar del producto. Si no hay, se crea copiando la vieja.
  const unpublished = all.filter((p) => !p.externalId && !p.mainOptionId);
  const chosen = resumed ?? unpublished.find((p) => p.id === pub.id) ?? unpublished[unpublished.length - 1] ?? null;
  const oldMain = all.find((p) => p.id === oldMainId)!;
  const planOf = (p: (typeof all)[number]) => p.channelCopy?.installments ?? p.installments ?? NO_INSTALLMENTS;
  const existing = fresh.map((p) => ({ id: p.id, plan: planOf(p), externalId: p.externalId! }));
  const mainPrice = old.find((o) => o.plan === NO_INSTALLMENTS)?.price ?? (chosen?.price != null ? Number(chosen.price) : null) ?? old.find((o) => o.main)?.price ?? null;
  const plans = args.allPlans ? [...new Set(old.map((o) => o.plan).filter((p) => p !== NO_INSTALLMENTS))].sort((a, b) => a - b) : [];
  const toCreate = [
    ...(resumed ? [] : [{ plan: NO_INSTALLMENTS, label: planLabel(NO_INSTALLMENTS), price: mainPrice, main: true }]),
    // Al retomar, solo las formas de cobro que la nueva todavía no tiene.
    ...plans.filter((plan) => !existing.some((e) => e.plan === plan)).map((plan) => ({ plan, label: planLabel(plan), price: old.find((o) => o.plan === plan)?.price ?? null, main: false })),
  ];

  const notes: string[] = [];
  const missing: string[] = [];
  if (proposed) {
    const total = groups.reduce((n, g) => n + g.externalIds.length, 0);
    notes.push(`No se pidió categoría: se propone ${category.name} (${category.id}), donde está la mayoría de las opciones activas del producto (${proposed.externalIds.length} de ${total}).`);
  }
  if (measure) {
    notes.push(`Se recrea solo la medida ${measure.label}, con su SKU, como otro producto de ${channelName} en esa categoría. ${untouched.length > 0 ? `No se tocan: ${untouched.map((u) => `${u.measure} (${u.codes.join(', ')})`).join('; ')}.` : 'El producto no tiene otras medidas activas.'}`);
  }
  // Sin fotos elegidas, al aplicar se le copian las de la principal vieja.
  const photosFromOld = !!chosen && !resumed && (parseMedia(chosen.media)?.length ?? 0) === 0;
  if (adopted) {
    notes.push(
      `${adopted.externalId} ya está viva en ${category.name} (${category.id}): se toma como la nueva${measure ? ` de ${measure.label}` : ''}, no se crea otra principal ni se la finaliza. ${toCreate.length > 0 ? `Se le crean ${toCreate.map((t) => t.label.toLowerCase()).join(', ')}` : 'Ya tiene todas sus formas de cobro'}, y después se finalizan las viejas.`,
    );
  } else if (resumed) {
    notes.push(
      `Ya se había empezado: la nueva ${resumed.externalId} está en ${channelName}${existing.length > 1 ? ` con ${existing.length} formas de cobro` : ''}. Se retoma: ${toCreate.length > 0 ? `se crean ${toCreate.map((t) => t.label.toLowerCase()).join(', ')} y ` : ''}se finalizan las viejas que quedan, sin crear la nueva de nuevo.`,
    );
  } else if (chosen) {
    if (chosen.channelCategory !== category.id) notes.push(`La publicación nueva está en otra categoría en la app: al aplicar se le pone ${category.name} (${category.id}) y hay que revisar sus datos de catálogo.`);
    const info = await createChecks(db, { accountId: args.accountId, publicationId: chosen.id, recreate: true, familyRefId: joinRef?.id });
    if (info.blocked) missing.push(info.blocked);
    if (joinRef && info.familyShape) {
      const f = info.familyShape;
      notes.push(`Va con la característica «${f.variantName}», valor «${Object.values(f.values)[0] ?? measure?.label ?? ''}» y nombre de familia «${f.familyName}», ${f.source === 'canal' ? `leídos de ${joinRef.externalId}` : 'porque no se pudo leer la otra medida del canal'}.`, ...f.notes);
    }
    for (const c of info.checks) {
      if (c.ok || !c.blocking) continue;
      // La categoría se pone al aplicar: lo que diga ahora de la categoría no frena.
      if (c.label === 'Categoría' && chosen.channelCategory !== category.id) continue;
      if (c.label === 'Fotos' && photosFromOld) continue;
      missing.push(`${c.label}: ${c.detail}`);
    }
    for (const c of info.checks) if (c.label.startsWith('Categoría en') && !c.ok) notes.push(c.detail);
    if (photosFromOld) notes.push(`La nueva no tiene fotos elegidas: al aplicar se le copian las de ${oldMain.externalId ?? 'la principal vieja'}, en el mismo orden, con sus imágenes con texto.`);
  } else {
    notes.push(`No hay una publicación sin publicar del producto: al aplicar se crea en la app copiando ${oldMain.externalId ?? 'la principal vieja'}, con su título, descripción, fotos y datos de catálogo.`);
  }
  if (toCreate.some((t) => t.price === null)) missing.push('Falta el precio de alguna forma de cobro.');
  for (const o of old) if (o.closeBlocked) notes.push(`${o.externalId}: ${o.closeBlocked}`);
  if (joinRef) {
    notes.push(`Se crea ${measure!.label} de nuevo para que quede en la familia de ${joinRef.externalId} en ${channelName}. Si no hay una sin publicar de ${measure!.label}, la característica y el nombre de familia se leen del canal al aplicar.`);
    notes.push(args.closeOld ? `Las viejas de ${measure!.label} se finalizan al final, cuando la nueva y sus opciones ya existen.` : `Las viejas de ${measure!.label} no se finalizan: quedan activas hasta que la persona lo confirme (finalizar_viejas).`);
  } else notes.push(`Las viejas se finalizan recién al final, cuando la nueva y sus opciones ya existen en ${channelName}.`);

  return {
    product: { id: pub.productId, name: pub.product.name },
    channelName,
    category: { id: category.id, name: category.name, path: 'path' in category ? ((category as { path?: string | null }).path ?? null) : null },
    newMain: { id: chosen?.id ?? null, title: chosen?.title ?? oldMain.title, categoryNow: chosen?.channelCategory ?? null, created: !chosen },
    old,
    toCreate,
    missing,
    notes,
    oldMainId,
    measure,
    untouched,
    proposedCategory: proposed ? category.id : null,
    resume: resumed ? { newMainId: resumed.id, externalId: resumed.externalId!, existing, adopted: Boolean(adopted) } : null,
  };
}

/**
 * La principal nueva de una vuelta que se cortó: la que guarda de qué
 * principal vieja salió, o, para las de antes de guardarlo, la que el
 * registro dice que reemplazó a las viejas.
 */
async function resumedMain<T extends { id: string; externalId: string | null; mainOptionId: string | null; recreatedFromId: string | null }>(db: Db, all: T[], alive: T[]): Promise<T | null> {
  const marked = alive.find((p) => p.recreatedFromId && !p.mainOptionId);
  if (marked) return marked;
  const logged = await db.channelSyncChange.findMany({
    where: { publicationId: { in: all.map((p) => p.id) }, field: 'publication', kind: 'MAIN_OPTION_CHANGED', message: { startsWith: 'El producto se recreó en' } },
    orderBy: { createdAt: 'desc' },
    select: { after: true },
  });
  for (const l of logged) {
    const code = l.after && typeof l.after === 'object' && !Array.isArray(l.after) ? (l.after as Record<string, unknown>).externalId : null;
    const hit = alive.find((p) => p.externalId === code && !p.mainOptionId);
    if (hit) return { ...hit, recreatedFromId: hit.recreatedFromId ?? null };
  }
  return null;
}

export type RecreateResult = {
  plan: RecreatePlan;
  newMainId: string;
  created: { plan: number; label: string; externalId: string | null; confirmed: boolean; error: string | null }[];
  closed: string[];
  pending: { externalId: string; why: string }[];
  warnings: string[];
  // Si la nueva quedó en la familia del canal de la otra medida. Null: no se pidió o no se pudo saber.
  joined: boolean | null;
  // Las viejas que quedaron activas, sin finalizar.
  keptOld: string[];
  // Los vehículos que quedaron cargados en el canal en la nueva, si la ficha tiene compatibilidades.
  compatibilities?: CompatibilitiesOnCreate;
  // Lo que la nueva heredó de la vieja: responder solo, clip, notas y almanaque de promociones.
  inherited: InheritStep[];
  // Lo que no se llegó a hacer, en palabras: para saber qué falta sin pedir el plan de nuevo.
  pendingSteps: string[];
};

/** Lo que quedó sin hacer después de recrear. */
export function pendingStepsOf(r: Omit<RecreateResult, 'pendingSteps'>): string[] {
  const out: string[] = [];
  for (const c of r.created.filter((x) => !x.confirmed || x.error)) out.push(`Crear o confirmar en el canal la forma de cobro ${c.label}${c.error ? `: ${c.error}` : ''}.`);
  for (const s of r.inherited.filter((x) => !x.done)) out.push(`${s.label}: ${s.detail}`);
  if (r.compatibilities && r.compatibilities.fichaLines > 0 && !r.compatibilities.done) out.push(`Subir las compatibilidades a la nueva: ${r.compatibilities.note}`);
  if (r.joined === false) out.push('La nueva no quedó en la familia del canal de la otra medida.');
  if (r.joined === null && r.keptOld.length > 0) out.push('Confirmar en el canal que la nueva quedó en la familia de la otra medida.');
  if (r.keptOld.length > 0) out.push(`Finalizar las viejas, que siguen activas: ${r.keptOld.join(', ')}.`);
  for (const p of r.pending) out.push(`Finalizar ${p.externalId} en el canal: ${p.why}`);
  return out;
}

/** Copia en la app la principal vieja como una publicación nueva, sin publicar. */
async function copyAsNew(db: Db, fromId: string): Promise<string> {
  const p = await db.publication.findUniqueOrThrow({ where: { id: fromId } });
  const json = (v: unknown) => (v === null || v === undefined ? Prisma.DbNull : (v as Prisma.InputJsonValue));
  const made = await db.publication.create({
    data: {
      productId: p.productId,
      storeId: p.storeId,
      title: p.title,
      description: p.description,
      attributes: json(p.attributes) as Prisma.InputJsonValue,
      faq: p.faq,
      answerRules: p.answerRules,
      autoAnswer: p.autoAnswer,
      media: json(p.media),
      warranty: json(p.warranty),
      variantKey: p.variantKey,
      unitsPerSale: p.unitsPerSale,
      price: p.price,
      currency: p.currency,
      channelStatus: 'UNPUBLISHED',
    },
  });
  return made.id;
}

/**
 * Recrea el producto en la categoría: crea la principal nueva y sus opciones,
 * las confirma leyéndolas del canal, le pasa el trabajo del pipeline y recién
 * entonces finaliza las viejas. Si algo de la creación falla, no finaliza nada.
 */
export async function applyRecreate(db: Db, args: RecreateArgs & { userId: string | null; now?: Date }): Promise<RecreateResult> {
  const plan = await planRecreate(db, args);
  if (plan.missing.length > 0) throw new RecreateError(`Antes de recrear falta: ${plan.missing.join(' ')}`);
  const warnings: string[] = [];
  const oldMainId = plan.oldMainId;
  let newMainId: string;
  let newCode: string;
  const created: RecreateResult['created'] = [];
  let joined: boolean | null = null;

  if (plan.resume) {
    // Se cortó a mitad: la nueva ya está en el canal. No se crea de nuevo.
    newMainId = plan.resume.newMainId;
    newCode = plan.resume.externalId;
    for (const e of plan.resume.existing) created.push({ plan: e.plan, label: planLabel(e.plan), externalId: e.externalId, confirmed: false, error: null });
    if (plan.resume.adopted) {
      // La que ya estaba en la categoría destino pasa a ser la principal nueva: deja de colgar de la vieja, y las
      // otras que ya estén en esa categoría pasan a ser sus opciones.
      const others = plan.resume.existing.filter((e) => e.id !== newMainId).map((e) => e.id);
      await db.$transaction([
        db.publication.update({ where: { id: newMainId }, data: { mainOptionId: null, recreatedFromId: oldMainId } }),
        ...(others.length > 0 ? [db.publication.updateMany({ where: { id: { in: others } }, data: { mainOptionId: newMainId } })] : []),
      ]);
    }
  } else {
    // 1. La principal nueva en la app, en la categoría destino, con las fotos de la vieja si no tiene.
    newMainId = plan.newMain.id ?? (await copyAsNew(db, oldMainId));
    // Con una medida sola, la nueva sigue en la familia de la app, con su medida: se trabaja junto con las demás.
    const oldFamily = plan.measure ? (await db.publication.findUnique({ where: { id: oldMainId }, select: { familyId: true } }))?.familyId ?? null : null;
    await db.publication.update({ where: { id: newMainId }, data: { recreatedFromId: oldMainId, ...(plan.measure ? { variantKey: plan.measure.key } : {}) } });
    const current = await db.publication.findUniqueOrThrow({ where: { id: newMainId }, select: { media: true, attributes: true } });
    if ((parseMedia(current.media)?.length ?? 0) === 0) await db.$transaction((tx) => copyPhotosToNew(tx, { fromId: oldMainId, toId: newMainId }));
    if (plan.newMain.categoryNow !== plan.category.id) await saveCatalogData(db, { publicationId: newMainId, category: plan.category.id, values: {} });
    // Lo que no es del formulario de la categoría destino, como el Tipo de vehículo de la vieja, no se manda.
    const form = await loadCatalogData(db, newMainId);
    if (form?.category) {
      const kept = attributesForCategory(parseNameValueList(current.attributes), form.fields.map((f) => f.label));
      await db.publication.update({ where: { id: newMainId }, data: { attributes: kept as Prisma.InputJsonValue } });
    }
    const info = await createChecks(db, { accountId: args.accountId, publicationId: newMainId, recreate: true, familyRefId: args.joinFamilyOfId });
    const failing = info.checks.filter((c) => c.blocking && !c.ok).map((c) => `${c.label}: ${c.detail}`);
    if (info.blocked || failing.length > 0) throw new RecreateError(`No se puede crear la nueva: ${[info.blocked, ...failing].filter(Boolean).join(' ')}`);

    // 2. La principal nueva en el canal, como otro producto: sin juntarla a la vieja.
    const main = plan.toCreate.find((t) => t.main)!;
    const made = await createInChannel(db, {
      accountId: args.accountId,
      publicationId: newMainId,
      price: main.price!,
      quantity: info.stock?.quantity ?? 1,
      // Con una medida sola, la cantidad va por medida.
      ...(plan.measure ? { quantities: { [plan.measure.key]: info.stock?.quantities?.[plan.measure.key] ?? info.stock?.quantity ?? 1 } } : {}),
      listingType: MAIN_LISTING_TYPE,
      userId: args.userId,
      now: args.now,
      recreate: true,
      familyRefId: args.joinFamilyOfId,
      // Las compatibilidades van una sola vez, al final, cuando ya están todas sus formas de cobro.
      compatibilities: false,
    });
    warnings.push(...made.warnings);
    joined = made.family?.joined ?? null;
    newCode = made.externalId;
    if (oldFamily) await db.publication.update({ where: { id: newMainId }, data: { familyId: oldFamily } });
    created.push({ plan: main.plan, label: main.label, externalId: made.externalId, confirmed: made.confirmed, error: null });
  }

  // 3. Sus opciones de venta, con los mismos precios por forma de cobro. Al retomar, solo las que faltan.
  for (const t of plan.toCreate.filter((x) => !x.main)) {
    try {
      const o = await createSaleOption(db, { accountId: args.accountId, publicationId: newMainId, sourceId: newMainId, plan: t.plan, price: t.price ?? undefined, userId: args.userId, now: args.now, recreate: true, compatibilities: false });
      created.push({ plan: t.plan, label: t.label, externalId: o.externalId, confirmed: true, error: null });
      warnings.push(...(o.warnings ?? []));
    } catch (e) {
      if (!(e instanceof SaleOptionCopyError)) throw e;
      created.push({ plan: t.plan, label: t.label, externalId: null, confirmed: false, error: e.message });
    }
  }

  // 4. Que existan en el canal: se leen de nuevo.
  const fresh = await db.publication.findMany({ where: { OR: [{ id: newMainId }, { mainOptionId: newMainId }], externalId: { not: null } }, select: { id: true, externalId: true } });
  for (const f of fresh) {
    const row = created.find((c) => c.externalId === f.externalId);
    try {
      const taken = await readOne(db, { accountId: args.accountId, publicationId: f.id, now: args.now });
      const copy = await db.channelCopy.findUnique({ where: { publicationId: f.id }, select: { missingSince: true } });
      if (row) row.confirmed = taken !== null && !copy?.missingSince;
    } catch {
      if (row) row.confirmed = false;
    }
  }
  // Con la ficha con compatibilidades, se suben a la nueva antes de finalizar las viejas: sus formas de cobro las comparten.
  const compatibilities = fresh.length > 0 ? await loadCompatibilitiesOnCreate(db, { accountId: args.accountId, publicationIds: [newMainId] }) : undefined;
  if (compatibilities && compatibilities.fichaLines > 0 && !compatibilities.done) warnings.push(compatibilities.note);
  const unconfirmed = created.filter((c) => !c.confirmed || c.error);
  if (unconfirmed.length > 0) {
    // Sin todas las nuevas confirmadas, las viejas no se tocan: se sigue vendiendo con ellas.
    throw new RecreateError(
      `Se creó la nueva (${newCode}), pero ${unconfirmed.map((c) => `${c.label}${c.error ? `: ${c.error}` : ': no se pudo confirmar en el canal'}`).join('; ')}. Las viejas no se finalizaron: revisá y volvé a correrlo, que retoma desde acá sin crear la nueva de nuevo.`,
    );
  }

  // 5. El trabajo del pipeline pasa a la principal nueva, una sola vez: al retomar ya puede haber pasado.
  const why = `${plan.measure ? `La medida ${plan.measure.label}` : 'El producto'} se recreó en ${plan.category.name} (${plan.category.id}) como ${newCode}.`;
  // En una familia el trabajo del pipeline es de la familia: sigue donde está.
  const familyWork = plan.measure ? Boolean((await db.publication.findUnique({ where: { id: oldMainId }, select: { familyId: true } }))?.familyId) : false;
  const moved = await db.channelSyncChange.count({ where: { publicationId: oldMainId, kind: 'MAIN_OPTION_CHANGED', message: why } });
  if (moved === 0) {
    if (!familyWork) await db.$transaction((tx) => movePipelineWork(tx, oldMainId, newMainId));
    await db.channelSyncChange.createMany({
      data: [...new Set([oldMainId, ...plan.old.map((o) => o.id)])].map((id) => ({
        publicationId: id,
        field: 'publication',
        kind: 'MAIN_OPTION_CHANGED' as const,
        before: { externalId: plan.old.find((o) => o.id === id)?.externalId ?? null },
        after: { externalId: newCode },
        message: why,
        userId: args.userId,
      })),
    });
  }

  // 5b. Lo que la nueva hereda de la vieja. Antes de finalizar: si la llamada se corta, al retomar no se repite.
  const product = await db.publication.findUniqueOrThrow({ where: { id: newMainId }, select: { productId: true } });
  const oldOptions = await db.publication.findMany({ where: { mainOptionId: oldMainId }, select: { id: true } });
  const heir = { accountId: args.accountId, productId: product.productId, oldMainId, oldIds: [...new Set([oldMainId, ...plan.old.map((o) => o.id), ...oldOptions.map((o) => o.id)])].filter((id) => id !== newMainId), newMainId, why, userId: args.userId, now: args.now };
  const inherited = await inheritBeforeClose(db, heir);
  // El almanaque se rearma al final, con las viejas ya finalizadas si se pudo.
  const finish = async (r: Omit<RecreateResult, 'inherited' | 'pendingSteps'>): Promise<RecreateResult> => {
    const all = { ...r, inherited: [...inherited, await inheritPromotionPlan(db, heir)] };
    return { ...all, pendingSteps: pendingStepsOf(all) };
  };

  // Para sumarla a la familia de otra medida, las viejas no se finalizan sin que la persona lo confirme.
  if (args.joinFamilyOfId) {
    // Se vuelve a leer del canal: también cuando se retoma, que la nueva ya estaba creada.
    if (joined === null) joined = await sameChannelFamily(db, newMainId, args.joinFamilyOfId);
    const keptOld = plan.old.map((o) => o.externalId);
    if (!args.closeOld) return finish({ plan, newMainId, created, closed: [], pending: [], warnings, joined, keptOld });
    // Si la nueva no quedó en la familia de la otra medida, finalizar las viejas no arregla nada: quedan.
    if (joined !== true) {
      warnings.push(
        joined === false
          ? `La nueva ${newCode} no quedó en la misma familia del canal que la otra medida: las viejas no se finalizaron.`
          : `No se pudo confirmar en el canal que la nueva ${newCode} quedó en la familia de la otra medida: las viejas no se finalizaron.`,
      );
      return finish({ plan, newMainId, created, closed: [], pending: [], warnings, joined, keptOld, ...(compatibilities && compatibilities.fichaLines > 0 ? { compatibilities } : {}) });
    }
  }
  // 6. Recién ahora, las viejas que siguen vivas se finalizan. Las que no se pueden quedan pendientes.
  const closable = plan.old.filter((o) => !o.closeBlocked).map((o) => o.id);
  const r = closable.length > 0 ? await changeStatus(db, { accountId: args.accountId, publicationIds: closable, action: 'close', userId: args.userId }) : { done: [], failed: [] };
  const failedIds = new Set(r.failed.map((f) => f.id));
  // Las que están en revisión o inactivas: se le pide igual al canal, que suele aceptarlo. Lo que responda queda como motivo.
  const forced = new Map<string, string | null>();
  for (const o of plan.old.filter((x) => x.closeBlocked)) {
    const t = await takeOffSale(db, { accountId: args.accountId, publicationId: o.id, userId: args.userId }).catch((e) => ({ done: false, attempts: [{ step: 'close' as const, error: e instanceof Error ? e.message : 'No se pudo.', transient: true }] }));
    forced.set(o.id, t.done ? null : t.attempts.map((a) => a.error).join(' ') || o.closeBlocked);
  }
  const pendingRows = plan.old.filter((o) => (o.closeBlocked ? forced.get(o.id) !== null : failedIds.has(o.id)));
  const pending = pendingRows.map((o) => ({ externalId: o.externalId, why: r.failed.find((f) => f.id === o.id)?.message ?? forced.get(o.id) ?? o.closeBlocked! }));
  if (pendingRows.length > 0) await markPendingClose(db, { accountId: args.accountId, publicationIds: pendingRows.map((o) => o.id), why, userId: args.userId, now: args.now });
  return finish({ plan, newMainId, created, closed: plan.old.filter((o) => r.done.some((d) => d.id === o.id) || forced.get(o.id) === null).map((o) => o.externalId), pending, warnings, joined, keptOld: [], ...(compatibilities && compatibilities.fichaLines > 0 ? { compatibilities } : {}) });
}

// Después de tantos intentos en que el canal dijo que no, sin que fuera una falla pasajera, no se reintenta más:
// hay que hacerlo a mano en su panel.
export { CLOSE_MAX_TRIES };

const HOW_BY_HAND =
  'El canal no deja finalizarlas ni eliminarlas desde la app en el estado en que están. Hay que eliminarlas a mano en su panel (en Mercado Libre: Central de vendedores, Publicaciones, elegir la publicación, Eliminar). La app dejó de reintentar y cierra esta tarea sola cuando las lea finalizadas o eliminadas.';

const stamp = (d: Date, timeZone: string) => new Intl.DateTimeFormat('es-AR', { timeZone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);

/** La descripción de la tarea, con lo que respondió el canal en el último intento de cada publicación. */
async function describeCloseTask(db: Db, taskId: string): Promise<void> {
  const task = await db.task.findUnique({ where: { id: taskId }, select: { status: true, account: { select: { timezone: true } } } });
  if (!task || task.status === 'DONE') return;
  const rows = await db.publication.findMany({
    where: { closeTaskId: taskId },
    orderBy: { externalId: 'asc' },
    select: { id: true, externalId: true, closeWantedWhy: true, closeTries: true, closeLastTryAt: true, closeLastError: true, closeManual: true },
  });
  if (rows.length === 0) return;
  const lines = rows.map((r) => {
    const code = r.externalId ?? r.id;
    if (r.closeTries === 0 || !r.closeLastTryAt) return `- ${code}: todavía no se intentó.`;
    return `- ${code}: ${r.closeTries} ${r.closeTries === 1 ? 'intento' : 'intentos'}, el último el ${stamp(r.closeLastTryAt, task.account.timezone)}. ${r.closeLastError ?? 'Sin respuesta del canal.'}${r.closeManual ? ' Ya no se reintenta.' : ''}`;
  });
  const manual = rows.filter((r) => r.closeManual).length;
  const tail =
    manual === rows.length
      ? HOW_BY_HAND
      : manual > 0
        ? `${HOW_BY_HAND} Las demás se siguen reintentando cada hora.`
        : `La app lo reintenta cada hora, hasta ${CLOSE_MAX_TRIES} veces por publicación: primero finalizar y, si el canal no deja, eliminar. Cierra esta tarea cuando lo logra.`;
  const description = [`${rows[0].closeWantedWhy ?? ''} Quedan por finalizar en el canal:`.trim(), ...lines, tail].join('\n');
  await db.task.update({ where: { id: taskId }, data: { description } });
}

/** Deja anotado que hay que finalizarlas, con una tarea que lo avisa. Las que ya estaban anotadas no se repiten. */
export async function markPendingClose(db: Db, args: { accountId: string; publicationIds: string[]; why: string; userId: string | null; now?: Date }): Promise<{ taskId: string | null; added: string[] }> {
  const now = args.now ?? new Date();
  const rows = await db.publication.findMany({ where: { id: { in: args.publicationIds }, closeWantedAt: null, product: { accountId: args.accountId } }, select: { id: true, externalId: true } });
  if (rows.length === 0) return { taskId: null, added: [] };
  const codes = rows.map((r) => r.externalId ?? r.id);
  const task = await db.task.create({
    data: {
      accountId: args.accountId,
      title: `Finalizar ${codes.join(', ')} en el canal`,
      description: `${args.why} ${codes.length === 1 ? 'Esta publicación no se pudo' : 'Estas publicaciones no se pudieron'} finalizar todavía, por ejemplo porque están en revisión. La app lo reintenta cada hora y cierra esta tarea cuando lo logra.`,
      createdById: args.userId,
      ...(args.userId ? { assignees: { create: [{ userId: args.userId, notifiedAt: now }] } } : {}),
      publications: { create: rows.map((r) => ({ publicationId: r.id })) },
    },
  });
  await db.publication.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { closeWantedAt: now, closeWantedWhy: args.why, closeTaskId: task.id, closeTries: 0, closeLastTryAt: null, closeLastError: null, closeManual: false } });
  return { taskId: task.id, added: codes };
}

/** Las que quedan por finalizar de la cuenta, para Por subir. */
export async function listPendingClose(db: Db, accountId: string) {
  return db.publication.findMany({
    where: { closeWantedAt: { not: null }, product: { accountId } },
    orderBy: { closeWantedAt: 'asc' },
    select: { id: true, externalId: true, title: true, channelStatus: true, closeWantedAt: true, closeWantedWhy: true, closeTries: true, closeLastTryAt: true, closeLastError: true, closeManual: true },
  });
}

const STEP_LABEL = { close: 'Finalizar', delete: 'Eliminar' } as const;

/**
 * En la tarea de cada hora: vuelve a intentar sacar de la venta las que quedaron pendientes. Se lo pide al canal de
 * verdad, también a las que están en revisión: primero finalizar y, si no deja, eliminar. Lo que responde el canal
 * queda en la tarea y en el registro de la publicación. Si el canal dice que no tres veces, deja de reintentar y la
 * tarea pide hacerlo a mano. Las que ya están finalizadas o eliminadas salen de la lista, y la tarea se cierra cuando
 * no queda ninguna.
 */
export async function closePendingPass(db: Db, opts: { budgetMs?: number; now?: Date; force?: boolean; publicationIds?: string[] } = {}): Promise<{ closed: number; still: number; manual: number }> {
  const started = Date.now();
  const now = opts.now ?? new Date();
  const rows = await db.publication.findMany({
    where: { closeWantedAt: { not: null }, ...(opts.publicationIds ? { id: { in: opts.publicationIds } } : {}) },
    orderBy: { closeLastTryAt: { sort: 'asc', nulls: 'first' } },
    select: { id: true, channelStatus: true, closeTaskId: true, closeTries: true, closeManual: true, product: { select: { accountId: true } } },
  });
  let closed = 0;
  let still = 0;
  let manual = 0;
  const finished = new Map<string, string>();
  const touched = new Set<string>();
  for (const p of rows) {
    if (opts.budgetMs !== undefined && Date.now() - started > opts.budgetMs) break;
    let done = p.channelStatus === 'CLOSED' || p.channelStatus === 'DELETED';
    // Si el canal la sacó de revisión y volvió a estar a la venta, se intenta de nuevo.
    if (!done && p.closeManual && !opts.force && p.channelStatus !== 'ACTIVE' && p.channelStatus !== 'PAUSED') {
      // Ya no se le pide al canal: sale de la lista cuando la lectura la traiga finalizada o eliminada.
      manual++;
      continue;
    }
    if (!done) {
      const r = await takeOffSale(db, { accountId: p.product.accountId, publicationId: p.id, userId: null }).catch((e) => ({ done: false, attempts: [{ step: 'close' as const, error: e instanceof Error ? e.message : 'No se pudo.', transient: true }] }));
      done = r.done;
      if (!done) {
        // Una falla pasajera no cuenta como intento: no dice si el canal deja o no.
        const real = r.attempts.filter((a) => !a.transient);
        const tries = p.closeTries + (real.length > 0 ? 1 : 0);
        const giveUp = real.length > 0 && tries >= CLOSE_MAX_TRIES;
        const text = r.attempts.map((a) => `${STEP_LABEL[a.step]}: ${a.error}`).join(' ').slice(0, 1500);
        await db.publication.update({ where: { id: p.id }, data: { closeTries: tries, closeLastTryAt: now, closeLastError: text || null, closeManual: giveUp } });
        if (p.closeTaskId) touched.add(p.closeTaskId);
        if (giveUp) manual++;
        else still++;
        continue;
      }
    }
    closed++;
    await db.publication.update({ where: { id: p.id }, data: { closeWantedAt: null, closeWantedWhy: null, closeTaskId: null, closeTries: 0, closeLastTryAt: null, closeLastError: null, closeManual: false } });
    if (p.closeTaskId) {
      finished.set(p.closeTaskId, p.product.accountId);
      touched.add(p.closeTaskId);
    }
  }
  // La tarea se cierra cuando ninguna de sus publicaciones queda pendiente; si quedan, cuenta lo que respondió el canal.
  for (const taskId of touched) {
    const left = await db.publication.count({ where: { closeTaskId: taskId } });
    const accountId = finished.get(taskId);
    if (left === 0 && accountId) await setTaskStatus(db, { accountId, taskId, status: 'DONE' }).catch(() => undefined);
    else if (left > 0) await describeCloseTask(db, taskId).catch((e) => console.error('No se pudo actualizar la tarea de finalizar', e instanceof Error ? e.message : e));
  }
  return { closed, still, manual };
}

// ───────────────────────────── Las fotos de la nueva ─────────────────────────────

/**
 * Las fotos de la principal vieja para la nueva, en el mismo orden: las
 * elegidas o, si seguía a las del canal, las del canal. Las del canal van por
 * su código, tal cual. Las que la app reconoce como imágenes con texto van
 * como esas imágenes: las del Drive, la misma por su clave; las armadas en la
 * app, que son de cada publicación, copiadas a la nueva con su contenido, su
 * lugar fijo y su PNG. Devuelve cuántas quedaron.
 */
export async function copyPhotosToNew(db: Db | Prisma.TransactionClient, args: { fromId: string; toId: string }): Promise<number> {
  const from = await db.publication.findUniqueOrThrow({
    where: { id: args.fromId },
    select: {
      productId: true,
      media: true,
      channelCopy: { select: { photos: true, photoIds: true, variations: true } },
      textImages: { select: { textImageId: true } },
    },
  });
  const refs = parseMedia(from.media) ?? channelPhotos(from.channelCopy?.photos, from.channelCopy?.photoIds, from.channelCopy?.variations);
  const marks = await channelTextMarks(db, { productId: from.productId, photoIds: refs.flatMap((r) => (r.kind === 'channel' ? [r.id] : [])) });

  // Cada imagen con texto de la vieja, una sola vez: la del Drive se comparte, la de la app se copia.
  const copies = new Map<string, string>();
  const textFor = async (id: string): Promise<string | null> => {
    if (copies.has(id)) return copies.get(id)!;
    const t = await db.textImage.findUnique({ where: { id } });
    if (!t) return null;
    let target = t.id;
    if (!t.fromDrive) {
      const made = await db.textImage.create({
        data: {
          accountId: t.accountId,
          content: t.content as Prisma.InputJsonValue,
          photoEditId: t.photoEditId,
          pngRef: t.pngRef,
          pngAt: t.pngAt,
          pngHash: t.pngHash,
          slot: t.slot,
          mediaPlace: t.mediaPlace,
          fileName: t.fileName,
          fileType: t.fileType,
          updatedById: t.updatedById,
        },
        select: { id: true },
      });
      target = made.id;
    }
    await db.publicationTextImage.upsert({
      where: { publicationId_textImageId: { publicationId: args.toId, textImageId: target } },
      create: { publicationId: args.toId, textImageId: target },
      update: {},
    });
    copies.set(id, target);
    return target;
  };

  const out: PhotoRef[] = [];
  for (const ref of refs) {
    const textId = ref.kind === 'text' ? ref.id : ref.kind === 'channel' ? marks.get(ref.id)?.textImageId : undefined;
    if (textId) {
      const target = await textFor(textId);
      // Si la imagen con texto ya no está, va la foto del canal tal cual.
      if (target) {
        out.push({ ...ref, kind: 'text', id: target } as PhotoRef);
        continue;
      }
    }
    out.push(ref);
  }
  // Las imágenes con texto de la vieja que no estaban entre sus fotos también pasan, para el paso Imágenes con texto.
  for (const l of from.textImages) await textFor(l.textImageId);
  await db.publication.update({ where: { id: args.toId }, data: { media: out.length > 0 ? (out as Prisma.InputJsonValue) : Prisma.DbNull } });
  return out.length;
}

/** El Tipo de vehículo y lo que no es del formulario de la categoría destino no se hereda de la vieja. */
export function attributesForCategory(attributes: { name: string; value: string }[], fieldLabels: string[]): { name: string; value: string }[] {
  const known = new Set(fieldLabels.map(normalizeText));
  return attributes.filter((a) => known.has(normalizeText(a.name)) && normalizeText(a.name) !== 'tipo de vehiculo');
}
