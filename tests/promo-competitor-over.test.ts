import { describe, expect, it } from 'vitest';
import { marginAt, priceForMargin, type OptionEconomics } from '@/domain/promo/entry';
import { DEFAULT_RULES } from '@/domain/promo/rules';
import { competitorMargins } from '@/lib/promo/plan';
import type { ProductPromo } from '@/lib/promo/product';

// Datos inventados.
const params = { channelFeePct: 14, taxesPct: 5, vatRatePct: 21, installmentsLowPct: 5, installments3Pct: 8, installments6Pct: 13, installments9Pct: 17, installments12Pct: 21, adsPct: 0, returnsPct: 0, shipping: 5000, packaging: 0, minMarginPct: 15, targetMarginPct: 30 };
const eco: OptionEconomics = { cost: 50_000, params, plan: 0, listPrice: 120_000 };
const promo = (brand: string) => ({ brand, competitor: { price: 90_000, seller: 'Otro', surveyedAt: null }, options: [{ plan: 0, eco }], params: { fullPrice: { value: false } } }) as unknown as ProductPromo;

describe('el margen sobre el competidor en Pelea por precio', () => {
  it('la rentabilidad buscada sale del competidor más el margen, no de igualarlo', () => {
    const r = competitorMargins(promo('Persan'), DEFAULT_RULES.classify);
    expect(r.competitorOverPct).toBe(10);
    expect(r.competitorMarginPct).toBeCloseTo(marginAt(eco, 99_000)!, 6);
    // El precio que deja esa rentabilidad es el competidor más 10 %.
    expect(priceForMargin(eco, r.competitorMarginPct!)).toBe(99_000);
  });
  it('por marca', () => {
    const rules = { ...DEFAULT_RULES.classify, competitorOverByBrand: { Valeo: 0 } };
    expect(competitorMargins(promo('valeo'), rules).competitorMarginPct).toBeCloseTo(marginAt(eco, 90_000)!, 6);
    expect(competitorMargins(promo('Persan'), rules).competitorMarginPct).toBeCloseTo(marginAt(eco, 99_000)!, 6);
  });
  it('el precio de cualquier forma de cobro para una rentabilidad nunca deja menos que esa rentabilidad', () => {
    for (const plan of [0, 1, 3, 6, 9, 12] as const) {
      for (const cost of [1234.56, 89_780.82, 250_000.01]) {
        const e: OptionEconomics = { cost, params, plan, listPrice: 1_000_000 };
        expect(marginAt(e, priceForMargin(e, 10)!)!).toBeGreaterThanOrEqual(10);
      }
    }
  });
});
