// Las piezas, en tres niveles que se multiplican:
//  1. El artículo de Insur: sus bocas, cuántas piezas trae el artículo.
//  2. El producto de la app: piezas por unidad, cuántas piezas trae una unidad
//     del producto. El stock y el costo están en esa unidad, así que tiene que
//     ser igual a las bocas del artículo cruzado.
//  3. La publicación: unidades por venta, cuántas unidades del producto vende.
// Lo que recibe el comprador: piezas por unidad × unidades por venta.
// Acá solo se compara y se avisa: nada de esto cambia un dato solo. Sin la base.

/** Lo más que se puede cargar en piezas por unidad. */
export const MAX_PIECES_PER_UNIT = 1000;

/** Las bocas de Insur como número. Null si viene vacío o con texto que no es una cantidad de piezas ("4Ltrs"). */
export function parseBocas(raw: string | null | undefined): number | null {
  const text = (raw ?? '').trim().toLowerCase();
  const m = /^(\d{1,4})(?:\s*(?:bocas?|piezas?|unidades|unidad|u\.?))?$/.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= MAX_PIECES_PER_UNIT ? n : null;
}

/** Las piezas por unidad como vienen de un formulario o de MCP: un entero de 1 en adelante, o null para borrarlo. */
export function parsePiecesPerUnit(raw: unknown): number | null | 'invalid' {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'string' ? Number(raw.trim()) : raw;
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_PIECES_PER_UNIT ? n : 'invalid';
}

/** Las piezas que recibe el comprador. Sin las piezas por unidad cargadas, se toma 1. */
export const buyerPieces = (piecesPerUnit: number | null | undefined, unitsPerSale: number | null | undefined): number =>
  (piecesPerUnit && piecesPerUnit >= 1 ? piecesPerUnit : 1) * (unitsPerSale && unitsPerSale >= 1 ? unitsPerSale : 1);

// ───────────────────────────── Insur contra el producto ─────────────────────────────

export type BocasRow = { code: string; bocas: string | null };

export type PiecesAgainstInsur =
  // No hay nada que decir: coincide, o no hay artículos cruzados.
  | { state: 'ok'; pieces: number | null }
  // El producto no lo tiene y todos los artículos cruzados dicen lo mismo: se puede tomar de bocas.
  | { state: 'fill'; pieces: number }
  // Hay que mirarlo: no se pisa nada.
  | { state: 'warn'; warnings: string[] };

/**
 * Las piezas por unidad del producto contra las bocas de sus artículos de
 * Insur con cruce seguro. Sin cargar y con bocas legibles e iguales, se toman.
 * Si no coinciden, o las bocas no se leen como número, avisa y no pisa nada.
 */
export function piecesAgainstInsur(pieces: number | null, rows: BocasRow[]): PiecesAgainstInsur {
  if (rows.length === 0) return { state: 'ok', pieces };
  const warnings: string[] = [];
  const read = rows.map((r) => ({ ...r, n: parseBocas(r.bocas) }));
  for (const r of read) {
    if (r.n === null && (r.bocas ?? '').trim() !== '') warnings.push(`Las bocas del artículo ${r.code} de Insur ("${r.bocas!.trim()}") no se pueden leer como un número de piezas: revisá las piezas por unidad a mano.`);
  }
  const known = read.filter((r) => r.n !== null);
  const values = [...new Set(known.map((r) => r.n!))];
  if (values.length > 1) {
    warnings.push(`Los artículos de Insur de este producto no tienen las mismas bocas (${known.map((r) => `${r.code}: ${r.n}`).join(', ')}): una unidad del producto no puede traer distinta cantidad de piezas según la medida.`);
  }
  if (pieces !== null) {
    for (const r of known) {
      if (r.n !== pieces) warnings.push(`Las piezas por unidad del producto (${pieces}) no coinciden con las bocas del artículo ${r.code} de Insur (${r.n}): el stock y el costo que trae Insur están en esa unidad.`);
    }
    return warnings.length > 0 ? { state: 'warn', warnings } : { state: 'ok', pieces };
  }
  if (warnings.length > 0) return { state: 'warn', warnings };
  // Sin cargar: se toma solo si todos los artículos lo dicen.
  if (values.length === 1 && known.length === rows.length) return { state: 'fill', pieces: values[0] };
  return { state: 'ok', pieces: null };
}

// ───────────────────────────── La cantidad que dice la publicación ─────────────────────────────

/** Si un campo del formulario del canal es la cantidad de piezas que trae la publicación. */
export const isQuantityField = (id: string): boolean => /^UNITS_PER_(PACK|PACKAGE|KIT|SET|BOX)$/.test(id.trim().toUpperCase());

