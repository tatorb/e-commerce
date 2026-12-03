// Cómo se comparan los datos de catálogo de la app con los del canal: qué
// datos no cuentan y cuándo dos valores son el mismo. Sin la base de datos.

const plain = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Los datos que el canal pone por su cuenta y no son del formulario de ninguna categoría: el empaque que calcula el
 * canal (el del vendedor es otro, "del seller") y sus datos internos. No se cargan, no se suben y no cuentan como
 * diferencia entre la app y el canal.
 */
export const INTERNAL_ATTRIBUTE_NAMES = [
  'Altura del paquete',
  'Ancho del paquete',
  'Largo del paquete',
  'Peso del paquete',
  'Título de catálogo',
  'syi pymes id',
  'Orígen del dato del paquete de fábrica',
  'Origen del dato del paquete de fábrica',
] as const;
/** Los mismos, por su código en Mercado Libre. */
export const INTERNAL_ATTRIBUTE_IDS = ['PACKAGE_HEIGHT', 'PACKAGE_WIDTH', 'PACKAGE_LENGTH', 'PACKAGE_WEIGHT', 'CATALOG_TITLE', 'SYI_PYMES_ID', 'PACKAGE_DATA_SOURCE'] as const;

const INTERNAL = new Set<string>([...INTERNAL_ATTRIBUTE_NAMES.map(plain), ...INTERNAL_ATTRIBUTE_IDS.map(plain)]);

export function isInternalAttribute(name: string): boolean {
  return INTERNAL.has(plain(name));
}

// A cuánto de la unidad base equivale cada unidad: las medidas en milímetros y los pesos en gramos.
const UNITS: Record<string, { base: 'mm' | 'g'; factor: number }> = {
  mm: { base: 'mm', factor: 1 },
  cm: { base: 'mm', factor: 10 },
  m: { base: 'mm', factor: 1000 },
  '"': { base: 'mm', factor: 25.4 },
  in: { base: 'mm', factor: 25.4 },
  pulg: { base: 'mm', factor: 25.4 },
  pulgada: { base: 'mm', factor: 25.4 },
  pulgadas: { base: 'mm', factor: 25.4 },
  g: { base: 'g', factor: 1 },
  gr: { base: 'g', factor: 1 },
  kg: { base: 'g', factor: 1000 },
};
const NUMBER_UNIT = /^(-?\d+(?:[.,]\d+)?)\s*([a-zA-Z"]+)\.?$/;

/**
 * El valor como se compara. Un número con unidad de medida o de peso va a su unidad base, así "62 mm" y "6.2 cm"
 * son lo mismo, con dos decimales de tolerancia por el redondeo. Lo demás, sin espacios de más.
 */
export function attributeValueKey(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim();
  const m = NUMBER_UNIT.exec(text);
  const unit = m ? UNITS[m[2].toLowerCase()] : undefined;
  if (!m || !unit) return text;
  const amount = Number(m[1].replace(',', '.')) * unit.factor;
  if (!Number.isFinite(amount)) return text;
  return `${Math.round(amount * 100) / 100} ${unit.base}`;
}

/** Si dos valores de un dato de catálogo son el mismo. */
export const sameAttributeValue = (a: string, b: string) => attributeValueKey(a) === attributeValueKey(b);
