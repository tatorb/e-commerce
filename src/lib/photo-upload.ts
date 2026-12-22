import { createHash, randomBytes } from 'node:crypto';
import type { PrismaClient } from '@/generated/prisma/client';
import { driveFailure, isUploadSessionUrl, startResumableUpload, uploadContent, withDriveToken, type DriveFile } from './drive';
import { photoFolderId, photoOwner } from './photo-files';
import { photoStepsFor } from './photo-measures';
import { addDriveOriginal } from './photos';

// Subir una foto a un producto con un link de un solo uso, sin sesión: sirve
// para mandarla con fetch desde cualquier página. El link vence a los 30
// minutos. La imagen queda en Originales del producto, en el Drive, lista para
// usar tal cual, como las copiadas de otro producto. Una imagen de hasta 4 MB
// va en un solo PUT; una más grande, en partes de 4 MB con Content-Range,
// porque el servidor de la app no recibe más que eso por pedido. Recibe la base
// por parámetro para poder probarlo.

type Db = PrismaClient;

export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const UPLOAD_PART_BYTES = 4 * 1024 * 1024;
export const UPLOAD_TTL_MS = 30 * 60_000;
const TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png' };

export class PhotoUploadError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const cleanName = (name: string) => name.replace(/[\\/\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);

/** El ancho y el alto de un JPG o un PNG, leídos de su comienzo. Null si no se reconocen. */
export function imageSize(data: Uint8Array): { width: number; height: number; type: 'image/jpeg' | 'image/png' } | null {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length > 24 && v.getUint32(0) === 0x89504e47 && v.getUint32(4) === 0x0d0a1a0a) return { width: v.getUint32(16), height: v.getUint32(20), type: 'image/png' };
  if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) {
    let i = 2;
    while (i + 9 < data.length) {
      if (data[i] !== 0xff) return null;
      const marker = data[i + 1];
      // Los marcadores que traen el tamaño de la imagen.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: v.getUint16(i + 5), width: v.getUint16(i + 7), type: 'image/jpeg' };
      i += 2 + v.getUint16(i + 2);
    }
    return { width: 0, height: 0, type: 'image/jpeg' };
  }
  return null;
}

/** Abre una subida: devuelve el link, que no se guarda en ningún lado, y cuándo vence. */
export async function createPhotoUpload(
  db: Db,
  // dryRun: revisa el nombre y el paso y no abre nada.
  args: { accountId: string; publicationId: string; fileName: string; step?: string | null; userId: string | null; now?: Date; dryRun?: boolean },
): Promise<{ id: string; token: string; expiresAt: Date; fileName: string; step: string | null }> {
  const now = args.now ?? new Date();
  const pub = await db.publication.findFirst({ where: { id: args.publicationId, product: { accountId: args.accountId } }, select: { id: true, productId: true } });
  if (!pub) throw new PhotoUploadError('La publicación no es de esta cuenta.', 404);
  const fileName = cleanName(args.fileName);
  if (!/\.(jpe?g|png)$/i.test(fileName)) throw new PhotoUploadError('El nombre del archivo tiene que terminar en .jpg, .jpeg o .png.');
  let step: { id: string; title: string } | null = null;
  if (args.step?.trim()) {
    const steps = await photoStepsFor(db, { accountId: args.accountId, productId: pub.productId });
    const wanted = args.step.trim().toLowerCase();
    const found = steps.filter((s) => s.title.trim().toLowerCase() === wanted || s.id === args.step!.trim());
    if (found.length === 0) throw new PhotoUploadError(`No hay un paso «${args.step}». Los pasos son: ${steps.map((s) => s.title).join(', ') || 'ninguno'}.`);
    if (found.length > 1) throw new PhotoUploadError(`Hay ${found.length} pasos que se llaman «${args.step}»: mandá el id del paso.`);
    step = found[0];
  }
  if (args.dryRun) return { id: '', token: '', expiresAt: new Date(now.getTime() + UPLOAD_TTL_MS), fileName, step: step?.title ?? null };
  const token = randomBytes(32).toString('base64url');
  const row = await db.photoUpload.create({
    data: { tokenHash: hashOf(token), accountId: args.accountId, productId: pub.productId, publicationId: pub.id, fileName, shootStepId: step?.id ?? null, createdById: args.userId, expiresAt: new Date(now.getTime() + UPLOAD_TTL_MS) },
  });
  return { id: row.id, token, expiresAt: row.expiresAt, fileName, step: step?.title ?? null };
}

export type UploadState = {
  id: string;
  state: 'esperando' | 'en_partes' | 'llegó' | 'vencida';
  fileName: string;
  expiresAt: Date;
  received: number;
  total: number | null;
  size: number | null;
  photoEditId: string | null;
  usedAt: Date | null;
  width: number | null;
  height: number | null;
  lastError: string | null;
};

