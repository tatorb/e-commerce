import { z } from 'zod';
import { DEFAULT_DOUBTS_TITLE, MAX_ITEMS_A, pieceItemSchema, pieceDoubtSchema, TEXT_LIMITS, type PieceContent } from '@/domain/text-images';
import { storageError } from '@/lib/stored-files';
import { brandUsage, listBrands } from '@/lib/text-images/brands';
import { RenderError } from '@/lib/text-images/render';
import { mergeTextImageFolders } from '@/lib/text-images/drive-files';
import { chooseSharedTextImage, generateTextImage, loadTextImageStep, MAX_MEDIA_PLACE, MAX_TEXT_IMAGES, previewTextImageDrafts, saveTextImage, TextImageError } from '@/lib/text-images/step';
import type { FoundCode, TextDraft, TextDraftsResult } from '@/lib/text-images/channel-codes';
import { McpToolError, accountArg, appLink, defineTool, publicationArg, resolveAccount, resolvePublication, type McpContext } from './tool';

// El paso Imágenes con texto para Claude: ver la pieza, cargarla o cambiar una
// parte, generar el PNG y ver la base de marcas de vehículos. Usa las mismas
// funciones que la pantalla: en una familia, la pieza es una sola para todas
// sus medidas.

const slotArg = z
  .number()
  .int()
  .min(1)
  .max(MAX_TEXT_IMAGES)
  .optional()
  .describe(`Qué imagen con texto de la publicación: 1, 2... hasta ${MAX_TEXT_IMAGES}. Sin decir, la 1.`);

async function target(ctx: McpContext, args: { cuenta?: string; publicacion: string }) {
  const account = await resolveAccount(ctx, args.cuenta);
  const id = await resolvePublication(ctx, account.id, args.publicacion);
  return { account, id };
}

async function asToolError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof TextImageError || e instanceof RenderError) throw new McpToolError(e.message);
    const storage = storageError(e);
    if (storage) throw new McpToolError(storage);
    throw e;
  }
}

const RULES = `Reglas: TIPO_PRODUCTO es el nombre genérico más "para motor" (hasta ${TEXT_LIMITS.type} caracteres). MOTOR, el motor como lo busca el comprador (hasta ${TEXT_LIMITS.engine}). SELLO, siempre "COMPATIBLE". Cada ítem de compatible y no_compatible lleva tipo ("vehiculo" si nombra modelos, "motor" si nombra un motor sin modelo), marca (solo vehículos: la clave de list_vehicle_brands), titulo (hasta ${TEXT_LIMITS.itemTitle}; hasta 3 modelos de la misma marca y motor separados por " · ") y detalle (hasta ${TEXT_LIMITS.itemDetail}). En compatible van solo compatibilidades confirmadas en la ficha; en no_compatible, las confusiones reales de preguntas, dolores y objeciones. dudas: 4, de más a menos importante, titulo hasta ${TEXT_LIMITS.doubtTitle} y respuesta hasta ${TEXT_LIMITS.doubtAnswer}. TITULO_DUDAS por defecto "${DEFAULT_DOUBTS_TITLE}". Con más de ${MAX_ITEMS_A} ítems en alguna columna la pieza va en versión B, sin el bloque de dudas. Si no_compatible queda vacío, el recuadro «No compatible» no se dibuja: los compatibles ocupan todo el ancho en dos columnas, y la versión B recién empieza con más de ${MAX_ITEMS_A * 2} compatibles. Voseo, frases cortas, sin signos de exclamación ni rayas largas. Todo sale del paso Información (get_publication): no inventes nada.`;

