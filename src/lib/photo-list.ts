import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { shotsPerStep, type Shot } from '@/domain/shoot';
import { NO_MEASURE, stockSlots } from '@/domain/stock';
import { measuresOf } from '@/lib/media';
import { productCode } from '@/lib/publication-facts';

// La lista de fotos de Registro de productos: la cola de productos y medidas
// que hay que fotografiar, en orden. El estado de cada fila sale de lo que se
// registró para esa medida con su protocolo: Pendiente (nada), En proceso
// (algún paso) y Registrado (todos, o finalizada a mano). Recibe la base por
// parámetro para poder probarlo.

type Db = PrismaClient;

export class PhotoListError extends Error {}

export type PhotoListState = 'PENDING' | 'IN_PROGRESS' | 'DONE';
export const PHOTO_LIST_STATE_LABEL: Record<PhotoListState, string> = { PENDING: 'Pendiente', IN_PROGRESS: 'En proceso', DONE: 'Registrado' };
export const PHOTO_LIST_STATES: PhotoListState[] = ['PENDING', 'IN_PROGRESS', 'DONE'];

export type PhotoListRow = {
  id: string;
  order: number;
  productId: string;
  name: string;
  code: string | null;
  brand: string | null;
  sku: string | null;
  variantKey: string | null;
  measure: string | null;
  // El stock de cada depósito de Insur en la última lectura. Null: la medida no está cruzada con Insur.
  stockCordoba: number | null;
  stockSantaFe: number | null;
  protocolId: string | null;
  protocol: string | null;
  state: PhotoListState;
  stateLabel: string;
  stepsDone: string[];
  stepsLeft: string[];
  finishedByHand: boolean;
  finishedBy: string | null;
  finishedAt: Date | null;
  addedBy: string | null;
  addedAt: Date;
  // La dirección del registro con el producto, la medida y el protocolo ya elegidos.
  query: string;
};

const ITEM_SELECT = {
  id: true,
  position: true,
  productId: true,
  variantKey: true,
  variantLabel: true,
  protocolId: true,
  addedAt: true,
  finishedAt: true,
  finishedByHand: true,
  addedBy: { select: { name: true } },
  finishedBy: { select: { name: true } },
  protocol: { select: { id: true, name: true, archivedAt: true, steps: { orderBy: { position: 'asc' }, select: { id: true, title: true, kind: true } } } },
  product: { select: { name: true, brand: true, partNumber: true, variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } },
} satisfies Prisma.PhotoListItemSelect;

/** Lo registrado de esos productos: fotos, videos y pasos marcados Listo, con su paso y su medida. */
async function shotsOf(db: Db, productIds: string[]): Promise<Map<string, Shot[]>> {
  const out = new Map<string, Shot[]>();
  if (productIds.length === 0) return out;
  const where = { productId: { in: productIds } };
  const [photos, videos, checks] = await Promise.all([
    db.photoEdit.findMany({ where: { ...where, shot: true, archivedAt: null }, select: { productId: true, shootStepId: true, variantKey: true } }),
    db.productVideo.findMany({ where: { ...where, shot: true, goneAt: null }, select: { productId: true, shootStepId: true, variantKey: true } }),
    db.shootCheck.findMany({ where, select: { productId: true, shootStepId: true, variantKey: true } }),
  ]);
  for (const s of [...photos, ...videos, ...checks]) out.set(s.productId, [...(out.get(s.productId) ?? []), { stepId: s.shootStepId, variantKey: s.variantKey }]);
  return out;
}

/** El estado de una fila, con los pasos hechos y los que faltan. Los pasos Foto de producto se llenan solos: no cuentan. */
export function photoListState(args: { steps: { id: string; title: string; kind: string }[]; shots: Shot[]; variantKey: string | null; finishedByHand: boolean }) {
  const steps = args.steps.filter((s) => s.kind !== 'PRODUCT');
  const counts = shotsPerStep(args.shots, args.variantKey);
  const done = steps.filter((s) => counts[s.id]).map((s) => s.title);
  const left = steps.filter((s) => !counts[s.id]).map((s) => s.title);
  // Sin protocolo no hay pasos que cumplir: con algo registrado para la medida, está en proceso.
  const any = steps.length > 0 ? done.length > 0 : args.shots.some((s) => s.variantKey === null || s.variantKey === args.variantKey);
  const state: PhotoListState = args.finishedByHand || (steps.length > 0 && left.length === 0) ? 'DONE' : any ? 'IN_PROGRESS' : 'PENDING';
  return { state, done, left };
}

