import { syncDriveTextImagesFor } from '@/lib/text-images/drive-files';
import { z } from 'zod';
import { keptGallery, loadFamilyMedia, saveFamilyMedia } from '@/lib/family-media';
import { findOldTextsQuietly } from '@/lib/text-images/old-versions';
import { familyOf } from '@/lib/families';
import { mediaAudit } from '@/lib/media-audit';
import { findCorrectedPhotosInChannel, MARGIN, SAME_MAX } from '@/lib/photo-channel-codes';
import { CHANNEL_STATUS_LABEL } from '@/domain/channel-status';
import type { PrismaClient } from '@/generated/prisma/client';
import { getChannelAdapter } from '@/channels';
import { arrangedMedia, photoKey, photoVariants, withMarks, withVariants, type PhotoRef } from '@/domain/media';
import { loadMediaSources, MediaError, saveMedia, type MediaItem, type MediaSources } from '@/lib/media';
import { addChannelPhotosDetail, setPhotoAsIs, tidyCorrected } from '@/lib/photo-commands';
import { PhotoError } from '@/lib/photos';
import { PhotoQueueError, redoFromScratch, unansweredPhotosOfAccount } from '@/lib/photo-queue';
import { storageError } from '@/lib/stored-files';
import { VideoError } from '@/lib/videos';
import { appLink, McpToolError, accountArg, defineTool, publicationArg, resolveAccount, resolvePublication, type McpContext } from './tool';
import { picturesOverLimit } from '@/lib/category-limits';

// Las fotos y los videos de una publicación desde Claude, con las mismas
// reglas que el paso Organización de multimedia: ver qué hay, elegir y
// ordenar las fotos y sus medidas, elegir los clips, sumar al paso Fotos
// las fotos del canal y decidir si una foto se usa tal cual. Lo que se elige
// queda en el borrador hasta que se sube al canal.

// Un valor suelto, o varios separados por coma, valen como lista: hay clientes que mandan texto donde va una lista.
const oneOrMany = (v: unknown) => {
  if (typeof v !== 'string') return v;
  if (v.trim().startsWith('[')) {
    try {
      return JSON.parse(v);
    } catch {
      // No era una lista escrita: sigue como texto.
    }
  }
  return v.split(',').map((x) => x.trim()).filter(Boolean);
};

async function target(ctx: McpContext, args: { cuenta?: string; publicacion: string }) {
  const account = await resolveAccount(ctx, args.cuenta);
  const id = await resolvePublication(ctx, account.id, args.publicacion);
  return { account, id };
}

/** Los errores de fotos se le muestran a Claude tal cual. */
async function asToolError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof MediaError || e instanceof PhotoError || e instanceof PhotoQueueError || e instanceof VideoError) throw new McpToolError(e.message);
    const storage = storageError(e);
    if (storage) throw new McpToolError(storage);
    throw e;
  }
}

/** Un link que se pueda abrir: las vistas de la app van con su dirección completa. */
const linkOf = (ctx: McpContext, thumb: string | null) => (!thumb ? null : thumb.startsWith('/') ? `${ctx.baseUrl}${thumb}` : thumb);

function measureNames(keys: string[], sources: MediaSources): string[] | 'todas' {
  if (keys.length === 0) return 'todas';
  return keys.map((k) => sources.measures.find((m) => m.key === k)?.label ?? k);
}

/** Lo que hay para elegir y lo elegido, como lo lee Claude. */
function mediaOut(
  ctx: McpContext,
  sources: MediaSources,
  lines: { id: string; originalName: string; asIs: boolean; copiedFromId?: string | null }[],
  product: { name: string; partNumber: string | null } | null = null,
) {
  const chosen = new Set(sources.current.map((m) => m.key));
  // De dónde sale cada foto: el protocolo, su paso y el lugar del paso en multimedia, y la medida para la que se sacó.
  const known = new Map([...sources.available.corrected, ...sources.available.text].map((m) => [m.key, m]));
  const origin = (m: MediaItem) => {
    const shot = m.shot ?? known.get(m.key)?.shot;
    const text = sources.textPlaces.find((t) => t.item.key === m.key);
    return {
      ...(shot?.step
        ? { paso_del_protocolo: { protocolo: shot.protocol ?? null, paso: shot.step, lugar_del_paso_en_multimedia: shot.stepPlace ?? null } }
        : {}),
      ...(shot?.measureLabel ? { medida: shot.unknownMeasure ? `«${shot.measureLabel}», que ya no está en la ficha (check_photo_measures)` : shot.measureLabel } : shot ? { medida: 'todas' } : {}),
      ...(text ? { lugar_fijo_en_multimedia: text.place } : {}),
    };
  };
  const option = (m: MediaItem) => ({
    foto: m.key,
    nombre: m.label,
    link: linkOf(ctx, m.thumb),
    elegida: chosen.has(m.key),
    ...origin(m),
    ...(m.inChannelOf && m.inChannelOf.length > 0 ? { en_el_canal_en_la_medida: m.inChannelOf } : {}),
    ...(m.blocked ? { no_se_puede_usar: m.blocked } : {}),
    ...(m.old ? { es: m.old } : {}),
    ...(m.note && m.ref.kind === 'channel' ? { nota: m.note } : {}),
  });
  const ready = new Set(sources.available.corrected.map((m) => m.key));
  const clipOrder = new Map(sources.clipIds.map((id, i) => [id, i + 1]));
  return {
    ...(product ? { producto: product.name, codigo_del_producto: product.partNumber } : {}),
    canal: sources.channelName,
    sigue_a_las_del_canal: sources.following,
    medidas: sources.measures.map((m) => ({ clave: m.key, nombre: m.label })),
    ...(sources.family ? { familia: 'Es una familia: cada medida es una publicación en el canal. Las fotos se eligen una vez para todas, marcando en qué medidas va cada una, y cada publicación queda con las de su medida.' } : {}),
    ...(sources.measureIssue ? { aviso_de_medidas: sources.measureIssue } : {}),
    ...(sources.soleMeasure ? { vende_solo_la_medida: sources.soleMeasure.label } : {}),
    ...(sources.channelWithoutVariants ? { aviso: 'En el canal la publicación no tiene medidas: todas las fotos se ven juntas.' } : {}),
    ...(sources.sharedWith.length > 0 ? { comparten_las_fotos_en_el_canal: sources.sharedWith } : {}),
    ...(sources.textConflicts.length > 0 ? { avisos_de_imagenes_con_texto: sources.textConflicts } : {}),
    ...(sources.textInChannel.length > 0
      ? {
          imagenes_con_texto_en_el_canal: sources.textInChannel.map((t) => ({
            imagen: t.fromDrive ? `del Drive: ${t.fileName ?? 'sin nombre'}` : t.slot,
            publicacion: t.externalId,
            foto_en_el_canal: t.position,
            codigo_en_el_canal: t.photoId,
            lugar_fijo_en_multimedia: t.fixedPlace,
            ...(t.fixedPlace && t.position && t.fixedPlace !== t.position ? { aviso: `En el canal está en el lugar ${t.position}, no en su lugar fijo (${t.fixedPlace}).` } : {}),
            ...(t.outdated ? { png_anterior: true } : {}),
            ...(t.found ? { reconocida_comparando: true } : {}),
          })),
        }
      : {}),
    elegidas: sources.current.map((m, i) => ({
      orden: i + 1,
      foto: m.key,
      nombre: m.label,
      link: linkOf(ctx, m.thumb),
      medidas: measureNames(photoVariants(m.ref), sources),
      ...origin(m),
      ...(m.old ? { es: m.old } : {}),
      ...(m.note ? { nota: m.note } : {}),
    })),
    ...(sources.protocol
      ? {
          orden_del_protocolo: sources.protocol.map((m, i) => ({
            orden: i + 1,
            foto: m.key,
            nombre: m.label,
            medidas: measureNames(photoVariants(m.ref), sources),
            ...origin(m),
          })),
        }
      : {}),
    para_elegir: {
      en_el_canal: sources.available.channel.map(option),
      corregidas_en_el_paso_imagenes: sources.available.corrected.map(option),
      imagenes_con_texto: sources.available.text.map(option),
      del_producto: sources.available.assets.map(option),
    },
    linea_del_paso_imagenes: lines.map((l) => ({
      foto: l.id,
      nombre: l.originalName,
      // Una copiada de otro producto entra como archivo terminado: no es un original sin editar.
      tal_cual: l.asIs && !l.copiedFromId,
      ...(l.copiedFromId ? { copiada_de_otro_producto: true } : {}),
      lista_para_usar: ready.has(`corregida:${l.id}`),
    })),
    videos: sources.videos.map((v) => ({
      video: v.id,
      nombre: v.name,
      duracion_seg: v.durationMs === null ? null : Math.round(v.durationMs / 1000),
      medidas: measureNames(v.variants, sources),
      es_clip: clipOrder.has(v.id),
      ...(clipOrder.has(v.id) ? { orden_como_clip: clipOrder.get(v.id) } : {}),
      ...(v.check && v.check.problems.length > 0 ? { no_sirve_como_clip_porque: v.check.problems } : {}),
    })),
    ...(sources.clip ? { clips: { como_los_llama_el_canal: sources.clip.name, uno_distinto_por_medida: sources.clip.perVariant } } : {}),
  };
}

