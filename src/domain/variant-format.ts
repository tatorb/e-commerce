import { measureText } from '@/domain/media';

// Cómo se escribe una medida nueva para que quede igual que las que ya están
// publicadas en la familia: el mismo separador decimal, los mismos decimales y
// la misma unidad. "0,60" al lado de "0.50" va como "0.60". Si las publicadas
// van sin separador, con el cero adelante ("-060" por -0,60), la nueva también:
// "-030".

const NUMBER = /^([+-]?)(\d+)(?:[.,](\d+))?\s*(.*)$/;

/** El valor de la medida nueva, escrito como los de las medidas publicadas. Sin nada con qué comparar, como está en la ficha. */
export function valueLike(measure: string, samples: string[]): string {
  const mine = NUMBER.exec(measure.trim());
  // Las que no son un número, como STD, van como están.
  if (!mine) return measure.trim();
  const numeric = samples.map((s) => ({ raw: s.trim(), m: NUMBER.exec(s.trim()) })).filter((x) => x.m);
  if (numeric.length === 0) return measure.trim();
  const { raw, m } = numeric[0];
  // Sin separador y con el cero adelante: el primer dígito es el entero y el resto los decimales.
  const compact = !m![3] && m![2].length > 1 && m![2].startsWith('0');
  const separator = compact ? '' : raw.includes(',') ? ',' : '.';
  const decimals = compact ? m![2].length - 1 : (m![3]?.length ?? 0);
  const value = Number(`${mine[2]}.${mine[3] ?? '0'}`);
  const text = value.toFixed(Math.max(decimals, mine[3] ? mine[3].replace(/0+$/, '').length : 0)).replace('.', separator);
  const sign = mine[1] || (m![1] === '+' ? '+' : '');
  const unit = m![4] ? `${raw.slice(0, raw.length - m![4].length).endsWith(' ') ? ' ' : ''}${m![4]}` : '';
  return `${sign}${text}${unit}`;
}

export type VariantCandidate = { id: string | null; name: string; value: string | null };

/**
 * Cuál de las características de una publicación es la de la medida: la que
 * tiene el valor de su medida; si no, la que se llama Medida o Medidas.
 */
export function measureAttribute(candidates: VariantCandidate[], measure: string | null): VariantCandidate | null {
  const wanted = measureText(measure);
  const named = (c: VariantCandidate) => /^medidas?$/i.test(c.name.trim());
  const byValue = wanted ? candidates.filter((c) => measureText(c.value) === wanted) : [];
  return byValue.find(named) ?? byValue[0] ?? candidates.find(named) ?? null;
}

/** El que más se repite; con empate, el primero. */
export function mostCommon(values: (string | null)[]): string | null {
  const count = new Map<string, number>();
  for (const v of values) if (v) count.set(v, (count.get(v) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}
