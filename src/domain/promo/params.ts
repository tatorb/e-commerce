import { brandKey, type Thresholds } from './rules';

// Los parámetros de promoción, en tres niveles: la cuenta, la marca y el
// producto. El producto usa lo suyo si lo tiene; si no, lo de su marca; si no,
// lo de la cuenta. Cada parámetro se hereda por separado. Valen para todas las
// medidas y formas de cobro del producto. Sin la base de datos.

export type PromoParams = {
  // El tope de descuento sobre el precio publicado, en %. Ninguna oferta deja al comprador un precio menor.
  maxDiscountPct?: number;
  // La rentabilidad saludable y el piso propios, que reemplazan los de la cuenta.
  healthyMarginPct?: number;
  floorMarginPct?: number;
  // Precio lleno: sigue en los eventos que no pasen el tope, pero sin descuento propio.
  fullPrice?: boolean;
};

export const PARAM_KEYS = ['maxDiscountPct', 'healthyMarginPct', 'floorMarginPct', 'fullPrice'] as const;
export type ParamKey = (typeof PARAM_KEYS)[number];

export const PARAM_LEVELS = ['producto', 'marca', 'cuenta'] as const;
export type ParamLevel = (typeof PARAM_LEVELS)[number];

/** Sin tope, una oferta con más descuento que este no se manda sin que una persona la confirme. */
export const BIG_DISCOUNT_PCT = 20;

export type ResolvedParams = {
  maxDiscountPct: { value: number | null; from: ParamLevel | null };
  healthyMarginPct: { value: number; from: ParamLevel };
  floorMarginPct: { value: number; from: ParamLevel };
  fullPrice: { value: boolean; from: ParamLevel | null };
  // Si el piso cargado quedó más alto que la rentabilidad saludable de otro nivel y se bajó: el aviso para mostrar.
  floorNote?: string | null;
};

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Lo guardado, sin lo que no es un parámetro. */
export function readParams(raw: unknown): PromoParams {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: PromoParams = {};
  if (num(o.maxDiscountPct) !== undefined) out.maxDiscountPct = num(o.maxDiscountPct);
  if (num(o.healthyMarginPct) !== undefined) out.healthyMarginPct = num(o.healthyMarginPct);
  if (num(o.floorMarginPct) !== undefined) out.floorMarginPct = num(o.floorMarginPct);
  if (typeof o.fullPrice === 'boolean') out.fullPrice = o.fullPrice;
  return out;
}

/** Lo que cambia: un valor lo pone, null lo saca (vuelve a heredar) y lo que no se manda queda. */
export type ParamsPatch = { [K in ParamKey]?: PromoParams[K] | null };

export function patchParams(current: PromoParams, patch: ParamsPatch): PromoParams {
  const out: Record<string, unknown> = { ...current };
  for (const k of PARAM_KEYS) {
    if (!(k in patch) || patch[k] === undefined) continue;
    if (patch[k] === null) delete out[k];
    else out[k] = patch[k];
  }
  return readParams(out);
}

/** Si lo que queda vale. */
export function paramsProblem(p: PromoParams): string | null {
  if (p.maxDiscountPct !== undefined && !(p.maxDiscountPct > 0 && p.maxDiscountPct < 100)) return 'El tope de descuento va de más de 0 a menos de 100 %.';
  if (p.healthyMarginPct !== undefined && !(p.healthyMarginPct >= 0 && p.healthyMarginPct <= 500)) return 'Revisá la rentabilidad saludable.';
  if (p.floorMarginPct !== undefined && !(p.floorMarginPct >= 0 && p.floorMarginPct <= 500)) return 'Revisá el piso de rentabilidad.';
  return null;
}

/** Los parámetros que valen para un producto, y de qué nivel sale cada uno. */
export function resolveParams(levels: { account: PromoParams; accountThresholds: Thresholds; brand: PromoParams | null; product: PromoParams | null }): ResolvedParams {
  const pick = <K extends ParamKey>(k: K): { value: NonNullable<PromoParams[K]>; from: ParamLevel } | null => {
    if (levels.product?.[k] !== undefined) return { value: levels.product[k] as NonNullable<PromoParams[K]>, from: 'producto' };
    if (levels.brand?.[k] !== undefined) return { value: levels.brand[k] as NonNullable<PromoParams[K]>, from: 'marca' };
    if (levels.account[k] !== undefined) return { value: levels.account[k] as NonNullable<PromoParams[K]>, from: 'cuenta' };
    return null;
  };
  const healthy = pick('healthyMarginPct') ?? { value: levels.accountThresholds.healthyMarginPct, from: 'cuenta' as const };
  let floor = pick('floorMarginPct') ?? { value: levels.accountThresholds.floorMarginPct, from: 'cuenta' as const };
  // El piso nunca queda arriba de lo saludable: si un nivel los cruza, vale lo saludable.
  let floorNote: string | null = null;
  if (floor.value > healthy.value) {
    floorNote = `El piso cargado en ${floor.from === 'cuenta' ? 'la cuenta' : floor.from === 'marca' ? 'la marca' : 'el producto'} es de ${floor.value.toLocaleString('es-AR')} %, más alto que la rentabilidad saludable de ${healthy.value.toLocaleString('es-AR')} % que viene de ${healthy.from === 'cuenta' ? 'la cuenta' : healthy.from === 'marca' ? 'la marca' : 'el producto'}: vale ${healthy.value.toLocaleString('es-AR')} % como piso. Revisá cuál de los dos corregir.`;
    floor = { value: healthy.value, from: healthy.from };
  }
  return {
    floorNote,
    maxDiscountPct: pick('maxDiscountPct') ?? { value: null, from: null },
    healthyMarginPct: healthy,
    floorMarginPct: floor,
    fullPrice: pick('fullPrice') ?? { value: false, from: null },
  };
}

/** Los de una cuenta sin nada propio en la marca ni en el producto. */
export const accountOnly = (accountThresholds: Thresholds, account: PromoParams = {}): ResolvedParams => resolveParams({ account, accountThresholds, brand: null, product: null });

/** El precio más bajo que puede pagar el comprador con ese tope, en pesos enteros para arriba. Null sin tope o sin precio. */
export function capPrice(listPrice: number | null, maxDiscountPct: number | null): number | null {
  if (maxDiscountPct === null || listPrice === null || !(listPrice > 0)) return null;
  // Con un margen mínimo para que el redondeo de la cuenta no suba un peso de más.
  return Math.ceil(listPrice * (1 - maxDiscountPct / 100) - 1e-6);
}

/** El descuento sobre el precio publicado que resulta de ese precio para el comprador, en %. */
export const discountOf = (listPrice: number | null, price: number | null): number | null =>
  listPrice !== null && price !== null && listPrice > 0 && price > 0 ? Math.round((1 - price / listPrice) * 10_000) / 100 : null;

export { brandKey };
