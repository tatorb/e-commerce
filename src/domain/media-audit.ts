// La revisión de multimedia en tanda: por producto y medida publicada, si las
// fotos del protocolo y el clip ya están en el canal y qué hay que hacer. Sin
// la base de datos, para probarlo solo.

export type ClipState = 'en el canal' | 'listo sin aprobar' | 'aprobado sin subir' | 'sin video';
export type AuditAction = 'subir fotos' | 'reordenar' | 'aprobar clip' | 'nada' | 'revisar';

export type MeasureFacts = {
  // Las fotos corregidas sacadas con un paso del protocolo que le tocan a la medida, y cuántas de ellas están en su galería del canal.
  protocolPhotos: number;
  inChannel: number;
  clip: ClipState;
  // Las fotos viejas que quedan en la galería del canal: las que no son del protocolo, ni imagen con texto ni tabla.
  oldPhotos?: number;
  // La portada de la principal es una de esas viejas.
  oldCover?: boolean;
  // Lo que no está en su lugar en la galería de la principal: por ejemplo "la imagen con texto 1 no está segunda".
  misplaced?: string[];
  // Algo que una persona tiene que mirar antes: por ejemplo, fotos con una medida que ya no está en la ficha.
  issue?: string | null;
};

/** Qué hay que hacer con una medida, y por qué, en una línea. */
export function auditAction(f: MeasureFacts): { action: AuditAction; why: string } {
  if (f.issue) return { action: 'revisar', why: f.issue };
  if (f.protocolPhotos > 0 && f.inChannel < f.protocolPhotos) {
    const missing = f.protocolPhotos - f.inChannel;
    const olds = (f.oldPhotos ?? 0) > 0 ? ` ${f.oldPhotos === 1 ? 'Queda 1 foto vieja' : `Quedan ${f.oldPhotos} fotos viejas`} en la galería${f.oldCover ? ', una de portada' : ''}.` : '';
    return { action: 'subir fotos', why: (f.inChannel === 0 ? `Tiene ${f.protocolPhotos} del protocolo y ninguna está en el canal.` : `${missing === 1 ? 'Falta 1' : `Faltan ${missing}`} de las ${f.protocolPhotos} del protocolo en el canal.`) + olds };
  }
  // Con fotos del protocolo, las viejas del canal no se mezclan con las nuevas: hay que subir la galería armada.
  const old = f.protocolPhotos > 0 ? (f.oldPhotos ?? 0) : 0;
  if (old > 0) {
    return {
      action: 'subir fotos',
      why: `Las ${f.protocolPhotos} del protocolo ya están en el canal, pero ${old === 1 ? 'queda 1 foto vieja' : `quedan ${old} fotos viejas`} en la galería${f.oldCover ? ', una de portada' : ''}.`,
    };
  }
  if (f.protocolPhotos > 0 && (f.misplaced?.length ?? 0) > 0) return { action: 'reordenar', why: `Están todas, pero ${f.misplaced!.join(' y ')}.` };
  if (f.clip === 'listo sin aprobar') return { action: 'aprobar clip', why: 'El clip editado espera aprobación.' };
  if (f.clip === 'aprobado sin subir') return { action: 'revisar', why: 'El clip está aprobado y falta subirlo al canal.' };
  return { action: 'nada', why: f.protocolPhotos === 0 ? 'No tiene fotos del protocolo para esta medida.' : 'Sus fotos del protocolo ya están en el canal.' };
}

export type NewPhotosState = 'en el canal' | 'en parte' | 'sin subir' | 'no';

/**
 * Las fotos nuevas de un producto, mirando cada medida publicada: en el canal
 * si todas las medidas que tienen fotos del protocolo las tienen allá; en
 * parte si unas sí y otras no; sin subir si ninguna. Una medida sin fotos del
 * protocolo, o fotos de una medida que no se publica, no cuentan.
 */
export function newPhotosOfProduct(measures: { protocolPhotos: number; inChannel: number }[]): NewPhotosState {
  const withPhotos = measures.filter((m) => m.protocolPhotos > 0);
  if (withPhotos.length === 0) return 'no';
  const up = withPhotos.filter((m) => m.inChannel > 0).length;
  if (up === 0) return 'sin subir';
  // Una medida a medio subir también es en parte.
  return up === withPhotos.length && withPhotos.every((m) => m.inChannel >= m.protocolPhotos) ? 'en el canal' : 'en parte';
}