const stateOf = (r: { usedAt: Date | null; photoEditId: string | null; expiresAt: Date; sessionUrl: string | null }, now: Date): UploadState['state'] =>
  r.usedAt && r.photoEditId ? 'llegó' : r.expiresAt <= now ? 'vencida' : r.sessionUrl ? 'en_partes' : 'esperando';

/** Si llegó: el tamaño y la foto que quedó. */
export async function photoUploadState(db: Db, args: { accountId: string; uploadId: string; now?: Date }): Promise<UploadState> {
  const r = await db.photoUpload.findFirst({ where: { id: args.uploadId, accountId: args.accountId } });
  if (!r) throw new PhotoUploadError('No hay una subida con ese id en la cuenta.', 404);
  return { id: r.id, state: stateOf(r, args.now ?? new Date()), fileName: r.fileName, expiresAt: r.expiresAt, received: r.received, total: r.total, size: r.size, photoEditId: r.photoEditId, usedAt: r.usedAt, width: r.width, height: r.height, lastError: r.lastError };
}

const RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;

/**
 * Recibe la imagen, entera o una parte. Entera: se guarda y el link queda usado. En partes: cada una se reenvía a la
 * subida abierta en el Drive; con la última, se guarda. Devuelve si terminó y cuánto lleva.
 */
