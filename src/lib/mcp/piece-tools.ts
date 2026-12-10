import { z } from 'zod';
import { PIECE_SOURCE_LABEL, type PiecesCheck } from '@/domain/pieces';
import { pieceDifferences, publicationPieces, type PieceDifference, type QuantityPreview } from '@/lib/pieces';
import { accountArg, defineTool, resolveAccount } from './tool';

// Las piezas en tres niveles, para Claude: las bocas del artículo de Insur,
// las piezas por unidad del producto y las unidades por venta de la
// publicación. Solo lee: nada de esto cambia un dato.

const previewOut = (p: QuantityPreview | null, check: PiecesCheck) =>
  p === null || check.suggestedUnitsPerSale === null
    ? null
    : {
        stock_del_producto_en_unidades: p.stockUnits,
        cantidad_en_el_canal_hoy: p.now,
        unidades_por_venta_sugeridas: check.suggestedUnitsPerSale,
        cantidad_en_el_canal_con_las_sugeridas: p.withSuggested,
        como_aplicarlo: 'set_units_per_sale, primero con solo_mostrar. No se cambia solo.',
      };

/** Las piezas de una publicación como las ve Claude. */
export function piecesOut(check: PiecesCheck, preview: QuantityPreview | null, insurWarnings: string[]) {
  return {
    que_es: 'Lo que recibe el comprador: las piezas por unidad del producto por las unidades por venta de la publicación. Tiene que coincidir con el dato de catálogo de cantidad, el contenido del kit y el título.',
    piezas_por_unidad: check.piecesPerUnit ?? 'sin cargar (se toma 1)',
    unidades_por_venta: check.unitsPerSale,
    piezas_que_recibe_el_comprador: check.buyerPieces,
    dice_el_dato_de_catalogo: check.catalog ? { campo: check.catalog.field, nombre: check.catalog.name, cantidad: check.catalog.pieces } : null,
    dice_el_contenido_del_kit: check.kit.length > 0 ? check.kit : null,
    dice_el_titulo: check.title,
    no_coincide_con: check.differs.map((d) => PIECE_SOURCE_LABEL[d]),
    avisos: [...check.warnings, ...insurWarnings],
    ...(preview ? { vista_previa_de_la_cantidad: previewOut(preview, check) } : {}),
  };
}

/** Las piezas de una publicación para get_publication. Null si no es de la cuenta. */
export async function piecesForClaude(db: Parameters<typeof publicationPieces>[0], accountId: string, publicationId: string) {
  const r = await publicationPieces(db, accountId, publicationId);
  return r ? piecesOut(r.check, r.preview, r.insurWarnings) : null;
}

const PAGE = 50;

const differenceOut = (d: PieceDifference) => ({
  producto: d.product,
  marca: d.brand,
  piezas_por_unidad: d.piecesPerUnit ?? 'sin cargar (se toma 1)',
  ...(d.bocas.length > 0 ? { bocas_de_insur: d.bocas.map((b) => ({ codigo_insur: b.code, bocas: b.bocas })) } : {}),
  ...(d.insurWarnings.length > 0 ? { contra_insur: d.insurWarnings } : {}),
  publicaciones: d.publications.map((p) => ({
    codigo: p.externalId,
    titulo: p.title,
    principal: p.main,
    unidades_por_venta: p.check.unitsPerSale,
    piezas_que_recibe_el_comprador: p.check.buyerPieces,
    dice_el_dato_de_catalogo: p.check.catalog ? `${p.check.catalog.name}: ${p.check.catalog.pieces}` : null,
    dice_el_contenido_del_kit: p.check.kit.length > 0 ? p.check.kit : null,
    dice_el_titulo: p.check.title,
    no_coincide_con: p.check.differs.map((x) => PIECE_SOURCE_LABEL[x]),
    avisos: p.check.warnings,
    vista_previa_de_la_cantidad: previewOut(p.preview, p.check),
  })),
});

const differencesTool = defineTool({
  name: 'list_piece_differences',
  section: 'productos',
  title: 'Ver las diferencias de piezas entre Insur, el producto y la publicación',
  description:
    'Lista los productos y publicaciones donde no coinciden las piezas en alguno de los tres niveles. Nivel 1, el artículo de Insur: sus bocas, cuántas piezas trae. Nivel 2, el producto: piezas por unidad, que tiene que ser igual a las bocas porque el stock y el costo de Insur están en esa unidad. Nivel 3, la publicación: unidades por venta. Lo que recibe el comprador es piezas por unidad por unidades por venta, y tiene que coincidir con el dato de catálogo de cantidad (por ejemplo UNITS_PER_PACKAGE, "Cantidad de camisas de cilindro"), el contenido del kit de la ficha y el título. Por cada publicación con diferencia trae la vista previa de la cantidad en el canal: el stock del producto en su unidad, la cantidad que tiene hoy y la que tendría con las unidades por venta sugeridas. Solo lee: no cambia nada. Las piezas por unidad se corrigen con update_product_info (piezas_por_unidad) y las unidades por venta con set_units_per_sale. Un producto sin piezas por unidad cargadas y con las bocas claras no aparece: se completa solo en la próxima lectura del sistema de Insur.',
  input: z.object({
    cuenta: accountArg,
    marca: z.string().optional().describe('Solo los productos de esa marca del repuesto.'),
    pagina: z.number().int().min(1).default(1),
    solo_contar: z.boolean().optional().describe('true = solo los totales, sin la lista.'),
  }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const all = await pieceDifferences(ctx.db, account.id, { brand: args.marca ? [args.marca] : undefined });
    const pubs = all.flatMap((d) => d.publications);
    const from = (args.pagina - 1) * PAGE;
    const page = all.slice(from, from + PAGE);
    return {
      cuenta: account.slug,
      resumen: {
        productos: all.length,
        productos_distintos_de_insur: all.filter((d) => d.insurWarnings.length > 0).length,
        publicaciones_con_otra_cantidad: pubs.length,
        por_donde_no_coincide: {
          dato_de_catalogo: pubs.filter((p) => p.check.differs.includes('catalog')).length,
          contenido_del_kit: pubs.filter((p) => p.check.differs.includes('kit')).length,
          titulo: pubs.filter((p) => p.check.differs.includes('title')).length,
        },
        con_unidades_por_venta_sugeridas: pubs.filter((p) => p.check.suggestedUnitsPerSale !== null).length,
      },
      ...(args.solo_contar ? {} : { pagina: args.pagina, mostrando: page.length > 0 ? `${from + 1} a ${from + page.length} de ${all.length}` : 'ninguno', productos: page.map(differenceOut) }),
    };
  },
});

export const PIECE_TOOLS = [differencesTool];
