import type { NameValue } from './name-value';

// Los datos de catálogo que una persona borró a propósito en una publicación.
// El canal a veces los vuelve a poner por su cuenta, por ejemplo al subir otra
// cosa: la app los recuerda para no copiarlos de vuelta y avisar. Sin la base.

export type RemovedAttribute = {
  name: string;
  // Cuándo se borró en la app.
  at: string;
  // Cuántas veces volvió en el canal después de borrarlo, cuándo fue la última y con qué valor.
  back?: number;
  backAt?: string;
  backValue?: string;
};

const key = (name: string) =>
  name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

export function parseRemovedAttributes(raw: unknown): RemovedAttribute[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r) => {
    if (!r || typeof r !== 'object') return [];
    const o = r as Record<string, unknown>;
    if (typeof o.name !== 'string' || typeof o.at !== 'string') return [];
    return [{ name: o.name, at: o.at, ...(typeof o.back === 'number' ? { back: o.back } : {}), ...(typeof o.backAt === 'string' ? { backAt: o.backAt } : {}), ...(typeof o.backValue === 'string' ? { backValue: o.backValue } : {}) }];
  });
}

/** Anota los que se borraron y saca los que se volvieron a cargar. */
export function noteRemovedAttributes(list: RemovedAttribute[], change: { removed: string[]; set: string[] }, now: Date): RemovedAttribute[] {
  const gone = new Set(change.set.map(key));
  const out = list.filter((r) => !gone.has(key(r.name)));
  for (const name of change.removed) if (!out.some((r) => key(r.name) === key(name))) out.push({ name, at: now.toISOString() });
  return out;
}

/** De los borrados a propósito, los que el canal tiene otra vez, con el valor que les puso. */
export function returnedAttributes(list: RemovedAttribute[], channel: NameValue[]): { name: string; value: string; removedAt: string; times: number }[] {
  return list.flatMap((r) => {
    const found = channel.find((a) => key(a.name) === key(r.name) && a.value.trim() !== '');
    return found ? [{ name: found.name, value: found.value, removedAt: r.at, times: r.back ?? 1 }] : [];
  });
}

/** Los datos del canal sin los que se borraron a propósito. */
export const withoutRemoved = (attributes: NameValue[], list: RemovedAttribute[]): NameValue[] => attributes.filter((a) => !list.some((r) => key(r.name) === key(a.name)));

/**
 * Al leer el canal: cuenta los que volvieron desde la lectura anterior. newly: los que no estaban en la lectura
 * anterior y ahora sí.
 */
export function countReturns(list: RemovedAttribute[], before: NameValue[], now: NameValue[], at: Date): { list: RemovedAttribute[]; newly: { name: string; value: string; times: number }[] } {
  const newly: { name: string; value: string; times: number }[] = [];
  const out = list.map((r) => {
    const found = now.find((a) => key(a.name) === key(r.name) && a.value.trim() !== '');
    const was = before.some((a) => key(a.name) === key(r.name) && a.value.trim() !== '');
    if (!found || was) return r;
    const times = (r.back ?? 0) + 1;
    newly.push({ name: found.name, value: found.value, times });
    return { ...r, back: times, backAt: at.toISOString(), backValue: found.value };
  });
  return { list: out, newly };
}
