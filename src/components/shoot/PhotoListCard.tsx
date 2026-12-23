'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Check, Plus, Search, Trash2, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { BAND } from '@/components/ui/band';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SortableList } from '@/components/ui/sortable';
import { cn } from '@/lib/utils/cn';
import {
  addToPhotoListAction,
  finishPhotoListItemAction,
  movePhotoListItemAction,
  removePhotoListItemAction,
  searchListProductsAction,
  type ListProduct,
} from '@/app/a/[cuenta]/registro-productos/actions';

// La lista de fotos: la cola de productos y medidas que hay que fotografiar, en
// orden. Tocar una fila abre el registro con todo elegido. Con el permiso
// «Armar la lista de fotos» se edita: orden, sacar y agregar.

export type PhotoListCardRow = {
  id: string;
  order: number;
  sku: string | null;
  code: string | null;
  name: string;
  brand: string | null;
  measure: string | null;
  stockCordoba: number | null;
  stockSantaFe: number | null;
  protocol: string | null;
  state: 'PENDING' | 'IN_PROGRESS' | 'DONE';
  stateLabel: string;
  stepsLeft: number;
  finishedByHand: boolean;
  finishedBy: string | null;
  query: string;
};

const FILTERS = [
  { state: 'PENDING', label: 'Pendientes' },
  { state: 'IN_PROGRESS', label: 'En proceso' },
  { state: 'DONE', label: 'Registrados' },
] as const;

const STATE_STYLE: Record<PhotoListCardRow['state'], string> = {
  PENDING: 'border-border bg-muted text-muted-foreground',
  IN_PROGRESS: 'border-amber-300 bg-amber-50 text-amber-800',
  DONE: 'border-emerald-300 bg-emerald-50 text-emerald-800',
};

const FIELD = 'h-9 w-full rounded-md border bg-background px-2 text-sm';
const stock = (n: number | null) => (n === null ? '–' : String(n));

