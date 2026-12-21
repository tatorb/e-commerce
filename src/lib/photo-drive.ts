import type { PrismaClient } from '@/generated/prisma/client';
import { copyFile, getFile, withDriveToken } from './drive';
import { measuresOf } from './media';
import { baseName, photoFolderId, photoOwner } from './photo-files';
import { photoStepsFor } from './photo-measures';
import { asIsCheckFor, tidyCorrected } from './photo-commands';
import { setAsIs } from './photo-queue';
import { addDriveOriginal, originalProblem, PhotoError } from './photos';
import { productCode } from './publication-facts';

// Una foto que ya viene editada, tomada de un archivo del Drive: entra a la
// línea del paso Fotos con su paso del protocolo, y si se pide se usa tal cual.
// También lo que se lee del nombre de un archivo de Originales, que Registro de
// productos arma así: «producto · medida · paso · fecha hora». Recibe la base
// por parámetro para poder probarlo.

type Db = PrismaClient;

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

/** El paso y la medida que dice el nombre de un archivo, si alguna de sus partes es un paso o una medida del producto. */
export function marksFromName<S extends { id: string; title: string }, M extends { key: string; label: string }>(name: string, steps: S[], measures: M[]): { step: S | null; measure: M | null } {
  const parts = baseName(name).split(' · ').map(norm).filter(Boolean);
  // Un paso que se llama igual en dos protocolos no se adivina.
  const stepOf = (part: string) => {
    const found = steps.filter((s) => norm(s.title) === part);
    return found.length === 1 ? found[0] : null;
  };
  let step: S | null = null;
  let measure: M | null = null;
  // La primera parte es el producto: no se toma como paso ni como medida.
  for (const part of parts.slice(1)) {
    step ??= stepOf(part);
    measure ??= measures.find((m) => norm(m.label) === part) ?? null;
  }
  return { step, measure };
}

/** Lo que dice el nombre de un archivo de Originales de ese producto. */
export async function nameMarksFor(db: Db, args: { accountId: string; productId: string }) {
  const [steps, product] = await Promise.all([
    photoStepsFor(db, args),
    db.product.findUniqueOrThrow({ where: { id: args.productId }, select: { variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } }),
  ]);
  const all = measuresOf(product.variants);
  const measures = all.length >= 2 ? all : [];
  return (name: string) => {
    const { step, measure } = marksFromName(name, steps, measures);
    return { shootStepId: step?.id ?? null, variantKey: measure?.key ?? null, variantLabel: measure?.label ?? null };
  };
}