/** El número de un dato de catálogo de cantidad ("4", "4 unidades"). Null si no es un entero. */
export function fieldPieces(value: unknown): number | null {
  const text = Array.isArray(value) ? String(value[0] ?? '') : value === null || value === undefined ? '' : String(value);
  const m = /^\s*(\d{1,4})(?:[.,]0+)?\s*(?:u\.?|unidades|unidad|piezas?)?\s*$/i.exec(text);
  const n = m ? Number(m[1]) : null;
  return n !== null && n >= 1 ? n : null;
}

const WORD_NUMBERS: Record<string, number> = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, ocho: 8, doce: 12 };
const num = (s: string): number | null => (/^\d{1,3}$/.test(s) ? Number(s) : (WORD_NUMBERS[s.toLowerCase()] ?? null));

/**
 * Las cantidades con que empieza cada ítem del contenido del kit: de
 * "4 camisas de cilindro" sale 4; de "1 placa, 1 disco y 1 rulemán", 1. Las
 * medidas ("75 mm", "1.6") no cuentan.
 */
export function kitPieces(text: string | null | undefined): number[] {
  const out: number[] = [];
  for (const item of (text ?? '').split(/[\n,;•·]+|\s+y\s+|\s+\+\s+/)) {
    const m = /^\s*(?:[-*–]\s*)?(?:x\s*)?(\d{1,3}|un|una|uno|dos|tres|cuatro|cinco|seis|ocho|doce)\s+(?!mm\b|cm\b|cc\b|kg\b|g\b|l\b|lts?\b|litros?\b|v\b|cv\b|hp\b|años?\b|d[ií]as?\b|mes(?:es)?\b|%)([a-záéíóúñ]{3,})/i.exec(item);
    const n = m ? num(m[1]) : null;
    if (n !== null && n >= 1) out.push(n);
  }
  return [...new Set(out)];
}

/**
 * La cantidad que dice el título, solo cuando lo dice sin vueltas: "x4",
 * "x 4 uds", "juego de 4", "kit x 6", "4 unidades". Null si no dice ninguna.
 * Un 4x4 o un 4x2 es el vehículo, no una cantidad; "caja de 5 velocidades" y
 * "kit de embrague 3 piezas" tampoco: ahí el número cuenta otra cosa.
 */
export function titlePieces(title: string | null | undefined): number | null {
  const t = ` ${(title ?? '').toLowerCase()} `;
  const patterns = [
    /(?:juego|kit|set|pack|combo)s?\s+(?:de\s+|x\s*|por\s+)(\d{1,3})(?![\d.,x]|\s*(?:piezas|pzas|velocidades|marchas)\b)/,
    /[^\d]x\s?(\d{1,3})(?:\s*(?:u\.?|uds?\.?|unid\.?|unidades))?(?![\d.,x]|\s*(?:mm|cm|cc|kg|g|l|lts?|litros?|v|cv|hp|piezas|pzas|velocidades|marchas|v[aá]lvulas|cilindros)\b)/,
    /[^\d.,x](\d{1,3})\s*(?:unidades|uds\.?|unid\.?)(?![a-z])/,
  ];
  for (const p of patterns) {
    const m = p.exec(t);
    const n = m ? Number(m[1]) : null;
    if (n !== null && n >= 1) return n;
  }
  return null;
}

export type PieceSource = 'catalog' | 'kit' | 'title';

export const PIECE_SOURCE_LABEL: Record<PieceSource, string> = { catalog: 'el dato de catálogo de cantidad', kit: 'el contenido del kit de la ficha', title: 'el título' };

export type PiecesCheck = {
  piecesPerUnit: number | null;
  unitsPerSale: number;
  // Lo que recibe el comprador con lo cargado hoy.
  buyerPieces: number;
  // Lo que dice cada lugar. Null o vacío si no dice ninguna cantidad.
  catalog: { field: string; name: string; pieces: number } | null;
  kit: number[];
  title: number | null;
  // Los lugares que dicen otra cantidad.
  differs: PieceSource[];
  warnings: string[];
  // Las unidades por venta con que lo cargado coincidiría con lo que dice la publicación. Null si no hace falta cambiarlas o no se puede saber.
  suggestedUnitsPerSale: number | null;
};

/**
 * Compara lo que recibe el comprador (piezas por unidad × unidades por venta)
 * con la cantidad del dato de catálogo, el contenido del kit y el título.
 */
