'use client';

import { cn } from '@/lib/utils/cn';
import { BAND } from '@/components/ui/band';
import { useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { Archive, ArchiveRestore, ChevronDown, ImagePlus, Pencil, Plus, Trash2 } from 'lucide-react';
import { SortableList, type Handle } from '@/components/ui/sortable';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SectionCard } from '@/components/ui/section-card';
import { Textarea } from '@/components/ui/textarea';
import { useReadOnly } from '@/components/access/AccessProvider';
import { uploadToDrive } from '@/components/drive/upload';
import { ILLUSTRATION_TYPES, SHOOT_KIND_LABEL, illustrationType, type ShootKind } from '@/domain/shoot';
import type { ProtocolView, StepView } from '@/lib/shoot';
import { MOMENT_LEVEL_HELP, MOMENT_LEVEL_LABEL, MOMENT_LEVELS, MOMENTS_MAX, type VideoMoment } from '@/domain/video-edit';
import { ShootKindIcon } from './ShootKindIcon';
import {
  addStepAction,
  archiveProtocolAction,
  createProtocolAction,
  placeProtocolAction,
  placeStepAction,
  placeStepInMediaAction,
  removeIllustrationAction,
  removeStepAction,
  setIllustrationAction,
  startIllustrationUploadAction,
  updateProtocolAction,
  updateStepAction,
  type Result,
} from '@/app/a/[cuenta]/protocolos/actions';

// Armar los protocolos de Registro de productos: cada uno con sus pasos en
// orden, foto, video o sin registro, la explicación y una ilustración de ejemplo.

const ACCEPT = Object.keys(ILLUSTRATION_TYPES)
  .map((e) => `.${e}`)
  .join(',');

type Message = { kind: 'ok' | 'error'; text: string } | null;

/** Corre una acción y dice cómo salió. */
function useRun() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  async function run<T extends object>(action: () => Promise<Result<T>>, ok?: string): Promise<(T & { ok: true }) | null> {
    setPending(true);
    setMessage(null);
    const r = await action().catch(() => null);
    setPending(false);
    if (!r) {
      setMessage({ kind: 'error', text: 'Se cortó la conexión con la app. Probá de nuevo.' });
      return null;
    }
    if (!r.ok) {
      setMessage({ kind: 'error', text: r.error });
      return null;
    }
    if (ok) setMessage({ kind: 'ok', text: ok });
    router.refresh();
    return r;
  }
  return { pending, message, setMessage, run };
}

function Status({ message }: { message: Message }) {
  if (!message) return null;
  return (
    <p className={`text-sm ${message.kind === 'error' ? 'text-destructive' : 'text-muted-foreground'}`} role="status">
      {message.text}
    </p>
  );
}

/** Otra cosa de la sección que se elige desde la barra, debajo de los protocolos. */
export type ProtocolExtra = { id: string; label: string; node: ReactNode };

const NEW = 'nuevo';

