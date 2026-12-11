import type { Warranty } from './warranty';
import { sameWarranty } from './warranty';

// El checklist de una marca: por cada producto y medida publicada, si cada
// cosa está hecha (ok), falta, o no corresponde (no_aplica). Decide solo con
// los hechos que le pasan. Sin la base, para poder probarlo solo.

export type Check = 'ok' | 'falta' | 'no_aplica';

// Las seis formas de pago de una medida: sin cuotas, cuota promocionada, y 3, 6, 9 y 12 cuotas.
export const PAYMENT_PLANS = [0, 1, 3, 6, 9, 12] as const;

export type ChecklistFacts = {
  // La principal de la medida está activa en el canal.
  active: boolean;
  // Las formas de cobro de las publicaciones activas de la medida.
  livePlans: (number | null)[];
  // El resultado guardado de cada paso.
  info: boolean;
  title: boolean;
  // Null: la ficha no tiene compatibilidades, o el canal no tiene esos vehículos en su catálogo y no hay nada que subir.
  compatibilities: boolean | null;
  description: boolean;
  qa: boolean;
  price: boolean;
  promotions: boolean;
  media: boolean;
  // Lo que tiene esa medida en el canal.
  photos: number;
  minPhotos: number;
  textImages: number;
  clip: boolean;
  // La garantía cargada a propósito en la publicación (null: nadie la eligió, sigue a la del canal) y la leída del canal.
  appWarranty: Warranty | null;
  channelWarranty: Warranty | null;
  corrected: boolean;
};

export type ChecklistRow = {
  publicada: Check;
  formas_de_pago: Check;
  formas_de_pago_n: string;
  informacion: Check;
  titulo: Check;
  compatibilidades: Check;
  descripcion: Check;
  preguntas_y_respuestas: Check;
  precio: Check;
  promociones: Check;
  fotos: Check;
  fotos_n: number;
  imagenes_con_texto: Check;
  imagenes_con_texto_n: number;
  videos: Check;
  multimedia: Check;
  garantia: Check;
  corregida: Check;
  completa: Check;
};

const check = (ok: boolean): Check => (ok ? 'ok' : 'falta');

/**
 * La garantía está bien si alguien la definió a propósito en la publicación,
 * con tiempo o "Sin garantía", y el canal tiene esa misma. Falta si nadie la
 * eligió (la publicación quedó con la que le puso el canal o la de la cuenta
 * al crearse), o si el canal tiene otra.
 */
export function warrantyCheck(app: Warranty | null, channel: Warranty | null): Check {
  return check(app !== null && channel !== null && sameWarranty(app, channel));
}

export function checklistRow(f: ChecklistFacts): ChecklistRow {
  const plans = PAYMENT_PLANS.filter((p) => f.livePlans.includes(p)).length;
  const row = {
    publicada: check(f.active),
    formas_de_pago: check(plans === PAYMENT_PLANS.length),
    formas_de_pago_n: `${plans}/${PAYMENT_PLANS.length}`,
    informacion: check(f.info),
    titulo: check(f.title),
    compatibilidades: f.compatibilities === null ? ('no_aplica' as const) : check(f.compatibilities),
    descripcion: check(f.description),
    preguntas_y_respuestas: check(f.qa),
    precio: check(f.price),
    promociones: check(f.promotions),
    fotos: check(f.photos >= f.minPhotos),
    fotos_n: f.photos,
    imagenes_con_texto: check(f.textImages >= 1),
    imagenes_con_texto_n: f.textImages,
    videos: check(f.clip),
    multimedia: check(f.media),
    garantia: warrantyCheck(f.appWarranty, f.channelWarranty),
    corregida: check(f.corrected),
  };
  const all = Object.values(row).filter((v): v is Check => v === 'ok' || v === 'falta' || v === 'no_aplica');
  return { ...row, completa: check(all.every((v) => v !== 'falta')) };
}
