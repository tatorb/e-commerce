import { normalizeText } from './catalog-data';

// Fotos de un producto que sirven para otro: las de detalle de la pieza, cuando un combo
// se arma con ese producto. Las que dicen cuántas cajas o piezas trae no pasan nunca:
// cada producto conserva las suyas.

/** Los pasos del protocolo que son de cada producto y no se copian a otro. */
export const OWN_STEPS = ['Combo completo', 'Cajas del lado de la etiqueta'] as const;

const own = new Set(OWN_STEPS.map((s) => normalizeText(s)));

/** Si el paso muestra cuánto trae el producto: no se copia a otro. */
export function isOwnStep(title: string): boolean {
  return own.has(normalizeText(title));
}

/** Los pasos pedidos, o todos con "todos". Devuelve la función que dice si un paso entra. */
export function stepPicker(wanted: string[]): (title: string) => boolean {
  const list = wanted.map((w) => normalizeText(w)).filter(Boolean);
  const all = list.includes('todos');
  const set = new Set(list);
  return (title) => !isOwnStep(title) && (all || set.has(normalizeText(title)));
}
