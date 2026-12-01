import { describe, expect, it } from 'vitest';
import { newPhotosOf, newVideoOf } from '@/domain/new-media';
import { filterPublications, parsePublicationSearch, type Filterable } from '@/lib/queries/catalog-filters';

describe('fotos nuevas y video nuevo', () => {
  it('las fotos están en el canal si alguna de las de allá salió de una corregida', () => {
    expect(newPhotosOf({ corrected: true, photoIds: ['a', 'b'], photoOrigins: { b: 'foto1' } })).toBe('en el canal');
  });
  it('una corregida que ya no está entre las fotos del canal no cuenta', () => {
    expect(newPhotosOf({ corrected: true, photoIds: ['a'], photoOrigins: { viejo: 'foto1' } })).toBe('sin subir');
  });
  it('sin fotos corregidas, no', () => {
    expect(newPhotosOf({ corrected: false, photoIds: ['a'], photoOrigins: {} })).toBe('no');
    expect(newPhotosOf({ corrected: false, photoIds: undefined, photoOrigins: undefined })).toBe('no');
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
