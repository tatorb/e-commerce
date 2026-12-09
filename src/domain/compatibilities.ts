import { parseEngine } from './engine';

// Las compatibilidades de la ficha llevadas al catálogo de vehículos del canal,
// y la comparación con lo que el canal tiene cargado. Acá van solo las reglas:
// las listas del catálogo (marcas, modelos, años...) las trae cada canal.
//
// Las reglas:
// - Se respetan los años desde y hasta de la ficha. Sin años, todos los del modelo.
// - Siempre se filtra por combustible: hay versiones diésel con la misma
//   cilindrada y potencia que la nafta.
// - Con potencia (por ejemplo "115 cv") se filtra por potencia, y las versiones
//   que no van (por ejemplo "THP") se dejan afuera.
// - Lo que no se puede traducir con seguridad queda "a revisar": no se inventa.

/** Una compatibilidad de la ficha, como está guardada. */
export type FichaCompatibility = {
  vehicleBrand: string | null;
  model: string | null;
  engine: string | null;
  displacement: string | null;
  fuel: string | null;
  power: string | null;
  excludedVersions: string | null;
  yearFrom: number | null;
  yearTo: number | null;
  note: string | null;
};

export type Fuel = 'diesel' | 'nafta' | 'gnc' | 'hibrido' | 'electrico';

export const FUEL_LABEL: Record<Fuel, string> = { diesel: 'diésel', nafta: 'nafta', gnc: 'GNC', hibrido: 'híbrido', electrico: 'eléctrico' };

/** Una línea de la ficha lista para buscarla en el catálogo. */
export type LineRule = {
  index: number;
  // Cómo se lee la línea, por ejemplo "Peugeot 308 1.6 HDi diésel 115 cv 2012 a 2019".
  label: string;
  brand: string | null;
  models: string[];
  fuel: Fuel | null;
  displacement: string | null;
  power: number | null;
  exclude: string[];
  from: number | null;
  to: number | null;
  note: string | null;
  // El motor que nombra la línea (Duramax, MWM, K7M, 16v), para no mezclarlo con otro de la misma cilindrada.
  engineMarks?: EngineMarks;
};