export function checkPieces(args: {
  piecesPerUnit: number | null;
  unitsPerSale: number;
  catalog: { field: string; name: string; value: unknown }[];
  kitContents: string | null;
  title: string | null;
}): PiecesCheck {
  const expected = buyerPieces(args.piecesPerUnit, args.unitsPerSale);
  const field = args.catalog.map((c) => ({ field: c.field, name: c.name, pieces: fieldPieces(c.value) })).find((c): c is { field: string; name: string; pieces: number } => c.pieces !== null) ?? null;
  const kit = kitPieces(args.kitContents);
  const title = titlePieces(args.title);
  const differs: PieceSource[] = [];
  const warnings: string[] = [];
  const how = `${args.piecesPerUnit ?? 1} ${(args.piecesPerUnit ?? 1) === 1 ? 'pieza' : 'piezas'} por unidad${args.piecesPerUnit === null ? ' (sin cargar, se toma 1)' : ''} × ${args.unitsPerSale} ${args.unitsPerSale === 1 ? 'unidad' : 'unidades'} por venta`;
  if (field && field.pieces !== expected) {
    differs.push('catalog');
    warnings.push(`El dato de catálogo "${field.name}" dice ${field.pieces} y el comprador recibe ${expected} (${how}).`);
  }
  if (kit.length > 0 && !kit.includes(expected)) {
    differs.push('kit');
    warnings.push(`El contenido del kit de la ficha habla de ${kit.join(' y ')} y el comprador recibe ${expected} (${how}).`);
  }
  if (title !== null && title !== expected) {
    differs.push('title');
    warnings.push(`El título dice ${title} y el comprador recibe ${expected} (${how}).`);
  }
  // Lo que dice la publicación, por orden de confianza: el dato de catálogo, el kit si dice una sola cantidad, el título.
  const declared = field?.pieces ?? (kit.length === 1 ? kit[0] : null) ?? title;
  const perUnit = args.piecesPerUnit ?? 1;
  const suggested = differs.length > 0 && declared !== null && declared % perUnit === 0 && declared / perUnit !== args.unitsPerSale ? declared / perUnit : null;
  return { piecesPerUnit: args.piecesPerUnit, unitsPerSale: args.unitsPerSale, buyerPieces: expected, catalog: field, kit, title, differs, warnings, suggestedUnitsPerSale: suggested };
}

// ───────────────────────────── El costo ─────────────────────────────

/** Qué tan cerca de un múltiplo entero tienen que estar dos costos para decir que uno es por juego y el otro por unidad. */
export const COST_FACTOR_TOLERANCE = 0.02;

/**
 * Si un costo es casi exactamente un número entero de veces el otro (de 2 a
 * 100): cuántas veces, y cuál es el mayor. Null si no. Sirve para decir que un
 * costo parece por juego y el otro por unidad.
 */
export function costFactor(insur: number, app: number): { factor: number; bigger: 'app' | 'insur' } | null {
  if (!(insur > 0) || !(app > 0)) return null;
  const bigger = app >= insur ? 'app' : 'insur';
  const ratio = bigger === 'app' ? app / insur : insur / app;
  const factor = Math.round(ratio);
  if (factor < 2 || factor > 100) return null;
  return Math.abs(ratio - factor) / factor <= COST_FACTOR_TOLERANCE ? { factor, bigger } : null;
}

/** El motivo, sin montos: "parece costo por juego contra costo por unidad". */
export function costFactorText(f: { factor: number; bigger: 'app' | 'insur' }): string {
  return f.bigger === 'app'
    ? `El costo de la app es casi exactamente ${f.factor} veces el de Insur: parece costo por juego contra costo por unidad. Revisá las piezas por unidad del producto y las unidades por venta de sus publicaciones antes de aprobarlo.`
    : `El costo de Insur es casi exactamente ${f.factor} veces el de la app: parece costo por juego contra costo por unidad. Revisá las piezas por unidad del producto y las unidades por venta de sus publicaciones antes de aprobarlo.`;
}

// ───────────────────────────── La competencia ─────────────────────────────

/**
 * El precio de un competidor llevado a las piezas que vende la nuestra, para
 * comparar por pieza: uno que vende 1 camisa a 29.000 contra un juego de 4
 * nuestro vale 116.000. Sin saber cuántas vende, se toma que vende las mismas.
 */
export function priceForPieces(price: number, competitorPieces: number | null | undefined, ourPieces: number): number {
  if (!competitorPieces || competitorPieces < 1 || !(ourPieces >= 1) || competitorPieces === ourPieces) return price;
  return Math.round((price / competitorPieces) * ourPieces * 100) / 100;
}
