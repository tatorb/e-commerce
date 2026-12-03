// El título de una publicación con y sin la medida que vende. En una familia,
// el canal muestra el nombre de la familia, sin la medida, y la app puede
// tener el título con la medida al final: eso no es una diferencia. Sin la base.

// Un separador suelto entre palabras.
const SEPARATOR = /^[-–·/|,;:]+$/;
// Una medida escrita: STD, o un número con signo, coma o punto y, si tiene, su unidad.
const STD = /^(std|standard|estandar|estándar)\.?$/i;
const NUMBER = /^\+?(\d*[.,]\d+|\d+)(mm|"|pulg\.?|pulgadas?|in)?$/i;
const UNIT = /^(mm|"|pulg\.?|pulgadas?|in)$/i;

/** La medida como se compara: "std", o el número con su unidad si no es milímetros. Null si no es una medida. */
export function measureKey(text: string | null | undefined): string | null {
  const t = (text ?? '').replace(/\s+/g, '').trim();
  if (!t) return null;
  if (STD.test(t)) return 'std';
  const m = NUMBER.exec(t);
  if (!m) return null;
  let digits = m[1].replace(',', '.');
  // Sin coma ni punto y con cero adelante, como "050" o "025": son décimas, 0,50 y 0,25.
  if (/^0\d+$/.test(digits)) digits = `0.${digits.slice(1)}`;
  const n = Number(digits);
  if (!Number.isFinite(n)) return null;
  const inches = m[2] && !/^mm$/i.test(m[2]);
  return `${n}${inches ? 'in' : ''}`;
}

/** El título sin la medida que vende la publicación, esté donde esté, y sin los separadores que quedan colgando. */
export function titleBarMeasure(title: string, measure: string | null | undefined): string {
  const sold = measureKey(measure);
  const words = title.trim().split(/\s+/).filter(Boolean);
  if (!sold) return words.join(' ');
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    // La medida con su unidad aparte, como "0.50 mm" o "0,030 pulg".
    const withUnit = i + 1 < words.length && UNIT.test(words[i + 1]) ? measureKey(`${words[i]}${words[i + 1]}`) : null;
    if (withUnit === sold) {
      i++;
      continue;
    }
    if (measureKey(words[i]) === sold) continue;
    out.push(words[i]);
  }
  // Los separadores que quedaron al principio, al final o repetidos.
  const clean: string[] = [];
  for (const w of out) {
    if (SEPARATOR.test(w) && (clean.length === 0 || SEPARATOR.test(clean[clean.length - 1]))) continue;
    clean.push(w);
  }
  while (clean.length > 0 && SEPARATOR.test(clean[clean.length - 1])) clean.pop();
  return clean.join(' ');
}

/**
 * Si los dos títulos son el mismo salvo por la medida que vende la publicación. Un título con otra medida, o con
 * cualquier otra palabra distinta, no lo es.
 */
export function sameTitleBarMeasure(a: string | null, b: string | null, measure: string | null | undefined): boolean {
  if (!a || !b || !measureKey(measure)) return false;
  return titleBarMeasure(a, measure) === titleBarMeasure(b, measure);
}
