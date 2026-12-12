import { Prisma, type PrismaClient } from '@/generated/prisma/client';
import { cleanMedia, parseVideoVariants, photoKey, withFixedPlaces, withMarks, type PhotoRef } from '@/domain/media';
import { familyOf } from '@/lib/families';
import { knownMarks, knownVariants, loadMediaSources, MediaError, measuresOf, protocolLeftOut, protocolMedia, soleMeasurePhotos, type MediaItem, type MediaSources } from '@/lib/media';
import { setClips } from '@/lib/videos';

// Organización de multimedia de una familia: las fotos de todas sus medidas
// en una sola pantalla, con una ventana por medida, como en una publicación
// con varias medidas. Cada foto es de todas o de algunas medidas. Al guardar,
// cada publicación de la familia queda con las fotos de su medida, en el orden
// de su ventana. Las marcas de los videos quedan en la principal, y cada medida
// lleva los clips que son suyos.

type Db = PrismaClient;

/** Las fotos y los videos de la familia de una publicación, como los usa la pantalla. Null si no es de una familia. */
export async function loadFamilyMedia(db: Db, accountId: string, publicationId: string): Promise<MediaSources | null> {
  const family = await familyOf(db, publicationId);
  if (!family) return null;
  const members = family.members;
  const sources = await Promise.all(members.map((m) => loadMediaSources(db, accountId, m.id)));
  const lead = sources[Math.max(0, members.findIndex((m) => m.lead))];
  const product = await db.product.findUniqueOrThrow({
    where: { id: lead.publication.productId },
    select: { variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } },
  });
  const all = measuresOf(product.variants);
  // Cada publicación de la familia vende una medida. Si alguna no tiene, o tiene una que ya no está en
  // la ficha, no se sabe qué fotos van en cada una: se muestran todas las medidas y no se guarda hasta elegirla.
  const lost = members.filter((m) => !all.some((x) => x.key === m.variantKey));
  const measures = lost.length > 0 ? all : all.filter((m) => members.some((x) => x.variantKey === m.key));

  // Cada foto con las medidas que la usan y su lugar en cada una.
  const order: string[] = [];
  const merged = new Map<string, { item: MediaItem; keys: Set<string>; positions: Record<string, number> }>();
  members.forEach((m, i) => {
    if (!m.variantKey) return;
    sources[i].current.forEach((item, at) => {
      const entry = merged.get(item.key) ?? { item, keys: new Set<string>(), positions: {} };
      if (!merged.has(item.key)) {
        merged.set(item.key, entry);
        order.push(item.key);
      }
      entry.keys.add(m.variantKey!);
      entry.positions[m.variantKey!] ??= at;
    });
  });
  const current = order.map((key) => {
    const { item, keys, positions } = merged.get(key)!;
    const variants = knownVariants([...keys], measures);
    return { ...item, ref: withMarks(item.ref, { ...item.ref, variants, positions }) };
  });
  // Las fotos que cada medida tiene hoy en el canal, juntas: cada una dice en qué medidas está.
  const channel = new Map<string, MediaItem>();
  sources.forEach((s, i) => {
    const label = all.find((x) => x.key === members[i].variantKey)?.label ?? null;
    for (const c of s.available.channel) {
      const entry = channel.get(c.key) ?? { ...c, inChannelOf: [] };
      if (label && !entry.inChannelOf!.includes(label)) entry.inChannelOf!.push(label);
      channel.set(c.key, entry);
    }
  });
  const leadRow = await db.publication.findUniqueOrThrow({ where: { id: lead.publication.id }, select: { videoVariants: true } });
  const videoMarks = parseVideoVariants(leadRow.videoVariants);
  const clipIds = [...new Set(sources.flatMap((s) => s.clipIds))];
  return {
    ...lead,
    family: true,
    following: sources.every((s) => s.following),
    // Armadas para las medidas de la familia, no solo para la de la principal.
    protocol: lost.length > 0 ? null : protocolMedia(lead.available.corrected, measures.map((m) => m.key), all, lead.protocolTexts),
    protocolLeftOut: protocolLeftOut(lead.available.corrected, measures.map((m) => m.key), all),
    current,
    available: { ...lead.available, channel: [...channel.values()] },
    // En cada medida, cuál de sus fotos del canal es cada imagen con texto.
    textInChannel: sources.flatMap((s) => s.textInChannel),
    measures: measures.length >= 2 ? measures : [],
    channelWithoutVariants: false,
    measureIssue:
      lost.length > 0
        ? `${lost.length === 1 ? 'Una publicación de la familia no tiene' : `${lost.length} publicaciones de la familia no tienen`} su medida elegida, o tienen una que ya no está en la ficha. Elegila arriba, en Medidas de las fotos: hasta entonces no se sabe qué fotos van en cada una y no se puede guardar.`
        : null,
    soleMeasure: null,
    sharedWith: [],
    videos: lead.videos.map((v) => ({ ...v, variants: knownVariants(videoMarks[v.id] ?? [], measures) })),
    clipIds,
  };
}

/**
 * La galería de una medida que no tiene fotos del protocolo: conserva las que tiene, en su orden, con cada imagen
 * con texto de lugar fijo en su lugar (la imagen con texto 1 segunda, detrás de la portada de esa medida, y la tabla
 * tercera) y sin las imágenes con texto y tablas viejas. Si la imagen con texto de ahora ya está entre las del canal,
 * se usa esa, para no subirla de nuevo. Vacío si la medida no tiene ninguna foto propia.
 */
