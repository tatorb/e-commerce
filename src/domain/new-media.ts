// Fotos nuevas y video nuevo: si lo que se hizo en los pasos Fotos y Videos ya
// está en el canal. Sirve para clasificar la optimización desde la lista de
// Publicaciones, sin abrir cada una. Sin la base de datos, para probarlo solo.

export type NewPhotos = 'en el canal' | 'sin subir' | 'no';
export type NewVideo = 'clip en el canal' | 'editado sin subir' | 'no';

export const NEW_PHOTOS_OPTIONS = [
  { value: 'en el canal', label: 'Fotos nuevas en el canal' },
  { value: 'sin subir', label: 'Fotos nuevas sin subir' },
  { value: 'no', label: 'Sin fotos nuevas' },
] as const satisfies readonly { value: NewPhotos; label: string }[];

export const NEW_VIDEO_OPTIONS = [
  { value: 'clip en el canal', label: 'Clip en el canal' },
  { value: 'editado sin subir', label: 'Video editado sin subir' },
  { value: 'no', label: 'Sin video nuevo' },
] as const satisfies readonly { value: NewVideo; label: string }[];

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/**
 * Las fotos nuevas de una publicación: en el canal si alguna de sus fotos de
 * allá la subió la app desde una foto corregida en el paso Fotos; sin subir si
 * el producto tiene fotos corregidas y ninguna está allá.
 */
export function newPhotosOf(args: { corrected: boolean; photoIds: unknown; photoOrigins: unknown }): NewPhotos {
  const origins = args.photoOrigins && typeof args.photoOrigins === 'object' && !Array.isArray(args.photoOrigins) ? (args.photoOrigins as Record<string, unknown>) : {};
  if (strings(args.photoIds).some((id) => typeof origins[id] === 'string')) return 'en el canal';
  return args.corrected ? 'sin subir' : 'no';
}

/** El video nuevo del producto: un clip ya subido al canal, o un video editado por el editor que todavía no se subió. */
export function newVideoOf(args: { uploaded: boolean; edited: boolean }): NewVideo {
  return args.uploaded ? 'clip en el canal' : args.edited ? 'editado sin subir' : 'no';
}