// Lo que se usa como mucho para buscar las imágenes con texto viejas entre las fotos del canal.
const OLD_TEXTS_MS = 12_000;

/** En una familia, las fotos con que quedó cada medida: la publicación principal de la medida y su lista, en orden. */
async function familyResult(ctx: McpContext, accountId: string, publicationId: string) {
  const family = await familyOf(ctx.db, publicationId);
  if (!family) return [];
  const out: { medida: string | null; publicacion: string | null; sigue_a_las_del_canal: boolean; fotos: { orden: number; foto: string; nombre: string }[] }[] = [];
  for (const m of family.members) {
    // Las otras formas de cobro comparten las fotos con la principal de su medida.
    if (m.mainOptionId) continue;
    const s = await loadMediaSources(ctx.db, accountId, m.id);
    out.push({ medida: m.measure, publicacion: m.externalId, sigue_a_las_del_canal: s.following, fotos: s.current.map((x, i) => ({ orden: i + 1, foto: x.key, nombre: x.note ? `${x.label} (${x.note})` : x.label })) });
  }
  return out;
}

async function loadOut(ctx: McpContext, accountId: string, publicationId: string) {
  // Antes, las imágenes subidas a mano a la carpeta Imágenes con texto del Drive.
  await syncDriveTextImagesFor(ctx.db, { accountId, publicationId });
  // Y las imágenes con texto y tablas viejas que quedaron entre las fotos del canal.
  const own = await ctx.db.publication.findUnique({ where: { id: publicationId }, select: { productId: true } });
  if (own) await findOldTextsQuietly(ctx.db, { productIds: [own.productId], budgetMs: OLD_TEXTS_MS });
  // En una familia, como la pantalla: todas sus medidas juntas, cada foto con las medidas donde va.
  const sources = (await loadFamilyMedia(ctx.db, accountId, publicationId)) ?? (await loadMediaSources(ctx.db, accountId, publicationId));
  const lines = await ctx.db.photoEdit.findMany({
    where: { productId: sources.publication.productId, archivedAt: null },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, originalName: true, asIs: true, copiedFromId: true },
  });
  const product = await ctx.db.product.findUnique({ where: { id: sources.publication.productId }, select: { name: true, partNumber: true } });
  return mediaOut(ctx, sources, lines, product);
}

/** Las claves de las medidas que pidió Claude: por su clave, su nombre o su SKU. "todas" es ninguna marca. */
function measureKeys(names: string[] | undefined, sources: MediaSources): string[] {
  if (!names || names.length === 0) return [];
  if (names.some((n) => n.trim().toLowerCase() === 'todas')) return [];
  if (sources.measures.length === 0) {
    throw new McpToolError(
      sources.soleMeasure
        ? `La publicación vende solo la medida ${sources.soleMeasure.label}: todas las fotos van a ella, sin marcar medidas.`
        : 'El producto no tiene dos o más medidas: no hay medidas para marcar.',
    );
  }
  return names.map((raw) => {
    const n = raw.trim().toLowerCase();
    const m = sources.measures.find((x) => x.key.toLowerCase() === n || x.label.toLowerCase() === n || x.sku?.toLowerCase() === n);
    if (!m) throw new McpToolError(`No hay una medida «${raw}». Las medidas son: ${sources.measures.map((x) => x.label).join(', ')}.`);
    return m.key;
  });
}

const getMediaTool = defineTool({
  name: 'get_publication_media',
  section: ['pipeline', 'publicaciones'],
  title: 'Ver las fotos y los videos de una publicación',
  description:
    'Muestra las fotos y los videos de una publicación como en Organización de multimedia: las fotos elegidas en orden (la primera es la portada) con sus medidas, las que hay para elegir (las que tiene en el canal, las corregidas en el paso Fotos y las demás del producto), la línea del paso Fotos, las medidas que se pueden marcar, y los videos del producto con cuáles son clips. En una familia muestra todas sus medidas juntas: en_el_canal trae las fotos que cada medida tiene hoy en el canal, con en_el_canal_en_la_medida. Cada foto tiene una clave en «foto» que se usa para elegirla con set_publication_media. De cada foto dice de dónde sale: el producto, el protocolo y el paso con que se sacó y el lugar de ese paso en multimedia (paso_del_protocolo), la medida para la que se sacó (medida) y, en las imágenes con texto, su lugar fijo (lugar_fijo_en_multimedia), que le gana al orden del protocolo. Con eso se puede ordenar como pide la persona. Antes de mostrar lee la carpeta Fotos/Originales del producto en el Drive: los archivos que se copiaron ahí y no estaban registrados entran a la línea del paso Fotos (linea_del_paso_imagenes), con el paso del protocolo y la medida que diga su nombre («producto · medida · paso · fecha hora»); si entró alguno, lo dice en drive. Para sumar una foto ya editada por su id del Drive, con su paso y lista para usar tal cual, add_photo_from_drive.',
  input: z.object({ cuenta: accountArg, publicacion: publicationArg }),
  readOnly: true,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    // Antes de mostrar, se lee Originales del producto en el Drive: lo que se copió ahí entra a la línea, con el paso
    // y la medida que diga su nombre. Si el Drive no responde, se muestra lo que ya había y se avisa.
    let drive: string | null = null;
    try {
      const pub = await ctx.db.publication.findUniqueOrThrow({ where: { id }, select: { productId: true } });
      const { syncOriginals } = await import('@/lib/photos');
      const r = await syncOriginals(ctx.db, { accountId: account.id, productId: pub.productId });
      if (r.added > 0) drive = `${r.added === 1 ? 'Entró 1 foto nueva' : `Entraron ${r.added} fotos nuevas`} de Originales del Drive a la línea del paso Fotos.`;
    } catch (e) {
      drive = `No se pudo leer Originales del Drive ahora: ${e instanceof Error ? e.message.slice(0, 200) : 'sin detalle'}. Se muestra lo que ya estaba.`;
    }
    return { ...(await asToolError(() => loadOut(ctx, account.id, id))), ...(drive ? { drive: drive } : {}), link_app: appLink(ctx, account, id) };
  },
});