const stamp = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}.${p(d.getUTCMinutes())}.${p(d.getUTCSeconds())}`;
};

/** El id de un archivo del Drive, de su id o de su link. */
export function driveFileId(ref: string): string | null {
  const text = ref.trim();
  const fromLink = text.match(/\/d\/([A-Za-z0-9_-]{15,})/)?.[1] ?? text.match(/[?&]id=([A-Za-z0-9_-]{15,})/)?.[1];
  if (fromLink) return fromLink;
  return /^[A-Za-z0-9_-]{10,}$/.test(text) ? text : null;
}

export type DrivePhotoResult = {
  editId: string;
  name: string;
  step: string | null;
  asIs: boolean;
  // Si el archivo no estaba en Originales del producto: se copió ahí, y el del origen no se tocó.
  copied: boolean;
  already: boolean;
  // Las otras fotos del mismo paso y la misma medida: al ordenar como el protocolo va la nueva, y estas quedan sin elegir.
  replaces: { editId: string; name: string }[];
};

/**
 * Suma a la línea del paso Fotos una foto que está en el Drive, con su paso del protocolo. Si el archivo no está en
 * Originales del producto, se copia ahí. Con asIs se usa tal cual, si el canal de la publicación acepta el archivo así.
 * Si el paso ya tenía otra foto de la misma medida, la nueva pasa adelante: al ordenar como el protocolo va ella.
 */
export async function addPhotoFromDrive(
  db: Db,
  args: { accountId: string; publicationId: string; fileRef: string; step?: string | null; asIs?: boolean; userId: string | null; now?: Date },
): Promise<DrivePhotoResult> {
  const pub = await db.publication.findFirst({ where: { id: args.publicationId, product: { accountId: args.accountId } }, select: { id: true, productId: true, product: { select: { name: true, partNumber: true, variants: { select: { sku: true, measure: true } } } } } });
  if (!pub) throw new PhotoError('La publicación no es de esta cuenta.');
  const fileId = driveFileId(args.fileRef);
  if (!fileId) throw new PhotoError('Eso no parece el id ni el link de un archivo del Drive.');
  const steps = await photoStepsFor(db, { accountId: args.accountId, productId: pub.productId });
  let step: { id: string; title: string } | null = null;
  if (args.step?.trim()) {
    const found = steps.filter((s) => norm(s.title) === norm(args.step!) || s.id === args.step!.trim());
    if (found.length === 0) throw new PhotoError(`No hay un paso «${args.step}». Los pasos son: ${steps.map((s) => s.title).join(', ') || 'ninguno'}.`);
    if (found.length > 1) throw new PhotoError(`Hay ${found.length} pasos que se llaman «${args.step}»: mandá el id del paso.`);
    step = found[0];
  }
  const owner = await photoOwner(db, pub.productId);
  const placed = await withDriveToken(db, async (token, email) => {
    const file = await getFile(token, fileId, 'id,name,size,parents,trashed,mimeType');
    if (!file || file.trashed) throw new PhotoError('No se encontró ese archivo en el Drive del estudio. Tiene que estar en ese Drive o compartido con su cuenta, y no en la papelera.');
    const problem = originalProblem({ name: file.name ?? '', size: file.size });
    if (problem) throw new PhotoError(problem);
    const folder = await photoFolderId(db, token, email, owner, 'originales');
    if (file.parents?.includes(folder)) return { file: { id: file.id, name: file.name ?? 'foto', size: file.size }, copied: false };
    // Está en otro lado: va una copia a Originales, con el nombre del protocolo. El del origen no se toca.
    const ext = (file.name ?? '').match(/\.[^.]+$/)?.[0] ?? '.jpg';
    const name = [productCode(pub.product) ?? pub.product.name, step?.title, stamp(args.now ?? new Date())].filter(Boolean).join(' · ').replace(/[\\/:*?"<>|]+/g, '-') + ext;
    const made = await copyFile(token, file.id, { to: folder, name });
    return { file: { id: made.id, name: made.name, size: made.size || Number(file.size ?? 0) }, copied: true };
  });
  const type = (placed.file.name.match(/\.([^.]+)$/)?.[1] ?? '').toLowerCase();
  const mime = type === 'png' ? 'image/png' : type === 'jpg' || type === 'jpeg' ? 'image/jpeg' : `image/${type}`;
  if (args.asIs) {
    const no = (await asIsCheckFor(db, pub.id))({ type: mime, size: Number(placed.file.size ?? 0) });
    if (no) throw new PhotoError(`No se puede usar tal cual: ${no}`);
  }
  const before = await db.photoEdit.findUnique({ where: { originalUrl: `drive:${placed.file.id}` }, select: { id: true } });
  const edit = await addDriveOriginal(db, { productId: pub.productId, file: placed.file, userId: args.userId, asIs: args.asIs === true });
  if (edit.productId !== pub.productId) throw new PhotoError('Ese archivo ya es una foto de otro producto.');
  if (args.asIs !== undefined && edit.asIs !== args.asIs) await setAsIs(db, { editId: edit.id, asIs: args.asIs });
  // El paso pedido o, si no se pidió, el que diga su nombre.
  const named = (await nameMarksFor(db, { accountId: args.accountId, productId: pub.productId }))(placed.file.name);
  const stepId = step?.id ?? edit.shootStepId ?? named.shootStepId;
  const variantKey = edit.variantKey ?? named.variantKey;
  if (stepId !== edit.shootStepId || variantKey !== edit.variantKey) {
    await db.photoEdit.update({ where: { id: edit.id }, data: { shootStepId: stepId, ...(variantKey !== edit.variantKey ? { variantKey, variantLabel: named.variantLabel } : {}) } });
  }
  // Las otras del mismo paso y la misma medida: la nueva pasa adelante de todas.
  const same = stepId
    ? await db.photoEdit.findMany({ where: { productId: pub.productId, archivedAt: null, shootStepId: stepId, variantKey, id: { not: edit.id } }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }], select: { id: true, originalName: true, position: true } })
    : [];
  if (same.length > 0 && same[0].position <= edit.position) {
    await db.$transaction([
      db.photoEdit.update({ where: { id: edit.id }, data: { position: same[0].position } }),
      db.photoEdit.update({ where: { id: same[0].id }, data: { position: edit.position } }),
    ]);
  }
  if (args.asIs) await tidyCorrected(db, pub.productId);
  return { editId: edit.id, name: placed.file.name, step: steps.find((s) => s.id === stepId)?.title ?? null, asIs: args.asIs ?? edit.asIs, copied: placed.copied, already: Boolean(before), replaces: same.map((s) => ({ editId: s.id, name: s.originalName })) };
}
