import { describe, expect, it } from 'vitest';
import { newVideoOf } from '@/domain/new-media';
import { auditAction, newPhotosOfProduct } from '@/domain/media-audit';
import { filterPublications, parsePublicationSearch, type Filterable } from '@/lib/queries/catalog-filters';

describe('fotos nuevas y video nuevo', () => {
  it('las fotos nuevas del producto, mirando cada medida publicada', () => {
    expect(newPhotosOfProduct([])).toBe('no');
    // Fotos de una medida que no se publica no llegan acá: la publicada no tiene ninguna.
    expect(newPhotosOfProduct([{ protocolPhotos: 0, inChannel: 0 }])).toBe('no');
    expect(newPhotosOfProduct([{ protocolPhotos: 4, inChannel: 0 }])).toBe('sin subir');
    expect(newPhotosOfProduct([{ protocolPhotos: 4, inChannel: 4 }, { protocolPhotos: 0, inChannel: 0 }])).toBe('en el canal');
    expect(newPhotosOfProduct([{ protocolPhotos: 4, inChannel: 4 }, { protocolPhotos: 3, inChannel: 0 }])).toBe('en parte');
    expect(newPhotosOfProduct([{ protocolPhotos: 4, inChannel: 2 }])).toBe('en parte');
  });
  it('la acción de cada medida', () => {
    expect(auditAction({ protocolPhotos: 0, inChannel: 0, clip: 'sin video' }).action).toBe('nada');
    expect(auditAction({ protocolPhotos: 4, inChannel: 1, clip: 'listo sin aprobar' })).toMatchObject({ action: 'subir fotos', why: 'Faltan 3 de las 4 del protocolo en el canal.' });
    expect(auditAction({ protocolPhotos: 4, inChannel: 4, clip: 'listo sin aprobar' }).action).toBe('aprobar clip');
    expect(auditAction({ protocolPhotos: 4, inChannel: 4, clip: 'en el canal' }).action).toBe('nada');
    expect(auditAction({ protocolPhotos: 4, inChannel: 4, clip: 'aprobado sin subir' }).action).toBe('revisar');
    expect(auditAction({ protocolPhotos: 4, inChannel: 0, clip: 'sin video', issue: 'Algo' })).toEqual({ action: 'revisar', why: 'Algo' });
  });
  it('el video: primero el clip subido, después el editado', () => {
    expect(newVideoOf({ uploaded: true, edited: true })).toBe('clip en el canal');
    expect(newVideoOf({ uploaded: false, edited: true })).toBe('editado sin subir');
    expect(newVideoOf({ uploaded: false, edited: false })).toBe('no');
  });
  it('los filtros de la lista', () => {
    const row = (title: string, extra: Partial<Filterable>): Filterable => ({
      title,
      externalId: null,
      skus: [],
      score: 50,
      stage: 'IMPORTED',
      channelStatus: 'ACTIVE',
      pipelineStatus: 'UNTOUCHED',
      productType: null,
      kind: 'INDIVIDUAL',
      visits: null,
      sales: null,
      titleLock: { locked: null, reason: null } as never,
      sync: { read: true, draft: false, choose: false, rejected: false },
      stock: null,
      ...extra,
    });
    const all = [
      row('A', { newPhotos: 'en el canal', newVideo: 'editado sin subir' }),
      row('B', { newPhotos: 'sin subir', newVideo: 'no' }),
      row('C', {}),
    ];
    const titles = (s: Record<string, string>) => filterPublications(all, parsePublicationSearch(s)).map((r) => r.title);
    expect(titles({ fotos: 'en el canal' })).toEqual(['A']);
    expect(titles({ fotos: 'sin subir,no' })).toEqual(['B', 'C']);
    expect(titles({ video: 'editado sin subir' })).toEqual(['A']);
    expect(titles({ video: 'no' })).toEqual(['B', 'C']);
  });
});
