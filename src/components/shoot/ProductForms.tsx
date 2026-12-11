'use client';

import { useState } from 'react';
import type { ProductOptions } from '@/lib/product-options';
import { OptionSelect } from '@/components/products/OptionSelect';
import { useRouter } from 'next/navigation';
import { Plus, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { MeasureRow } from '@/domain/shoot';
import { addShootMeasuresAction, createShootProductAction, searchShootPiecesAction } from '@/app/a/[cuenta]/registro-productos/actions';
import type { ShootPiece } from '@/lib/shoot';

// Desde el registro: crear un producto que entra por primera vez, con lo
// básico, o sumarle medidas a uno que ya está, para seguir con las fotos sin
// ir a Productos. El resto de la ficha se completa después en Productos.

const EMPTY_ROW: MeasureRow = { measure: '', sku: '' };
const failed = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

/** Las medidas, una por línea: el nombre y, si tiene, el SKU. */
function MeasureRows({ rows, onChange, idPrefix }: { rows: MeasureRow[]; onChange: (rows: MeasureRow[]) => void; idPrefix: string }) {
  const set = (i: number, patch: Partial<MeasureRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="space-y-2">
      {rows.map((r, i) => (
        <div key={i} className="flex items-center gap-2">
          <Input
            id={i === 0 ? `${idPrefix}-medida` : undefined}
            aria-label={`Medida ${i + 1}`}
            value={r.measure}
            onChange={(e) => set(i, { measure: e.target.value })}
            placeholder="Por ejemplo STD o 0.50"
            className="h-11 min-w-0 flex-1 text-base"
          />
          <Input
            aria-label={`SKU de la medida ${i + 1}`}
            value={r.sku}
            onChange={(e) => set(i, { sku: e.target.value })}
            placeholder="SKU, si tiene"
            className="h-11 min-w-0 flex-1 text-base"
            autoCapitalize="characters"
          />
          {rows.length > 1 ? (
            <Button type="button" variant="ghost" size="icon" aria-label={`Sacar la medida ${i + 1}`} onClick={() => onChange(rows.filter((_, j) => j !== i))} access="view">
              <X />
            </Button>
          ) : null}
        </div>
      ))}
      <button type="button" onClick={() => onChange([...rows, EMPTY_ROW])} className="inline-flex items-center gap-1 text-sm font-medium text-primary underline-offset-4 hover:underline">
        <Plus className="h-4 w-4" />
        Otra medida
      </button>
    </div>
  );
}

/** Las piezas de un combo: se buscan entre los productos individuales de la cuenta, y cada una lleva su cantidad. */
function PiecePicker({ accountSlug, pieces, onChange }: { accountSlug: string; pieces: (ShootPiece & { quantity: number })[]; onChange: (pieces: (ShootPiece & { quantity: number })[]) => void }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<ShootPiece[] | null>(null);
  const [searching, setSearching] = useState(false);
  async function search() {
    if (q.trim().length < 2) return;
    setSearching(true);
    try {
      const r = await searchShootPiecesAction(accountSlug, q);
      setFound(r.ok ? r.pieces : []);
    } catch {
      setFound([]);
    } finally {
      setSearching(false);
    }
  }
  const add = (p: ShootPiece) => {
    if (!pieces.some((x) => x.id === p.id)) onChange([...pieces, { ...p, quantity: 1 }]);
    setFound(null);
    setQ('');
  };
  return (
    <div className="space-y-2 rounded-md border p-3">
      <Label htmlFor="combo-buscar">Productos del combo</Label>
      <p className="text-xs text-muted-foreground">El stock y el costo del combo salen de estos productos. Para vender un mismo producto de a varios, elegilo una vez y poné la cantidad.</p>
      {pieces.map((p) => (
        <div key={p.id} className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{p.name}</p>
            <p className="truncate text-xs text-muted-foreground">{[p.code, p.measures.length > 0 ? p.measures.join(', ') : null].filter(Boolean).join(' · ')}</p>
          </div>
          <Input
            aria-label={`Cantidad de ${p.name}`}
            inputMode="numeric"
            value={String(p.quantity)}
            onChange={(e) => onChange(pieces.map((x) => (x.id === p.id ? { ...x, quantity: Math.max(1, Math.min(99, Number(e.target.value.replace(/\D/g, '')) || 1)) } : x)))}
            className="h-11 w-16 text-center text-base"
          />
          <Button type="button" variant="ghost" size="icon" aria-label={`Sacar ${p.name}`} onClick={() => onChange(pieces.filter((x) => x.id !== p.id))} access="view">
            <X />
          </Button>
        </div>
      ))}
      <div className="flex items-center gap-2">
        <Input
          id="combo-buscar"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void search();
            }
          }}
          placeholder="Código, nombre o SKU"
          className="h-11 min-w-0 flex-1 text-base"
        />
        <Button type="button" variant="outline" size="lg" className="px-4" onClick={search} pending={searching} disabled={searching || q.trim().length < 2} access="view">
          Buscar
        </Button>
      </div>
      {found !== null ? (
        found.length === 0 ? (
          <p className="text-sm text-muted-foreground">No se encontró ningún producto individual.</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {found.map((p) => (
              <li key={p.id}>
                <button type="button" onClick={() => add(p)} className="block w-full px-3 py-2 text-left hover:bg-muted">
                  <span className="block truncate text-sm font-medium">{p.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">{[p.code, p.measures.length > 0 ? p.measures.join(', ') : 'Sin medidas'].filter(Boolean).join(' · ')}</span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : null}
    </div>
  );
}

/** Crear un producto nuevo con lo básico y empezar a registrarlo. */
export function NewProductForm({
  accountSlug,
  base,
  search,
  startOpen,
  options,
}: {
  accountSlug: string;
  base: string;
  search: string;
  startOpen: boolean;
  // Las listas fijas de la cuenta para el tipo y la marca.
  options: ProductOptions;
}) {
  const router = useRouter();
  // Lo que se buscó: con números parece un código; si no, el nombre.
  const looksLikeCode = /\d/.test(search);
  const [open, setOpen] = useState(startOpen);
  const [name, setName] = useState(looksLikeCode ? '' : search);
  const [partNumber, setPartNumber] = useState(looksLikeCode ? search : '');
  const [brand, setBrand] = useState('');
  const [productType, setProductType] = useState('');
  const [measures, setMeasures] = useState<MeasureRow[]>([EMPTY_ROW]);
  // Individual, o un combo armado con productos individuales, cada uno con su cantidad.
  const [combo, setCombo] = useState(false);
  const [pieces, setPieces] = useState<(ShootPiece & { quantity: number })[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return (
      <Button type="button" variant="outline" size="lg" className="w-full px-4" onClick={() => setOpen(true)}>
        <Plus />
        Crear producto nuevo
      </Button>
    );
  }

  async function save() {
    setPending(true);
    setError(null);
    try {
      if (combo && pieces.length === 0) throw new Error('Elegí al menos un producto para el combo.');
      const r = await createShootProductAction(accountSlug, { name, partNumber, brand, productType, measures, pieces: combo ? pieces.map((p) => ({ productId: p.id, quantity: p.quantity })) : [] });
      if (!r.ok) throw new Error(r.error);
      router.push(`${base}?producto=${r.id}`);
    } catch (e) {
      setPending(false);
      setError(failed(e, 'No se pudo crear. Revisá la conexión y probá de nuevo.'));
    }
  }

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div className="space-y-0.5">
        <h3 className="text-sm font-semibold">Crear producto nuevo</h3>
        <p className="text-xs text-muted-foreground">Lo básico para empezar con las fotos. El resto de la ficha se completa después en Productos.</p>
      </div>
      <div className="grid grid-cols-2 gap-2" role="group" aria-label="Individual o combo">
        <Button type="button" size="lg" variant={combo ? 'outline' : 'default'} className="px-4" onClick={() => setCombo(false)} access="view">
          Individual
        </Button>
        <Button type="button" size="lg" variant={combo ? 'default' : 'outline'} className="px-4" onClick={() => setCombo(true)} access="view">
          Combo
        </Button>
      </div>
      {combo ? <PiecePicker accountSlug={accountSlug} pieces={pieces} onChange={setPieces} /> : null}
      <div className="space-y-1.5">
        <Label htmlFor="nuevo-nombre">Nombre</Label>
        <Input id="nuevo-nombre" value={name} onChange={(e) => setName(e.target.value)} placeholder="Por ejemplo: Bujía de encendido" className="h-11 text-base" />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="nuevo-codigo">Código o número de pieza</Label>
          <Input id="nuevo-codigo" value={partNumber} onChange={(e) => setPartNumber(e.target.value)} className="h-11 text-base" autoCapitalize="characters" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="nuevo-marca">Marca</Label>
          <OptionSelect id="nuevo-marca" value={brand} options={options.brands} onChange={setBrand} empty="Sin marca" className="h-11 text-base" />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="nuevo-tipo">Tipo de producto</Label>
        <OptionSelect id="nuevo-tipo" value={productType} options={options.types} onChange={setProductType} empty="Sin tipo" className="h-11 text-base" />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="nuevo-medida">Medidas, si tiene</Label>
        {combo ? <p className="text-xs text-muted-foreground">Si las dejás vacías, el combo toma las medidas de sus piezas. Tienen que llamarse igual que en las piezas.</p> : null}
        <MeasureRows rows={measures} onChange={setMeasures} idPrefix="nuevo" />
      </div>
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <div className="grid grid-cols-2 gap-2">
        <Button type="button" size="lg" className="px-4" onClick={save} pending={pending} disabled={pending}>
          Crear y seguir
        </Button>
        <Button type="button" size="lg" variant="outline" className="px-4" onClick={() => setOpen(false)} disabled={pending} access="view">
          Cancelar
        </Button>
      </div>
    </div>
  );
}

/** Sumarle medidas a un producto que ya está. */
export function AddMeasuresForm({ accountSlug, productId, label, hint }: { accountSlug: string; productId: string; label: string; hint?: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<MeasureRow[]>([EMPTY_ROW]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  async function save() {
    setPending(true);
    setError(null);
    try {
      const r = await addShootMeasuresAction(accountSlug, productId, rows);
      if (!r.ok) throw new Error(r.error);
      setSaved(r.added === 1 ? 'Se agregó la medida.' : `Se agregaron ${r.added} medidas.`);
      setRows([EMPTY_ROW]);
      setOpen(false);
      router.refresh();
    } catch (e) {
      setError(failed(e, 'No se pudo guardar. Revisá la conexión y probá de nuevo.'));
    } finally {
      setPending(false);
    }
  }

  if (!open) {
    return (
      <div className="space-y-1">
        {saved ? (
          <p className="text-sm text-muted-foreground" role="status">
            {saved}
          </p>
        ) : null}
        <button
          type="button"
          onClick={() => {
            setOpen(true);
            setSaved(null);
          }}
          className="inline-flex items-center gap-1 text-sm font-medium text-primary underline-offset-4 hover:underline"
        >
          <Plus className="h-4 w-4" />
          {label}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div className="space-y-0.5">
        <h3 className="text-sm font-semibold">{label}</h3>
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      </div>
      <MeasureRows rows={rows} onChange={setRows} idPrefix="agregar" />
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <div className="grid grid-cols-2 gap-2">
        <Button type="button" size="lg" className="px-4" onClick={save} pending={pending} disabled={pending}>
          Guardar
        </Button>
        <Button type="button" size="lg" variant="outline" className="px-4" onClick={() => setOpen(false)} disabled={pending} access="view">
          Cancelar
        </Button>
      </div>
    </div>
  );
}
