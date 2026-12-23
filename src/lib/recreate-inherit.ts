import type { PrismaClient } from '@/generated/prisma/client';
import { classifyAccount } from '@/lib/promo/classify';
import { generatePlan } from '@/lib/promo/plan';
import { noteGroup } from '@/lib/publication-notes';

// Lo que la familia nueva hereda de la vieja al recrear un producto en otra
// categoría: responder solo, el clip elegido, las notas del equipo y el
// almanaque de promociones. Cada paso se puede repetir sin duplicar, y si uno
// falla no frena a los demás: queda anotado como pendiente.

type Db = PrismaClient;

export type InheritStep = { key: 'auto_answer' | 'clips' | 'notes' | 'promotions'; label: string; done: boolean; detail: string };

type Args = { accountId: string; productId: string; oldMainId: string; oldIds: string[]; newMainId: string; why: string; userId: string | null; now?: Date };

const failed = (e: unknown) => (e instanceof Error ? e.message : 'No se pudo.');

/** Las publicaciones nuevas: la principal y sus formas de cobro. */
async function newOnes(db: Db, newMainId: string) {
  return db.publication.findMany({ where: { OR: [{ id: newMainId }, { mainOptionId: newMainId }] }, select: { id: true, installments: true, autoAnswer: true } });
}

/** Responder solo: si alguna de las viejas lo tenía prendido, queda prendido en las nuevas. */
async function inheritAutoAnswer(db: Db, a: Args): Promise<string> {
  const on = await db.publication.count({ where: { id: { in: a.oldIds }, autoAnswer: true } });
  if (on === 0) return 'Las viejas no lo tenían prendido.';
  const fresh = await newOnes(db, a.newMainId);
  await db.publication.updateMany({ where: { id: { in: fresh.map((f) => f.id) } }, data: { autoAnswer: true } });
  return `Prendido en ${fresh.length} ${fresh.length === 1 ? 'publicación nueva' : 'publicaciones nuevas'}.`;
}

/**
 * El clip elegido en las viejas queda elegido en las nuevas. El canal lleva el
 * video por producto y la nueva es otro producto del canal: si la vieja ya lo
 * tenía subido, o estaba pedido, en la nueva queda en la cola de subida.
 */
async function inheritClips(db: Db, a: Args): Promise<string> {
  const now = a.now ?? new Date();
  const old = await db.publicationClip.findMany({
    where: { publicationId: { in: a.oldIds }, video: { goneAt: null } },
    orderBy: [{ position: 'asc' }, { chosenAt: 'asc' }],
    select: { videoId: true, position: true, chosenById: true, uploadedAt: true, uploadAskedAt: true },
  });
  if (old.length === 0) return 'Las viejas no tenían clip elegido.';
  const fresh = (await newOnes(db, a.newMainId)).map((f) => f.id);
  const have = new Set((await db.publicationClip.findMany({ where: { publicationId: { in: fresh } }, select: { publicationId: true, videoId: true } })).map((c) => `${c.publicationId}|${c.videoId}`));
  const videos = [...new Set(old.map((o) => o.videoId))];
  let queued = 0;
  for (const videoId of videos) {
    const rows = old.filter((o) => o.videoId === videoId);
    const toQueue = rows.some((r) => r.uploadedAt || r.uploadAskedAt);
    const missing = fresh.filter((id) => !have.has(`${id}|${videoId}`));
    if (missing.length === 0) continue;
    await db.publicationClip.createMany({
      data: missing.map((publicationId) => ({ publicationId, videoId, position: rows[0].position, chosenById: rows[0].chosenById ?? a.userId, chosenAt: now, ...(toQueue ? { uploadAskedAt: now } : {}) })),
      skipDuplicates: true,
    });
    if (toQueue) queued += 1;
  }
  const n = videos.length;
  return `${n} ${n === 1 ? 'clip elegido' : 'clips elegidos'} en la nueva${queued > 0 ? `, ${queued} en la cola de subida: lo sube la extensión de Chrome` : ', sin pedir la subida: las viejas no lo tenían subido'}.`;
}

/** El texto de la nota que dice de dónde salió la nueva. Sirve también para no escribirla dos veces. */
export const originNote = (why: string, oldCode: string | null) => `Recreada desde ${oldCode ?? 'la publicación vieja'}. ${why}`;