export function PhotoListCard({
  accountSlug,
  base,
  rows,
  canEdit,
  protocols,
  options,
}: {
  accountSlug: string;
  base: string;
  rows: PhotoListCardRow[];
  canEdit: boolean;
  protocols: { id: string; name: string }[];
  options: { types: string[]; brands: string[] };
}) {
  const router = useRouter();
  const [shown, setShown] = React.useState<Set<PhotoListCardRow['state']>>(new Set(['PENDING', 'IN_PROGRESS']));
  const [editing, setEditing] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const visible = rows.filter((r) => shown.has(r.state));
  const count = (s: PhotoListCardRow['state']) => rows.filter((r) => r.state === s).length;

  async function run(id: string, work: () => Promise<{ ok: true } | { ok: false; error: string }>) {
    setBusy(id);
    setError(null);
    try {
      const r = await work();
      if (!r.ok) setError(r.error);
      else router.refresh();
    } finally {
      setBusy(null);
    }
  }
  const finish = (r: PhotoListCardRow) => {
    const left = r.stepsLeft > 0 ? ` Le ${r.stepsLeft === 1 ? 'falta 1 paso' : `faltan ${r.stepsLeft} pasos`} del protocolo.` : '';
    if (!window.confirm(`¿Marcar como Registrado ${r.code ?? r.name}${r.measure ? ` ${r.measure}` : ''}?${left} Queda anotado que lo finalizaste vos.`)) return;
    void run(r.id, () => finishPhotoListItemAction(accountSlug, r.id));
  };
  const remove = (r: PhotoListCardRow) => {
    if (!window.confirm(`¿Sacar de la lista ${r.code ?? r.name}${r.measure ? ` ${r.measure}` : ''}? Lo que ya se registró no se borra.`)) return;
    void run(r.id, () => removePhotoListItemAction(accountSlug, r.id));
  };
  // El lugar en la lista entera, no solo entre las que se ven.
  const move = (id: string, to: number) => {
    const target = visible[to];
    const index = target ? rows.findIndex((r) => r.id === target.id) : rows.length - 1;
    void run(id, () => movePhotoListItemAction(accountSlug, id, index));
  };

  const line = (r: PhotoListCardRow, handle?: React.ReactNode) => (
    <div className={cn('flex items-center gap-2 px-3 py-2 text-sm', busy === r.id && 'opacity-50')}>
      {handle}
      <span className="w-6 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{r.order}</span>
      <Link href={`${base}?${r.query}`} className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 hover:underline" title="Abrir el registro con la medida y el protocolo elegidos">
        <span className="shrink-0 font-mono text-xs font-semibold">{r.sku ?? r.code ?? 'Sin SKU'}</span>
        <span className="min-w-0 truncate">{r.name}</span>
        {r.brand ? <span className="shrink-0 text-xs text-muted-foreground">{r.brand}</span> : null}
        {r.measure ? <Badge variant="secondary" className="shrink-0">{r.measure}</Badge> : null}
        <span className="shrink-0 text-xs text-muted-foreground" title="Stock en Córdoba y en Santa Fe, de la última lectura de Insur">
          Cba {stock(r.stockCordoba)} · SFe {stock(r.stockSantaFe)}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">{r.protocol ?? 'Sin protocolo'}</span>
      </Link>
      <span className={cn('shrink-0 rounded-full border px-2 py-0.5 text-xs font-medium', STATE_STYLE[r.state])} title={r.finishedByHand ? `Finalizado a mano${r.finishedBy ? ` por ${r.finishedBy}` : ''}` : undefined}>
        {r.stateLabel}
        {r.finishedByHand ? ' a mano' : ''}
      </span>
      {editing ? (
        <Button type="button" variant="ghost" size="sm" access="lista_fotos" className="h-8 w-8 shrink-0 p-0 text-destructive" title="Sacar de la lista" onClick={() => remove(r)} disabled={busy !== null}>
          <Trash2 className="h-4 w-4" />
        </Button>
      ) : r.state !== 'DONE' ? (
        <Button type="button" variant="outline" size="sm" className="h-8 shrink-0 px-2" title="Marcar como Registrado aunque falten pasos" onClick={() => finish(r)} disabled={busy !== null}>
          <Check className="h-4 w-4" />
          Finalizar
        </Button>
      ) : null}
    </div>
  );

  return (
    <section className="overflow-hidden rounded-2xl border bg-card shadow-card">
      <div className={cn('flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3', BAND)}>
        <h2 className="text-base font-semibold">Lista de fotos</h2>
        {canEdit ? (
          <Button type="button" variant={editing ? 'default' : 'outline'} size="sm" access="lista_fotos" onClick={() => setEditing((v) => !v)}>
            {editing ? 'Listo' : 'Editar lista'}
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2 border-b px-4 py-2">
        {FILTERS.map((f) => {
          const on = shown.has(f.state);
          return (
            <button
              key={f.state}
              type="button"
              aria-pressed={on}
              onClick={() =>
                setShown((prev) => {
                  const next = new Set(prev);
                  if (next.has(f.state)) next.delete(f.state);
                  else next.add(f.state);
                  return next;
                })
              }
              className={cn('rounded-full border px-3 py-1 text-xs font-medium', on ? 'border-primary bg-primary text-primary-foreground' : 'bg-background text-muted-foreground hover:bg-muted')}
            >
              {f.label} ({count(f.state)})
            </button>
          );
        })}
      </div>
      {error ? <p className="border-b px-4 py-2 text-sm text-destructive">{error}</p> : null}
      {visible.length === 0 ? (
        <p className="px-4 py-4 text-sm text-muted-foreground">{rows.length === 0 ? 'La lista está vacía.' : 'No hay filas en esos estados.'}</p>
      ) : editing ? (
        <SortableList items={visible} onMove={move} className="divide-y" disabled={busy !== null}>
          {(r, _i, handle) => line(r, handle())}
        </SortableList>
      ) : (
        <ol className="divide-y">
          {visible.map((r) => (
            <li key={r.id}>{line(r)}</li>
          ))}
        </ol>
      )}
      {editing ? <AddToList accountSlug={accountSlug} protocols={protocols} options={options} onDone={() => router.refresh()} /> : null}
    </section>
  );
}

const NEW_MEASURE = '__nueva__';
const BY_TYPE = '__del_tipo__';
const NO_PROTOCOL = '__ninguno__';

/** Agregar un producto: buscarlo, elegir la medida y el protocolo; o crearlo con lo mínimo. */
function AddToList({ accountSlug, protocols, options, onDone }: { accountSlug: string; protocols: { id: string; name: string }[]; options: { types: string[]; brands: string[] }; onDone: () => void }) {
  const [q, setQ] = React.useState('');
  const [found, setFound] = React.useState<ListProduct[] | null>(null);
  const [picked, setPicked] = React.useState<ListProduct | null>(null);
  const [creating, setCreating] = React.useState(false);
  const [measure, setMeasure] = React.useState('');
  const [newMeasure, setNewMeasure] = React.useState('');
  const [sku, setSku] = React.useState('');
  const [protocol, setProtocol] = React.useState(BY_TYPE);
  const [fresh, setFresh] = React.useState({ name: '', partNumber: '', brand: '', productType: '' });
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [notes, setNotes] = React.useState<string[]>([]);

  async function search(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setPicked(null);
    setCreating(false);
    setPending(true);
    try {
      const r = await searchListProductsAction(accountSlug, q);
      if (!r.ok) setError(r.error);
      else setFound(r.products);
    } finally {
      setPending(false);
    }
  }
  function pick(p: ListProduct) {
    setPicked(p);
    setMeasure(p.measures.length === 1 ? p.measures[0].key : '');
    setProtocol(BY_TYPE);
    setNewMeasure('');
    setSku('');
  }
  function startNew() {
    const code = /\d/.test(q);
    setCreating(true);
    setPicked(null);
    setFresh({ name: code ? '' : q.trim(), partNumber: code ? q.trim() : '', brand: '', productType: '' });
    setNewMeasure('');
    setSku('');
    setProtocol(BY_TYPE);
  }
  async function add() {
    setError(null);
    setNotes([]);
    const makesMeasure = creating || measure === NEW_MEASURE;
    if (creating && (!fresh.name.trim() || !fresh.partNumber.trim())) return setError('Poné el número de pieza y el nombre.');
    if (makesMeasure && (!newMeasure.trim() || !sku.trim())) return setError('Poné la medida y su SKU.');
    if (picked && !makesMeasure && picked.measures.length >= 2 && !measure) return setError('Elegí la medida.');
    setPending(true);
    try {
      const r = await addToPhotoListAction(accountSlug, {
        product: creating ? fresh.partNumber.trim() : picked!.id,
        measure: makesMeasure ? newMeasure.trim() : measure || null,
        protocolId: protocol === BY_TYPE ? null : protocol === NO_PROTOCOL ? null : protocol,
        create: makesMeasure ? { name: fresh.name, partNumber: fresh.partNumber, brand: fresh.brand, productType: fresh.productType, sku: sku.trim() } : null,
      });
      if (!r.ok) return setError(r.error);
      if (!r.added) return setError(r.why ?? 'No se agregó.');
      setNotes([`Se agregó a la lista.${r.why ? ` ${r.why}` : ''}`, ...r.notes]);
      setPicked(null);
      setCreating(false);
      setFound(null);
      setQ('');
      onDone();
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-3 border-t bg-muted/30 px-4 py-3">
      <p className="text-sm font-semibold">Agregar un producto</p>
      <form onSubmit={search} className="flex gap-2">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Código, nombre o SKU. Por ejemplo IN-855" autoComplete="off" className="h-9" />
        <Button type="submit" size="sm" access="lista_fotos" className="h-9" disabled={pending || q.trim().length < 2}>
          <Search />
          Buscar
        </Button>
      </form>
      {found && !picked && !creating ? (
        <div className="space-y-2">
          {found.length === 0 ? <p className="text-sm text-muted-foreground">No encontramos productos con «{q.trim()}».</p> : null}
          <ul className="divide-y rounded-lg border bg-background">
            {found.map((p) => (
              <li key={p.id}>
                <button type="button" onClick={() => pick(p)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted">
                  {p.code ? <span className="shrink-0 font-mono text-xs font-semibold">{p.code}</span> : null}
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{p.measures.length >= 2 ? `${p.measures.length} medidas` : (p.measures[0]?.label ?? 'Sin medidas')}</span>
                </button>
              </li>
            ))}
          </ul>
          <Button type="button" variant="outline" size="sm" access="lista_fotos" onClick={startNew}>
            <Plus />
            No está: crear el producto
          </Button>
        </div>
      ) : null}
      {picked || creating ? (
        <div className="space-y-2 rounded-lg border bg-background p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="min-w-0 truncate text-sm font-medium">{creating ? 'Producto nuevo' : `${picked!.code ?? ''} ${picked!.name}`}</p>
            <button type="button" aria-label="Cancelar" className="text-muted-foreground hover:text-foreground" onClick={() => (setPicked(null), setCreating(false))}>
              <X className="h-4 w-4" />
            </button>
          </div>
          {creating ? (
            <div className="grid gap-2 sm:grid-cols-2">
              <Input value={fresh.partNumber} onChange={(e) => setFresh({ ...fresh, partNumber: e.target.value })} placeholder="Número de pieza" className="h-9" />
              <Input value={fresh.name} onChange={(e) => setFresh({ ...fresh, name: e.target.value })} placeholder="Nombre del producto" className="h-9" />
              <select value={fresh.productType} onChange={(e) => setFresh({ ...fresh, productType: e.target.value })} className={FIELD} aria-label="Tipo de producto">
                <option value="">Tipo de producto</option>
                {options.types.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
              <select value={fresh.brand} onChange={(e) => setFresh({ ...fresh, brand: e.target.value })} className={FIELD} aria-label="Marca">
                <option value="">Marca</option>
                {options.brands.map((b) => (
                  <option key={b}>{b}</option>
                ))}
              </select>
            </div>
          ) : (
            <select value={measure} onChange={(e) => setMeasure(e.target.value)} className={FIELD} aria-label="Medida">
              {picked!.measures.length !== 1 ? <option value="">{picked!.measures.length === 0 ? 'Sin medida' : 'Elegí la medida'}</option> : null}
              {picked!.measures.map((m) => (
                <option key={m.key} value={m.key}>
                  {m.label}
                </option>
              ))}
              <option value={NEW_MEASURE}>Crear una medida nueva…</option>
            </select>
          )}
          {creating || measure === NEW_MEASURE ? (
            <div className="grid gap-2 sm:grid-cols-2">
              <Input value={newMeasure} onChange={(e) => setNewMeasure(e.target.value)} placeholder="Medida, por ejemplo STD o 0,50" className="h-9" />
              <Input value={sku} onChange={(e) => setSku(e.target.value)} placeholder="SKU de la medida" className="h-9" />
            </div>
          ) : null}
          <select value={protocol} onChange={(e) => setProtocol(e.target.value)} className={FIELD} aria-label="Protocolo de fotos">
            <option value={BY_TYPE}>Protocolo: el del tipo de producto</option>
            {protocols.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <Button type="button" size="sm" access="lista_fotos" onClick={add} pending={pending} disabled={pending}>
            <Plus />
            Agregar a la lista
          </Button>
        </div>
      ) : null}
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
      {notes.map((n) => (
        <p key={n} className="text-sm text-muted-foreground">
          {n}
        </p>
      ))}
    </div>
  );
}