/** Cómo se dice una foto en el resumen corto: el paso del protocolo, la imagen con texto o la tabla. */
function shortName(m: MediaItem, known: Map<string, MediaItem>): string {
  const step = (m.shot ?? known.get(m.key)?.shot)?.step;
  if (step) return step.toLowerCase();
  if (m.ref.kind === 'text') return /tabla/i.test(m.label) ? 'tabla técnica' : m.label.replace(/^Imagen con texto del Drive: /, '').toLowerCase();
  if (m.ref.kind === 'channel') return 'foto del canal';
  return m.label.toLowerCase();
}

/**
 * Arma la galería como dice el protocolo y la guarda en el borrador: la foto del lugar 1, la imagen con texto 1,
 * la tabla técnica y el resto del protocolo. En una familia, la medida sin fotos del protocolo conserva las suyas.
 * Devuelve un resumen corto.
 */
async function arrangeByProtocol(ctx: McpContext, accountId: string, id: string) {
  // Antes, las imágenes con texto y tablas viejas del canal: al ordenar se sacan.
  const own = await ctx.db.publication.findUnique({ where: { id }, select: { productId: true } });
  if (own) await findOldTextsQuietly(ctx.db, { productIds: [own.productId], budgetMs: OLD_TEXTS_MS });
  const familySources = await loadFamilyMedia(ctx.db, accountId, id);
  const sources = familySources ?? (await loadMediaSources(ctx.db, accountId, id));
  if (sources.measureIssue) throw new McpToolError(sources.measureIssue);
  if (!sources.protocol) throw new McpToolError('Ninguna foto corregida de este producto salió de un protocolo de Registro de productos: no hay nada para armar.');
  const refs = sources.protocol.map((m) => m.ref);
  // Las medidas que tienen fotos del protocolo: las suyas o las de todas.
  const shots = sources.protocol.filter((m) => m.ref.kind === 'edit');
  const withPhotos = sources.measures.filter((x) => shots.some((m) => photoVariants(m.ref).length === 0 || photoVariants(m.ref).includes(x.key)));
  const without = sources.measures.filter((x) => !withPhotos.includes(x));
  if (shots.length === 0) throw new McpToolError('Las medidas que vende esta publicación no tienen fotos del protocolo: conserva las que tiene.');
  const warnings: string[] = [];
  // Las medidas sin fotos del protocolo: de cuántas imágenes con texto o tablas viejas se limpió cada una.
  const cleaned = new Map<string, number>();
  if (familySources) {
    await saveFamilyMedia(ctx.db, { accountId, publicationId: id, refs, userId: ctx.userId, ...(sources.measures.length >= 2 ? { only: withPhotos.map((x) => x.key) } : {}) });
    // La medida sin fotos del protocolo conserva las suyas, con la imagen con texto 1 segunda, detrás de su portada,
    // la tabla tercera, y sin las imágenes con texto y tablas viejas.
    const fam = without.length > 0 ? await familyOf(ctx.db, id) : null;
    for (const x of without) {
      const members = fam?.members.filter((m) => m.variantKey === x.key) ?? [];
      const main = members.find((m) => !m.mainOptionId) ?? members[0];
      if (!main) continue;
      const s = await loadMediaSources(ctx.db, accountId, main.id);
      const gallery = keptGallery(s.current, s.protocolTexts, s.textInChannel);
      if (gallery.length === 0) {
        warnings.push(`La medida ${x.label} no tiene fotos propias: queda como está.`);
        continue;
      }
      cleaned.set(x.key, s.current.filter((c) => c.old).length);
      if (gallery.map(photoKey).join('|') === s.current.map((c) => c.key).join('|')) continue;
      for (const m of members) await saveMedia(ctx.db, { accountId, publicationId: m.id, refs: gallery, userId: ctx.userId });
    }
  } else {
    await saveMedia(ctx.db, { accountId, publicationId: id, refs, userId: ctx.userId });
    if (without.length > 0) warnings.push(`En esta publicación, ${without.map((x) => x.label).join(', ')} no ${without.length === 1 ? 'tiene' : 'tienen'} fotos del protocolo: ${without.length === 1 ? 'queda' : 'quedan'} solo con las imágenes con texto. Revisalo antes de subir.`);
  }
  const left = sources.protocolLeftOut;
  if (left.loose.length > 0) warnings.push(`No entraron por no ser de un paso del protocolo: ${left.loose.map((m) => m.label).join(', ')}.`);
  if (left.repeated.length > 0) warnings.push(`No entraron por ser la segunda foto de un mismo paso y medida: ${left.repeated.map((m) => `${m.label} (${m.shot?.step}${m.shot?.measureLabel ? `, ${m.shot.measureLabel}` : ''})`).join(', ')}.`);
  warnings.push(...sources.textConflicts);
  if (!sources.protocolTexts.some((t) => t.place === 2)) warnings.push('No tiene la imagen con texto 1 generada: el lugar 2 lo ocupa la foto que sigue.');
  const known = new Map([...sources.available.corrected, ...sources.available.text].map((m) => [m.key, m]));
  // Cómo quedó cada medida: en una familia, la principal de cada una.
  const family = familySources ? await familyOf(ctx.db, id) : null;
  const members = family ? family.members.filter((m) => !m.mainOptionId) : [{ id, externalId: sources.publication.externalId, measure: sources.soleMeasure?.label ?? null, variantKey: null as string | null }];
  const galleries = [];
  for (const m of members) {
    const keeps = family ? without.some((x) => x.key === m.variantKey) : false;
    const current = (await loadMediaSources(ctx.db, accountId, m.id)).current;
    galleries.push({
      publicacion: m.externalId,
      medida: m.measure ?? 'todas',
      fotos: current.length,
      ...(keeps ? { conserva_las_del_canal: true, orden: current.map((x) => shortName(x, known)).join(', '), ...((cleaned.get(m.variantKey ?? '') ?? 0) > 0 ? { imagenes_con_texto_o_tablas_viejas_sacadas: cleaned.get(m.variantKey ?? '') } : {}) } : { orden: current.map((x) => shortName(x, known)).join(', ') }),
    });
  }
  return { producto: sources.publication.externalId, galerias: galleries, ...(without.length > 0 && family ? { medidas_que_conservan_las_del_canal: without.map((x) => x.label) } : {}), ...(warnings.length > 0 ? { avisos: warnings } : {}) };
}

/**
 * Las galerías de la publicación, o de las medidas de su familia, que tienen más fotos que las que acepta su categoría
 * en el canal: con más, el canal rechaza la creación y la subida.
 */
