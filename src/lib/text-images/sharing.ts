import type { Prisma, PrismaClient } from '@/generated/prisma/client';

// La imagen con texto es de la medida: la principal y sus formas de cobro la
// comparten, la haya cargado quien la haya cargado. Si dos de la misma medida
// tienen imágenes distintas con el mismo número, no se elige sola: cada una
// sigue con la suya, las que no tienen ninguna quedan sin ella, y se avisa.

type Db = PrismaClient | Prisma.TransactionClient;

const pieceSelect = {
  id: true,
  accountId: true,
  content: true,
  photoEditId: true,
  pngRef: true,
  pngAt: true,
  pngHash: true,
  slot: true,
  mediaPlace: true,
  fromDrive: true,
  fileName: true,
  fileType: true,
  updatedById: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type SharedPiece = Prisma.TextImageGetPayload<{ select: typeof pieceSelect }>;

export type TextConflict = {
  slot: number;
  // Cada imagen distinta, con las publicaciones de la medida que la tienen.
  options: { textImageId: string; publications: string[]; generated: Date | null }[];
  // La que usa esta publicación: la suya. Null si no tiene ninguna.
  kept: string | null;
};

export type SharedTexts = {
  // Las de la publicación: las suyas y las que le llegan de su medida.
  pieces: { textImage: SharedPiece; channelPhotoId: string | null; own: boolean }[];
  conflicts: TextConflict[];
  // La principal y sus formas de cobro.
  group: string[];
};

/** La principal y sus formas de cobro, de cada publicación pedida. */
export async function optionGroups(db: Db, publicationIds: string[]): Promise<Map<string, { id: string; externalId: string | null }[]>> {
  const pubs = await db.publication.findMany({ where: { id: { in: publicationIds } }, select: { id: true, mainOptionId: true } });
  const mainOf = new Map(pubs.map((p) => [p.id, p.mainOptionId ?? p.id]));
  const mains = [...new Set(mainOf.values())];
  const all = await db.publication.findMany({
    where: { OR: [{ id: { in: mains } }, { mainOptionId: { in: mains } }] },
    orderBy: { createdAt: 'asc' },
    select: { id: true, externalId: true, mainOptionId: true },
  });
  const byMain = new Map<string, { id: string; externalId: string | null }[]>();
  for (const p of all) {
    const main = p.mainOptionId && mains.includes(p.mainOptionId) ? p.mainOptionId : p.id;
    byMain.set(main, [...(byMain.get(main) ?? []), { id: p.id, externalId: p.externalId }]);
  }
  return new Map(pubs.map((p) => [p.id, byMain.get(mainOf.get(p.id)!) ?? [{ id: p.id, externalId: null }]]));
}

/** Las imágenes con texto de cada publicación, con las que comparte su medida. */
export async function sharedTexts(db: Db, publicationIds: string[]): Promise<Map<string, SharedTexts>> {
  const groups = await optionGroups(db, publicationIds);
  const ids = [...new Set([...groups.values()].flatMap((g) => g.map((p) => p.id)))];
  const links = await db.publicationTextImage.findMany({
    where: { publicationId: { in: ids } },
    select: { publicationId: true, channelPhotoId: true, textImage: { select: pieceSelect } },
  });
  const out = new Map<string, SharedTexts>();
  for (const [publicationId, group] of groups) {
    const name = new Map(group.map((p) => [p.id, p.externalId ?? 'sin código']));
    const inGroup = links.filter((l) => name.has(l.publicationId));
    const own = inGroup.filter((l) => l.publicationId === publicationId);
    const others = inGroup.filter((l) => l.publicationId !== publicationId);
    const pieces: SharedTexts['pieces'] = own.map((l) => ({ textImage: l.textImage, channelPhotoId: l.channelPhotoId, own: true }));
    const has = new Set(own.map((l) => l.textImage.id));
    const conflicts: TextConflict[] = [];
    // Las subidas a mano al Drive son del producto: las de la medida también valen.
    for (const l of others.filter((x) => x.textImage.fromDrive)) {
      if (has.has(l.textImage.id)) continue;
      has.add(l.textImage.id);
      pieces.push({ textImage: l.textImage, channelPhotoId: null, own: false });
    }
    const slots = [...new Set(inGroup.filter((l) => !l.textImage.fromDrive).map((l) => l.textImage.slot))].sort((a, b) => a - b);
    for (const slot of slots) {
      const mine = own.find((l) => !l.textImage.fromDrive && l.textImage.slot === slot) ?? null;
      const distinct = new Map<string, { textImageId: string; publications: string[]; generated: Date | null }>();
      for (const l of inGroup.filter((x) => !x.textImage.fromDrive && x.textImage.slot === slot)) {
        const o = distinct.get(l.textImage.id) ?? { textImageId: l.textImage.id, publications: [], generated: l.textImage.pngRef ? l.textImage.pngAt : null };
        o.publications.push(name.get(l.publicationId)!);
        distinct.set(l.textImage.id, o);
      }
      if (distinct.size >= 2) {
        conflicts.push({ slot, options: [...distinct.values()], kept: mine?.textImage.id ?? null });
        continue;
      }
      if (mine) continue;
      const shared = others.find((l) => !l.textImage.fromDrive && l.textImage.slot === slot)!;
      pieces.push({ textImage: shared.textImage, channelPhotoId: null, own: false });
    }
    out.set(publicationId, { pieces, conflicts, group: group.map((p) => p.id) });
  }
  return out;
}

/** El aviso de cada número con dos imágenes distintas en la medida: cuál queda. */
export function conflictNotes(conflicts: TextConflict[]): string[] {
  return conflicts.map((c) => {
    const each = c.options.map((o) => `la de ${o.publications.join(', ')}${o.generated ? '' : ' (sin PNG)'}`).join(' y ');
    const kept = c.options.find((o) => o.textImageId === c.kept);
    return `Imagen con texto ${c.slot}: en esta medida hay ${c.options.length} distintas, ${each}. ${
      kept ? `Acá queda la de ${kept.publications.join(', ')}` : 'Acá no queda ninguna'
    } hasta que se elija una para toda la medida (save_text_images con usar_la_de).`;
  });
}
