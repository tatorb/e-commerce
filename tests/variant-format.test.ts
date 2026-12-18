import { describe, expect, it } from 'vitest';
import { measureAttribute, mostCommon, valueLike } from '@/domain/variant-format';

describe('el valor de la medida nueva, como las publicadas', () => {
  it('toma el separador, los decimales y la unidad de las que ya están', () => {
    expect(valueLike('0,60', ['0.50'])).toBe('0.60');
    expect(valueLike('0.60', ['0,50'])).toBe('0,60');
    expect(valueLike('0,6', ['0.50'])).toBe('0.60');
    expect(valueLike('0,25', ['0.5'])).toBe('0.25');
    expect(valueLike('0,60', ['0.50 mm'])).toBe('0.60 mm');
    expect(valueLike('1', ['0.50'])).toBe('1.00');
    // Las publicadas van sin separador, con el cero adelante: la nueva también.
    expect(valueLike('-0,30', ['-060'])).toBe('-030');
    expect(valueLike('-0.3', ['-060'])).toBe('-030');
    expect(valueLike('0,25', ['050'])).toBe('025');
    expect(valueLike('1', ['050'])).toBe('100');
    expect(valueLike('0,25', ['0,50'])).toBe('0,25');
    expect(valueLike('0,25', ['0.50'])).toBe('0.25');
    expect(valueLike('-0,30', ['-0,60'])).toBe('-0,30');
    // Un entero publicado sin cero adelante sigue siendo un entero.
    expect(valueLike('20', ['10'])).toBe('20');
  });
  it('STD va como está, y sin nada publicado también', () => {
    expect(valueLike('STD', ['0.50'])).toBe('STD');
    expect(valueLike('0,60', [])).toBe('0,60');
    expect(valueLike('0,60', ['STD'])).toBe('0,60');
  });
});

describe('cuál es la característica de la medida', () => {
  const list = [
    { id: 'BRAND', name: 'Marca', value: 'RIK' },
    { id: null, name: 'Medidas', value: '0.50' },
  ];
  it('la que tiene el valor de la medida', () => {
    expect(measureAttribute(list, '0,50')?.name).toBe('Medidas');
    expect(measureAttribute([{ id: null, name: 'Sobremedida', value: '0.50' }], '0,50 mm')?.name).toBe('Sobremedida');
  });
  it('si ninguna tiene ese valor, la que se llama Medida o Medidas', () => {
    expect(measureAttribute([{ id: null, name: 'Medida', value: 'Standard' }], 'STD')?.name).toBe('Medida');
    expect(measureAttribute([{ id: 'BRAND', name: 'Marca', value: 'RIK' }], 'STD')).toBeNull();
  });
  it('el nombre que más se repite', () => {
    expect(mostCommon(['Medidas', 'Medida', 'Medidas', null])).toBe('Medidas');
    expect(mostCommon([])).toBeNull();
  });
});
