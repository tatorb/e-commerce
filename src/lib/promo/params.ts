import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { brandKey, paramsProblem, patchParams, readParams, resolveParams, type ParamsPatch, type PromoParams, type ResolvedParams } from '@/domain/promo/params';
import { DEFAULT_THRESHOLDS, type Thresholds } from '@/domain/promo/rules';
import { PromoError, type PromoSettings } from './settings';

// Los parámetros de promoción guardados en cada nivel: la cuenta, la marca y
// el producto. Recibe la base por parámetro para poder probarlo.

type Db = PrismaClient | Prisma.TransactionClient;

export type ParamLevels = { account: PromoParams; accountThresholds: Thresholds; brand: PromoParams | null; product: PromoParams | null };

/** Lo guardado en cada nivel para un producto. */
export async function loadParamLevels(db: Db, accountId: string, product: { id: string; brand: string | null }): Promise<ParamLevels> {
  const key = brandKey(product.brand);
  const [settings, brand, own] = await Promise.all([
    db.promotionSettings.findUnique({ where: { accountId }, select: { healthyMarginPct: true, floorMarginPct: true, params: true } }),
    key ? db.promotionBrandParams.findUnique({ where: { accountId_brandKey: { accountId, brandKey: key } }, select: { params: true } }) : null,
    db.productPromotion.findUnique({ where: { productId: product.id }, select: { params: true } }),
  ]);
  return {
    account: readParams(settings?.params),
    accountThresholds: settings ? { healthyMarginPct: Number(settings.healthyMarginPct), floorMarginPct: Number(settings.floorMarginPct) } : DEFAULT_THRESHOLDS,
    brand: brand ? readParams(brand.params) : null,
    product: own ? readParams(own.params) : null,
  };
}

export async function loadResolvedParams(db: Db, accountId: string, product: { id: string; brand: string | null }): Promise<ResolvedParams> {
  return resolveParams(await loadParamLevels(db, accountId, product));
}

/** Los ajustes de la cuenta con la rentabilidad saludable y el piso que valen para ese producto. */
export const settingsFor = (settings: PromoSettings, params: ResolvedParams): PromoSettings => ({
  ...settings,
  thresholds: { healthyMarginPct: params.healthyMarginPct.value, floorMarginPct: params.floorMarginPct.value },
});

const checked = (current: PromoParams, patch: ParamsPatch): PromoParams => {
  const next = patchParams(current, patch);
  const problem = paramsProblem(next);
  if (problem) throw new PromoError(problem);
  if (next.healthyMarginPct !== undefined && next.floorMarginPct !== undefined && next.floorMarginPct > next.healthyMarginPct) throw new PromoError('El piso no puede ser más alto que la rentabilidad saludable.');
  return next;
};

/** Cambia los parámetros de la cuenta: null vuelve a no tener ese parámetro. */
export async function saveAccountParams(db: Db, args: { accountId: string; patch: ParamsPatch; userId: string | null }): Promise<PromoParams> {
  // La rentabilidad saludable y el piso de la cuenta son los de Ajustes: acá solo van el tope y el precio lleno.
  const patch: ParamsPatch = { maxDiscountPct: args.patch.maxDiscountPct, fullPrice: args.patch.fullPrice };
  const row = await db.promotionSettings.findUnique({ where: { accountId: args.accountId }, select: { params: true } });
  const next = checked(readParams(row?.params), patch);
  await db.promotionSettings.upsert({ where: { accountId: args.accountId }, create: { accountId: args.accountId, params: next, updatedById: args.userId }, update: { params: next, updatedById: args.userId } });
  return next;
}

/** Cambia los parámetros de una marca. Si no le queda ninguno, se borra: sus productos heredan de la cuenta. */
export async function saveBrandParams(db: Db, args: { accountId: string; brand: string; patch: ParamsPatch; userId: string | null }): Promise<PromoParams> {
  const key = brandKey(args.brand);
  if (!key) throw new PromoError('Decí la marca.');
  const row = await db.promotionBrandParams.findUnique({ where: { accountId_brandKey: { accountId: args.accountId, brandKey: key } } });
  const next = checked(readParams(row?.params), args.patch);
  if (Object.keys(next).length === 0) {
    if (row) await db.promotionBrandParams.delete({ where: { id: row.id } });
    return next;
  }
  await db.promotionBrandParams.upsert({
    where: { accountId_brandKey: { accountId: args.accountId, brandKey: key } },
    create: { accountId: args.accountId, brandKey: key, brand: args.brand.trim(), params: next, updatedById: args.userId },
    update: { params: next, updatedById: args.userId },
  });
  return next;
}

/** Cambia los parámetros propios de un producto: null vuelve a heredar. */
export async function saveProductParams(db: Db, args: { accountId: string; productId: string; patch: ParamsPatch; userId: string | null }): Promise<PromoParams> {
  const product = await db.product.findFirst({ where: { id: args.productId, accountId: args.accountId }, select: { id: true, promotion: { select: { params: true } } } });
  if (!product) throw new PromoError('El producto no es de esta cuenta.');
  const next = checked(readParams(product.promotion?.params), args.patch);
  await db.productPromotion.upsert({ where: { productId: product.id }, create: { productId: product.id, params: next, updatedById: args.userId }, update: { params: next, updatedById: args.userId } });
  return next;
}

/** Las marcas con parámetros propios. */
export async function listBrandParams(db: Db, accountId: string): Promise<{ brand: string; params: PromoParams }[]> {
  const rows = await db.promotionBrandParams.findMany({ where: { accountId }, orderBy: { brand: 'asc' }, select: { brand: true, params: true } });
  return rows.map((r) => ({ brand: r.brand, params: readParams(r.params) }));
}
