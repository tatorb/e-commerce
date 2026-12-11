import { z } from 'zod';
import { makeWarranty, WarrantyError, warrantyLabel, type WarrantyType, type WarrantyUnit } from '@/domain/warranty';
import { accountWarranty, setAccountWarranty, setWarranties } from '@/lib/warranty';
import { McpToolError, accountArg, defineTool, findPublications, resolveAccount } from './tool';

// Cargar la garantía en las publicaciones, como la tarjeta Garantía de la
// publicación o el botón de Ajustes, Garantía. Queda en Por subir: al canal la
// manda push_warranties.

const TYPES: Record<'vendedor' | 'fabrica' | 'sin_garantia', WarrantyType> = { vendedor: 'seller', fabrica: 'factory', sin_garantia: 'none' };
const UNITS: Record<'dias' | 'meses' | 'anios', WarrantyUnit> = { dias: 'days', meses: 'months', anios: 'years' };
// Cuántas publicaciones que cambian se listan una por una.
const LISTED = 50;
// Cuánto se busca de a una las publicaciones que no vienen por id ni por código: lo que no entra vuelve en quedan.
const RESOLVE_MS = 30_000;

const setWarrantyTool = defineTool({
  name: 'set_warranty',
  section: ['publicaciones', 'pipeline'],
  title: 'Cargar la garantía en publicaciones',
  description:
    'Carga la garantía (tipo y tiempo, por ejemplo garantía del vendedor de 15 días) en una, varias o todas las publicaciones de la cuenta. En publicaciones pasá ids de la app o códigos del canal, hasta 500; sin la lista, van todas las de la cuenta. En una familia se carga en todas sus medidas. Con usar_la_de_la_cuenta, carga la garantía de la cuenta (Ajustes, Garantía) en vez de tipo y tiempo. Con guardar_en_la_cuenta, además la deja como garantía de la cuenta: con ella se crean las publicaciones nuevas en el paso Publicación. Con productos (número de pieza o id del producto) va a todas las publicaciones de esos productos. No manda nada al canal: cada publicación que cambia queda en Por subir, y se sube con push_warranties. Si el canal ya tiene esa misma garantía no hay nada que subir, pero la publicación deja de "seguir a la del canal" y queda con la garantía elegida en la app (quedaron_elegidas_en_la_app). Una lista larga se busca toda junta; si alguna no entra en la vuelta, vuelve en quedan. Primero llamala con solo_contar para decirle a la persona cuántas publicaciones cambian, y esperá que confirme antes de cargarla.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.array(z.string().min(1)).min(1).max(500).optional().describe('Las publicaciones: su id en la app o su código en el canal. Sin la lista ni productos, todas las de la cuenta.'),
    productos: z
      .array(z.string().min(1).max(200))
      .min(1)
      .max(200)
      .optional()
      .describe('Los productos, por su número de pieza o su id en la app (producto_id): la garantía va a todas sus publicaciones, con todas sus medidas y formas de cobro. Se puede combinar con publicaciones.'),
    tipo: z.enum(['vendedor', 'fabrica', 'sin_garantia']).optional().describe('Garantía del vendedor, de fábrica o sin garantía.'),
    tiempo: z.number().int().min(1).max(3650).optional().describe('Cuánto dura, por ejemplo 15. Sin garantía no lleva.'),
    unidad: z.enum(['dias', 'meses', 'anios']).optional().describe('En qué se cuenta el tiempo.'),
    usar_la_de_la_cuenta: z.boolean().optional().describe('Cargar la garantía de la cuenta, en vez de tipo y tiempo.'),
    guardar_en_la_cuenta: z.boolean().optional().describe('Dejarla también como la garantía de la cuenta, para las publicaciones nuevas.'),
    solo_contar: z.boolean().optional().describe('Solo decir cuántas cambian, sin cambiar nada.'),
  }),
  readOnly: false,
  destructive: false,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    let warranty;
    if (args.usar_la_de_la_cuenta) {
      warranty = await accountWarranty(ctx.db, account.id);
      if (!warranty) throw new McpToolError('La cuenta todavía no tiene garantía: pasá tipo y tiempo, con guardar_en_la_cuenta si querés dejarla para la cuenta.');
    } else {
      if (!args.tipo) throw new McpToolError('Falta el tipo de garantía: vendedor, fabrica o sin_garantia.');
      try {
        warranty = makeWarranty(TYPES[args.tipo], args.tiempo ?? null, args.unidad ? UNITS[args.unidad] : null);
      } catch (e) {
        if (e instanceof WarrantyError) throw new McpToolError(`${e.message} Pasá tiempo y unidad.`);
        throw e;
      }
    }

    const started = Date.now();
    const salteadas: { publicacion: string; motivo: string }[] = [];
    // Las que no entraron en esta vuelta: se devuelven para llamar de nuevo.
    let quedan: string[] = [];
    let ids: string[] | undefined;
    if (args.publicaciones || args.productos) {
      ids = [];
      if (args.publicaciones) {
        // Todas juntas, en una consulta: una lista larga ya no tarda.
        const found = await findPublications(ctx.db, account.id, args.publicaciones, { until: started + RESOLVE_MS });
        ids.push(...found.ids);
        salteadas.push(...found.missing);
        quedan = found.left;
      }
      if (args.productos) {
        const wanted = args.productos.map((p) => p.trim()).filter(Boolean);
        const products = await ctx.db.product.findMany({
          where: { accountId: account.id, OR: [{ id: { in: wanted } }, ...wanted.map((w) => ({ partNumber: { equals: w, mode: 'insensitive' as const } }))] },
          select: { id: true, partNumber: true, publications: { where: { channelStatus: { not: 'DELETED' } }, select: { id: true } } },
        });
        for (const w of wanted) {
          const mine = products.filter((p) => p.id === w || p.partNumber?.trim().toLowerCase() === w.toLowerCase());
          if (mine.length === 0) salteadas.push({ publicacion: w, motivo: 'No hay un producto con ese número de pieza o ese id en la cuenta.' });
          for (const p of mine) for (const pub of p.publications) if (!ids.includes(pub.id)) ids.push(pub.id);
        }
      }
      if (ids.length === 0) return { garantia: warrantyLabel(warranty), cambian: 0, salteadas, ...(quedan.length > 0 ? { quedan } : {}) };
    }

    const dryRun = args.solo_contar === true;
    const plan = await setWarranties(ctx.db, { accountId: account.id, publicationIds: ids, warranty, dryRun });
    if (args.guardar_en_la_cuenta && !dryRun) await setAccountWarranty(ctx.db, account.id, warranty);
    const listed = plan.changing.slice(0, LISTED).map((r) => ({ publicacion: r.externalId ?? r.id, titulo: r.title, hoy: r.current }));
    return {
      garantia: plan.warranty,
      [dryRun ? 'solo_contadas' : 'listo']: true,
      publicaciones_miradas: plan.total,
      [dryRun ? 'cambiarian' : 'cambiaron']: plan.changing.length,
      ya_la_tienen: plan.same,
      // De esas, las que seguían a la del canal: quedan elegidas en la app, sin nada para subir.
      [dryRun ? 'quedarian_elegidas_en_la_app' : 'quedaron_elegidas_en_la_app']: plan.marked,
      sin_publicar_en_el_canal: plan.unpublished,
      publicaciones: listed,
      ...(plan.changing.length > LISTED ? { y_otras: plan.changing.length - LISTED } : {}),
      ...(salteadas.length > 0 ? { salteadas } : {}),
      ...(quedan.length > 0 ? { quedan, aviso: 'No entraron todas en esta vuelta: volvé a llamar con la lista de quedan.' } : {}),
      ...(args.guardar_en_la_cuenta ? { garantia_de_la_cuenta: dryRun ? 'Se guardaría como la de la cuenta.' : 'Quedó como la de la cuenta.' } : {}),
      siguiente: dryRun
        ? 'No se cambió nada. Si la persona confirma, llamala de nuevo sin solo_contar.'
        : plan.changing.length > 0
          ? 'Quedaron en Por subir. Para mandarlas al canal, push_warranties, después de que la persona confirme.'
          : plan.marked > 0
            ? 'El canal ya tenía esa garantía: no hay nada para subir, y quedó elegida en la app.'
            : 'No había nada para cambiar.',
    };
  },
});

export const WARRANTY_TOOLS = [setWarrantyTool];