/** Las notas de las viejas que no se leen desde la nueva se copian, y se suma una que dice desde cuál se recreó. */
async function inheritNotes(db: Db, a: Args): Promise<string> {
  const group = await noteGroup(db, a.accountId, a.newMainId);
  const seen = await db.publicationNote.findMany({
    where: { OR: [...(group.familyId ? [{ familyId: group.familyId }] : []), { publicationId: { in: group.publicationIds } }] },
    select: { id: true, text: true, createdAt: true },
  });
  const key = (n: { text: string; createdAt: Date }) => `${n.createdAt.getTime()}|${n.text}`;
  const has = new Set(seen.map(key));
  const ids = new Set(seen.map((n) => n.id));
  const old = (await db.publicationNote.findMany({ where: { publicationId: { in: a.oldIds } }, orderBy: { createdAt: 'asc' } })).filter((n) => !ids.has(n.id) && !has.has(key(n)));
  if (old.length > 0) {
    await db.publicationNote.createMany({
      data: old.map((n) => ({
        accountId: n.accountId,
        publicationId: a.newMainId,
        familyId: group.familyId,
        text: n.text,
        step: n.step,
        authorId: n.authorId,
        viaClaude: n.viaClaude,
        editedById: n.editedById,
        editedAt: n.editedAt,
        mentionedIds: n.mentionedIds,
        createdAt: n.createdAt,
      })),
    });
  }
  const oldMain = await db.publication.findUnique({ where: { id: a.oldMainId }, select: { externalId: true } });
  const text = originNote(a.why, oldMain?.externalId ?? null);
  if (!seen.some((n) => n.text === text)) {
    await db.publicationNote.create({ data: { accountId: a.accountId, publicationId: a.newMainId, familyId: group.familyId, text, authorId: a.userId, viaClaude: true } });
  }
  const carried = seen.filter((n) => n.text !== text).length;
  return `${old.length} ${old.length === 1 ? 'nota copiada' : 'notas copiadas'}${carried > 0 ? `, ${carried} ya se leían desde la nueva` : ''}, más la nota que dice desde cuál se recreó.`;
}

/**
 * El almanaque de promociones del producto se rearma con las publicaciones
 * nuevas, cortando la base en curso. Las formas de cobro que estaban afuera
 * de las promociones a propósito siguen afuera en la nueva.
 */
async function inheritPromotions(db: Db, a: Args): Promise<{ done: boolean; detail: string }> {
  const fresh = await newOnes(db, a.newMainId);
  const out = await db.promotionOption.findMany({ where: { publicationId: { in: a.oldIds }, excluded: true }, select: { why: true, publication: { select: { installments: true } } } });
  for (const o of out) {
    for (const f of fresh.filter((x) => (x.installments ?? 0) === (o.publication.installments ?? 0))) {
      await db.promotionOption.upsert({ where: { publicationId: f.id }, create: { publicationId: f.id, excluded: true, why: o.why, updatedById: a.userId }, update: {} });
    }
  }
  await classifyAccount(db, { accountId: a.accountId, productIds: [a.productId], apply: true });
  const r = await generatePlan(db, { accountId: a.accountId, productId: a.productId, restartBase: true, now: a.now });
  if (r.skipped) return { done: false, detail: `No se armó el almanaque: ${r.skipped}` };
  return { done: true, detail: `Almanaque rearmado con las nuevas: ${r.slots} franjas, ${r.created} nuevas, ${r.updated} cambiadas${r.restarted ? ', con la base reiniciada' : ''}. El canal las toma en la próxima corrida de promociones.` };
}

const run = async (key: InheritStep['key'], label: string, work: () => Promise<string | { done: boolean; detail: string }>): Promise<InheritStep> => {
  try {
    const r = await work();
    return typeof r === 'string' ? { key, label, done: true, detail: r } : { key, label, ...r };
  } catch (e) {
    return { key, label, done: false, detail: failed(e) };
  }
};

/** Lo que se hereda antes de finalizar las viejas: es rápido y no depende de cómo queden. */
export async function inheritBeforeClose(db: Db, a: Args): Promise<InheritStep[]> {
  return [
    await run('auto_answer', 'Responder solo', () => inheritAutoAnswer(db, a)),
    await run('clips', 'Clip elegido', () => inheritClips(db, a)),
    await run('notes', 'Notas del equipo', () => inheritNotes(db, a)),
  ];
}

/** El almanaque se rearma al final, cuando ya se sabe qué viejas quedaron finalizadas. */
export async function inheritPromotionPlan(db: Db, a: Args): Promise<InheritStep> {
  return run('promotions', 'Almanaque de promociones', () => inheritPromotions(db, a));
}