/** La lista, en orden. Con `states`, solo las filas en esos estados. */
export async function loadPhotoList(db: Db, accountId: string, opts: { states?: PhotoListState[] } = {}): Promise<PhotoListRow[]> {
  const items = await db.photoListItem.findMany({ where: { accountId }, orderBy: [{ position: 'asc' }, { addedAt: 'asc' }], select: ITEM_SELECT });
  const productIds = [...new Set(items.map((i) => i.productId))];
  const [shots, links] = await Promise.all([
    shotsOf(db, productIds),
    db.insurArticleLink.findMany({ where: { accountId, productId: { in: productIds }, status: { in: ['AUTO', 'CONFIRMED'] } }, select: { productId: true, key: true, stockCordoba: true, stockSantaFe: true } }),
  ]);
  const rows: PhotoListRow[] = [];
  const justDone: string[] = [];
  for (const [i, it] of items.entries()) {
    const measures = measuresOf(it.product.variants);
    const measure = measures.find((m) => m.key === it.variantKey) ?? null;
    const { state, done, left } = photoListState({ steps: it.protocol?.steps ?? [], shots: shots.get(it.productId) ?? [], variantKey: it.variantKey, finishedByHand: it.finishedByHand });
    if (state === 'DONE' && !it.finishedAt) justDone.push(it.id);
    // La clave del stock de esa medida: con una sola medida, o ninguna, el producto lleva un solo stock.
    const slots = stockSlots(it.product.variants);
    const stockKey = slots.length === 1 ? NO_MEASURE : (slots.find((s) => s.key === it.variantKey)?.key ?? null);
    const insur = links.filter((l) => l.productId === it.productId && l.key === stockKey);
    const sum = (f: 'stockCordoba' | 'stockSantaFe') => (insur.length === 0 ? null : insur.reduce((n, l) => n + (l[f] ?? 0), 0));
    const params = new URLSearchParams({ producto: it.productId, medida: it.variantKey ?? 'todas', protocolo: it.protocol && !it.protocol.archivedAt ? it.protocol.id : 'ninguno', lista: it.id });
    rows.push({
      id: it.id,
      order: i + 1,
      productId: it.productId,
      name: it.product.name,
      code: productCode(it.product),
      brand: it.product.brand?.trim() || null,
      sku: measure?.sku ?? (measures.length <= 1 ? (it.product.variants.find((v) => v.sku)?.sku ?? null) : null),
      variantKey: it.variantKey,
      measure: measure?.measure ?? (it.variantKey ? (it.variantLabel ?? null) : null),
      stockCordoba: sum('stockCordoba'),
      stockSantaFe: sum('stockSantaFe'),
      protocolId: it.protocolId,
      protocol: it.protocol?.name ?? null,
      state,
      stateLabel: PHOTO_LIST_STATE_LABEL[state],
      stepsDone: done,
      stepsLeft: left,
      finishedByHand: it.finishedByHand,
      finishedBy: it.finishedBy?.name ?? null,
      finishedAt: it.finishedAt,
      addedBy: it.addedBy?.name ?? null,
      addedAt: it.addedAt,
      query: params.toString(),
    });
  }
  // La que quedó completa con lo registrado anota cuándo, una sola vez.
  if (justDone.length > 0) await db.photoListItem.updateMany({ where: { id: { in: justDone }, finishedAt: null }, data: { finishedAt: new Date() } });
  return opts.states ? rows.filter((r) => opts.states!.includes(r.state)) : rows;
}

export type PhotoListAdd = { productId: string; variantKey?: string | null; protocolId?: string | null; position?: number | null };
export type PhotoListAdded = { productId: string; name: string; measure: string | null; protocol: string | null; added: boolean; why: string | null; position: number | null };

/**
 * Agrega productos con su medida a la lista, al final o en la posición pedida (desde 1). El protocolo, sin decirlo,
 * es el del tipo de producto. Una fila que ya está y no está Registrada no se repite. Con dryRun solo dice qué haría.
 */