export async function receivePhotoUpload(
  db: Db,
  args: { token: string; type: string; range: string | null; data: Uint8Array; now?: Date },
): Promise<{ done: boolean; received: number; total: number; photo?: { key: string; id: string; size: number; width: number | null; height: number | null; step: boolean } }> {
  const now = args.now ?? new Date();
  const ticket = await db.photoUpload.findUnique({ where: { tokenHash: hashOf(args.token) } });
  if (!ticket) throw new PhotoUploadError('El link de subida no existe.', 404);
  if (ticket.usedAt) throw new PhotoUploadError('Este link ya se usó: sirve para una sola imagen. Pedí otro.', 410);
  if (ticket.expiresAt <= now) throw new PhotoUploadError('El link de subida venció: dura 30 minutos. Pedí otro.', 410);
  const type = args.type.split(';')[0].trim().toLowerCase();
  if (!TYPES[type]) throw new PhotoUploadError('Solo se aceptan imágenes JPG o PNG: mandá el encabezado Content-Type image/jpeg o image/png.', 415);
  if (args.data.byteLength === 0) throw new PhotoUploadError('El pedido llegó vacío: la imagen va en el cuerpo del PUT.');
  if (args.data.byteLength > UPLOAD_PART_BYTES) throw new PhotoUploadError('Cada pedido puede traer hasta 4 MB. Una imagen más grande va en partes de 4 MB, con el encabezado Content-Range.', 413);

  const fail = async (message: string, status = 400): Promise<never> => {
    await db.photoUpload.update({ where: { id: ticket.id }, data: { lastError: message.slice(0, 500) } }).catch(() => undefined);
    throw new PhotoUploadError(message, status);
  };
  const range = args.range ? RANGE.exec(args.range.trim()) : null;
  if (args.range && !range) await fail('Content-Range tiene que ser «bytes desde-hasta/total», por ejemplo «bytes 0-4194303/6000000».');
  const from = range ? Number(range[1]) : 0;
  const to = range ? Number(range[2]) : args.data.byteLength - 1;
  const total = range ? Number(range[3]) : args.data.byteLength;
  if (total > UPLOAD_MAX_BYTES) await fail('La imagen pesa más de 10 MB.', 413);
  if (to - from + 1 !== args.data.byteLength || to >= total) await fail('Content-Range no coincide con lo que llegó en el pedido.');
  if (from !== ticket.received) await fail(`Se esperaba la parte que empieza en el byte ${ticket.received}, y llegó la que empieza en ${from}.`, 409);
  // Con la primera parte se mira que sea de verdad una imagen, y de qué tamaño.
  let { width, height } = ticket;
  if (from === 0) {
    const seen = imageSize(args.data);
    if (!seen || seen.type !== type) await fail('El archivo no es una imagen JPG o PNG válida, o no coincide con su Content-Type.', 415);
    width = seen!.width || null;
    height = seen!.height || null;
  } else if (ticket.type && ticket.type !== type) await fail('El Content-Type cambió entre una parte y otra.');
  const name = `${ticket.fileName.replace(/\.[^.]+$/, '')}.${TYPES[type]}`;
  const single = from === 0 && to === total - 1;
  if (single) {
    // La toma este pedido: dos a la vez con el mismo link no guardan dos fotos.
    const mine = await db.photoUpload.updateMany({ where: { id: ticket.id, usedAt: null, claimedAt: null }, data: { claimedAt: now } });
    if (mine.count === 0) throw new PhotoUploadError('Este link ya se está usando en otro pedido.', 409);
  }

  let file: DriveFile | null = null;
  try {
    file = await withDriveToken(db, async (driveToken, email) => {
      if (single) {
        const folder = await photoFolderId(db, driveToken, email, await photoOwner(db, ticket.productId), 'originales');
        return uploadContent(driveToken, { folderId: folder, name, type, data: args.data, properties: { subida: ticket.id } });
      }
      let session = ticket.sessionUrl;
      if (!session) {
        const folder = await photoFolderId(db, driveToken, email, await photoOwner(db, ticket.productId), 'originales');
        session = await startResumableUpload(driveToken, { folderId: folder, name, type, size: total, properties: { subida: ticket.id } });
        await db.photoUpload.update({ where: { id: ticket.id }, data: { sessionUrl: session, total, type, width, height, claimedAt: now } });
      } else if (ticket.total !== total) {
        throw new PhotoUploadError('El total de Content-Range cambió entre una parte y otra.');
      }
      if (!isUploadSessionUrl(session)) throw new PhotoUploadError('La subida quedó mal abierta: pedí otro link.', 500);
      const res = await fetch(session, { method: 'PUT', headers: { 'Content-Range': `bytes ${from}-${to}/${total}` }, body: args.data as BodyInit, redirect: 'manual', signal: AbortSignal.timeout(50_000), cache: 'no-store' });
      if (res.status === 308) return null;
      if (!res.ok) throw driveFailure(res.status, await res.json().catch(() => null));
      return (await res.json()) as DriveFile;
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : 'No se pudo guardar la imagen.';
    // Entera y falló: el link vuelve a servir.
    if (single) await db.photoUpload.update({ where: { id: ticket.id }, data: { claimedAt: null, lastError: message.slice(0, 500) } }).catch(() => undefined);
    if (e instanceof PhotoUploadError) throw e;
    throw new PhotoUploadError(`No se pudo guardar en el Drive: ${message}`, 502);
  }
  if (!file) {
    await db.photoUpload.update({ where: { id: ticket.id }, data: { received: to + 1, lastError: null } });
    return { done: false, received: to + 1, total };
  }
  if (!file.id) throw new PhotoUploadError('El Drive no confirmó el archivo.', 502);
  const edit = await addDriveOriginal(db, { productId: ticket.productId, file: { id: file.id, name, size: total }, userId: ticket.createdById, asIs: true });
  await db.photoEdit.update({ where: { id: edit.id }, data: { width, height, ...(ticket.shootStepId ? { shootStepId: ticket.shootStepId } : {}) } });
  await db.photoUpload.update({ where: { id: ticket.id }, data: { usedAt: now, photoEditId: edit.id, size: total, received: total, total, type, width, height, sessionUrl: null, lastError: null } });
  await db.channelSyncChange.create({
    data: { publicationId: ticket.publicationId, field: 'photos', kind: 'COPIED_FROM_PRODUCT', message: `Se subió una foto al producto por un link de subida: ${name}.`, userId: ticket.createdById },
  });
  return { done: true, received: total, total, photo: { key: `corregida:${edit.id}`, id: edit.id, size: total, width, height, step: Boolean(ticket.shootStepId) } };
}

/** Saca del producto la foto que entró por una subida, y manda su archivo a la papelera del Drive. Para las de prueba. */
export async function discardUploadedPhoto(db: Db, args: { accountId: string; uploadId: string }): Promise<{ removed: boolean; key: string | null }> {
  const r = await db.photoUpload.findFirst({ where: { id: args.uploadId, accountId: args.accountId } });
  if (!r) throw new PhotoUploadError('No hay una subida con ese id en la cuenta.', 404);
  if (!r.photoEditId) return { removed: false, key: null };
  const edit = await db.photoEdit.findUnique({ where: { id: r.photoEditId }, select: { id: true, originalUrl: true, archivedAt: true } });
  if (!edit || edit.archivedAt) return { removed: false, key: `corregida:${r.photoEditId}` };
  const { archivePhoto } = await import('./photo-queue');
  await archivePhoto(db, edit.id);
  const { driveIdOf, trashFile } = await import('./drive');
  const fileId = driveIdOf(edit.originalUrl);
  if (fileId) await withDriveToken(db, (driveToken) => trashFile(driveToken, fileId)).catch((e) => console.error('No se pudo mandar a la papelera la foto de prueba', e instanceof Error ? e.message : e));
  return { removed: true, key: `corregida:${edit.id}` };
}