const getStep = defineTool({
  name: 'get_text_images_step',
  section: ['pipeline', 'publicaciones'],
  title: 'Ver el paso Imágenes con texto',
  description: `Una publicación puede tener hasta ${MAX_TEXT_IMAGES} imágenes con texto (imagen 1, 2...), cada una con su contenido y, si se eligió, su lugar fijo en Organización de multimedia, que le gana al orden del protocolo: las demás fotos llenan los huecos. Muestra una imagen con texto de una publicación (una imagen de 1200 × 1200 que le da seguridad al comprador sobre la compatibilidad): su contenido, la versión que corresponde (A o B), la foto elegida y las que se pueden elegir del paso Fotos, el PNG generado y si está desactualizado, lo que falta para generarlo y las marcas que usa sin logo. En una familia, la pieza es una sola para todas sus medidas. La principal y sus formas de cobro comparten la pieza de la medida, la haya cargado quien la haya cargado; si dos de la misma medida tienen imágenes distintas, avisos dice cuál queda y no se elige sola (save_text_images con usar_la_de). ${RULES}`,
  input: z.object({ cuenta: accountArg, publicacion: publicationArg, imagen: slotArg }),
  readOnly: true,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const s = await asToolError(() => loadTextImageStep(ctx.db, { accountId: account.id, publicationId: id, slot: args.imagen }));
    return {
      imagen: s.slot,
      lugar_en_multimedia: s.mediaPlace,
      imagenes_de_la_publicacion: s.pieces.map((p) => ({ imagen: p.slot, lugar_en_multimedia: p.mediaPlace, png_generado: p.generated })),
      contenido: s.content,
      version: s.version,
      ...(s.sharedBy > 1 ? { familia: `La pieza es de la familia: se guarda en sus ${s.sharedBy} medidas.` } : {}),
      ...(s.sharedInMeasure > 1 ? { medida: `La comparten la principal y las formas de cobro de la medida: ${s.sharedInMeasure} publicaciones.` } : {}),
      ...(s.conflicts.length > 0 ? { avisos: s.conflicts } : {}),
      foto: s.photoEditId,
      fotos_para_elegir: s.photos.map((p) => ({ foto: p.editId, nombre: p.label, sin_fondo: p.transparent })),
      png: s.png
        ? { generado: s.png.at.toISOString(), desactualizado: s.png.outdated, link: `${ctx.baseUrl}${s.png.href}`, en_organizacion_de_multimedia: true }
        : null,
      falta_para_generar: s.missing,
      textos_largos: s.lengthNotes,
      marcas_sin_logo: s.withoutLogo,
      ...(s.unknownBrands.length > 0 ? { marcas_que_ya_no_estan: s.unknownBrands } : {}),
      link_app: appLink(ctx, account, id),
    };
  },
});

const saveTool = defineTool({
  name: 'save_text_images',
  section: ['pipeline', 'publicaciones'],
  title: 'Guardar la imagen con texto',
  description: `Guarda una imagen con texto de una publicación (imagen 1, 2...; una que no existe se crea), entera o una parte: lo que no mandes queda como está. Las listas (compatible, no_compatible, dudas) se reemplazan enteras. foto es la clave de una foto de fotos_para_elegir de get_text_images_step; null la saca. lugar_en_multimedia es el lugar fijo en Organización de multimedia, desde 1, que le gana al orden del protocolo (con el PNG generado, la imagen queda ahí sola); null le saca el lugar fijo. Dos imágenes de la misma publicación no pueden tener el mismo lugar. En una familia se guarda en todas sus medidas, y en la principal y las formas de cobro de cada una. usar_la_de, solo: cuando dos publicaciones de la misma medida tienen imágenes con texto distintas, deja la de esa publicación para toda la medida y saca las otras (su PNG queda en el Drive); confirmalo antes con la persona. Después de cambiar algo, el PNG queda desactualizado: generalo con generate_text_image_png. ${RULES}`,
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    TIPO_PRODUCTO: z.string().max(120).optional(),
    MOTOR: z.string().max(160).optional(),
    SELLO: z.string().max(40).optional(),
    compatible: z.array(pieceItemSchema).max(30).optional(),
    no_compatible: z.array(pieceItemSchema).max(30).optional(),
    TITULO_DUDAS: z.string().max(80).optional(),
    dudas: z.array(pieceDoubtSchema).max(8).optional(),
    foto: z.string().nullable().optional(),
    imagen: slotArg,
    lugar_en_multimedia: z.coerce.number().int().min(1).max(MAX_MEDIA_PLACE).nullable().optional(),
    usar_la_de: z.string().min(1).optional().describe('La publicación de la misma medida (la principal o una forma de cobro) cuya imagen con texto queda para toda la medida.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    const { cuenta: _c, publicacion: _p, foto, imagen, lugar_en_multimedia, usar_la_de, ...rest } = args;
    void _c;
    void _p;
    if (usar_la_de) {
      const fromId = await resolvePublication(ctx, account.id, usar_la_de);
      const r = await asToolError(() => chooseSharedTextImage(ctx.db, { accountId: account.id, publicationId: id, fromPublicationId: fromId, slot: imagen }));
      const s = await loadTextImageStep(ctx.db, { accountId: account.id, publicationId: id, slot: imagen });
      return { listo: true, imagen: s.slot, queda_la_de: usar_la_de, imagenes_que_salieron: r.removed, avisos: s.conflicts, link_app: appLink(ctx, account, id) };
    }
    const content = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Partial<PieceContent>;
    if (Object.keys(content).length === 0 && foto === undefined && lugar_en_multimedia === undefined) throw new McpToolError('No mandaste nada para guardar.');
    await asToolError(() =>
      saveTextImage(ctx.db, { accountId: account.id, publicationId: id, slot: imagen, content, photoEditId: foto, mediaPlace: lugar_en_multimedia, userId: ctx.userId }),
    );
    const s = await loadTextImageStep(ctx.db, { accountId: account.id, publicationId: id, slot: imagen });
    return {
      listo: true,
      imagen: s.slot,
      lugar_en_multimedia: s.mediaPlace,
      version: s.version,
      falta_para_generar: s.missing,
      marcas_sin_logo: s.withoutLogo,
      png_desactualizado: s.png ? s.png.outdated : null,
      link_app: appLink(ctx, account, id),
    };
  },
});

