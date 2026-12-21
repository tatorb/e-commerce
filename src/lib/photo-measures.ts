import type { PrismaClient } from '@/generated/prisma/client';
import { markLabelOf, markState, type MarkState } from '@/domain/photo-measures';
import { measuresOf, type Measure } from '@/lib/media';
import { photoFileHref } from '@/lib/photo-rules';

// Las medidas de las fotos de un producto con varias medidas, y la medida que
// vende cada publicación de su familia: cuáles apuntan a una medida que ya no
// está en la ficha, para avisar y dejar elegir a cuál va cada una. Nada se
// corrige solo. Recibe la base por parámetro para poder probarlo.

type Db = PrismaClient;

export class PhotoMeasureError extends Error {}

export type MeasureCheck = Awaited<ReturnType<typeof measureCheck>>;

/** Lo que hay que revisar de las medidas de un producto. Sin medidas para marcar (menos de dos), nada. */
export async function measureCheck(db: Db, productId: string) {
  const product = await db.product.findUniqueOrThrow({
    where: { id: productId },
    select: {
      variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } },
      photoEdits: {
        where: { archivedAt: null },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
        select: { id: true, originalName: true, previewUrl: true, variantKey: true, variantLabel: true },
      },
      videos: { where: { goneAt: null }, select: { id: true, name: true, variantKey: true, variantLabel: true } },
      // Las archivadas ya no son de ninguna familia: no se les pide medida.
      publications: { where: { familyId: { not: null }, archivedAt: null }, select: { id: true, title: true, externalId: true, variantKey: true, familyId: true } },
    },
  });
  const measures = measuresOf(product.variants);
  const many = measures.length >= 2;
  const photos = product.photoEdits.map((e) => ({
    editId: e.id,
    name: e.originalName,
    thumb: photoFileHref(e.previewUrl ? 'antes' : 'original', { foto: e.id }),
    state: many ? markState(e.variantKey, e.variantLabel, measures) : ({ kind: 'all' } as MarkState),
  }));
  const videos = product.videos.map((v) => ({ videoId: v.id, name: v.name, state: many ? markState(v.variantKey, v.variantLabel, measures) : ({ kind: 'all' } as MarkState) }));
  // En una familia, cada publicación vende una medida: sin medida o con una que ya no está, hay que elegirla.
  const members = product.publications.map((p) => {
    const state = markState(p.variantKey, null, measures);
    return { publicationId: p.id, title: p.title, externalId: p.externalId, familyId: p.familyId!, state: state.kind === 'all' ? ({ kind: 'none' } as const) : state };
  });
  const memberIssues = members.filter((m) => m.state.kind !== 'measure');
  // Dos publicaciones de la misma familia con la misma medida tampoco puede ser.
  const repeated = members.filter((m, i) => m.state.kind === 'measure' && members.some((o, j) => j !== i && o.familyId === m.familyId && o.state.kind === 'measure' && o.state.key === (m.state as { key: string }).key));
  return {
    measures: many ? measures : [],
    photos,
    videos,
    members,
    unknownPhotos: photos.filter((p) => p.state.kind === 'unknown'),
    unknownVideos: videos.filter((v) => v.state.kind === 'unknown'),
    memberIssues,
    repeatedMembers: repeated,
    hasIssues: photos.some((p) => p.state.kind === 'unknown') || videos.some((v) => v.state.kind === 'unknown') || memberIssues.length > 0 || repeated.length > 0,
  };
}

/** La medida de la ficha por su clave; null es todas. Si no está en la ficha, error. */
function measureFor(measures: Measure[], key: string | null): { variantKey: string | null; variantLabel: string | null } {
  if (key === null) return { variantKey: null, variantLabel: null };
  const m = measures.find((x) => x.key === key);
  if (!m) throw new PhotoMeasureError('Esa medida no está en la ficha del producto.');
  return { variantKey: m.key, variantLabel: markLabelOf(m) };
}

/**
 * Le pone a cada foto la medida elegida (null: todas). Solo fotos del
 * producto. Lo que ya se eligió en Organización de multimedia no cambia: la
 * pantalla vuelve a proponer el orden con las medidas nuevas.
 */
