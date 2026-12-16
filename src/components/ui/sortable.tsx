'use client';

import * as React from 'react';
import { DndContext, KeyboardSensor, PointerSensor, TouchSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical } from 'lucide-react';
import { cn } from '@/lib/utils/cn';

// Una lista que se ordena arrastrando, con el mouse, con el dedo o con el teclado
// (Espacio para tomar, flechas para mover, Espacio para soltar). Cada fila se agarra
// de su manija. Al soltar, la lista queda como se dejó y avisa a dónde fue la fila;
// si después llega otro orden desde afuera, toma ese.

type Item = { id: string };

/** La manija de la fila: se pone donde se quiera adentro de la fila. */
export type Handle = (props?: { className?: string; label?: string }) => React.ReactNode;

function Row<T extends Item>({ item, index, disabled, className, children }: { item: T; index: number; disabled: boolean; className?: string | ((dragging: boolean) => string); children: (item: T, index: number, handle: Handle) => React.ReactNode }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: item.id, disabled });
  const handle: Handle = (props) =>
    disabled ? null : (
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        title="Arrastrar para ordenar"
        aria-label={props?.label ?? 'Arrastrar para ordenar'}
        className={cn('flex h-8 w-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground active:cursor-grabbing', props?.className)}
      >
        <GripVertical className="h-4 w-4" />
      </button>
    );
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(typeof className === 'function' ? className(isDragging) : className, isDragging && 'relative z-10 bg-card shadow-lg ring-1 ring-border')}
    >
      {children(item, index, handle)}
    </li>
  );
}

export function SortableList<T extends Item>({
  items,
  onMove,
  disabled = false,
  controlled = false,
  className,
  rowClassName,
  children,
}: {
  items: T[];
  // La fila `id` quedó en el lugar `to` (desde 0).
  onMove: (id: string, to: number) => void;
  disabled?: boolean;
  // Quien la usa ya reordena sus filas al soltar: la lista no guarda un orden propio.
  controlled?: boolean;
  className?: string;
  rowClassName?: string | ((dragging: boolean) => string);
  children: (item: T, index: number, handle: Handle) => React.ReactNode;
}) {
  // El orden que se dejó al soltar vale mientras de afuera siga llegando el mismo de antes.
  const [dropped, setDropped] = React.useState<{ over: string; order: string[] } | null>(null);
  const incoming = items.map((i) => i.id).join('|');
  const order = !controlled && dropped && dropped.over === incoming ? dropped.order : null;
  // Un id fijo: el mismo en el servidor y en el navegador.
  const id = React.useId();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 120, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const byId = new Map(items.map((i) => [i.id, i]));
  const shown = order ? order.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])) : items;
  function end(e: DragEndEvent) {
    if (!e.over || e.active.id === e.over.id) return;
    const ids = shown.map((i) => i.id);
    const from = ids.indexOf(String(e.active.id));
    const to = ids.indexOf(String(e.over.id));
    if (from < 0 || to < 0) return;
    setDropped({ over: incoming, order: arrayMove(ids, from, to) });
    onMove(String(e.active.id), to);
  }
  return (
    <DndContext id={id} sensors={sensors} collisionDetection={closestCenter} onDragEnd={end}>
      <SortableContext items={shown.map((i) => i.id)} strategy={verticalListSortingStrategy}>
        <ol className={className}>
          {shown.map((item, i) => (
            <Row key={item.id} item={item} index={i} disabled={disabled} className={rowClassName}>
              {children}
            </Row>
          ))}
        </ol>
      </SortableContext>
    </DndContext>
  );
}
