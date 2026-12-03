import { describe, expect, it } from 'vitest';
import { measureKey, sameTitleBarMeasure, titleBarMeasure } from '@/domain/title-measure';

// El título de la app y el del canal, que solo se diferencian en la medida que vende la publicación. Datos inventados
// con la forma de los casos reales.

describe('el título sin la medida de la publicación', () => {
  it('los tres casos: con la medida al final en la app y sin ella en el canal, no hay diferencia', () => {
    expect(sameTitleBarMeasure('Subconjunto Auto Uno L4 1.8 16v - Marca Std', 'Subconjunto Auto Uno L4 1.8 16v - Marca', 'STD')).toBe(true);
    expect(sameTitleBarMeasure('Subconjunto Motor Dos 1.9l 8v Diesel · Modelo Std', 'Subconjunto Motor Dos 1.9l 8v Diesel · Modelo', 'STD')).toBe(true);
    expect(sameTitleBarMeasure('Subconjunto Motor Tres 1.9l 8v Diesel · Uno Dos 0.50', 'Subconjunto Motor Tres 1.9l 8v Diesel · Uno Dos', '0,50')).toBe(true);
  });

  it('reconoce las formas habituales de escribir la medida, con sus separadores', () => {
    for (const form of ['STD', 'Std', 'Standard', 'std.']) expect(measureKey(form)).toBe('std');
    for (const form of ['0.50', '0,50', '050', '.50', '+0.5', '+0,50', '0.50mm', '0.50 mm']) expect(measureKey(form)).toBe('0.5');
    expect(measureKey('0,030 pulg')).toBe(measureKey('0.030"'));
    expect(measureKey('0.030"')).not.toBe(measureKey('0.030'));
    expect(titleBarMeasure('Aros Motor Uno - 0.50 mm', '0,50')).toBe('Aros Motor Uno');
    expect(titleBarMeasure('Aros Motor Uno / +0,50', '0.50')).toBe('Aros Motor Uno');
    expect(titleBarMeasure('Aros  Motor Uno · STD · Marca', 'Std')).toBe('Aros Motor Uno · Marca');
    expect(titleBarMeasure('Cojinetes Motor Uno 0,030 pulg', '0.030"')).toBe('Cojinetes Motor Uno');
    // El 1.8 del motor no es la medida: queda.
    expect(titleBarMeasure('Subconjunto Auto 1.8 16v Std', 'STD')).toBe('Subconjunto Auto 1.8 16v');
  });

  it('un título con una medida distinta de la que vende la publicación sí es diferencia', () => {
    // La publicación vende STD y el título del canal dice 0.50.
    expect(sameTitleBarMeasure('Subconjunto Auto Uno 1.8 16v - Marca Std', 'Subconjunto Auto Uno 1.8 16v - Marca 0.50', 'STD')).toBe(false);
    expect(sameTitleBarMeasure('Subconjunto Auto Uno 1.8 16v - Marca', 'Subconjunto Auto Uno 1.8 16v - Marca 0.50', 'STD')).toBe(false);
  });

  it('cualquier otra palabra distinta sigue siendo diferencia', () => {
    expect(sameTitleBarMeasure('Subconjunto Auto Uno 1.8 16v - Marca Std', 'Subconjunto Auto Dos 1.8 16v - Marca', 'STD')).toBe(false);
    expect(sameTitleBarMeasure('Subconjunto Auto Uno 1.8 16v - Marca Std', 'Subconjunto Auto Uno 1.8 16v - Marca Nueva', 'STD')).toBe(false);
    // Sin saber qué medida vende, no se saca nada.
    expect(sameTitleBarMeasure('Subconjunto Auto Std', 'Subconjunto Auto', null)).toBe(false);
  });
});