export function ProtocolEditor({ accountSlug, protocols, types, extras = [], initial }: { accountSlug: string; protocols: ProtocolView[]; types: string[]; extras?: ProtocolExtra[]; initial?: string | null }) {
  const active = protocols.filter((p) => !p.archived);
  const archived = protocols.filter((p) => p.archived);
  const [picked, setPicked] = useState<string | null>(initial ?? null);
  const [menu, setMenu] = useState(false);
  const { pending, message, run } = useRun();
  const known = (id: string | null) => id !== null && (id === NEW || protocols.some((p) => p.id === id) || extras.some((e) => e.id === id));
  const selected = known(picked) ? picked! : (active[0]?.id ?? NEW);
  function pick(id: string) {
    setPicked(id);
    setMenu(false);
    // Queda en la dirección, para volver a la misma al recargar.
    window.history.replaceState(null, '', `?ver=${encodeURIComponent(id)}`);
  }
  const protocol = protocols.find((p) => p.id === selected);
  const extra = extras.find((e) => e.id === selected);
  const label = selected === NEW ? 'Nuevo protocolo' : (protocol?.name ?? extra?.label ?? '');
  const entry = (on: boolean) => cn('flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm', on ? 'bg-foreground text-background' : 'hover:bg-muted');

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[17rem_minmax(0,1fr)]">
      <nav aria-label="Protocolos" className="overflow-hidden rounded-2xl border bg-card shadow-card lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:overflow-y-auto">
        {/* En el celular, la barra se abre y se cierra: muestra cuál se está viendo. */}
        <button type="button" className={cn('flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm font-medium lg:hidden', BAND)} aria-expanded={menu} onClick={() => setMenu((v) => !v)}>
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDown className={cn('h-4 w-4 shrink-0 transition-transform', menu && 'rotate-180')} />
        </button>
        <div className={cn('space-y-3 p-2', menu ? 'block' : 'hidden lg:block')}>
          <div className="space-y-1">
            <p className="px-2 pt-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Protocolos ({active.length})</p>
            {active.length === 0 ? <p className="px-2 py-1 text-sm text-muted-foreground">Todavía no hay ninguno.</p> : null}
            <SortableList
              items={active}
              disabled={pending}
              className="space-y-0.5"
              rowClassName="flex items-center rounded-md"
              onMove={(id, to) => run(() => placeProtocolAction(accountSlug, id, to))}
            >
              {(p, _i, handle) => (
                <>
                  {handle({ label: `Arrastrar ${p.name}` })}
                  <button type="button" className={entry(selected === p.id)} aria-current={selected === p.id ? 'true' : undefined} onClick={() => pick(p.id)}>
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    <span className={cn('text-xs tabular-nums', selected === p.id ? 'opacity-70' : 'text-muted-foreground')}>{p.steps.length}</span>
                  </button>
                </>
              )}
            </SortableList>
            <button type="button" className={cn(entry(selected === NEW), 'ml-6 w-[calc(100%-1.5rem)]')} onClick={() => pick(NEW)}>
              <Plus className="h-4 w-4 shrink-0" />
              Nuevo protocolo
            </button>
            <Status message={message} />
          </div>
          {archived.length > 0 ? (
            <div className="space-y-1 border-t pt-2">
              <p className="px-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Archivados ({archived.length})</p>
              {archived.map((p) => (
                <button key={p.id} type="button" className={cn(entry(selected === p.id), 'ml-6 w-[calc(100%-1.5rem)]')} onClick={() => pick(p.id)}>
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                </button>
              ))}
            </div>
          ) : null}
          {extras.length > 0 ? (
            <div className="space-y-1 border-t pt-2">
              <p className="px-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">De toda la cuenta</p>
              {extras.map((e) => (
                <button key={e.id} type="button" className={cn(entry(selected === e.id), 'ml-6 w-[calc(100%-1.5rem)]')} onClick={() => pick(e.id)}>
                  <span className="min-w-0 flex-1 truncate">{e.label}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </nav>
      <div className="min-w-0 space-y-6">
        {selected === NEW ? (
          <NewProtocol accountSlug={accountSlug} first={active.length === 0} types={types.filter((t) => !active.some((p) => p.productType === t))} onCreated={pick} />
        ) : protocol ? (
          <ProtocolCard
            key={protocol.id}
            accountSlug={accountSlug}
            protocol={protocol}
            sources={active.filter((o) => o.id !== protocol.id).map((o) => ({ id: o.id, name: o.name, steps: o.steps.filter((st) => st.kind === 'PHOTO').map((st) => ({ id: st.id, title: st.title })) }))}
            types={protocol.archived ? types : types.filter((t) => t === protocol.productType || !active.some((o) => o.productType === t))}
          />
        ) : null}
        {/* Lo demás queda montado, para no perder lo que se estaba escribiendo al cambiar de protocolo. */}
        {extras.map((e) => (
          <div key={e.id} className={selected === e.id ? undefined : 'hidden'}>
            {e.node}
          </div>
        ))}
      </div>
    </div>
  );
}

// El tipo de producto del protocolo: de la lista de Tipos y marcas, los que todavía no tienen uno.
function TypeSelect({ id, value, types, onChange }: { id: string; value: string; types: string[]; onChange: (v: string) => void }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>Tipo de producto</Label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className="h-9 w-full max-w-md rounded-md border bg-background px-2 text-sm">
        <option value="">Elegí el tipo</option>
        {types.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
      <p className="text-xs text-muted-foreground">
        Cada tipo tiene un solo protocolo. Un video copiado al Drive se edita con el paso de video del protocolo del tipo de su producto.
      </p>
    </div>
  );
}

function NewProtocol({ accountSlug, first, types, onCreated }: { accountSlug: string; first: boolean; types: string[]; onCreated: (id: string) => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [productType, setProductType] = useState('');
  const { pending, message, run } = useRun();
  async function save() {
    const r = await run(() => createProtocolAction(accountSlug, { name, description, productType: productType || null }), 'Listo. Ahora agregale los pasos abajo.');
    if (r) {
      setName('');
      setDescription('');
      setProductType('');
      onCreated(r.id);
    }
  }
  return (
    <SectionCard title="Nuevo protocolo" description={first ? 'Todavía no hay ninguno. Por ejemplo, uno para aros, otro para juntas, otro para kits.' : 'Por ejemplo, uno para aros, otro para juntas, otro para kits.'}>
      <div className="space-y-3 px-4 py-4">
        <div className="space-y-1.5">
          <Label htmlFor="np-name">Nombre</Label>
          <Input id="np-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Por ejemplo: Aros de pistón" />
        </div>
        <TypeSelect id="np-type" value={productType} types={types} onChange={setProductType} />
        <div className="space-y-1.5">
          <Label htmlFor="np-desc">Para qué productos es</Label>
          <Textarea id="np-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Una línea que ayude al operario a elegirlo." />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={save} pending={pending} disabled={pending || !name.trim() || !productType}>
            Crear protocolo
          </Button>
          <Status message={message} />
        </div>
      </div>
    </SectionCard>
  );
}

function ProtocolCard({ accountSlug, protocol, types, sources }: { accountSlug: string; protocol: ProtocolView; types: string[]; sources: Sources }) {
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState(protocol.name);
  const [description, setDescription] = useState(protocol.description);
  const [productType, setProductType] = useState(protocol.productType ?? '');
  const videoSteps = protocol.steps.filter((st) => st.kind === 'VIDEO').length;
  const { pending, message, run } = useRun();

  async function saveInfo() {
    if (await run(() => updateProtocolAction(accountSlug, protocol.id, { name, description, productType: productType || null }), 'Guardado.')) setEditing(false);
  }

  const action = (
    <div className="flex flex-wrap items-center gap-1">
      {!protocol.archived ? (
        <>
          <Button variant="outline" size="sm" onClick={() => setEditing((v) => !v)} disabled={pending}>
            <Pencil />
            Nombre y tipo
          </Button>
        </>
      ) : null}
      <Button
        variant="outline"
        size="sm"
        onClick={() => run(() => archiveProtocolAction(accountSlug, protocol.id, !protocol.archived), protocol.archived ? 'Se vuelve a ofrecer.' : 'Archivado.')}
        disabled={pending}
      >
        {protocol.archived ? <ArchiveRestore /> : <Archive />}
        {protocol.archived ? 'Volver a usar' : 'Archivar'}
      </Button>
    </div>
  );

  return (
    <SectionCard
      title={protocol.name}
      count={protocol.steps.length}
      description={`${protocol.productType ? `Para: ${protocol.productType}.` : 'Sin tipo de producto: no se usa para los videos copiados al Drive.'} ${protocol.description || (protocol.archived ? 'Archivado: el operario no lo ve.' : '')}`.trim()}
      action={action}
    >
      {editing ? (
        <div className="space-y-3 border-b px-4 py-4">
          <div className="space-y-1.5">
            <Label htmlFor={`p-name-${protocol.id}`}>Nombre</Label>
            <Input id={`p-name-${protocol.id}`} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`p-desc-${protocol.id}`}>Para qué productos es</Label>
            <Textarea id={`p-desc-${protocol.id}`} rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
          <TypeSelect id={`p-type-${protocol.id}`} value={productType} types={types} onChange={setProductType} />
          <div className="flex gap-2">
            <Button onClick={saveInfo} pending={pending} disabled={pending || !name.trim()}>
              Guardar
            </Button>
            <Button variant="ghost" onClick={() => setEditing(false)} access="view">
              Cancelar
            </Button>
          </div>
        </div>
      ) : null}
      {protocol.steps.length === 0 ? (
        <p className="px-4 py-4 text-sm text-muted-foreground">Todavía no tiene pasos.</p>
      ) : (
        <SortableList items={protocol.steps} disabled={protocol.archived || pending} className="divide-y" onMove={(id, to) => run(() => placeStepAction(accountSlug, id, to))}>
          {(s, i, handle) => <StepRow accountSlug={accountSlug} step={s} n={i + 1} archived={protocol.archived} videoSteps={videoSteps} handle={handle} sources={sources} />}
        </SortableList>
      )}
      {protocol.mediaOrder.length > 0 ? <MediaOrder accountSlug={accountSlug} protocol={protocol} /> : null}
      {!protocol.archived ? (
        <div className="space-y-3 border-t px-4 py-3">
          {adding ? (
            <StepForm
              idPrefix={`new-${protocol.id}`}
              sources={sources}
              initial={{ title: '', kind: 'PHOTO', explanation: '', editorNotes: '', moments: [], driveDefault: false, sourceStepId: null }}
              saveLabel="Agregar paso"
              onCancel={() => setAdding(false)}
              onSave={async (values) => {
                const r = await run(() => addStepAction(accountSlug, protocol.id, values), 'Paso agregado. Podés sumarle una ilustración.');
                if (r) setAdding(false);
                return Boolean(r);
              }}
            />
          ) : (
            <Button variant="outline" onClick={() => setAdding(true)}>
              <Plus />
              Agregar paso
            </Button>
          )}
          <Status message={message} />
        </div>
      ) : message ? (
        <div className="border-t px-4 py-3">
          <Status message={message} />
        </div>
      ) : null}
    </SectionCard>
  );
}

/** El orden de las fotos de cada paso en Organización de multimedia, aparte del orden en que se sacan. */
function MediaOrder({ accountSlug, protocol }: { accountSlug: string; protocol: ProtocolView }) {
  const { pending, message, run } = useRun();
  const steps = protocol.mediaOrder.flatMap((id) => protocol.steps.filter((s) => s.id === id));
  return (
    <div className="space-y-2 border-t px-4 py-3">
      <div className="space-y-0.5">
        <p className="text-sm font-medium">Orden en Organización de multimedia</p>
        <p className="text-xs text-muted-foreground">
          Cómo quedan ordenadas las fotos de cada paso en la publicación. La primera es la portada. Puede ser distinto del orden en que se sacan. Se ordena arrastrando.
        </p>
      </div>
      <SortableList
        items={steps}
        disabled={protocol.archived || pending}
        className="space-y-1"
        rowClassName="flex items-center gap-1 rounded-md border bg-card px-1 py-1 text-sm"
        onMove={(id, to) => run(() => placeStepInMediaAction(accountSlug, id, to))}
      >
        {(s, i, handle) => (
          <>
            {handle({ label: `Arrastrar ${s.title}` })}
            <span className="w-6 text-center text-xs tabular-nums text-muted-foreground">{i + 1}</span>
            <span className="min-w-0 flex-1 truncate py-1 pr-2">
              {s.title}
              {i === 0 ? <span className="text-xs text-muted-foreground"> · portada</span> : null}
            </span>
          </>
        )}
      </SortableList>
      <Status message={message} />
    </div>
  );
}

type StepValues = { title: string; kind: ShootKind; explanation: string; editorNotes: string; moments: VideoMoment[]; driveDefault: boolean; sourceStepId: string | null };

/** Los otros protocolos con sus pasos de foto: de ahí trae la foto un paso Foto de producto. */
type Sources = { id: string; name: string; steps: { id: string; title: string }[] }[];

/** Los momentos de un paso de video, en orden: qué pasa en cada uno y qué tan importante es. */
function MomentsField({ idPrefix, moments, onChange }: { idPrefix: string; moments: VideoMoment[]; onChange: (m: VideoMoment[]) => void }) {
  const set = (i: number, patch: Partial<VideoMoment>) => onChange(moments.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  return (
    <div className="space-y-2">
      <div>
        <p className="text-sm font-medium">Momentos del video</p>
        <p className="text-xs text-muted-foreground">
          Contá, en orden, lo que pasa en el video y qué tan importante es cada cosa. El editor muestra lo importante a velocidad normal, acelera lo normal y pasa lo
          más rápido lo repetido, que es lo mismo que ya se mostró antes.
        </p>
      </div>
      {moments.length > 0 ? (
        <SortableList
          items={moments.map((m, i) => ({ id: `m-${i}`, m }))}
          controlled
          className="space-y-2"
          rowClassName="grid gap-2 rounded-md border bg-card p-2 sm:grid-cols-[auto_1.5rem_1fr_auto_auto] sm:items-center"
          onMove={(id, to) => {
            const from = Number(id.slice(2));
            const next = moments.filter((_, j) => j !== from);
            next.splice(to, 0, moments[from]);
            onChange(next);
          }}
        >
          {({ m }, i, handle) => (
            <>
              {handle({ label: `Arrastrar el momento ${i + 1}` })}
              <span className="text-sm text-muted-foreground">{i + 1}.</span>
              <Input
                aria-label={`Momento ${i + 1}`}
                value={m.texto}
                maxLength={300}
                onChange={(e) => set(i, { texto: e.target.value })}
                placeholder="Por ejemplo: sacar la primera pieza y mostrarla en detalle"
              />
              <select
                aria-label={`Importancia del momento ${i + 1}`}
                id={`${idPrefix}-moment-${i}`}
                value={m.importancia}
                onChange={(e) => set(i, { importancia: e.target.value as VideoMoment['importancia'] })}
                className="h-9 rounded-md border bg-background px-2 text-sm"
              >
                {MOMENT_LEVELS.map((level) => (
                  <option key={level} value={level}>
                    {MOMENT_LEVEL_LABEL[level]}
                  </option>
                ))}
              </select>
              <Button type="button" variant="ghost" size="icon" title="Sacar" onClick={() => onChange(moments.filter((_, j) => j !== i))}>
                <Trash2 />
              </Button>
            </>
          )}
        </SortableList>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" size="sm" disabled={moments.length >= MOMENTS_MAX} onClick={() => onChange([...moments, { texto: '', importancia: 'NORMAL' }])}>
          <Plus />
          Agregar momento
        </Button>
        <span className="text-xs text-muted-foreground">
          {MOMENT_LEVELS.map((level) => `${MOMENT_LEVEL_LABEL[level]}: ${MOMENT_LEVEL_HELP[level].toLowerCase()}`).join(' ')}
        </span>
      </div>
    </div>
  );
}

/** De dónde trae la foto un paso Foto de producto: el protocolo de los productos del combo y uno de sus pasos de foto. */
function SourcePicker({ idPrefix, sources, value, onChange }: { idPrefix: string; sources: Sources; value: string | null; onChange: (stepId: string | null, title: string) => void }) {
  const current = sources.find((p) => p.steps.some((s) => s.id === value));
  const [protocolId, setProtocolId] = useState(current?.id ?? '');
  const protocol = sources.find((p) => p.id === protocolId);
  const select = 'h-9 w-full rounded-md border bg-background px-2 text-sm';
  return (
    <div className="space-y-2 rounded-md border bg-muted/40 p-3">
      <p className="text-sm">
        Este paso no se saca. Cuando el combo tiene sus fotos, trae sola la foto de ese paso de cada producto que lo forma, y la cambia si el producto la rehace.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-source-protocol`}>Del protocolo</Label>
          <select
            id={`${idPrefix}-source-protocol`}
            className={select}
            value={protocolId}
            onChange={(e) => {
              setProtocolId(e.target.value);
              onChange(null, '');
            }}
          >
            <option value="">Elegí el protocolo</option>
            {sources.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-source-step`}>La foto del paso</Label>
          <select
            id={`${idPrefix}-source-step`}
            className={select}
            value={value ?? ''}
            disabled={!protocol}
            onChange={(e) => {
              const step = protocol?.steps.find((s) => s.id === e.target.value);
              onChange(step?.id ?? null, step && protocol ? `${protocol.name}: ${step.title}` : '');
            }}
          >
            <option value="">{protocol && protocol.steps.length === 0 ? 'Ese protocolo no tiene pasos de foto' : 'Elegí el paso'}</option>
            {protocol?.steps.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
        </div>
      </div>
      {sources.length === 0 ? <p className="text-xs text-muted-foreground">Todavía no hay otro protocolo del que traer fotos.</p> : null}
    </div>
  );
}

function StepForm({
  idPrefix,
  sources,
  initial,
  saveLabel,
  onSave,
  onCancel,
}: {
  idPrefix: string;
  sources: Sources;
  initial: StepValues;
  saveLabel: string;
  onSave: (v: StepValues) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [values, setValues] = useState(initial);
  const [pending, setPending] = useState(false);
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-title`}>{values.kind === 'CHECK' ? 'Qué hacer' : values.kind === 'PRODUCT' ? 'Cómo se llama el paso' : 'Qué sacar'}</Label>
          <Input
            id={`${idPrefix}-title`}
            value={values.title}
            onChange={(e) => setValues((v) => ({ ...v, title: e.target.value }))}
            placeholder={values.kind === 'CHECK' ? 'Por ejemplo: Limpiar el lugar' : values.kind === 'PRODUCT' ? 'Por ejemplo: Biela, de frente' : 'Por ejemplo: Frente, sobre fondo blanco'}
          />
        </div>
        <div className="space-y-1.5">
          <span className="text-sm font-medium">Es</span>
          <div role="radiogroup" aria-label="Foto, video, sin registro o foto de producto" className="flex flex-wrap overflow-hidden rounded-md border">
            {(['PHOTO', 'VIDEO', 'CHECK', 'PRODUCT'] as const).map((k) => (
              // Un botón común: no depende de cómo cada navegador trata una opción escondida adentro de su etiqueta.
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={values.kind === k}
                onClick={() => setValues((v) => ({ ...v, kind: k }))}
                className={`flex flex-1 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap border-l px-3 py-2 text-sm first:border-l-0 sm:flex-none ${values.kind === k ? 'bg-foreground text-background' : 'bg-background hover:bg-muted'}`}
              >
                <ShootKindIcon kind={k} className="h-4 w-4 pointer-events-none" />
                {SHOOT_KIND_LABEL[k]}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className={values.kind === 'PRODUCT' ? 'hidden' : 'space-y-1.5'}>
        <Label htmlFor={`${idPrefix}-explanation`}>Explicación para el operario</Label>
        <Textarea
          id={`${idPrefix}-explanation`}
          rows={4}
          value={values.explanation}
          onChange={(e) => setValues((v) => ({ ...v, explanation: e.target.value }))}
          placeholder={
            values.kind === 'CHECK'
              ? 'Qué hay que hacer antes de seguir.\nPor ejemplo: pasar un trapo por la mesa y sacar todo lo que no es del producto.'
              : 'Cómo ubicar el producto, la luz, la distancia y qué tiene que verse.\nPor ejemplo: el aro parado, con la marca hacia la cámara, a un palmo.'
          }
        />
      </div>
      {values.kind === 'PRODUCT' ? <SourcePicker idPrefix={idPrefix} sources={sources} value={values.sourceStepId} onChange={(sourceStepId, title) => setValues((v) => ({ ...v, sourceStepId, title: v.title.trim() ? v.title : title }))} /> : null}
      {values.kind === 'PHOTO' ? (
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-editor-notes`}>Indicaciones para el editor</Label>
          <Textarea
            id={`${idPrefix}-editor-notes`}
            rows={3}
            value={values.editorNotes}
            onChange={(e) => setValues((v) => ({ ...v, editorNotes: e.target.value }))}
            placeholder={'Lo que Claude tiene que tener en cuenta al corregir las fotos de este paso.\nPor ejemplo: la caja tiene una cuadrícula blanca; los cuadrados azules son parte de la caja, no agujeros.'}
          />
          <p className="text-xs text-muted-foreground">Claude las recibe en cada foto de este paso, también al procesarla de cero.</p>
        </div>
      ) : null}
      {values.kind === 'VIDEO' ? (
        <>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-editor-notes`}>Indicaciones para el editor</Label>
            <Textarea
              id={`${idPrefix}-editor-notes`}
              rows={3}
              value={values.editorNotes}
              onChange={(e) => setValues((v) => ({ ...v, editorNotes: e.target.value }))}
              placeholder={'Lo que Claude tiene que tener en cuenta al editar los videos de este paso.\nPor ejemplo: la etiqueta de la caja tiene que leerse entera.'}
            />
          </div>
          <MomentsField idPrefix={idPrefix} moments={values.moments} onChange={(moments) => setValues((v) => ({ ...v, moments }))} />
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={values.driveDefault} onChange={(e) => setValues((v) => ({ ...v, driveDefault: e.target.checked }))} />
            <span>
              Usar este paso para los videos copiados al Drive
              <span className="block text-xs text-muted-foreground">
                Hace falta marcar uno cuando el protocolo tiene más de un paso de video. Con uno solo, se usa ese. Al marcar este, se desmarca el otro.
              </span>
            </span>
          </label>
        </>
      ) : null}
      <div className="flex gap-2">
        <Button
          pending={pending}
          disabled={pending || !values.title.trim() || (values.kind === 'PRODUCT' && !values.sourceStepId)}
          onClick={async () => {
            setPending(true);
            await onSave({ ...values, moments: values.kind === 'VIDEO' ? values.moments.filter((m) => m.texto.trim()) : [], driveDefault: values.kind === 'VIDEO' && values.driveDefault, sourceStepId: values.kind === 'PRODUCT' ? values.sourceStepId : null });
            setPending(false);
          }}
        >
          {saveLabel}
        </Button>
        <Button variant="ghost" onClick={onCancel} disabled={pending} access="view">
          Cancelar
        </Button>
      </div>
    </div>
  );
}

function StepRow({ accountSlug, step, n, archived, videoSteps, handle, sources }: { accountSlug: string; step: StepView; n: number; archived: boolean; videoSteps: number; handle: Handle; sources: Sources }) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const readOnly = useReadOnly();
  const { pending, message, setMessage, run } = useRun();
  const busy = pending || progress !== null;

  async function sendIllustration(file: File) {
    const check = illustrationType({ name: file.name, size: file.size });
    if (!check.ok) return setMessage({ kind: 'error', text: check.error });
    setMessage(null);
    setProgress('Subiendo la ilustración…');
    try {
      const start = await startIllustrationUploadAction(accountSlug, step.id, { name: file.name, size: file.size });
      if (!start.ok) throw new Error(start.error);
      const fileId = await uploadToDrive(file, start.uploadUrl, (sent) => setProgress(`Subiendo la ilustración, ${Math.floor((sent / file.size) * 100)} %`));
      setProgress(null);
      await run(() => setIllustrationAction(accountSlug, step.id, fileId), 'Ilustración guardada.');
    } catch (e) {
      setProgress(null);
      setMessage({ kind: 'error', text: e instanceof Error ? e.message : 'No se pudo subir la ilustración.' });
    }
  }

  if (editing) {
    return (
      <div className="px-4 py-4">
        <StepForm
          idPrefix={`step-${step.id}`}
          sources={sources}
          initial={{ title: step.title, kind: step.kind, explanation: step.explanation, editorNotes: step.editorNotes, moments: step.moments, driveDefault: step.driveDefault, sourceStepId: step.source?.stepId ?? null }}
          saveLabel="Guardar"
          onCancel={() => setEditing(false)}
          onSave={async (values) => {
            const r = await run(() => updateStepAction(accountSlug, step.id, values), 'Guardado.');
            if (r) setEditing(false);
            return Boolean(r);
          }}
        />
      </div>
    );
  }

  return (
    <div className="flex gap-1 py-4 pl-1 pr-4">
      {handle({ label: `Arrastrar el paso ${n}, ${step.title}` })}
      <div className="grid min-w-0 flex-1 gap-3 sm:grid-cols-[9rem_1fr_auto]">
      <div className="space-y-1.5">
        {step.illustration ? (
          <a href={step.illustration.href} target="_blank" rel="noopener" className="block overflow-hidden rounded-md border bg-muted">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={step.illustration.href} alt={`Ilustración de ${step.title}`} className="aspect-[4/3] w-full object-contain" />
          </a>
        ) : (
          <div className="flex aspect-[4/3] w-full items-center justify-center rounded-md border border-dashed text-center text-xs text-muted-foreground">
            Sin ilustración
          </div>
        )}
        {!archived ? (
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
            <button type="button" className="inline-flex items-center gap-1 font-medium text-primary hover:underline disabled:opacity-50" disabled={busy || readOnly} onClick={() => input.current?.click()}>
              <ImagePlus className="h-3.5 w-3.5" />
              {step.illustration ? 'Cambiar' : 'Subir ilustración'}
            </button>
            {step.illustration ? (
              <button type="button" className="text-muted-foreground hover:underline disabled:opacity-50" disabled={busy || readOnly} onClick={() => run(() => removeIllustrationAction(accountSlug, step.id), 'Ilustración sacada.')}>
                Sacar
              </button>
            ) : null}
            <input
              ref={input}
              type="file"
              accept={ACCEPT}
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) sendIllustration(f);
              }}
            />
          </div>
        ) : null}
      </div>
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">Paso {n}</span>
          <Badge variant="outline" className="gap-1">
            <ShootKindIcon kind={step.kind} className="h-3 w-3" />
            {SHOOT_KIND_LABEL[step.kind]}
          </Badge>
        </div>
        <p className="font-medium">{step.title}</p>
        {step.kind === 'PRODUCT' ? (
          <p className={`text-sm ${step.source ? 'text-muted-foreground' : 'text-destructive'}`}>
            {step.source
              ? `No se saca: trae la foto «${step.source.title}» del protocolo ${step.source.protocolName}, de cada producto que forma el combo.`
              : 'El paso del que traía la foto ya no está. Editalo y elegí otro.'}
          </p>
        ) : null}
        {step.kind === 'VIDEO' && videoSteps > 1 ? (
          <p className="text-xs text-muted-foreground">{step.driveDefault ? 'Se usa para los videos copiados al Drive.' : 'No se usa para los videos copiados al Drive.'}</p>
        ) : null}
        {step.explanation ? <p className="whitespace-pre-line text-sm text-muted-foreground">{step.explanation}</p> : null}
        {step.kind === 'VIDEO' && step.moments.length > 0 ? (
          <ol className="space-y-0.5 rounded-md bg-muted/60 px-2.5 py-1.5 text-sm">
            <li className="font-medium">Momentos del video, para el editor</li>
            {step.moments.map((m, i) => (
              <li key={i}>
                {i + 1}. {m.texto} <span className="text-muted-foreground">· {MOMENT_LEVEL_LABEL[m.importancia]}</span>
              </li>
            ))}
          </ol>
        ) : null}
        {step.kind !== 'CHECK' && step.editorNotes ? (
          <p className="whitespace-pre-line rounded-md bg-muted/60 px-2.5 py-1.5 text-sm">
            <span className="font-medium">Para el editor: </span>
            {step.editorNotes}
          </p>
        ) : null}
        {progress ? <p className="text-sm text-muted-foreground">{progress}</p> : <Status message={message} />}
      </div>
      {!archived ? (
        <div className="flex flex-wrap items-start gap-1 sm:flex-col sm:items-end">
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setEditing(true)}>
            <Pencil />
            Editar
          </Button>
          {confirming ? (
            <div className="flex items-center gap-1">
              <Button variant="destructive" size="sm" disabled={busy} onClick={() => run(() => removeStepAction(accountSlug, step.id))}>
                Sí, sacar
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirming(false)} access="view">
                No
              </Button>
            </div>
          ) : (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(true)}>
              <Trash2 />
              Sacar paso
            </Button>
          )}
        </div>
      ) : null}
      </div>
    </div>
  );
}