export async function addToPhotoList(db: Db, args: { accountId: string; items: PhotoListAdd[]; userId: string | null; dryRun?: boolean }): Promise<PhotoListAdded[]> {
  const current = await loadPhotoList(db, args.accountId);
  const protocols = await db.shootProtocol.findMany({ where: { accountId: args.accountId, archivedAt: null }, orderBy: { position: 'asc' }, select: { id: true, name: true, productType: true } });
  const out: PhotoListAdded[] = [];
  const pending = new Set(current.filter((r) => r.state !== 'DONE').map((r) => `${r.productId}|${r.variantKey ?? ''}`));
  let size = current.length;
  for (const item of args.items) {
    const product = await db.product.findFirst({ where: { id: item.productId, accountId: args.accountId }, select: { id: true, name: true, productType: true, variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } });
    if (!product) throw new PhotoListError('El producto no está en la cuenta.');
    const measures = measuresOf(product.variants);
    const key = item.variantKey ?? null;
    const measure = key ? (measures.find((m) => m.key === key) ?? null) : null;
    if (key && !measure) throw new PhotoListError(`${product.name} no tiene esa medida. Sus medidas: ${measures.map((m) => m.label).join(', ') || 'ninguna'}.`);
    if (!key && measures.length >= 2) throw new PhotoListError(`${product.name} tiene varias medidas: elegí una. Sus medidas: ${measures.map((m) => m.label).join(', ')}.`);
    // Con una sola medida, la fila es de esa.
    const variantKey = key ?? (measures.length === 1 ? measures[0].key : null);
    const chosen = measure ?? (measures.length === 1 ? measures[0] : null);
    const protocol = item.protocolId
      ? (protocols.find((p) => p.id === item.protocolId) ?? null)
      : (protocols.find((p) => p.productType && product.productType && p.productType.trim().toLowerCase() === product.productType.trim().toLowerCase()) ?? null);
    if (item.protocolId && !protocol) throw new PhotoListError('Ese protocolo no está, o está archivado.');
    const base = { productId: product.id, name: product.name, measure: chosen?.label ?? null, protocol: protocol?.name ?? null };
    const dupKey = `${product.id}|${variantKey ?? ''}`;
    if (pending.has(dupKey)) {
      out.push({ ...base, added: false, why: 'Ya está en la lista y todavía no está Registrado.', position: null });
      continue;
    }
    pending.add(dupKey);
    const at = Math.min(Math.max((item.position ?? size + 1) - 1, 0), size);
    if (!args.dryRun) {
      await db.$transaction(async (tx) => {
        await tx.photoListItem.updateMany({ where: { accountId: args.accountId, position: { gte: at } }, data: { position: { increment: 1 } } });
        await tx.photoListItem.create({ data: { accountId: args.accountId, productId: product.id, variantKey, variantLabel: chosen?.label ?? null, protocolId: protocol?.id ?? null, position: at, addedById: args.userId } });
      });
    }
    size++;
    out.push({ ...base, added: true, why: protocol ? null : 'Sin protocolo: no hay uno para su tipo de producto.', position: at + 1 });
  }
  if (!args.dryRun) await renumber(db, args.accountId);
  return out;
}

/** Deja las posiciones seguidas, desde 0, en el orden en que están. */
async function renumber(db: Db, accountId: string): Promise<void> {
  const items = await db.photoListItem.findMany({ where: { accountId }, orderBy: [{ position: 'asc' }, { addedAt: 'asc' }], select: { id: true, position: true } });
  await db.$transaction(items.flatMap((it, i) => (it.position === i ? [] : [db.photoListItem.update({ where: { id: it.id }, data: { position: i } })])));
}

async function own(db: Db, accountId: string, itemId: string) {
  const item = await db.photoListItem.findFirst({ where: { id: itemId, accountId }, select: { id: true, finishedAt: true, finishedByHand: true } });
  if (!item) throw new PhotoListError('Esa fila ya no está en la lista.');
  return item;
}

/** Lleva una fila al lugar `to` (desde 0) de la lista entera. */
export async function movePhotoListItem(db: Db, args: { accountId: string; itemId: string; to: number }): Promise<void> {
  await own(db, args.accountId, args.itemId);
  const ids = (await db.photoListItem.findMany({ where: { accountId: args.accountId }, orderBy: [{ position: 'asc' }, { addedAt: 'asc' }], select: { id: true } })).map((i) => i.id);
  const rest = ids.filter((id) => id !== args.itemId);
  rest.splice(Math.min(Math.max(args.to, 0), rest.length), 0, args.itemId);
  await db.$transaction(rest.map((id, i) => db.photoListItem.update({ where: { id }, data: { position: i } })));
}