const generateTool = defineTool({
  name: 'generate_text_image_png',
  section: ['pipeline', 'publicaciones'],
  title: 'Generar el PNG de la imagen con texto',
  description:
    'Arma el PNG de 1200 × 1200 de una imagen con texto en el servidor (imagen 1, 2...), igual a la vista previa de la app, y lo guarda en el Drive. En cada publicación donde la app sabe el código de la imagen anterior en el canal (lo guarda al subirla, o lo reconoce comparando las fotos del canal con el PNG), arma el borrador de multimedia con las mismas fotos del canal en el mismo orden y la nueva en lugar de la anterior; si ese código ya no está en el canal, la pone en su lugar fijo y lo avisa. Las otras opciones de venta comparten las fotos en el canal: no llevan borrador, y si tenían uno se saca, para que se suba solo desde la principal. Donde no sabe el código, con lugar fijo queda en ese lugar: entre las fotos elegidas o, si la publicación sigue a las fotos del canal, en un borrador con las fotos del canal en su orden; sin lugar fijo, queda para elegirla (set_publication_media). borradores dice en qué lugar quedó en cada publicación. No se sube solo al canal. Con vista_previa no genera nada: dice en qué lugar quedaría en cada publicación. Si no entra todo ni achicando los ítems, no lo arma y dice por qué. Tarda unos segundos.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    imagen: slotArg,
    vista_previa: z.boolean().default(false).describe('Solo decir dónde quedaría en el borrador de cada publicación, sin generar el PNG.'),
  }),
  readOnly: false,
  async run(ctx, args) {
    const { account, id } = await target(ctx, args);
    if (args.vista_previa) {
      const r = await asToolError(() => previewTextImageDrafts(ctx.db, { accountId: account.id, publicationId: id, slot: args.imagen }));
      return { vista_previa: true, lugar_fijo_en_multimedia: r.mediaPlace, ...draftsOut(r.found, r.drafts, true), link_app: appLink(ctx, account, id) };
    }
    const r = await asToolError(() => generateTextImage(ctx.db, { accountId: account.id, publicationId: id, slot: args.imagen, userId: ctx.userId }));
    return {
      listo: true,
      version: r.version,
      dudas_que_entraron: r.fit.doubts,
      tamano_de_los_items: `${Math.round(r.fit.scale * 100)} %`,
      generado: r.at.toISOString(),
      ...draftsOut(r.found, r.drafts, false),
      link_app: appLink(ctx, account, id),
    };
  },
});

const HOW: Record<TextDraft['how'], string> = {
  replaced: 'en lugar de la anterior, en el mismo lugar que tiene en el canal',
  placed: 'en su lugar fijo, porque la anterior ya no está en el canal',
  kept: 'el borrador ya la tenía',
  missing: 'sin lugar: la anterior ya no está en el canal y no tiene lugar fijo',
  fixed: 'en su lugar fijo, entre las fotos elegidas',
  fixedFromChannel: 'en su lugar fijo, en un borrador con las fotos del canal en su orden',
};

