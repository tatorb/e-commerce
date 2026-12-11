import { describe, expect, it } from 'vitest';
import { competitorsSchema, daysSince, offerOf, offerPrices, storedCompetitor, updateCompetitors, type CompetitorsOutput } from '@/domain/competitors';
import { parsePercent } from '@/domain/money';

describe('actualizar solo algunos competidores', () => {
  const row = (title: string, url: string | null, listPrice: number | null): CompetitorsOutput[number] => ({
    title,
    url,
    soldQuantity: 5,
    sellerName: 'Vendedor',
    brand: 'Marca',
    listPrice,
    discountPct: 0,
    installments: 0,
    freeShipping: false,
    pieces: null,
    surveyedAt: '2026-11-19',
    notes: 'Nota vieja',
  });
  const list = [row('Uno', 'https://articulo.ejemplo.com/MLA-1-uno', 1000), row('Dos', 'https://www.ejemplo.com/dos/up/MLAU2', 2000), row('Sin link', null, 3000)];

  it('cambia solo los que se mandan, buscados por su link, y de cada uno solo lo que se manda', () => {
    const r = updateCompetitors(list, [{ url: 'https://www.ejemplo.com/dos/up/MLAU2?tracking=1#x', listPrice: 2500, pieces: 4 }], '2026-12-11');
    expect(r.updated).toEqual(['https://www.ejemplo.com/dos/up/MLAU2']);
    expect(r.notFound).toEqual([]);
    // El que cambió: el precio y las piezas nuevos, lo demás como estaba, y relevado hoy porque cambió el precio.
    expect(r.rows[1]).toEqual({ ...list[1], listPrice: 2500, pieces: 4, surveyedAt: '2026-12-11' });
    // Los demás, iguales y en su lugar.
    expect(r.rows[0]).toEqual(list[0]);
    expect(r.rows[2]).toEqual(list[2]);
    // La lista original no se toca.
    expect(list[1].listPrice).toBe(2000);
  });

  it('una nota sola no mueve la fecha; la fecha mandada se respeta; el que no está no se suma', () => {
    const r = updateCompetitors(list, [
      { url: 'articulo.ejemplo.com/MLA-1-uno/', notes: 'Nota nueva' },
      { url: 'https://www.ejemplo.com/dos/up/MLAU2', discountPct: 10, surveyedAt: '2026-12-01' },
      { url: 'https://otro.ejemplo.com/no-esta', listPrice: 1 },
    ], '2026-12-11');
    expect(r.rows[0]).toEqual({ ...list[0], notes: 'Nota nueva' });
    expect(r.rows[1]).toMatchObject({ discountPct: 10, surveyedAt: '2026-12-01' });
    expect(r.notFound).toEqual(['https://otro.ejemplo.com/no-esta']);
    expect(r.rows).toHaveLength(3);
  });
});

describe('precios de la competencia', () => {
  it('precio final, cuota y precio efectivo', () => {
    expect(offerPrices({ listPrice: 100000, discountPct: 15, installments: 6, freeShipping: false }, 10890)).toEqual({
      finalPrice: 85000,
      installmentValue: 85000 / 6,
      effectivePrice: 95890,
    });
    // Con envío gratis no suma el envío; sin cuotas no hay valor de cuota.
    expect(offerPrices({ listPrice: 100000, discountPct: 0, installments: 0, freeShipping: true }, 10890)).toEqual({
      finalPrice: 100000,
      installmentValue: null,
      effectivePrice: 100000,
    });
  });

  it('una fila sin precio de lista no tiene oferta', () => {
    expect(offerOf({ listPrice: null, discountPct: '0', installments: 0, freeShipping: false })).toBeNull();
    expect(offerOf({ listPrice: '125000.50', discountPct: '10.5', installments: 3, freeShipping: true })).toEqual({
      listPrice: 125000.5,
      discountPct: 10.5,
      installments: 3,
      freeShipping: true,
    });
  });

  it('lee lo que se escribe a mano', () => {
    const parsed = competitorsSchema.parse([
      {
        title: 'Kit Embrague Gol',
        url: '',
        soldQuantity: '1.200',
        sellerName: '  Repuestos Sur ',
        brand: ' Sachs ',
        listPrice: '$ 125.000,50',
        discountPct: '12,5 %',
        installments: '6',
        freeShipping: true,
        surveyedAt: '2026-10-20',
        notes: '',
      },
      { title: 'Solo el título', url: '', soldQuantity: '' },
    ]);
    expect(parsed[0]).toEqual({
      title: 'Kit Embrague Gol',
      url: null,
      soldQuantity: 1200,
      sellerName: 'Repuestos Sur',
      brand: 'Sachs',
      listPrice: 125000.5,
      discountPct: 12.5,
      installments: 6,
      freeShipping: true,
      pieces: null,
      surveyedAt: '2026-10-20',
      notes: null,
    });
    expect(parsed[1]).toMatchObject({ sellerName: null, listPrice: null, discountPct: 0, installments: 0, freeShipping: false, surveyedAt: null });
  });

  it.each([
    [{ listPrice: 'mucho' }, 'precio de lista'],
    [{ listPrice: '0' }, 'precio de lista'],
    [{ discountPct: '100' }, 'descuento'],
    [{ discountPct: 'diez' }, 'descuento'],
    [{ installments: '4' }, 'cuotas'],
    [{ surveyedAt: '23/10/2026' }, 'fecha'],
    [{ surveyedAt: '2026-02-30' }, 'fecha'],
  ])('rechaza %o', (row, message) => {
    const r = competitorsSchema.safeParse([{ title: 'x', url: '', soldQuantity: '', ...row }]);
    expect(r.success).toBe(false);
    expect(r.error?.issues[0].message).toContain(message);
  });

  it('vuelve a guardar una fila tal cual estaba', () => {
    expect(
      storedCompetitor({
        title: 'A',
        url: null,
        soldQuantity: 5,
        sellerName: 'V',
        brand: 'Persan',
        listPrice: '1000',
        discountPct: '5',
        installments: 3,
        freeShipping: false,
        surveyedAt: new Date('2026-10-01T00:00:00Z'),
        notes: null,
      }),
    ).toEqual({ title: 'A', url: null, soldQuantity: 5, sellerName: 'V', brand: 'Persan', listPrice: 1000, discountPct: 5, installments: 3, freeShipping: false, pieces: null, surveyedAt: '2026-10-01', notes: null });
  });

  it('días desde el relevamiento', () => {
    expect(daysSince('2026-10-01', '2026-10-23')).toBe(22);
    expect(daysSince('2026-10-23', '2026-10-23')).toBe(0);
  });

  it('porcentaje escrito a mano', () => {
    expect(parsePercent('')).toBeNull();
    expect(parsePercent('15')).toBe(15);
    expect(parsePercent('14,3 %')).toBe(14.3);
    expect(parsePercent('-5')).toBe('invalid');
  });
});