async function photoLimitNotes(ctx: McpContext, id: string): Promise<{ publicacion: string; maximo_de_la_categoria: number; tiene: number; aviso: string }[]> {
  const own = await ctx.db.publication.findUnique({ where: { id }, select: { id: true, externalId: true, familyId: true } });
  if (!own) return [];
  const members = own.familyId ? await ctx.db.publication.findMany({ where: { familyId: own.familyId, archivedAt: null }, orderBy: { createdAt: 'asc' }, select: { id: true, externalId: true } }) : [own];
  const over = await picturesOverLimit(ctx.db, members.map((m) => m.id)).catch(() => new Map<string, { max: number; count: number; categoryId: string; text: string }>());
  return members.flatMap((m) => {
    const o = over.get(m.id);
    return o ? [{ publicacion: m.externalId ?? m.id, maximo_de_la_categoria: o.max, tiene: o.count, aviso: `${o.text}: el canal no la va a aceptar así. Sacá ${o.count - o.max === 1 ? '1 foto' : `${o.count - o.max} fotos`} antes de crearla o subirla.` }] : [];
  });
}

const setMediaTool = defineTool({
  name: 'set_publication_media',
  section: ['pipeline', 'publicaciones'],
  title: 'Elegir y ordenar las fotos y los videos de una publicación',
  description:
    'Elige qué fotos lleva la publicación y en qué orden (la primera es la portada), en qué medidas va cada una, qué videos son clips y de qué medidas es cada video. Usá las claves de get_publication_media. Lo que no mandes queda como está; «fotos» reemplaza la lista entera. ordenar_como_el_protocolo arma la galería completa: primero la foto del protocolo con lugar 1, segunda la imagen con texto 1, tercera la tabla técnica del Drive si existe, y después el resto de las fotos del protocolo en su orden, cada una en su medida (el orden_del_protocolo de get_publication_media). Las corregidas que no salieron de un paso del protocolo no entran, y de dos fotos de un mismo paso y medida va la primera: avisos dice cuáles quedaron afuera. En una familia, la medida sin fotos del protocolo conserva las que tiene en el canal, con la imagen con texto 1 segunda, detrás de la portada de esa medida, y la tabla tercera. Las fotos del canal que son una imagen con texto vieja o una tabla vieja (una versión anterior, reconocida comparando con las de la carpeta Imágenes con texto del Drive, también las de la papelera) se sacan solas: get_publication_media las marca con es. Para que una corregida suelta entre, primero se le marca el paso con set_photo_step. Con publicaciones (hasta 50) lo hace en tanda y devuelve un resumen corto de cada una. Sin medidas, o con «todas», la foto va en todas. Cada medida ve sus fotos y las de todas en el orden de la lista: una foto de todas puesta segunda queda segunda en cada medida. En una familia, como Organización de multimedia: se elige una vez para todas sus medidas, y cada publicación de la familia queda con las fotos de su medida; por_medida dice cómo quedó cada una. Si una foto pedida no queda en ninguna medida, da error y lo dice. usar_las_del_canal vuelve a las que tiene en el canal. Queda en el borrador: se sube al canal desde la app, con Subir. Mostrale a la persona cómo va a quedar y esperá que confirme.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg.optional(),
    publicaciones: z
      .preprocess(oneOrMany, z.array(z.string().min(1)).max(50).optional())
      .describe('Solo con ordenar_como_el_protocolo: varias publicaciones en tanda, hasta 50, una de cada producto o familia. Devuelve un resumen corto de cada una.'),
    fotos: z
      .array(
        z.object({
          foto: z.string().min(1).describe('La clave de la foto, como la da get_publication_media.'),
          medidas: z.array(z.string()).optional().describe('Las medidas donde va, por su nombre (por ejemplo STD o 0.50). Sin mandar o «todas»: en todas.'),
        }),
      )
      .max(60)
      .optional()
      .describe('Las fotos que van, en orden.'),
    usar_las_del_canal: z.boolean().optional().describe('true deja de elegir: la publicación vuelve a llevar las fotos que tiene en el canal.'),
    ordenar_como_el_protocolo: z
      .boolean()
      .optional()
      .describe('true: las fotos corregidas en el orden del protocolo, cada una en su medida. Reemplaza la lista entera, como «fotos». Si la galería que queda tiene más fotos que las que acepta la categoría en el canal, lo avisa en supera_el_maximo_de_fotos.'),
    clips: z.array(z.string()).max(20).optional().describe('Los videos que van como clip, en orden, por su clave «video». Una lista vacía saca todos.'),
    medidas_de_los_videos: z
      .array(z.object({ video: z.string().min(1), medidas: z.array(z.string()) }))
      .optional()
      .describe('De qué medidas es cada video; reemplaza las marcas de todos los videos.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    if (args.publicaciones?.length) {
      if (!args.ordenar_como_el_protocolo || args.fotos || args.usar_las_del_canal || args.clips || args.medidas_de_los_videos) {
        throw new McpToolError('Con varias publicaciones solo se puede ordenar_como_el_protocolo.');
      }
      const account = await resolveAccount(ctx, args.cuenta);
      const done = new Set<string>();
      const out = [];
      for (const code of args.publicaciones) {
        try {
          const id = await resolvePublication(ctx, account.id, code);
          // Las publicaciones de una misma familia se arman una sola vez.
          const row = await ctx.db.publication.findUniqueOrThrow({ where: { id }, select: { familyId: true } });
          const key = row.familyId ?? id;
          if (done.has(key)) continue;
          done.add(key);
          out.push(await asToolError(() => arrangeByProtocol(ctx, account.id, id)));
        } catch (e) {
          if (!(e instanceof McpToolError)) throw e;
          out.push({ producto: code, no_se_armo: e.message });
        }
      }
      return { listo: true, nota: 'Quedó en el borrador de cada una: nada se subió al canal.', publicaciones: out };
    }
    if (!args.publicacion) throw new McpToolError('Falta la publicación.');
    const { account, id } = await target(ctx, { cuenta: args.cuenta, publicacion: args.publicacion });
    if (args.ordenar_como_el_protocolo && !args.fotos && !args.usar_las_del_canal && !args.clips && !args.medidas_de_los_videos) {
      const r = await asToolError(() => arrangeByProtocol(ctx, account.id, id));
      const over = await photoLimitNotes(ctx, id);
      return { listo: true, nota: 'Quedó en el borrador: para que llegue al canal, se sube desde la app con Subir.', ...r, ...(over.length > 0 ? { supera_el_maximo_de_fotos: over } : {}), link_app: appLink(ctx, account, id) };
    }
    if ([args.fotos, args.usar_las_del_canal, args.ordenar_como_el_protocolo].filter(Boolean).length > 1) {
      throw new McpToolError('Mandá una sola de estas: fotos, usar_las_del_canal u ordenar_como_el_protocolo.');
    }
    if (!args.fotos && !args.usar_las_del_canal && !args.ordenar_como_el_protocolo && !args.clips && !args.medidas_de_los_videos) {
      throw new McpToolError('No mandaste nada para cambiar.');
    }
    return asToolError(async () => {
      // En una familia, como la pantalla: las fotos se eligen para todas sus medidas, y cada una toma las suyas.
      const familySources = await loadFamilyMedia(ctx.db, account.id, id);
      const sources = familySources ?? (await loadMediaSources(ctx.db, account.id, id));
      let refs: PhotoRef[] | null | undefined;
      if (args.usar_las_del_canal) refs = null;
      else if (args.ordenar_como_el_protocolo) {
        if (!sources.protocol) throw new McpToolError('Ninguna foto corregida de este producto salió de un protocolo de Registro de productos.');
        refs = sources.protocol.map((m) => m.ref);
      } else if (args.fotos) {
        const byKey = new Map(
          [...sources.available.channel, ...sources.available.corrected, ...sources.available.text, ...sources.available.assets].map((m) => [m.key, m.ref]),
        );
        const picked = args.fotos.map((f) => {
          const ref = byKey.get(f.foto.trim());
          if (!ref) throw new McpToolError(`No hay una foto «${f.foto}» para esta publicación. Pedí la lista con get_publication_media.`);
          return { ref, use: measureKeys(f.medidas, sources) };
        });
        // Cada medida ve sus fotos y las de todas en el orden de la lista, mezcladas: una foto de todas
        // puesta en el lugar 2 queda en el lugar 2 de cada medida, no al final.
        refs = sources.measures.length >= 2 ? arrangedMedia(picked, sources.measures.map((m) => m.key)) : picked.map((x) => withVariants(x.ref, x.use));
      }
      const knownVideos = new Set(sources.videos.map((v) => v.id));
      const checkVideo = (v: string) => {
        if (!knownVideos.has(v)) throw new McpToolError(`No hay un video «${v}» en el producto.`);
        return v;
      };
      const videos = args.medidas_de_los_videos
        ? Object.fromEntries(args.medidas_de_los_videos.map((v) => [checkVideo(v.video), measureKeys(v.medidas, sources)]))
        : undefined;
      const clips = args.clips?.map(checkVideo);
      if (familySources) await saveFamilyMedia(ctx.db, { accountId: account.id, publicationId: id, refs, videos, clips, userId: ctx.userId });
      else await saveMedia(ctx.db, { accountId: account.id, publicationId: id, refs, videos, clips, userId: ctx.userId });
      const out = await loadOut(ctx, account.id, id);
      // En una familia, cómo quedó cada medida: lo que va a subir cada publicación.
      const perMeasure = familySources ? await familyResult(ctx, account.id, id) : null;
      const overLimit = refs ? await photoLimitNotes(ctx, id) : [];
      // Ninguna foto pedida se pierde sin decirlo.
      if (refs && args.fotos) {
        const saved = new Set(perMeasure ? perMeasure.flatMap((m) => m.fotos.map((f) => f.foto)) : out.elegidas.map((e) => e.foto));
        const lost = args.fotos.map((f) => f.foto.trim()).filter((k) => !saved.has(k));
        if (lost.length > 0) {
          throw new McpToolError(`Se guardó, pero ${lost.length === 1 ? 'esta foto no quedó' : 'estas fotos no quedaron'} en ninguna medida: ${lost.join(', ')}. Revisá en qué medidas la marcaste y volvé a mandar la lista.`);
        }
      }
      return {
        listo: true,
        nota: 'Quedó en el borrador: para que llegue al canal, se sube desde la app con Subir.',
        ...(perMeasure ? { por_medida: perMeasure } : {}),
        ...(overLimit.length > 0 ? { supera_el_maximo_de_fotos: overLimit } : {}),
        elegidas: out.elegidas,
        sigue_a_las_del_canal: out.sigue_a_las_del_canal,
        clips: out.videos.filter((v) => v.es_clip).map((v) => v.nombre),
        link_app: appLink(ctx, account, id),
      };
    });
  },
});