/** Sin mayúsculas, acentos ni signos, para comparar nombres. */
export function norm(text: string | null | undefined): string {
  return (text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Si el texto tiene esas palabras juntas, sin cortar otra: "308" está en "peugeot 308 1.6" pero no en "3008". */
export function hasWords(text: string, words: string): boolean {
  const t = ` ${norm(text)} `;
  const w = norm(words);
  return w !== '' && t.includes(` ${w} `);
}

const FUELS: [RegExp, Fuel][] = [
  [/\b(diesel|gasoil|gas oil|td|tdi|tdci|hdi|jtd|jtdm|dci|crdi|cdi|d4d|tddi|bluehdi|multijet)\b/, 'diesel'],
  [/\b(hibrido|hybrid|hibrida)\b/, 'hibrido'],
  [/\b(electrico|electric|electrica)\b/, 'electrico'],
  [/\bgnc\b/, 'gnc'],
  [/\b(nafta|gasolina|naftero)\b/, 'nafta'],
];

/** El combustible de un texto, por ejemplo "Diésel" o "1.6 HDi". Null si no lo dice. */
export function fuelOf(text: string | null | undefined): Fuel | null {
  const t = norm(text);
  return FUELS.find(([re]) => re.test(t))?.[1] ?? null;
}

/** La potencia de un texto, en cv: "115 cv", "115cv", "115 hp". Null si no la dice. */
export function powerOf(text: string | null | undefined): number | null {
  const m = norm(text).match(/\b(\d{2,3})\s?(cv|hp|ps)\b/);
  return m ? Number(m[1]) : null;
}

/** La cilindrada de un texto, por ejemplo "1.6" de "1.6 HDi" o de "1,6". Null si no la dice. */
export function displacementOf(text: string | null | undefined): string | null {
  return parseEngine((text ?? '').replace(/(\d),(\d)/g, '$1.$2')).displacement;
}

/**
 * Las versiones que no van: solo las del campo de la ficha. La nota explica y
 * nunca deja versiones afuera: "no confirmado por Sabó" no es una versión.
 */
export function excludedOf(c: Pick<FichaCompatibility, 'excludedVersions'>): string[] {
  const out: string[] = [];
  for (const v of (c.excludedVersions ?? '').split(/[,;/]|\by\b/)) {
    const w = v.trim();
    if (w && !out.some((x) => norm(x) === norm(w))) out.push(w);
  }
  return out;
}

/** Lo que distingue un motor de otro de la misma cilindrada: las válvulas y el nombre o código del motor. */
export type EngineMarks = { valves: string | null; names: string[] };

// Familias de motores que se nombran en las fichas y en las versiones del catálogo. Las siglas de tecnología
// (TDI, HDi, TSI) no van: no distinguen un motor de otro.
const ENGINE_NAMES = ['duramax', 'mwm', 'maxion', 'cummins', 'sprint', 'puma', 'zetec', 'rocam', 'sigma', 'duratec', 'duratorq', 'fire', 'etorq', 'firefly', 'multijet', 'ecotec', 'vhc', 'perkins', 'indenor', 'tornado', 'powerstroke', 'lynx', 'endura', 'cht'];

/** Las marcas de motor de un texto: "2.8 Duramax 16v" es Duramax de 16 válvulas, "1.6 8v K7M" es K7M de 8. */
export function engineMarks(text: string | null | undefined): EngineMarks {
  const words = norm(text).replace(/power stroke/g, 'powerstroke').replace(/e torq/g, 'etorq').split(' ');
  const valves = words.find((w) => /^\d{1,2}v$/.test(w)) ?? null;
  const names = [...new Set(words.filter((w) => ENGINE_NAMES.includes(w) || /^[a-z]\d[a-z]$/.test(w) || /^[a-z]{2}\d{2,3}$/.test(w)))];
  return { valves, names };
}

/**
 * Las versiones del catálogo frente al motor de la línea. kept: las que no son de otro motor (las que no dicen
 * cuál es se quedan). named: si alguna versión nombra el motor de la ficha, o sea si el catálogo deja filtrar
 * por él. mixed: los motores distintos que quedan mezclados cuando la ficha no dice cuál; vacío si hay uno solo.
 */
export function sortEngineVersions<T extends { name: string }>(list: T[], wanted: EngineMarks): { kept: T[]; named: boolean; mixed: string[] } {
  const marked = list.map((v) => ({ v, m: engineMarks(v.name) }));
  const kept = marked.filter(
    ({ m }) => !(wanted.valves && m.valves && m.valves !== wanted.valves) && !(wanted.names.length > 0 && m.names.length > 0 && !m.names.some((n) => wanted.names.includes(n))),
  );
  const named = wanted.names.length === 0 || kept.some(({ m }) => m.names.some((n) => wanted.names.includes(n)));
  const byName = wanted.names.length === 0 ? new Set(kept.filter(({ m }) => m.names.length > 0).map(({ m }) => m.names.join(' '))) : new Set<string>();
  const byValves = wanted.valves ? new Set<string>() : new Set(kept.filter(({ m }) => m.valves).map(({ m }) => m.valves!));
  const mixed =
    byName.size > 1 || byValves.size > 1
      ? [...new Set(kept.map(({ m }) => [...m.names, m.valves].filter(Boolean).join(' ')).filter(Boolean))]
      : [];
  return { kept: kept.map(({ v }) => v), named, mixed };
}

const yearsText = (from: number | null, to: number | null) =>
  from && to ? (from === to ? `${from}` : `${from} a ${to}`) : from ? `desde ${from}` : to ? `hasta ${to}` : 'todos los años';

/** Una línea de la ficha lista para buscarla: sus datos ya normalizados. */
export function lineRule(c: FichaCompatibility, index: number): LineRule {
  const engine = parseEngine(c.engine);
  const fuel = fuelOf(c.fuel) ?? fuelOf(c.engine) ?? (engine.fuel ? fuelOf(engine.fuel) : null);
  const displacement = displacementOf(c.displacement) ?? displacementOf(c.engine);
  // La potencia sale del campo potencia o del motor, nunca de la nota: la nota explica, y suele nombrar
  // la potencia de otro motor ("el 1.0 16v Turbo de 112 cv lleva otro pistón").
  const power = powerOf(c.power) ?? (c.power && /^\d{2,3}$/.test(c.power.trim()) ? Number(c.power.trim()) : null) ?? powerOf(c.engine);
  const models = (c.model ?? '')
    .split(/\s*[/,]\s*/)
    .map((m) => m.trim())
    .filter(Boolean);
  const exclude = excludedOf(c);
  const label = [
    c.vehicleBrand,
    c.model,
    c.engine,
    fuel ? FUEL_LABEL[fuel] : null,
    power ? `${power} cv` : null,
    yearsText(c.yearFrom, c.yearTo),
    exclude.length > 0 ? `sin ${exclude.join(', ')}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  return {
    index,
    label,
    brand: c.vehicleBrand?.trim() || null,
    models,
    fuel,
    displacement,
    power,
    exclude,
    from: c.yearFrom,
    to: c.yearTo,
    note: c.note?.trim() || null,
    engineMarks: engineMarks(c.engine),
  };
}

// ───────────────────────────── Elegir de las listas del catálogo ─────────────────────────────

type Named = { id: string; name: string };

// Marcas que se escriben de otra forma.
const BRAND_ALIASES: Record<string, string> = {
  vw: 'volkswagen',
  'mercedes benz': 'mercedes benz',
  mercedes: 'mercedes benz',
  'mb': 'mercedes benz',
  chevy: 'chevrolet',
  gm: 'chevrolet',
};

const compact = (s: string) => norm(s).replace(/[\s.-]+/g, '');

/** El valor de la lista con ese nombre, sin importar mayúsculas, acentos, espacios ni guiones. */
export function pickByName<T extends Named>(list: T[], wanted: string, opts: { brand?: boolean } = {}): T | null {
  const w = norm(wanted);
  const target = opts.brand ? (BRAND_ALIASES[w] ?? w) : w;
  return list.find((v) => norm(v.name) === target) ?? list.find((v) => compact(v.name) === compact(target)) ?? null;
}

/** Los valores de la lista que se parecen, para mostrarlos cuando no hay uno igual. */
export function similar<T extends Named>(list: T[], wanted: string, max = 5): T[] {
  const w = compact(wanted);
  if (!w) return [];
  return list.filter((v) => compact(v.name).includes(w) || w.includes(compact(v.name))).slice(0, max);
}

/** Los combustibles de la lista que son ese combustible. */
export function pickFuel<T extends Named>(list: T[], fuel: Fuel): T[] {
  return list.filter((v) => fuelOf(v.name) === fuel);
}

/** Los motores de la lista con esa cilindrada. */
export function pickDisplacement<T extends Named>(list: T[], displacement: string): T[] {
  return list.filter((v) => displacementOf(v.name) === displacement);
}

/** Las potencias de la lista que son esa potencia. Acepta "115 cv", "115 hp" o "115". */
export function pickPower<T extends Named>(list: T[], power: number): T[] {
  return list.filter((v) => (powerOf(v.name) ?? (/^\d{2,3}$/.test(v.name.trim()) ? Number(v.name.trim()) : null)) === power);
}

/** Los años de la lista dentro de desde y hasta. Sin desde ni hasta, todos. */
export function pickYears<T extends Named>(list: T[], from: number | null, to: number | null): (T & { year: number })[] {
  return list
    .map((v) => ({ ...v, year: Number(v.name.trim()) }))
    .filter((v) => Number.isInteger(v.year) && v.year > 1900 && (from === null || v.year >= from) && (to === null || v.year <= to))
    .sort((a, b) => a.year - b.year);
}

// "S/aa" y "C/aa" son sin y con aire acondicionado: su "s" o su "c" no es una versión.
const AIR = /\b[sc]\s*\/\s*a\.?(?:\s*a\.?)?(?![a-z])/gi;

/** La palabra de las que no van que tiene el nombre, o undefined si no tiene ninguna. */
export function excludedWordIn(name: string, exclude: string[]): string | undefined {
  const text = name.replace(AIR, ' ');
  return exclude.find((w) => hasWords(text, w));
}

/** Si una versión es de las que no van: tiene alguna de esas palabras. */
export function isExcluded(version: string, exclude: string[]): boolean {
  return excludedWordIn(version, exclude) !== undefined;
}

// ───────────────────────────── La traducción ─────────────────────────────

/** Un grupo de vehículos del catálogo que sale de una línea de la ficha: un año, con su motor, combustible y potencia. */
export type TargetGroup = {
  line: number;
  brand: string;
  model: string;
  year: number;
  fuel: Fuel;
  displacement: string | null;
  power: number | null;
  // Las versiones que van, si la línea deja afuera algunas. Null: todas.
  versions: string[] | null;
  // Los valores elegidos en el catálogo, para pedírselos al canal.
  filters: { field: string; id: string }[];
  label: string;
};

/** Una línea de la ficha traducida, o a revisar con el motivo. */
export type TranslatedLine = {
  rule: LineRule;
  status: 'ok' | 'review';
  reason: string | null;
  // Los nombres como los tiene el catálogo, para reconocer lo cargado.
  brandName: string | null;
  modelNames: string[];
  // Los códigos de esos modelos en el catálogo, y todos los modelos de la marca:
  // un vehículo cargado es de la línea solo si es de uno de esos modelos, aunque
  // otro empiece con el mismo nombre (Focus y Focus 2 son modelos distintos).
  modelIds?: string[];
  brandModels?: { id: string; name: string }[];
  groups: TargetGroup[];
  // Lo que conviene saber aunque se haya traducido, por ejemplo una versión excluida que el catálogo no tiene.
  notes: string[];
  // Un modelo de la ficha que el catálogo no tiene y se tomó como modelo y versión ("207 GTi" es el 207,
  // solo las versiones GTi): por el nombre del modelo del catálogo, las palabras que tiene que tener la versión.
  onlyVersions?: Record<string, string>;
};

/**
 * Un modelo de la ficha que el catálogo no tiene, leído como modelo más el
 * nombre de la versión: "207 GTi" es el 207 con versión GTi, "Chevy SS" el
 * Chevy con versión SS. El modelo más largo que esté en la lista. Null si no hay.
 */
export function splitModelVersion<T extends Named>(models: T[], wanted: string): { model: T; version: string } | null {
  const words = wanted.trim().split(/\s+/);
  for (let k = words.length - 1; k >= 1; k--) {
    const model = pickByName(models, words.slice(0, k).join(' '));
    if (model) return { model, version: words.slice(k).join(' ') };
  }
  return null;
}

export function groupLabel(g: Pick<TargetGroup, 'brand' | 'model' | 'year' | 'fuel' | 'displacement' | 'power' | 'versions'>): string {
  return [g.brand, g.model, String(g.year), g.displacement, FUEL_LABEL[g.fuel], g.power ? `${g.power} cv` : null, g.versions ? `(${g.versions.join(', ')})` : null]
    .filter(Boolean)
    .join(' ');
}

// ───────────────────────────── La comparación ─────────────────────────────

/** Un vehículo cargado en el canal, como lo necesita la comparación. */
export type LoadedVehicle = {
  id: string | null;
  vehicleId: string | null;
  name: string;
  byChannel: boolean;
  total: number | null;
  // El modelo del vehículo en el catálogo, si el canal lo informa.
  modelId?: string | null;
};

/**
 * De qué modelo del catálogo es un vehículo cargado: el que informa el canal
 * o, si no, el de nombre más largo que aparece en su nombre ("Ford Focus 2
 * 2009" es el Focus 2, no el Focus). Null si no se reconoce ninguno.
 */
export function vehicleModel(v: Pick<LoadedVehicle, 'name' | 'modelId'>, models: { id: string; name: string }[], brand?: string | null): { id: string; name: string } | null {
  if (v.modelId) {
    const known = models.find((m) => m.id === v.modelId);
    if (known) return known;
  }
  const longest = (list: { id: string; name: string }[]) => [...list].sort((a, b) => norm(b.name).length - norm(a.name).length)[0] ?? null;
  // El canal nombra marca, modelo y año: primero el que va justo después de la marca, así una
  // palabra de la versión que se llame como otro modelo no confunde.
  const name = ` ${norm(v.name)} `;
  const b = brand ? norm(brand) : '';
  const at = b ? name.indexOf(` ${b} `) : -1;
  if (at >= 0) {
    const after = name.slice(at + b.length + 1);
    const next = longest(models.filter((m) => after.startsWith(` ${norm(m.name)} `)));
    if (next) return next;
  }
  return longest(models.filter((m) => hasWords(v.name, m.name)));
}

export type VehicleVerdict =
  | { kind: 'covered'; line: number; year: number | null; displacement: string | null }
  | { kind: 'extra'; reason: string }
  | { kind: 'review'; reason: string };

const YEAR = /^(19[5-9]\d|20[0-4]\d)$/;

/**
 * El año de un nombre de vehículo, por ejemplo 2015 de "Volkswagen Amarok 2015 2.0".
 * El canal nombra marca, modelo y después el año: con el modelo, el año es el
 * primero que sigue. Hay modelos que parecen años (Peugeot 2008): sin el modelo,
 * si hay dos, el primero es el modelo.
 */
export function yearOf(name: string, model?: string | null): number | null {
  const words = norm(name).split(' ');
  let start = 0;
  const m = model ? norm(model).split(' ') : [];
  if (m.length > 0 && m[0] !== '') {
    for (let i = 0; i + m.length <= words.length; i++) {
      if (m.every((w, j) => words[i + j] === w)) {
        start = i + m.length;
        break;
      }
    }
  }
  const years = words
    .slice(start)
    .filter((w) => YEAR.test(w))
    .map(Number);
  if (years.length === 0) return null;
  return start > 0 || years.length === 1 ? years[0] : years[1];
}

/** Si un vehículo cargado sale de la ficha, sobra o hay que revisarlo, y por qué. */
export function judgeVehicle(v: LoadedVehicle, lines: TranslatedLine[]): VehicleVerdict {
  const brandOf = (l: TranslatedLine) => l.brandName ?? l.rule.brand;
  if (v.byChannel) {
    // Llega solo la marca: no se sabe qué vehículos son.
    const sameBrand = lines.some((l) => brandOf(l) && norm(brandOf(l)) === norm(v.name));
    return sameBrand
      ? { kind: 'review', reason: `${v.total ?? 'Varios'} de ${v.name} los cargó el canal: no dice cuáles son, revisalos en el canal.` }
      : { kind: 'extra', reason: `${v.total ?? 'Varios'} de ${v.name} los cargó el canal y la ficha no tiene esa marca: se borran a mano en el canal.` };
  }
  // Una versión GNC de fábrica lleva el motor naftero con el equipo de gas: va en las líneas de nafta,
  // salvo que la ficha la deje afuera con "Gnc" en las versiones que no van.
  // "Pack Electric" es el de vidrios eléctricos ("Palio 1.8 Hlx Pack Electric"), no un auto eléctrico.
  const fuel = fuelOf(v.name.replace(/\bpack\s+el[eé]ctric[oa]?s?\b/gi, ' '));
  const displacement = displacementOf(v.name);
  const power = powerOf(v.name);
  let firstReason: string | null = null;
  let reviewReason: string | null = null;
  for (const l of lines) {
    const brand = brandOf(l);
    // El modelo como lo llama el catálogo y como lo escribe la ficha: el canal a veces nombra igual
    // de las dos formas ("Megane 2" en el catálogo, "1.9 Rn Expression Renault Ar Megane2" en el nombre).
    const models = [...new Set([...l.modelNames, ...l.rule.models])];
    if (!brand || !hasWords(v.name, brand)) continue;
    // Por el código del modelo en el catálogo: un vehículo de otro modelo no es de la línea
    // aunque su nombre empiece igual (Focus 2, Focus III, Fiesta Kinetic).
    const catalogModel = l.modelIds?.length && l.brandModels?.length ? vehicleModel(v, l.brandModels, brand) : null;
    if (catalogModel && !l.modelIds!.includes(catalogModel.id)) continue;
    const model = catalogModel ? catalogModel.name : models.find((m) => hasWords(v.name, m));
    if (!model) continue;
    if (l.status === 'review') {
      // Una línea a revisar con años no explica un vehículo de otro año, si hay otra línea del mismo
      // modelo que sí se tradujo: ese vehículo se juzga con las demás y, si no va, sobra.
      const y = yearOf(v.name, model);
      const outside = y !== null && (l.rule.from !== null || l.rule.to !== null) && ((l.rule.from !== null && y < l.rule.from) || (l.rule.to !== null && y > l.rule.to));
      const confirmed = lines.some((o) => o.status === 'ok' && brandOf(o) && norm(brandOf(o)!) === norm(brand!) && [...o.modelNames, ...o.rule.models].some((m) => hasWords(v.name, m)));
      if (!(outside && confirmed)) reviewReason ??= `Coincide con una línea de la ficha que está a revisar: ${l.rule.label}.`;
      continue;
    }
    const r = l.rule;
    const year = yearOf(v.name, model);
    // El modelo de la ficha con el nombre de la versión pegado: solo las versiones que lo dicen.
    const only = l.onlyVersions?.[model];
    const excluded = excludedWordIn(v.name, r.exclude);
    const why =
      year !== null && ((r.from !== null && year < r.from) || (r.to !== null && year > r.to))
        ? `el año ${year} está fuera de la ficha (${yearsText(r.from, r.to)})`
        : fuel && r.fuel && fuel !== r.fuel && !(fuel === 'gnc' && r.fuel === 'nafta')
          ? `es ${FUEL_LABEL[fuel]} y la ficha dice ${FUEL_LABEL[r.fuel]}`
          : displacement && r.displacement && displacement !== r.displacement
            ? `es ${displacement} y la ficha dice ${r.displacement}`
            : power && r.power && power !== r.power
              ? `tiene ${power} cv y la ficha dice ${r.power} cv`
              : excluded
                ? `es una versión que la ficha deja afuera (${excluded})`
                : only && !hasWords(v.name, only)
                  ? `no es la versión ${only}`
                  : null;
    if (!why) return { kind: 'covered', line: r.index, year, displacement };
    firstReason ??= why;
  }
  if (reviewReason) return { kind: 'review', reason: reviewReason };
  return { kind: 'extra', reason: firstReason ? `No sale de la ficha: ${firstReason}.` : 'No sale de la ficha: esa marca y ese modelo no están.' };
}

/** Un nombre del canal partido en marca y modelo, año y lo demás: "Chevrolet Corsa Classic", 2003, "1.7 D Gls". */
export function splitVehicleName(name: string): { model: string; year: number | null; rest: string } {
  const words = name.trim().split(/\s+/);
  // El "AR" del final es el país del catálogo: no dice nada del vehículo.
  if (words.length > 1 && words[words.length - 1] === 'AR') words.pop();
  const year = yearOf(name);
  const at = year === null ? -1 : words.findIndex((w, i) => i >= 2 && w === String(year));
  if (at < 0) return { model: words.join(' '), year: null, rest: '' };
  return { model: words.slice(0, at).join(' '), year, rest: words.slice(at + 1).join(' ') };
}

export type VehicleMark = 'covered' | 'extra' | 'review';

/** Lo cargado de un modelo, para mostrarlo junto: cuántos van, sobran o hay que revisar, y de qué años. */
export type ModelGroup = {
  model: string;
  total: number;
  covered: number;
  extra: number;
  review: number;
  from: number | null;
  to: number | null;
  // Los motivos distintos de lo que sobra o hay que revisar, sin el año, para no repetirlos.
  reasons: string[];
  vehicles: { name: string; year: number | null; rest: string; mark: VehicleMark; reason: string | null }[];
};

/** Lo cargado agrupado por marca y modelo, ordenado por marca y modelo, y adentro por año. */
export function groupByModel(rows: { name: string; mark: VehicleMark; reason?: string | null }[]): ModelGroup[] {
  const groups = new Map<string, ModelGroup>();
  for (const r of rows) {
    const { model, year, rest } = splitVehicleName(r.name);
    const g = groups.get(model) ?? { model, total: 0, covered: 0, extra: 0, review: 0, from: null, to: null, reasons: [], vehicles: [] };
    g.total++;
    g[r.mark]++;
    if (year !== null) {
      g.from = g.from === null ? year : Math.min(g.from, year);
      g.to = g.to === null ? year : Math.max(g.to, year);
    }
    const reason = r.reason?.replace(/^No sale de la ficha: /, '') ?? null;
    if (reason) {
      const general = reason.replace(/el año (19|20)\d\d/, 'el año');
      if (!g.reasons.includes(general)) g.reasons.push(general);
    }
    g.vehicles.push({ name: r.name, year, rest, mark: r.mark, reason });
    groups.set(model, g);
  }
  const list = [...groups.values()];
  for (const g of list) g.vehicles.sort((a, b) => (a.year ?? 0) - (b.year ?? 0) || a.rest.localeCompare(b.rest));
  return list.sort((a, b) => a.model.localeCompare(b.model));
}

/** Los grupos que se cuentan juntos: la misma línea de la ficha, el mismo año y la misma cilindrada. */
export const groupKey = (g: Pick<TargetGroup, 'line' | 'year' | 'displacement'>) => `${g.line}|${g.year}|${g.displacement ?? ''}`;

/** Lo que salen de un grupo, sin las versiones, para mostrarlo corto. */
const shortLabel = (g: TargetGroup) => groupLabel({ ...g, versions: null });

/** Un grupo con algunos vehículos cargados pero no todos los del catálogo. */
export type IncompleteGroup = {
  // Los grupos del catálogo que forman la clave: se mandan todos para completarla.
  groups: TargetGroup[];
  loaded: number;
  expected: number;
  label: string;
};

export type CompatibilityAudit = {
  // Los vehículos cargados que salen de la ficha.
  covered: number;
  // Los grupos de vehículos que salen de la ficha y el canal no tiene.
  missing: TargetGroup[];
  // Los grupos con algún vehículo cargado, pero menos de los que tiene el catálogo.
  incomplete: IncompleteGroup[];
  // Lo cargado que no sale de la ficha: se puede borrar desde la app.
  extra: { vehicle: LoadedVehicle; reason: string }[];
  // Lo que cargó el canal y no sale de la ficha: se borra a mano en el canal.
  extraByChannel: { vehicle: LoadedVehicle; reason: string }[];
  // Lo cargado que no se puede juzgar con seguridad.
  review: { vehicle: LoadedVehicle; reason: string }[];
};

/**
 * Compara lo cargado en el canal con lo que sale de la ficha. counts: cuántos
 * vehículos tiene el catálogo en cada grupo (por groupKey), para saber si a un
 * grupo con algo cargado le falta alguno. Sin el número, el grupo no se juzga.
 */
export function auditCompatibilities(lines: TranslatedLine[], loaded: LoadedVehicle[], counts?: Map<string, number>): CompatibilityAudit {
  const out: CompatibilityAudit = { covered: 0, missing: [], incomplete: [], extra: [], extraByChannel: [], review: [] };
  const present: { line: number; year: number | null; displacement: string | null }[] = [];
  for (const v of loaded) {
    const verdict = judgeVehicle(v, lines);
    if (verdict.kind === 'covered') {
      out.covered++;
      present.push(verdict);
    } else if (verdict.kind === 'review') out.review.push({ vehicle: v, reason: verdict.reason });
    else if (v.byChannel) out.extraByChannel.push({ vehicle: v, reason: verdict.reason });
    else out.extra.push({ vehicle: v, reason: verdict.reason });
  }
  const seen = new Set<string>();
  const byKey = new Map<string, TargetGroup[]>();
  for (const l of lines) {
    if (l.status !== 'ok') continue;
    for (const g of l.groups) {
      const key = norm(g.label);
      if (seen.has(key)) continue;
      seen.add(key);
      byKey.set(groupKey(g), [...(byKey.get(groupKey(g)) ?? []), g]);
    }
  }
  for (const [key, groups] of byKey) {
    const g = groups[0];
    const have = present.filter((p) => p.line === g.line && p.year === g.year && (!g.displacement || !p.displacement || p.displacement === g.displacement)).length;
    if (have === 0) {
      // El catálogo no tiene nada que el canal cargue y salga de la ficha: no falta.
      if (counts?.get(key) === 0) continue;
      out.missing.push(...groups);
      continue;
    }
    const expected = counts?.get(key);
    if (expected !== undefined && have < expected) out.incomplete.push({ groups, loaded: have, expected, label: `${shortLabel(g)}: hay ${have} de ${expected}` });
  }
  return out;
}
