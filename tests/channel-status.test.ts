import { describe, expect, it } from 'vitest';
import { channelStatusLabel, needsReactivation, statusActions, statusConfirm, statusHelp } from '@/domain/channel-status';
import { moderationReasonOf, parseItem, reviewDetailOf } from '@/channels/mercadolibre/listings';

// Los estados de una publicación en el canal y lo que se puede hacer en cada uno.

describe('los estados en el canal', () => {
  it('cada estado tiene sus acciones', () => {
    expect(statusActions('ACTIVE')).toEqual(['pause', 'close']);
    expect(statusActions('PAUSED')).toEqual(['activate', 'close']);
    expect(statusActions('CLOSED')).toEqual(['delete', 'relist']);
    expect(statusActions('INACTIVE')).toEqual(['activate', 'close']);
    expect(statusActions('UNDER_REVIEW')).toEqual([]);
    expect(statusActions('DELETED')).toEqual([]);
    expect(statusActions('UNPUBLISHED')).toEqual([]);
  });

  it('finalizar y eliminar piden confirmación; lo demás no', () => {
    expect(statusConfirm('close', 'Mercado Libre')).toBe(
      'Una publicación finalizada ya no se vende en Mercado Libre y no se puede reactivar, solo republicar con otro código. ¿Finalizar?',
    );
    expect(statusConfirm('delete', 'Mercado Libre', 3)).toBe(
      'Se eliminan 3 publicaciones de Mercado Libre para siempre. En la app quedan archivadas, con su historial. ¿Eliminar?',
    );
    expect(statusConfirm('pause', 'Mercado Libre')).toBeNull();
    expect(statusHelp('PAUSED', 'Mercado Libre')).toContain('Mercado Libre también pausa las que se quedan sin stock');
  });

  it('en revisión: si el canal pide corregirla, la ayuda dice que al corregirla se reactiva', () => {
    expect(statusHelp('UNDER_REVIEW', 'Mercado Libre')).toBe('Mercado Libre la está revisando. Mientras tanto no se puede cambiar.');
    expect(statusHelp('UNDER_REVIEW', 'Mercado Libre', true)).toBe('Mercado Libre pide corregirla. Cuando subas la corrección, se reactiva.');
    expect(statusHelp('PAUSED', 'Mercado Libre', true)).toContain('se puede reactivar');
  });

  it('se leen como los maneja Mercado Libre', () => {
    const status = (raw: Record<string, unknown>) => parseItem({ id: 'MLA1', pictures: [], attributes: [], ...raw }).status;
    expect(status({ status: 'active' })).toBe('ACTIVE');
    expect(status({ status: 'paused', sub_status: ['out_of_stock'] })).toBe('PAUSED');
    expect(status({ status: 'closed' })).toBe('CLOSED');
    expect(status({ status: 'closed', sub_status: ['deleted'] })).toBe('DELETED');
    expect(status({ status: 'under_review' })).toBe('UNDER_REVIEW');
    expect(status({ status: 'payment_required' })).toBe('INACTIVE');
  });

  it('en revisión, finalizada por Mercado Libre y eliminada no son lo mismo', () => {
    const read = (raw: Record<string, unknown>) => {
      const l = parseItem({ id: 'MLA1', pictures: [], attributes: [], ...raw });
      return [l.status, l.closedByChannel, l.statusBlocked, l.statusReason];
    };
    // En revisión de verdad: todavía no decidió.
    expect(read({ status: 'under_review', sub_status: [] })).toEqual(['UNDER_REVIEW', false, false, null]);
    // Pide corregirla: sigue en revisión, y al corregirla se reactiva.
    expect(read({ status: 'under_review', sub_status: ['waiting_for_patch'] })).toEqual(['UNDER_REVIEW', false, false, 'Mercado Libre pide corregir datos para volver a activarla.']);
    expect(read({ status: 'under_review', sub_status: ['forbidden', 'waiting_for_patch'] })[0]).toBe('UNDER_REVIEW');
    // La finalizó por sus políticas: en su panel dice "Finalizada por Mercado Libre".
    expect(read({ status: 'under_review', sub_status: ['forbidden'] })).toEqual(['CLOSED', true, true, 'Mercado Libre la finalizó por no cumplir sus políticas.']);
    expect(channelStatusLabel('CLOSED', true, 'Mercado Libre')).toBe('Finalizada por Mercado Libre');
    expect(channelStatusLabel('CLOSED', false, 'Mercado Libre')).toBe('Finalizada');
    expect(channelStatusLabel('UNDER_REVIEW', false)).toBe('En revisión');
    // Ya no existe allá: eliminada, venga con el estado que venga.
    expect(read({ status: 'inactive', sub_status: ['forbidden', 'deleted'] }).slice(0, 2)).toEqual(['DELETED', false]);
    expect(read({ status: 'under_review', sub_status: ['forbidden', 'deleted'] })[0]).toBe('DELETED');
    expect(read({ status: 'closed', sub_status: ['deleted'] })[0]).toBe('DELETED');
    // Inactiva y frenada, pero sigue existiendo.
    expect(read({ status: 'inactive', sub_status: ['forbidden'] }).slice(0, 3)).toEqual(['INACTIVE', false, true]);
  });

  it('el motivo de la moderación, en palabras de Mercado Libre', () => {
    const list = {
      infractions: [
        { related_item_id: 'MLA1', date_created: '2026-10-01T00:00:00Z', reason: 'Motivo viejo' },
        { related_item_id: 'MLA1', date_created: '2026-11-05T00:00:00Z', reason: 'Es igual a otra opción de venta', remedy: '<p>Eliminá  la que sobra</p>' },
        { related_item_id: 'MLA2', date_created: '2026-12-01T00:00:00Z', reason: 'De otra publicación' },
      ],
    };
    expect(moderationReasonOf(list, 'MLA1')).toBe('Es igual a otra opción de venta. Cómo se resuelve, según Mercado Libre: Eliminá la que sobra.');
    expect(moderationReasonOf({ reason: 'Estaba en una categoría incorrecta.' }, 'MLA1')).toBe('Estaba en una categoría incorrecta.');
    // Sin motivo, o con otra forma de respuesta, no inventa nada.
    expect(moderationReasonOf({ infractions: [] }, 'MLA1')).toBeNull();
    expect(moderationReasonOf({ infractions: [{ related_item_id: 'MLA2', reason: 'De otra' }] }, 'MLA1')).toBeNull();
    expect(moderationReasonOf(null, 'MLA1')).toBeNull();
    expect(moderationReasonOf({ message: 'not found' }, 'MLA1')).toBeNull();
  });

  it('en revisión: el código del motivo, qué hay que corregir y las marcas de calidad', () => {
    const item = { status: 'under_review', sub_status: ['waiting_for_patch'], tags: ['incomplete_technical_specs', 'good_quality_picture'] };
    expect(reviewDetailOf(item, 'El título nombra una marca que no es la del producto.', true)).toBe(
      'Mercado Libre pide corregir datos para volver a activarla. Código de Mercado Libre: waiting_for_patch. Qué hay que corregir, según Mercado Libre: El título nombra una marca que no es la del producto. Marcas de Mercado Libre: le faltan datos de la ficha técnica.',
    );
    // Si Mercado Libre no dice qué corregir, no se inventa: se avisa.
    expect(reviewDetailOf({ status: 'under_review', sub_status: ['waiting_for_patch'] }, null, true)).toBe(
      'Mercado Libre pide corregir datos para volver a activarla. Código de Mercado Libre: waiting_for_patch. Mercado Libre no informa por la API qué hay que corregir: se ve en su panel.',
    );
    expect(reviewDetailOf({ status: 'under_review', sub_status: [] }, null, false)).toBe('Mercado Libre no informa por la API qué hay que corregir: se ve en su panel.');
  });
});

describe('reponer stock a una publicación frenada', () => {
  it('pide reactivar solo si estaba pausada o inactiva sin stock y ahora tiene', () => {
    expect(needsReactivation('PAUSED', [{ quantity: 0 }], [{ quantity: 3 }])).toBe(true);
    expect(needsReactivation('INACTIVE', [{ quantity: 0 }, { quantity: 0 }], [{ quantity: 0 }, { quantity: 2 }])).toBe(true);
    // Pausada con stock: la pausó alguien.
    expect(needsReactivation('PAUSED', [{ quantity: 2 }], [{ quantity: 3 }])).toBe(false);
    expect(needsReactivation('ACTIVE', [{ quantity: 0 }], [{ quantity: 3 }])).toBe(false);
    expect(needsReactivation('PAUSED', null, [{ quantity: 3 }])).toBe(false);
    expect(needsReactivation('PAUSED', [{ quantity: 0 }], [{ quantity: 0 }])).toBe(false);
  });
});