const addChannelPhotosTool = defineTool({
  name: 'add_channel_photos',
  section: ['pipeline', 'productos'],
  title: 'Sumar al paso Fotos las fotos del canal',
  description:
    'Baja las fotos que la publicación tiene en el canal, en su tamaño más grande, y las suma a la línea del paso Fotos del producto para corregirlas o usarlas tal cual. También trae las de la ficha y las de las otras publicaciones del producto. Las que ya estaban no se repiten, y las imágenes con texto de la app no se suman. En fotos dice, por cada una, de dónde sale (el código del canal y el lugar, o la ficha) y qué pasó con ella. Las fotos son del producto: las ven todas sus publicaciones.',
  input: z.object({ cuenta: accountArg, publicacion: publicationArg }),
  readOnly: false,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const pub = await ctx.db.publication.findUniqueOrThrow({ where: { id }, select: { productId: true } });
    const r = await asToolError(() => addChannelPhotosDetail(ctx.db, { productId: pub.productId, userId: ctx.userId, publicationId: id }));
    return {
      listo: true,
      resultado: r.message,
      fotos: r.photos.map((f) => ({ de: f.source, resultado: f.result, ...(f.reason ? { motivo: f.reason } : {}) })),
      link_app: appLink(ctx, account, id),
    };
  },
});

const setAsIsTool = defineTool({
  name: 'set_photo_as_is',
  section: ['pipeline', 'productos'],
  title: 'Usar una foto tal cual o mandarla a corregir',
  description:
    'Una foto de la línea del paso Fotos que ya viene editada se usa tal cual: no pasa por la Mac y al canal va el mismo archivo. Con tal_cual false vuelve a la línea para corregirla en la Mac. El canal tiene que aceptar el archivo así; si no, devuelve el motivo. La foto se nombra por su clave en linea_del_paso_imagenes de get_publication_media.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    foto: z.string().min(1).describe('La clave de la foto en la línea del paso Fotos.'),
    tal_cual: z.boolean(),
  }),
  readOnly: false,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const editId = args.foto.trim().replace(/^corregida:/, '');
    const message = await asToolError(() => setPhotoAsIs(ctx.db, { publicationId: id, editId, asIs: args.tal_cual }));
    if (message === null) throw new McpToolError(`No hay una foto «${args.foto}» en la línea del paso Fotos de este producto.`);
    return { listo: true, resultado: message, link_app: appLink(ctx, account, id) };
  },
});

// Ordenar la carpeta Corregidas del Drive lleva tiempo: pasado esto, se ordena al aprobar.
const TIDY_BUDGET_MS = 40_000;

