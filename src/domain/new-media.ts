// Fotos nuevas y video nuevo: si lo que se hizo en los pasos Fotos y Videos ya
// está en el canal. Las fotos nuevas son las corregidas que salieron de un paso
// del protocolo, y se miran por medida publicada (src/domain/media-audit.ts). Sirve para clasificar la optimización desde la lista de
// Publicaciones, sin abrir cada una. Sin la base de datos, para probarlo solo.

export type NewPhotos = 'en el canal' | 'en parte' | 'sin subir' | 'no';
export type NewVideo = 'clip en el canal' | 'editado sin subir' | 'no';

export const NEW_PHOTOS_OPTIONS = [
  { value: 'en el canal', label: 'Fotos nuevas en el canal' },
  { value: 'en parte', label: 'Fotos nuevas en parte' },
  { value: 'sin subir', label: 'Fotos nuevas sin subir' },
  { value: 'no', label: 'Sin fotos nuevas' },
] as const satisfies readonly { value: NewPhotos; label: string }[];

export const NEW_VIDEO_OPTIONS = [
  { value: 'clip en el canal', label: 'Clip en el canal' },
  { value: 'editado sin subir', label: 'Video editado sin subir' },
  { value: 'no', label: 'Sin video nuevo' },
] as const satisfies readonly { value: NewVideo; label: string }[];

/** El video nuevo del producto: un clip ya subido al canal, o un video editado por el editor que todavía no se subió. */
export function newVideoOf(args: { uploaded: boolean; edited: boolean }): NewVideo {
  return args.uploaded ? 'clip en el canal' : args.edited ? 'editado sin subir' : 'no';
}