/** Lo que pasó (o pasaría) con el borrador de multimedia de cada publicación. */
function draftsOut(found: FoundCode[], d: TextDraftsResult, preview: boolean) {
  return {
    ...(found.length > 0
      ? { reconocidas_en_el_canal: found.map((f) => ({ publicacion: f.externalId, imagen: f.slot, foto_en_el_canal: f.position, codigo_en_el_canal: f.photoId })) }
      : {}),
    borradores: d.drafts.map((x) => ({
      publicacion: x.externalId,
      queda: HOW[x.how],
      lugar_en_el_borrador: x.position,
      ...(x.note ? { aviso: x.note } : {}),
    })),
    ...(d.cleared.length > 0
      ? {
          borradores_sacados: d.cleared.map((c) => ({
            publicacion: c.externalId,
            motivo: `Comparte las fotos en el canal con ${c.from ?? 'la principal'}: ${preview ? 'se sacaría' : 'se sacó'} su borrador para que se suba solo desde ahí.`,
          })),
        }
      : {}),
    ...(d.withoutCode.length > 0
      ? { sin_codigo: `${d.withoutCode.length} sin el código de la anterior en el canal y sin lugar fijo, o sin leer del canal: queda para elegirla con set_publication_media.` }
      : {}),
    nota: preview ? 'No se generó nada.' : 'No se subió nada al canal: queda en el borrador de multimedia, para subir con push_media.',
  };
}

const brandsTool = defineTool({
  name: 'list_vehicle_brands',
  title: 'Ver la base de marcas de vehículos',
  description:
    'Lista la base de marcas de vehículos, la misma para todas las cuentas: la clave que va en los ítems de la imagen con texto, el nombre, los alias con que se la reconoce, si tiene logo y en cuántas imágenes se usa. Agregar marcas o subir logos se hace en la app, en Marcas de vehículos, y solo lo puede hacer un administrador.',
  input: z.object({}),
  readOnly: true,
  async run(ctx) {
    const [brands, usage] = await Promise.all([listBrands(ctx.db), brandUsage(ctx.db)]);
    return {
      marcas: brands.map((b) => ({ clave: b.key, nombre: b.name, alias: b.aliases, tiene_logo: b.hasLogo, usada_en: usage.get(b.key) ?? 0 })),
      link_app: `${ctx.baseUrl}/marcas-vehiculos`,
    };
  },
});

const mergeFoldersTool = defineTool({
  name: 'merge_text_image_folders',
  section: ['pipeline', 'publicaciones'],
  title: 'Juntar las carpetas Imágenes con texto repetidas',
  description:
    'Busca en el Drive los productos de la cuenta que tienen más de una carpeta Imágenes con texto. Con solo_contar, solo dice cuáles y cuántas. Sin solo_contar, pasa todo lo de las repetidas a la más vieja, manda a la papelera del Drive las que quedaron vacías y vuelve a leer la carpeta que queda, así la app ve todas sus imágenes. Los archivos conservan su id: lo que ya se eligió en Organización de multimedia sigue andando. Revisa los productos de a tandas: si devuelve desde_el_siguiente, volvé a llamar con desde igual a ese número. Antes de juntar, contá primero y mostrale el resultado a la persona.',
  input: z.object({
    cuenta: accountArg,
    solo_contar: z.boolean().optional().describe('true: solo cuenta, sin cambiar nada en el Drive.'),
    desde: z.number().int().min(0).optional().describe('Desde qué producto seguir, el número que devolvió desde_el_siguiente.'),
  }),
  readOnly: false,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const dryRun = args.solo_contar ?? false;
    const r = await asToolError(() => mergeTextImageFolders(ctx.db, { accountId: account.id, dryRun, from: args.desde, budgetMs: 45_000 }));
    return {
      productos_revisados: r.checked,
      productos_en_la_cuenta: r.total,
      ...(r.next !== null ? { desde_el_siguiente: r.next, aviso: 'No entraron todos en esta vuelta: volvé a llamar con desde.' } : {}),
      con_carpetas_repetidas: r.fixed.map((f) => ({
        producto: f.product,
        carpetas: f.copies,
        ...(dryRun ? {} : { archivos_pasados: f.moved, carpetas_a_la_papelera: f.trashed, ...(f.leftOver > 0 ? { no_quedaron_vacias: f.leftOver } : {}) }),
      })),
    };
  },
});

export const TEXT_IMAGE_TOOLS = [getStep, saveTool, generateTool, brandsTool, mergeFoldersTool];