const redoWithoutAiTool = defineTool({
  name: 'redo_photos_without_ai',
  section: ['pipeline', 'productos'],
  title: 'Procesar de cero las fotos que Claude no miró',
  description:
    'Busca en toda la cuenta las fotos del paso Fotos en que Claude no respondió en algún ajuste (por ejemplo, porque se acabó el crédito) y quedaron con los valores que midió la Mac. Sin confirmar, solo cuenta cuántas son y de qué productos. Con confirmar true, las manda todas a la cola de la Mac para procesarlas de cero, como recién llegadas, con Claude proponiendo todos los ajustes. Se pierden los valores cambiados a mano y el giro de 90°; las aprobadas vuelven a quedar para revisar; lo que ya está subido al canal no cambia hasta aprobar y subir las nuevas. Claude vuelve a cobrar cada foto. Antes de confirmar, avisale a la persona cuántas son y que tiene que haber crédito.',
  input: z.object({
    cuenta: accountArg,
    confirmar: z.boolean().optional().describe('true: las manda a procesar de cero. Sin mandarlo, solo las cuenta.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const products = await unansweredPhotosOfAccount(ctx.db, account.id);
    const total = products.reduce((n, p) => n + p.editIds.length, 0);
    const list = products.map((p) => ({ producto: p.name, fotos: p.editIds.length }));
    if (!args.confirmar) return { fotos_sin_claude: total, productos: list, ...(total > 0 ? { siguiente: 'Para procesarlas de cero, llamá de nuevo con confirmar true.' } : {}) };
    const started = Date.now();
    let queued = 0;
    let skipped = 0;
    for (const p of products) {
      for (const editId of p.editIds) {
        try {
          await redoFromScratch(ctx.db, { editId });
          queued++;
        } catch (e) {
          // Una que cambió mientras tanto, por ejemplo porque alguien la sacó de la lista, se deja.
          if (!(e instanceof PhotoQueueError)) throw e;
          skipped++;
        }
      }
      if (Date.now() - started < TIDY_BUDGET_MS) await tidyCorrected(ctx.db, p.productId);
    }
    return { en_cola: queued, ...(skipped > 0 ? { no_se_pudieron: skipped } : {}), productos: list };
  },
});

/**
 * Copia las fotos elegidas (con sus medidas) y los clips de otra publicación
 * del mismo producto. Las corregidas y las del producto sirven igual. Las del
 * canal de la otra se copian si esta también las tiene; si esta todavía no
 * está publicada, pasan a ser fotos del producto, por su link en el canal, en
 * el mismo orden: al crear la publicación, el canal las toma de ese link.
 */
export async function copyMedia(
  db: PrismaClient,
  args: { accountId: string; fromId: string; toId: string; photos: boolean; clips: boolean; userId: string },
): Promise<{ fotos?: number; fotos_que_no_estan_en_esta?: number; fotos_del_canal_que_pasaron_al_producto?: number; clips?: number }> {
  const [from, target] = await Promise.all([loadMediaSources(db, args.accountId, args.fromId), loadMediaSources(db, args.accountId, args.toId)]);
  const out: { fotos?: number; fotos_que_no_estan_en_esta?: number; fotos_del_canal_que_pasaron_al_producto?: number; clips?: number } = {};
  let refs: PhotoRef[] | undefined;
  if (args.photos) {
    const usable = new Map([...target.available.channel, ...target.available.corrected, ...target.available.assets].map((m) => [m.key, m.ref]));
    const wanted = from.current.map((m) => m.ref);
    // La de destino todavía no está en el canal: las fotos del canal de la otra van como fotos del producto.
    const to = await db.publication.findFirstOrThrow({
      where: { id: args.toId, product: { accountId: args.accountId } },
      select: { externalId: true, productId: true, store: { select: { channel: { select: { kind: true, name: true } } } } },
    });
    let moved = 0;
    if (!to.externalId) {
      const adapter = getChannelAdapter(to.store.channel.kind, to.store.channel.name);
      const have = new Set((await db.asset.findMany({ where: { productId: to.productId, kind: 'PHOTO' }, select: { url: true } })).map((a) => a.url));
      let position = (await db.asset.aggregate({ where: { productId: to.productId }, _max: { position: true } }))._max.position ?? -1;
      for (const r of wanted) {
        if (r.kind !== 'channel' || usable.has(photoKey(r)) || !/^https?:\/\//.test(r.url)) continue;
        // La más grande que guarda el canal, para no perder calidad.
        const url = adapter.fullSizePhotoUrl(r.url) ?? r.url;
        if (!have.has(url)) {
          await db.asset.create({ data: { productId: to.productId, kind: 'PHOTO', url, position: ++position } });
          have.add(url);
        }
        const ref: PhotoRef = { kind: 'asset', url };
        usable.set(photoKey(r), ref);
        moved++;
      }
    }
    const kept = wanted.flatMap((r) => {
      const ref = usable.get(photoKey(r));
      return ref ? [withMarks(ref, r)] : [];
    });
    if (kept.length > 0) refs = kept;
    out.fotos = kept.length;
    if (moved > 0) out.fotos_del_canal_que_pasaron_al_producto = moved;
    if (kept.length < wanted.length) out.fotos_que_no_estan_en_esta = wanted.length - kept.length;
  }
  const clips = args.clips ? from.clipIds : undefined;
  if (clips) out.clips = clips.length;
  if (refs || clips) await saveMedia(db, { accountId: args.accountId, publicationId: args.toId, refs, clips, userId: args.userId });
  return out;
}

const auditTool = defineTool({
  name: 'media_audit',
  section: ['pipeline', 'publicaciones'],
  title: 'Revisar en tanda qué publicaciones tienen que cambiar fotos o clip',
  description:
    'Revisa en tanda la multimedia de unos productos: una fila por producto y medida publicada (las finalizadas no cuentan), con sus publicaciones (la principal y sus formas de cobro) y su estado en el canal; fotos_del_protocolo: cuántos pasos del protocolo de Registro de productos tienen foto corregida para esa medida (se cuenta un paso por medida, no fotos: dos fotos del mismo paso y medida son una; las sueltas no cuentan, y se les marca el paso con set_photo_step), y de qué pasos; en_el_canal: cuántas de esas ya están en la galería de esa medida en el canal, las que subió la app y las que reconoció comparando las imágenes (find_corrected_photos_in_channel); imagen_con_texto y tabla_tecnica: si existen y si están en la galería del canal (la imagen con texto es de la medida: vale la de la principal o la de cualquiera de sus formas de cobro); fotos_viejas_que_quedarian: (una corregida del producto que está en la galería no es una foto vieja, tenga o no el paso marcado) los códigos de las fotos que la medida tiene hoy en el canal y la app no reconoce como del protocolo, ni como imagen con texto ni tabla, para mirarlas antes de reemplazarlas; clip: en el canal, listo sin aprobar (con la clave de la edición, para review_video_edit), aprobado sin subir o sin video; y accion: subir fotos, reordenar, aprobar clip, nada o revisar, con el motivo. Cuando una medida tiene fotos del protocolo, la galería va con el combo completo nuevo de portada, la imagen con texto 1 segunda, la tabla técnica tercera y el resto del protocolo, sin ninguna foto vieja del canal: si queda alguna vieja, aunque las nuevas ya estén, da subir fotos (portada_vieja dice si es la portada); si están todas y sin viejas pero la portada, la imagen con texto 1 o la tabla no están en su lugar, da reordenar (fuera_de_lugar). Se arregla con set_publication_media y ordenar_como_el_protocolo, y subiendo. Hay que dar al menos un filtro: marca, tipo_de_producto o publicaciones. No cambia nada.',
  input: z.object({
    cuenta: accountArg,
    marca: z.preprocess(oneOrMany, z.array(z.string()).optional()).describe('Marca del producto, de la ficha. Sin importar mayúsculas.'),
    tipo_de_producto: z.preprocess(oneOrMany, z.array(z.string()).optional()).describe('Tipo de producto, entero o una parte, por ejemplo "Subconjunto".'),
    publicaciones: z.preprocess(oneOrMany, z.array(z.string().min(1)).max(100).optional()).describe('Una publicación de cada producto: su id, su código en el canal o su link.'),
    accion: z.preprocess(oneOrMany, z.array(z.enum(['subir fotos', 'reordenar', 'aprobar clip', 'nada', 'revisar'])).optional()).describe('Solo las filas con esa acción.'),
    desde: z.coerce.number().int().min(0).optional().describe('Cuántas filas saltear, para seguir.'),
    limite: z.coerce.number().int().min(1).max(300).optional().describe('Cuántas filas traer. Sin decir, 150.'),
  }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const brands = (args.marca ?? []).map((b) => b.trim()).filter(Boolean);
    const types = (args.tipo_de_producto ?? []).map((t) => t.trim()).filter(Boolean);
    const codes = args.publicaciones ?? [];
    if (brands.length === 0 && types.length === 0 && codes.length === 0) throw new McpToolError('Decí qué revisar: marca, tipo_de_producto o publicaciones.');
    const fromCodes: string[] = [];
    for (const code of codes) {
      const id = await resolvePublication(ctx, account.id, code);
      fromCodes.push((await ctx.db.publication.findUniqueOrThrow({ where: { id }, select: { productId: true } })).productId);
    }
    const products = await ctx.db.product.findMany({
      where: {
        accountId: account.id,
        ...(codes.length > 0 ? { id: { in: fromCodes } } : {}),
        ...(brands.length > 0 ? { OR: brands.map((b) => ({ brand: { equals: b, mode: 'insensitive' as const } })) } : {}),
        ...(types.length > 0 ? { AND: [{ OR: types.map((t) => ({ productType: { contains: t, mode: 'insensitive' as const } })) }] } : {}),
      },
      select: { id: true },
    });
    const all = products.length > 0 ? await mediaAudit(ctx.db, { accountId: account.id, productIds: products.map((p) => p.id) }) : [];
    const rows = all
      .filter((r) => !args.accion?.length || args.accion.includes(r.action))
      .sort((a, b) => (a.partNumber ?? a.product).localeCompare(b.partNumber ?? b.product, 'es', { numeric: true }) || (a.measure ?? '').localeCompare(b.measure ?? '', 'es', { numeric: true }));
    const from = args.desde ?? 0;
    const page = rows.slice(from, from + (args.limite ?? 150));
    const count = (a: string) => rows.filter((r) => r.action === a).length;
    const where = (x: { exists: boolean; inChannel: boolean; conflict?: boolean }) =>
      (!x.exists ? 'no hay' : x.inChannel ? 'en el canal' : 'sin subir') + (x.conflict ? ', y hay dos distintas en la medida: falta elegir cuál queda (get_text_images_step)' : '');
    return {
      cuenta: account.slug,
      filas: rows.length,
      resumen: { subir_fotos: count('subir fotos'), reordenar: count('reordenar'), aprobar_clip: count('aprobar clip'), revisar: count('revisar'), nada: count('nada') },
      medidas: page.map((r) => ({
        producto: r.product,
        numero_de_pieza: r.partNumber,
        medida: r.measure ?? 'todas',
        publicaciones: r.publications.map((p) => `${p.externalId}${p.main ? ' (principal)' : ''}: ${CHANNEL_STATUS_LABEL[p.status]}`),
        fotos_del_protocolo: r.protocolPhotos,
        ...(r.steps.length > 0 ? { pasos: r.steps } : {}),
        en_el_canal: r.inChannel,
        imagen_con_texto: where(r.textImage),
        tabla_tecnica: where(r.techTable),
        fotos_viejas_que_quedarian: r.oldPhotos,
        ...(r.oldCover ? { portada_vieja: true } : {}),
        ...(r.misplaced.length > 0 ? { fuera_de_lugar: r.misplaced } : {}),
        clip: r.clip,
        ...(r.clipEdit ? { edicion: r.clipEdit } : {}),
        accion: r.action,
        motivo: r.why,
      })),
      ...(rows.length > from + page.length ? { quedan: rows.length - from - page.length, seguir_desde: from + page.length } : {}),
    };
  },
});

/** Compara las fotos del canal de todas las publicaciones de esos productos con sus corregidas, y lo cuenta. */
export async function recognizeCorrected(db: PrismaClient, asked: string[], opts: { dryRun: boolean; budgetMs: number; detail?: boolean }) {
  const products = await db.publication.findMany({ where: { id: { in: asked } }, select: { productId: true } });
  const pubs = await db.publication.findMany({
    where: { productId: { in: products.map((p) => p.productId) }, externalId: { not: null } },
    select: { id: true },
  });
  const r = await findCorrectedPhotosInChannel(db, { publicationIds: pubs.map((p) => p.id), budgetMs: opts.budgetMs, dryRun: opts.dryRun, force: true });
  const edits = await db.photoEdit.findMany({
    where: { id: { in: [...new Set(r.scores.flatMap((x) => (x.editId ? [x.editId] : [])))] } },
    select: { id: true, originalName: true },
  });
  const name = new Map(edits.map((e) => [e.id, e.originalName]));
  const by = new Map<string, { publicacion: string | null; reconocidas: object[]; no_reconocidas: object[] }>();
  for (const x of r.scores) {
    const row = by.get(x.publicationId) ?? { publicacion: x.externalId, reconocidas: [], no_reconocidas: [] };
    const hit = r.found.find((f) => f.publicationId === x.publicationId && f.photoId === x.photoId);
    const line = { foto_en_el_canal: x.position, codigo_en_el_canal: x.photoId, ...(x.editId ? { corregida_mas_parecida: name.get(x.editId) ?? x.editId } : {}), diferencia: x.best, diferencia_con_la_segunda: x.second };
    if (hit) row.reconocidas.push(line);
    else row.no_reconocidas.push({ ...line, motivo: x.why ?? 'Otra foto del canal se parece más a esa corregida.' });
    by.set(x.publicationId, row);
  }
  return {
    listo: !r.pending,
    ...(opts.dryRun ? { nota: 'No se guardó nada.' } : {}),
    publicaciones_comparadas: r.checked,
    fotos_reconocidas: r.found.length,
    como_se_compara: `diferencia es de 0 (iguales) a 255. Se reconoce con ${SAME_MAX} o menos y ${MARGIN} o más de ventaja sobre la segunda.`,
    // Sin detalle, de las no reconocidas va solo cuántas y por qué.
    publicaciones: [...by.values()].map((row) => {
      if (opts.detail) return row;
      const why = new Map<string, number>();
      for (const x of row.no_reconocidas as { motivo: string }[]) why.set(x.motivo, (why.get(x.motivo) ?? 0) + 1);
      return { publicacion: row.publicacion, reconocidas: row.reconocidas, no_reconocidas: Object.fromEntries(why) };
    }),
    ...(r.pending ? { quedan_por_comparar: 'No llegó a comparar todas: llamá de nuevo.' } : {}),
  };
}

const findCorrectedTool = defineTool({
  name: 'find_corrected_photos_in_channel',
  section: ['pipeline', 'publicaciones'],
  title: 'Reconocer las fotos corregidas que ya están en el canal',
  description:
    'Compara las fotos que cada publicación tiene en el canal con las fotos corregidas del paso Fotos de su producto, y guarda el código del canal de cada corregida que reconoce: desde ahí media_audit y get_publication_media la muestran como «en el canal», sin volver a compararla. Sirve para las que se subieron por otro camino; las que sube la app ya se saben. Mira todas las publicaciones del producto de cada una que se pida. Una foto del canal se reconoce si es igual a una sola corregida y esa corregida es de la medida de la publicación (o de todas): una foto de otra medida no se reconoce, y lo dice. La app lo hace sola en cada sincronización; esto lo hace ya. Con solo_mostrar no guarda nada. No cambia nada en el canal. Tarda unos segundos por producto; si no llegó, quedan_por_comparar lo dice y se vuelve a llamar.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.preprocess(oneOrMany, z.array(z.string().min(1)).max(100).optional()).describe('Una publicación de cada producto: su id, su código en el canal o su link. Hasta 20, salvo con imagenes_con_texto.'),
    imagenes_con_texto: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean().default(false)).describe('true: en vez de las corregidas, reconoce las imágenes con texto, como find_text_images_in_channel. Acepta también marca y desde.'),
    marca: z.preprocess(oneOrMany, z.array(z.string()).optional()).describe('Solo con imagenes_con_texto: la marca a recorrer entera.'),
    desde: z.string().min(1).max(60).optional().describe('Solo con imagenes_con_texto: el valor de seguir_desde de la vuelta anterior.'),
    solo_mostrar: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean().default(false)).describe('true: dice qué reconocería, sin guardar.'),
    detalle: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean().default(false)).describe('true: también cada foto del canal que no reconoció, con su diferencia.'),
  }),
  readOnly: false,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    if (args.imagenes_con_texto) return textImagesPass(ctx, args);
    const codes = args.publicaciones ?? [];
    if (codes.length === 0 || codes.length > 20) throw new McpToolError('Pasá entre 1 y 20 publicaciones.');
    const asked = [...new Set(await Promise.all(codes.map((code) => resolvePublication(ctx, account.id, code))))];
    return recognizeCorrected(ctx.db, asked, { dryRun: args.solo_mostrar, budgetMs: 45_000, detail: args.detalle });
  },
});