export function keptGallery(
  current: MediaItem[],
  texts: { item: MediaItem; place: number }[],
  inChannel: { textImageId: string; photoId: string; outdated: boolean }[],
): PhotoRef[] {
  const plain = <T extends PhotoRef>(r: T): T => withMarks(r, { ...r, variants: [], positions: {} });
  const fixedIds = new Set(texts.flatMap((t) => (t.item.ref.kind === 'text' ? [t.item.ref.id] : [])));
  // Las fotos del canal que son una imagen con texto de lugar fijo: la de ahora se usa; una con un PNG anterior, se saca.
  const codes = inChannel.filter((m) => fixedIds.has(m.textImageId));
  const fresh = new Map(codes.filter((m) => !m.outdated).map((m) => [m.textImageId, m.photoId]));
  const fixed = texts.map((t) => {
    const code = t.item.ref.kind === 'text' ? fresh.get(t.item.ref.id) : undefined;
    const there = code ? current.find((c) => c.ref.kind === 'channel' && c.ref.id === code) : undefined;
    return { item: plain(there?.ref ?? t.item.ref), place: t.place };
  });
  const out = new Set([...fixed.map((f) => photoKey(f.item)), ...texts.map((t) => t.item.key), ...codes.map((m) => photoKey({ kind: 'channel', id: m.photoId, url: '' }))]);
  const rest = current.filter((c) => !out.has(c.key) && !c.old).map((c) => plain(c.ref));
  return rest.length === 0 ? [] : withFixedPlaces(rest, fixed);
}

/**
 * Guarda lo elegido para la familia: cada medida queda con sus fotos, en el
 * orden de su ventana; null vuelve a las del canal en todas. Las marcas de los
 * videos van en la principal y cada medida lleva los clips que le tocan.
 */
export async function saveFamilyMedia(
  db: Db,
  // only: las medidas que se guardan; las demás quedan con las fotos que tenían.
  args: { accountId: string; publicationId: string; refs?: PhotoRef[] | null; videos?: Record<string, string[]>; clips?: string[]; userId?: string | null; only?: string[] },
): Promise<void> {
  const family = await familyOf(db, args.publicationId);
  if (!family) throw new MediaError('La publicación no es parte de una familia.');
  const sources = await loadFamilyMedia(db, args.accountId, args.publicationId);
  if (!sources) throw new MediaError('La publicación no es parte de una familia.');
  if (sources.measureIssue && args.refs) throw new MediaError(sources.measureIssue);
  const product = await db.product.findUniqueOrThrow({
    where: { id: sources.publication.productId },
    select: { variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } },
  });
  const all = measuresOf(product.variants);
  const measures = sources.measures;
  const members = family.members.filter((m) => m.variantKey);

  const updates: { id: string; data: Prisma.PublicationUpdateInput }[] = [];
  if (args.refs === null) for (const m of family.members) updates.push({ id: m.id, data: { media: Prisma.DbNull } });
  else if (args.refs) {
    const refs = cleanMedia(args.refs).map((r) => knownMarks(r, measures));
    if (refs.length === 0) throw new MediaError('Elegí al menos una foto.');
    const allowed = new Map([...sources.available.channel, ...sources.available.corrected, ...sources.available.text, ...sources.available.assets].map((m) => [m.key, m]));
    if (refs.some((r) => !allowed.has(photoKey(r)))) throw new MediaError('Una de las fotos ya no está disponible. Recargá la página.');
    const blocked = sources.available.corrected.find((m) => m.blocked && refs.some((r) => photoKey(r) === m.key));
    if (blocked) throw new MediaError(`${blocked.label}: ${blocked.blocked}`);
    for (const m of members) {
      const measure = all.find((x) => x.key === m.variantKey);
      if (!measure) continue;
      if (args.only && !args.only.includes(measure.key)) continue;
      // Las del canal se guardan con su link, para verlas aunque cambie la lectura.
      const own = soleMeasurePhotos(refs, all, measure).map((r) => {
        const known = allowed.get(photoKey(r))?.ref;
        return known && known.kind === 'channel' ? withMarks(known, r) : r;
      });
      if (own.length === 0) throw new MediaError(`La medida ${measure.label} se queda sin fotos: marcá al menos una para ella o para todas.`);
      updates.push({ id: m.id, data: { media: own as Prisma.InputJsonValue } });
    }
  }
  const lead = family.members.find((m) => m.lead) ?? family.members[0];
  const marks = args.videos
    ? Object.fromEntries(
        Object.entries(args.videos).flatMap(([id, list]) => {
          const keys = knownVariants(list, measures);
          return sources.videos.some((v) => v.id === id) && keys.length > 0 ? [[id, [...new Set(keys)].sort()]] : [];
        }),
      )
    : null;
  if (marks) {
    const at = updates.find((u) => u.id === lead.id);
    if (at) at.data.videoVariants = marks;
    else updates.push({ id: lead.id, data: { videoVariants: marks } });
  }
  await db.$transaction(updates.map((u) => db.publication.update({ where: { id: u.id }, data: u.data })));

  if (args.clips) {
    const videoMarks = marks ?? Object.fromEntries(sources.videos.map((v) => [v.id, v.variants]));
    for (const m of family.members) {
      const mine = args.clips.filter((id) => {
        const keys = videoMarks[id] ?? [];
        return keys.length === 0 || (m.variantKey !== null && keys.includes(m.variantKey));
      });
      await setClips(db, { accountId: args.accountId, publicationId: m.id, videoIds: mine, userId: args.userId ?? null });
    }
  }
}
