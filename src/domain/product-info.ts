import { syncComboFicha } from './combo-inherit';
import { DuplicateProductError, findSameProduct } from './product-duplicates';
import { settleProductCompetitors } from '@/lib/competitors';
import { z } from 'zod';
import type { Prisma } from '@/generated/prisma/client';
import { withEngineData } from './engine';
import { moveMeasureRefs, type MeasureRow } from './measure-moves';
import { productInputSchema } from './products';
import { resolveProductOptions } from '@/lib/product-options';

// Los datos de la ficha que se editan desde el paso Información: tipo de
// producto, marca, número de pieza, línea, origen, medidas y compatibilidades. Se
// guardan en la ficha maestra, que sigue siendo la única fuente.

const s = productInputSchema.shape;

export const productInfoSchema = z.object({
  productType: s.productType,
  brand: s.brand,
  partNumber: s.partNumber,
  line: s.line,
  // Sin mandar, queda como está.
  origin: s.origin.optional(),
  // Con su id las que ya estaban, así no se pierden las referencias a cada medida.
  variants: z
    .array(z.object({ id: z.string().nullable(), measure: s.variants.element.shape.measure, sku: s.variants.element.shape.sku }))
    .max(100),
  compatibilities: s.compatibilities,
});

export type ProductInfoInput = z.input<typeof productInfoSchema>;
export type ProductInfo = z.output<typeof productInfoSchema>;

type Tx = Prisma.TransactionClient;

export async function updateProductInfo(tx: Tx, args: { accountId: string; productId: string; data: ProductInfo }) {
  const { productId } = args;
  // El tipo y la marca, siempre de las listas de la cuenta. Lo que ya tenía y no cambia, queda.
  const current = await tx.product.findFirst({ where: { id: productId, accountId: args.accountId }, select: { productType: true, brand: true } });
  const data = await resolveProductOptions(tx, args.accountId, args.data, undefined, current);
  const product = await tx.product.findFirst({ where: { id: productId, accountId: args.accountId }, select: { id: true } });
  if (!product) throw new Error('El producto no existe en esta cuenta.');
  // No puede quedar igual a otro producto: la misma marca y el mismo número de pieza.
  const same = await findSameProduct(tx, { accountId: args.accountId, brand: data.brand, partNumber: data.partNumber, exceptId: productId });
  if (same) throw new DuplicateProductError(same);
  await tx.product.update({
    where: { id: productId },
    data: { productType: data.productType, brand: data.brand, partNumber: data.partNumber, line: data.line, origin: data.origin },
  });
  // Con otro tipo, la competencia puede pasar a ser del producto o de cada publicación.
  if (data.productType !== undefined && data.productType !== current?.productType) await settleProductCompetitors(tx, productId);

  // Medidas: se actualizan en su lugar, se suman las nuevas y se borran las que se sacaron.
  const before = await tx.productVariant.findMany({ where: { productId }, orderBy: { position: 'asc' }, select: { id: true, sku: true, measure: true } });
  const existing = new Set(before.map((v) => v.id));
  const rows = data.variants.filter((v) => v.measure !== null || v.sku !== null);
  const keep = rows.flatMap((v) => (v.id && existing.has(v.id) ? [v.id] : []));
  await tx.productVariant.deleteMany({ where: { productId, id: { notIn: keep } } });
  const after: MeasureRow[] = [];
  for (const [position, v] of rows.entries()) {
    if (v.id && existing.has(v.id)) {
      await tx.productVariant.update({ where: { id: v.id }, data: { measure: v.measure, sku: v.sku, position } });
      after.push({ id: v.id, measure: v.measure, sku: v.sku });
    } else {
      const created = await tx.productVariant.create({ data: { productId, measure: v.measure, sku: v.sku, position }, select: { id: true } });
      after.push({ id: created.id, measure: v.measure, sku: v.sku });
    }
  }
  // La que cambió de nombre conserva su id: su stock, sus fotos y lo demás pasan al nombre nuevo.
  await moveMeasureRefs(tx, productId, before, after);

  await tx.compatibility.deleteMany({ where: { productId } });
  if (data.compatibilities.length > 0) {
    await tx.compatibility.createMany({
      data: data.compatibilities.map((c, position) => ({ ...withEngineData(c), productId, position })),
    });
  }
  // Un combo de una sola pieza lleva la ficha de su pieza.
  await syncComboFicha(tx, productId);
}