const yesNo = (v: unknown) => (v === 'true' ? true : v === 'false' ? false : v);

type TextPassArgs = { cuenta?: string; marca?: string[]; publicaciones?: string[]; solo_mostrar: boolean; detalle: boolean; desde?: string };

/** La pasada que reconoce las imágenes con texto en el canal, para una marca o unas publicaciones. */
async function textImagesPass(ctx: McpContext, args: TextPassArgs) {
    const account = await resolveAccount(ctx, args.cuenta);
    const brands = (args.marca ?? []).map((b) => b.trim()).filter(Boolean);
    const codes = args.publicaciones ?? [];
    if (brands.length === 0 && codes.length === 0) throw new McpToolError('Decí qué recorrer: marca o publicaciones.');
    const fromCodes: string[] = [];
    for (const code of codes) {
      const id = await resolvePublication(ctx, account.id, code);
      fromCodes.push((await ctx.db.publication.findUniqueOrThrow({ where: { id }, select: { productId: true } })).productId);
    }
    // Las publicaciones vivas de esos productos que tienen alguna imagen con texto sin código en el canal.
    const pubs = await ctx.db.publication.findMany({
      where: {
        externalId: { not: null },
        channelCopy: { is: { missingSince: null } },
        textImages: { some: { channelPhotoId: null, textImage: { pngRef: { not: null } } } },
        product: {
          accountId: account.id,
          ...(codes.length > 0 ? { id: { in: fromCodes } } : {}),
          ...(brands.length > 0 ? { OR: brands.map((b) => ({ brand: { equals: b, mode: 'insensitive' as const } })) } : {}),
        },
      },
      orderBy: [{ productId: 'asc' }, { id: 'asc' }],
      select: { id: true, externalId: true, product: { select: { name: true } } },
    });
    const all = pubs.map((p) => p.id);
    const ids = args.desde && all.includes(args.desde) ? all.slice(all.indexOf(args.desde)) : all;
    const { findTextImagesInChannel } = await import('@/lib/text-images/channel-codes');
    const { oldTextPrints } = await import('@/lib/text-images/old-versions');
    const r =
      ids.length > 0
        ? await findTextImagesInChannel(ctx.db, { publicationIds: ids, budgetMs: 40_000, force: true, dryRun: args.solo_mostrar, oldPrints: (productId) => oldTextPrints(ctx.db, productId) })
        : { found: [], checked: 0, pending: false, notFound: [], left: [] as string[] };
    const name = new Map(pubs.map((p) => [p.id, p.product.name]));
    const done = ids.length - r.left.length;
    const whys = new Map<string, number>();
    for (const n of r.notFound) whys.set(n.why, (whys.get(n.why) ?? 0) + 1);
    return {
      cuenta: account.slug,
      solo_mostrar: args.solo_mostrar,
      publicaciones_con_imagenes_sin_codigo: pubs.length,
      miradas_en_esta_vuelta: done,
      reconocidas: r.found.length,
      reconocidas_por_una_version_anterior: r.found.filter((f) => f.oldVersion).length,
      sin_reconocer: r.notFound.length,
      ...(r.notFound.length > 0 ? { motivos: [...whys].map(([motivo, cuantas]) => ({ motivo, cuantas })) } : {}),
      encontradas: r.found.map((f) => ({
        publicacion: f.externalId,
        producto: name.get(f.publicationId),
        imagen_con_texto: f.slot,
        foto_del_canal: f.position,
        codigo: f.photoId,
        ...(f.oldVersion ? { por: 'una versión anterior del PNG' } : {}),
      })),
      ...(args.detalle
        ? {
            no_reconocidas: r.notFound.map((n) => ({
              publicacion: n.externalId,
              producto: name.get(n.publicationId),
              imagen: n.fromDrive ? 'del Drive' : `imagen con texto ${n.slot}`,
              motivo: n.why,
              ...(n.best ? { foto_mas_parecida: n.best.position, diferencia: n.best.difference, ...(n.best.square ? {} : { no_es_cuadrada: true }) } : {}),
              ...(n.second !== null ? { diferencia_de_la_segunda: n.second } : {}),
              fotos_comparadas: n.compared,
              versiones_anteriores_probadas: n.versions,
            })),
          }
        : {}),
      ...(r.left.length > 0 ? { quedan: r.left.length, seguir_desde: r.left[0], como_seguir: 'Volvé a llamar igual, con desde: el valor de seguir_desde.' } : {}),
    };
}