/** Saca una fila de la lista. Lo registrado del producto no se toca. */
export async function removePhotoListItem(db: Db, args: { accountId: string; itemId: string }): Promise<void> {
  await own(db, args.accountId, args.itemId);
  await db.photoListItem.delete({ where: { id: args.itemId } });
  await renumber(db, args.accountId);
}

/** Marca una fila Registrado a mano, aunque falten pasos. Queda quién lo hizo. */
export async function finishPhotoListItem(db: Db, args: { accountId: string; itemId: string; userId: string | null; now?: Date }): Promise<void> {
  const item = await own(db, args.accountId, args.itemId);
  if (item.finishedByHand) return;
  await db.photoListItem.update({ where: { id: item.id }, data: { finishedByHand: true, finishedAt: args.now ?? new Date(), finishedById: args.userId } });
}

// ───────────────────────────── De qué producto y medida se habla ─────────────────────────────

export type ListTarget = { product: string; measure?: string | null; protocol?: string | null; position?: number | null; create?: NewForList | null };
// Lo mínimo para crear el producto o la medida que falta, como en la pantalla.
export type NewForList = { name?: string | null; productType?: string | null; brand?: string | null; partNumber?: string | null; sku?: string | null };

const same = (a: string | null | undefined, b: string) => (a ?? '').trim().toLowerCase() === b.trim().toLowerCase();

/** El producto, por su id, número de pieza, SKU o nombre. Null si no hay ninguno; error si hay varios. */
export async function findListProduct(db: Db, accountId: string, ref: string): Promise<string | null> {
  const q = ref.trim();
  if (!q) throw new PhotoListError('Falta el producto.');
  const byId = await db.product.findFirst({ where: { id: q, accountId }, select: { id: true } });
  if (byId) return byId.id;
  const exact = await db.product.findMany({
    where: { accountId, OR: [{ partNumber: { equals: q, mode: 'insensitive' } }, { variants: { some: { sku: { equals: q, mode: 'insensitive' } } } }] },
    take: 5,
    select: { id: true, name: true },
  });
  const found = exact.length > 0 ? exact : await db.product.findMany({ where: { accountId, name: { contains: q, mode: 'insensitive' } }, take: 5, select: { id: true, name: true } });
  if (found.length > 1) throw new PhotoListError(`Hay más de un producto con «${q}»: ${found.map((p) => p.name).join('; ')}. Pasá el id o el SKU.`);
  return found[0]?.id ?? null;
}

/**
 * Resuelve cada pedido a su producto, su medida y su protocolo. Con create, crea el producto o la medida que falte
 * con lo mínimo, e intenta el cruce con Insur por el SKU. Con dryRun no crea nada: dice qué crearía.
 */
