import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { normPart, partStem, splitInsurCode } from '@/domain/insur';
import { optionKey } from '@/domain/product-options';

// El stock de Insur por marca: lo que Insur tiene con stock en Córdoba o Santa
// Fe, esté o no en la app. Lo arma la extensión en cada corrida, también en las
// de solo mostrar, porque es una lectura y no cambia nada. Acá se guarda y se
// cruza con los productos de la app. No hay precios, costos ni cantidades.
// Recibe la base por parámetro para poder probarlo.

type Db = PrismaClient;

export class InsurStockError extends Error {}

const MAX_BRANDS = 2000;
const MAX_CODES = 60_000;

export type StockBrandIn = { brand: string; articles: number; products: number; codes: string[] };

/** Lo que manda la extensión, revisado: solo la marca, dos cantidades y los códigos. Cualquier otra cosa se descarta. */
export function parseStockBrands(raw: unknown): StockBrandIn[] {
  if (!Array.isArray(raw)) return [];
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  return raw.slice(0, MAX_BRANDS).flatMap((r): StockBrandIn[] => {
    if (!r || typeof r !== 'object') return [];
    const o = r as Record<string, unknown>;
    const brand = typeof o.marca === 'string' ? o.marca.trim().slice(0, 120) : '';
    if (!brand) return [];
    const codes = Array.isArray(o.codigos) ? [...new Set(o.codigos.flatMap((c) => (typeof c === 'string' && normPart(c) ? [normPart(c).slice(0, 80)] : [])))] : [];
    return [{ brand, articles: count(o.articulos), products: count(o.productos), codes }];
  });
}

/** Guarda una parte del resumen de una corrida. Una marca que llega en varias partes se junta. */
export async function receiveStockBrands(db: Db, args: { accountId: string; runId: string; brands: StockBrandIn[]; now?: Date }): Promise<{ brands: number }> {
  const run = await db.insurSyncRun.findFirst({ where: { id: args.runId, accountId: args.accountId }, select: { id: true, status: true } });
  if (!run) throw new InsurStockError('Esa corrida no existe.');
  if (run.status !== 'OPEN') throw new InsurStockError('Esa corrida ya se cerró.');
  const now = args.now ?? new Date();
  // Dos marcas de Insur que son la misma sin mayúsculas ni acentos van juntas.
  const merged = new Map<string, StockBrandIn>();
  for (const b of args.brands) {
    const key = optionKey(b.brand) || 'sin marca';
    const m = merged.get(key);
    if (m) merged.set(key, { brand: m.brand, articles: m.articles + b.articles, products: 0, codes: [...m.codes, ...b.codes] });
    else merged.set(key, b);
  }
  const keys = [...merged.keys()];
  const saved = new Map((keys.length > 0 ? await db.insurStockBrand.findMany({ where: { runId: run.id, brandKey: { in: keys } } }) : []).map((r) => [r.brandKey, r]));
  const fresh: Prisma.InsurStockBrandCreateManyInput[] = [];
  const updates: Prisma.PrismaPromise<unknown>[] = [];
  for (const [brandKey, b] of merged) {
    const old = saved.get(brandKey);
    const codes = [...new Set([...(Array.isArray(old?.codes) ? (old!.codes as string[]) : []), ...b.codes])].slice(0, MAX_CODES);
    const data = { articles: (old?.articles ?? 0) + b.articles, products: codes.length, codes: codes as Prisma.InputJsonValue, readAt: now };
    if (old) updates.push(db.insurStockBrand.update({ where: { id: old.id }, data }));
    else fresh.push({ accountId: args.accountId, runId: run.id, brand: b.brand, brandKey, ...data });
  }
  // Todo junto: con 175 marcas, de a una tarda demasiado.
  await db.$transaction([...(fresh.length > 0 ? [db.insurStockBrand.createMany({ data: fresh })] : []), ...updates]);
  return { brands: merged.size };
}

/** Al cerrar una corrida que trajo el resumen: lo de las corridas anteriores ya no hace falta. */
export async function keepLatestStockBrands(db: Db, args: { accountId: string; runId: string }): Promise<void> {
  const mine = await db.insurStockBrand.count({ where: { runId: args.runId } });
  if (mine > 0) await db.insurStockBrand.deleteMany({ where: { accountId: args.accountId, runId: { not: args.runId } } });
}

export type StockBrand = { brand: string; brandKey: string; articles: number; products: number; codes: string[] };

/** El resumen de la última corrida que lo trajo, cerrada bien. Null: todavía no hay ninguna lectura. */
export async function latestStockBrands(db: Db, accountId: string): Promise<{ readAt: Date; preview: boolean; brands: StockBrand[] } | null> {
  const last = await db.insurStockBrand.findFirst({ where: { accountId, run: { status: 'DONE' } }, orderBy: { readAt: 'desc' }, select: { runId: true, run: { select: { finishedAt: true, startedAt: true, preview: true } } } });
  if (!last) return null;
  const rows = await db.insurStockBrand.findMany({ where: { runId: last.runId }, orderBy: [{ products: 'desc' }, { brand: 'asc' }] });
  return {
    readAt: last.run.finishedAt ?? last.run.startedAt,
    preview: last.run.preview,
    brands: rows.map((r) => ({ brand: r.brand, brandKey: r.brandKey, articles: r.articles, products: r.products, codes: Array.isArray(r.codes) ? (r.codes as string[]) : [] })),
  };
}

/**
 * Qué marca de la app es la de Insur: la misma sin mayúsculas ni acentos (Sabo = Sabó, LUK = LuK) o, si no hay,
 * la única que es su comienzo o de la que es comienzo, palabra entera (TIK Asia = TIK). Null: no está en la app.
 */
export function matchBrand(insurKey: string, appKeys: string[]): string | null {
  if (appKeys.includes(insurKey)) return insurKey;
  const near = appKeys.filter((k) => k && (insurKey.startsWith(`${k} `) || k.startsWith(`${insurKey} `)));
  return near.length === 1 ? near[0] : null;
}

/**
 * De cada código de producto de Insur, el producto de la app que le corresponde: por su número de pieza, por el SKU de
 * una medida (entero o sin la medida del final), o por un cruce ya hecho entre un artículo de Insur y un producto.
 */
export async function appProductsByInsurCode(db: Db, accountId: string): Promise<Map<string, string>> {
  const [products, links] = await Promise.all([
    db.product.findMany({ where: { accountId }, select: { id: true, partNumber: true, variants: { select: { sku: true, measure: true } } } }),
    db.insurArticleLink.findMany({ where: { accountId, productId: { not: null }, status: { not: 'IGNORED' } }, select: { code: true, measureName: true, productId: true } }),
  ]);
  const map = new Map<string, string>();
  const add = (key: string, id: string) => {
    if (key && !map.has(key)) map.set(key, id);
  };
  // Primero lo más seguro: el número de pieza y los cruces. Después los SKU y los números de pieza sin su sufijo.
  for (const p of products) add(normPart(p.partNumber), p.id);
  for (const l of links) add(normPart(splitInsurCode(l.code, l.measureName).part), l.productId!);
  for (const p of products) {
    for (const v of p.variants) {
      add(normPart(v.sku), p.id);
      if (v.sku) add(normPart(splitInsurCode(v.sku, v.measure).part), p.id);
    }
    add(partStem(p.partNumber), p.id);
  }
  return map;
}