const findTextImagesTool = defineTool({
  name: 'find_text_images_in_channel',
  section: ['pipeline', 'publicaciones'],
  title: 'Reconocer las imágenes con texto que ya están en el canal',
  description:
    'Recorre una marca entera, o unas publicaciones, y reconoce entre las fotos que cada publicación tiene en el canal sus imágenes con texto y tablas que todavía no tienen código guardado: compara cada foto del canal con el PNG de ahora y, si el producto tiene una sola imagen con texto armada en la app, también con sus versiones anteriores (las del Drive que ya no son la de ahora, también las de la papelera). Guarda el código de las que reconoce: desde ahí get_publication_media las lista en imagenes_con_texto_en_el_canal, brand_checklist las cuenta y generate_text_image_png reemplaza esa foto en vez de sumar otra. También reconoce una versión anterior que ya no está en el Drive (el PNG se regeneró con cambios después de subirse) si la foto está en el lugar fijo de la imagen, es cuadrada, se le parece bastante (hasta 70) y ninguna otra se le acerca. La que se reconoce por una versión anterior queda como «con un PNG anterior al de ahora». De las que no reconoce dice el motivo, la foto más parecida y cuánto difiere (de 256; hasta 28 es la misma imagen). Vuelve a comparar aunque ya se hubiera comparado. Con solo_mostrar no guarda nada. No cambia nada en el canal. Si no llegó a todas, quedan lo dice: se vuelve a llamar con desde, el valor de seguir_desde.',
  input: z.object({
    cuenta: accountArg,
    marca: z.preprocess(oneOrMany, z.array(z.string()).optional()).describe('Marca del producto, de la ficha. Sin importar mayúsculas.'),
    publicaciones: z.preprocess(oneOrMany, z.array(z.string().min(1)).max(100).optional()).describe('Una publicación de cada producto: su id, su código en el canal o su link. Se miran todas las del producto.'),
    solo_mostrar: z.preprocess(yesNo, z.boolean().default(false)).describe('true: dice qué reconocería, sin guardar.'),
    detalle: z.preprocess(yesNo, z.boolean().default(false)).describe('true: también cada una que no reconoció, con el motivo y la diferencia.'),
    desde: z.string().min(1).max(60).optional().describe('Para seguir donde quedó: el valor de seguir_desde de la vuelta anterior.'),
  }),
  readOnly: false,
  run: (ctx, args) => textImagesPass(ctx, args),
});

export const MEDIA_TOOLS = [getMediaTool, setMediaTool, addChannelPhotosTool, setAsIsTool, redoWithoutAiTool, auditTool, findCorrectedTool, findTextImagesTool];