export async function resolveListTargets(
  db: Db,
  args: { accountId: string; targets: ListTarget[]; userId: string | null; dryRun?: boolean },
): Promise<{ items: PhotoListAdd[]; notes: string[]; wouldCreate: string[] }> {
  const { createShootProduct, addShootMeasures } = await import('@/lib/shoot');
  const protocols = await db.shootProtocol.findMany({ where: { accountId: args.accountId, archivedAt: null }, select: { id: true, name: true } });
  const items: PhotoListAdd[] = [];
  const notes: string[] = [];
  const wouldCreate: string[] = [];
  for (const t of args.targets) {
    let productId = await findListProduct(db, args.accountId, t.product);
    let made = false;
    const wanted = t.measure?.trim() || null;
    const sku = t.create?.sku?.trim() || null;
    if (!productId) {
      if (!t.create) throw new PhotoListError(`No hay un producto «${t.product}». Para crearlo, pasá sus datos mínimos (tipo, marca, número de pieza, nombre y SKU).`);
      const name = t.create.name?.trim() || t.product.trim();
      if (args.dryRun) {
        wouldCreate.push(`El producto ${name}${wanted ? `, con la medida ${wanted}` : ''}${sku ? ` (SKU ${sku})` : ''}.`);
        continue;
      }
      productId = await createShootProduct(db, {
        accountId: args.accountId,
        input: { name, partNumber: t.create.partNumber ?? t.product, brand: t.create.brand ?? '', productType: t.create.productType ?? '', measures: wanted || sku ? [{ measure: wanted ?? '', sku: sku ?? '' }] : [], pieces: [] },
      });
      notes.push(`Se creó el producto ${name}.`);
      made = true;
    }
    const load = () => db.product.findUniqueOrThrow({ where: { id: productId! }, select: { name: true, variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } });
    let product = await load();
    const pick = () => {
      const measures = measuresOf(product.variants);
      if (!wanted) return measures.length === 1 ? measures[0] : null;
      const plain = (s: string | null | undefined) => (s ?? '').trim().toUpperCase().replace(',', '.').replace(/^\+/, '').replace(/\s*MM$/, '');
      return measures.find((m) => m.key === wanted || plain(m.label) === plain(wanted) || plain(m.measure) === plain(wanted) || same(m.sku, wanted)) ?? null;
    };
    let measure = pick();
    if (wanted && !measure) {
      if (!t.create) throw new PhotoListError(`${product.name} no tiene la medida «${wanted}». Sus medidas: ${measuresOf(product.variants).map((m) => m.label).join(', ') || 'ninguna'}. Para crearla, pasá su SKU.`);
      if (args.dryRun) {
        wouldCreate.push(`La medida ${wanted} de ${product.name}${sku ? ` (SKU ${sku})` : ''}.`);
        continue;
      }
      await addShootMeasures(db, { accountId: args.accountId, productId, input: [{ measure: wanted, sku: sku ?? '' }], userId: args.userId });
      notes.push(`Se creó la medida ${wanted} de ${product.name}.`);
      made = true;
      product = await load();
      measure = pick();
    }
    // Lo recién creado se intenta cruzar con Insur por su SKU, como en la lectura diaria.
    if (made && (measure?.sku ?? sku)) notes.push(await crossWithInsur(db, { accountId: args.accountId, productId, variants: product.variants, variantKey: measure?.key ?? null, sku: (measure?.sku ?? sku)!, userId: args.userId }));
    const protocol = t.protocol?.trim() ? (protocols.find((p) => p.id === t.protocol!.trim() || same(p.name, t.protocol!)) ?? null) : null;
    if (t.protocol?.trim() && !protocol) throw new PhotoListError(`No hay un protocolo «${t.protocol}». Los que hay: ${protocols.map((p) => p.name).join(', ') || 'ninguno'}.`);
    items.push({ productId, variantKey: measure?.key ?? null, protocolId: protocol?.id ?? null, position: t.position ?? null });
  }
  return { items, notes, wouldCreate };
}

/** Pide o confirma el cruce de una medida con el artículo de Insur de ese SKU. Devuelve qué pasó, en palabras. */
async function crossWithInsur(db: Db, a: { accountId: string; productId: string; variants: { sku: string | null; measure: string | null }[]; variantKey: string | null; sku: string; userId: string | null }): Promise<string> {
  const settings = await db.insurSettings.findUnique({ where: { accountId: a.accountId }, select: { accountId: true } });
  if (!settings) return 'La cuenta no usa el sistema de Insur: no se cruzó.';
  const slots = stockSlots(a.variants);
  const key = slots.length === 1 ? NO_MEASURE : (slots.find((s) => s.key === a.variantKey)?.key ?? null);
  if (key === null || !a.userId) return `No se pudo cruzar ${a.sku} con Insur: cruzalo en Sistema de Insur.`;
  // Un artículo que ya está cruzado con otra medida no se toca.
  const taken = await db.insurArticleLink.findFirst({ where: { accountId: a.accountId, code: { equals: a.sku, mode: 'insensitive' }, status: { in: ['AUTO', 'CONFIRMED'] }, NOT: { productId: a.productId, key } }, select: { code: true } });
  if (taken) return `El artículo ${taken.code} de Insur ya está cruzado con otro producto: no se cruzó.`;
  try {
    const { setInsurLink } = await import('@/lib/insur');
    const r = await setInsurLink(db, { accountId: a.accountId, link: a.sku, choice: { productId: a.productId, key }, userId: a.userId });
    return r.status === 'REQUESTED' ? `No hay un artículo ${a.sku} entre los leídos de Insur: el cruce quedó pedido y se hace solo en la próxima lectura, si existe.` : `Cruzado con el artículo ${r.code} de Insur: el stock llega en la próxima lectura.`;
  } catch (e) {
    return `No se cruzó con Insur: ${e instanceof Error ? e.message : 'no se pudo.'}`;
  }
}