export async function setPhotoMeasures(
  db: Db,
  args: { accountId: string; productId: string; photos?: { editId: string; variantKey: string | null }[]; videos?: { videoId: string; variantKey: string | null }[] },
): Promise<number> {
  const product = await db.product.findFirst({ where: { id: args.productId, accountId: args.accountId }, select: { variants: { select: { sku: true, measure: true } } } });
  if (!product) throw new PhotoMeasureError('El producto no es de esta cuenta.');
  const measures = measuresOf(product.variants);
  const photos = (args.photos ?? []).map((p) => ({ id: p.editId, data: measureFor(measures, p.variantKey) }));
  const videos = (args.videos ?? []).map((v) => ({ id: v.videoId, data: measureFor(measures, v.variantKey) }));
  return db.$transaction(async (tx) => {
    let n = 0;
    for (const p of photos) {
      const r = await tx.photoEdit.updateMany({ where: { id: p.id, productId: args.productId }, data: p.data });
      if (r.count === 0) throw new PhotoMeasureError('Una de las fotos ya no está en el producto. Recargá la página.');
      n += r.count;
    }
    for (const v of videos) {
      const r = await tx.productVideo.updateMany({ where: { id: v.id, productId: args.productId }, data: v.data });
      if (r.count === 0) throw new PhotoMeasureError('Uno de los videos ya no está en el producto. Recargá la página.');
      n += r.count;
    }
    return n;
  });
}

/** Los pasos de foto que se le pueden marcar a una foto del producto: los del protocolo de su tipo y, si no hay, los de todos los protocolos en uso. */
export async function photoStepsFor(db: Db, args: { accountId: string; productId: string }): Promise<{ id: string; title: string; protocol: string; place: number }[]> {
  const product = await db.product.findFirst({ where: { id: args.productId, accountId: args.accountId }, select: { productType: true } });
  if (!product) throw new PhotoMeasureError('El producto no es de esta cuenta.');
  const protocols = await db.shootProtocol.findMany({
    where: { accountId: args.accountId, archivedAt: null },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    select: { name: true, productType: true, steps: { where: { archivedAt: null, kind: 'PHOTO' }, orderBy: [{ mediaPosition: 'asc' }, { position: 'asc' }], select: { id: true, title: true, mediaPosition: true } } },
  });
  const type = product.productType?.trim().toLowerCase() ?? '';
  const own = protocols.filter((p) => type !== '' && p.productType?.trim().toLowerCase() === type);
  return (own.length > 0 ? own : protocols).flatMap((p) => p.steps.map((s) => ({ id: s.id, title: s.title, protocol: p.name, place: s.mediaPosition + 1 })));
}

/** Le marca a fotos del producto el paso del protocolo con que se sacaron, o se lo saca (null). Así entran al armar como el protocolo. */
export async function setPhotoSteps(db: Db, args: { accountId: string; productId: string; photos: { editId: string; stepId: string | null }[] }): Promise<number> {
  const allowed = new Set((await photoStepsFor(db, args)).map((s) => s.id));
  for (const p of args.photos) if (p.stepId !== null && !allowed.has(p.stepId)) throw new PhotoMeasureError('Ese paso no es de un protocolo de fotos de la cuenta.');
  return db.$transaction(async (tx) => {
    let n = 0;
    for (const p of args.photos) {
      const r = await tx.photoEdit.updateMany({ where: { id: p.editId, productId: args.productId, archivedAt: null }, data: { shootStepId: p.stepId } });
      if (r.count === 0) throw new PhotoMeasureError('Una de las fotos ya no está en el producto. Recargá la página.');
      n += r.count;
    }
    return n;
  });
}

/** Lo que hay que revisar en toda la cuenta: los productos con fotos, videos o publicaciones de familia con una medida que ya no está. */
export async function accountMeasureIssues(db: Db, accountId: string) {
  // Solo los que tienen dos medidas o más y algo marcado o una familia.
  const products = await db.product.findMany({
    where: {
      accountId,
      variants: { some: {} },
      OR: [{ photoEdits: { some: { variantKey: { not: null }, archivedAt: null } } }, { videos: { some: { variantKey: { not: null } } } }, { publications: { some: { familyId: { not: null } } } }],
    },
    select: { id: true, name: true, partNumber: true, _count: { select: { variants: true } } },
    orderBy: { name: 'asc' },
  });
  const out = [];
  for (const p of products.filter((x) => x._count.variants >= 2)) {
    const c = await measureCheck(db, p.id);
    if (!c.hasIssues) continue;
    out.push({ productId: p.id, name: p.name, partNumber: p.partNumber, check: c });
  }
  return out;
}

/** Cómo se dice el estado de una marca. */
export function stateText(s: MarkState | { kind: 'none' }): string {
  if (s.kind === 'all') return 'todas';
  if (s.kind === 'none') return 'sin medida';
  if (s.kind === 'measure') return s.label;
  return `«${s.label}», que ya no está en la ficha${s.guess ? ` (parece ${s.guess.label})` : ''}`;
}
