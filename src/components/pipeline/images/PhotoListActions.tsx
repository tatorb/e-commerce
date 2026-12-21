'use client';

import { useState } from 'react';
import { Archive, FolderInput, Images, Lock, RefreshCcw, Wand2 } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { PHOTO_NOTE_MAX } from '@/domain/photo-steps';
import { StatusText } from '@/components/pipeline/StatusText';
import { useStepAction } from '@/components/pipeline/useStepAction';
import {
  addDrivePhotoAction,
  photoStepsAction,
  addChannelPhotosAction,
  archivePhotoAction,
  redoPhotoFromScratchAction,
  redoUnansweredPhotosAction,
  setPhotoAsIsAction,
} from '@/app/a/[cuenta]/pipeline/image-actions';

// Sumar las fotos que ya están publicadas en el canal.
export function ChannelPhotosButton({
  accountSlug,
  publicationId,
  count,
  channelName,
}: {
  accountSlug: string;
  publicationId: string;
  count: number;
  channelName: string;
}) {
  const { run, pending, status } = useStepAction();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        pending={pending}
        size="sm"
        variant="outline"
        disabled={pending || count === 0}
        onClick={() => run(() => addChannelPhotosAction(accountSlug, publicationId))}
        title={count === 0 ? `El producto no tiene fotos publicadas en ${channelName}.` : undefined}
      >
        <Images className="h-4 w-4" />
        {pending ? 'Bajando…' : `Usar las fotos publicadas${count ? ` (${count})` : ''}`}
      </Button>
      <StatusText status={status} />
    </div>
  );
}

// Sumar una foto que ya viene editada y está en el Drive: se elige el archivo, su paso del protocolo y si va tal cual.
export function DrivePhotoButton({ accountSlug, publicationId }: { accountSlug: string; publicationId: string }) {
  const { run, pending, status } = useStepAction();
  const [open, setOpen] = useState(false);
  const [steps, setSteps] = useState<{ id: string; title: string; protocol: string }[] | null>(null);
  const [file, setFile] = useState('');
  const [stepId, setStepId] = useState('');
  const [asIs, setAsIs] = useState(true);
  const toggle = async () => {
    setOpen((v) => !v);
    if (steps === null) {
      const r = await photoStepsAction(accountSlug, publicationId).catch(() => null);
      setSteps(r && r.ok ? r.steps : []);
    }
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={toggle}>
          <FolderInput className="h-4 w-4" />
          Agregar foto ya editada desde el Drive
        </Button>
        <StatusText status={status} />
      </div>
      {open ? (
        <div className="space-y-3 rounded-md border bg-muted/30 p-3">
          <div className="space-y-1.5">
            <Label htmlFor="drive-photo-file">Link o id del archivo en el Drive</Label>
            <Input id="drive-photo-file" value={file} onChange={(e) => setFile(e.target.value)} placeholder="https://drive.google.com/file/d/…" />
            <p className="text-xs text-muted-foreground">Si no está en Originales del producto, se copia ahí. El archivo de origen no se toca.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="drive-photo-step">Paso del protocolo</Label>
            <select
              id="drive-photo-step"
              className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              value={stepId}
              onChange={(e) => setStepId(e.target.value)}
            >
              <option value="">{steps === null ? 'Cargando los pasos…' : 'Sin paso, o el que diga el nombre del archivo'}</option>
              {(steps ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.protocol} · {s.title}
                </option>
              ))}
            </select>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={asIs} onChange={(e) => setAsIs(e.target.checked)} />
            Usarla tal cual, sin pasar por la Mac
          </label>
          <Button
            size="sm"
            pending={pending}
            disabled={pending || !file.trim()}
            onClick={() =>
              run(async () => {
                const r = await addDrivePhotoAction(accountSlug, publicationId, { file, stepId: stepId || null, asIs });
                if (r.ok) setFile('');
                return r;
              })
            }
          >
            Agregar
          </Button>
        </div>
      ) : null}
    </div>
  );
}

// Sacar una foto de la lista. El original queda guardado.
export function ArchivePhotoButton({ accountSlug, editId }: { accountSlug: string; editId: string }) {
  const { run, pending, status } = useStepAction();
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2">
      {confirming ? (
        <>
          <span className="text-sm">¿La sacás? El original queda guardado.</span>
          <Button size="sm" variant="destructive" pending={pending} disabled={pending} onClick={() => run(() => archivePhotoAction(accountSlug, editId))}>
            Sacar
          </Button>
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirming(false)}>
            Cancelar
          </Button>
        </>
      ) : (
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirming(true)}>
          <Archive className="h-4 w-4" />
          Sacar de la lista
        </Button>
      )}
      <StatusText status={status} />
    </div>
  );
}

// Usar el original tal cual, porque ya viene editado, o volver a corregirlo en la Mac.
export function AsIsButton({
  accountSlug,
  publicationId,
  editId,
  asIs,
  problem,
}: {
  accountSlug: string;
  publicationId: string;
  editId: string;
  asIs: boolean;
  // Por qué el canal no la acepta tal cual, si es el caso.
  problem: string | null;
}) {
  const { run, pending, status } = useStepAction();
  const [confirming, setConfirming] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  if (asIs) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" pending={pending} disabled={pending} onClick={() => run(() => setPhotoAsIsAction(accountSlug, publicationId, editId, false))}>
          <Wand2 className="h-4 w-4" />
          Corregirla en la Mac
        </Button>
        <StatusText status={status} />
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      {confirming ? (
        <>
          <span className="text-sm">¿La usás tal cual? Si la Mac la estaba corrigiendo, se corta.</span>
          <Button
            size="sm"
            pending={pending}
            disabled={pending}
            onClick={() => run(() => setPhotoAsIsAction(accountSlug, publicationId, editId, true), () => setConfirming(false))}
          >
            Usar tal cual
          </Button>
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirming(false)}>
            Cancelar
          </Button>
        </>
      ) : (
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => (problem ? setWhy(problem) : setConfirming(true))}>
          <Lock className="h-4 w-4" />
          Usar el original tal cual
        </Button>
      )}
      {why ? <span className="text-sm text-destructive">{why}</span> : null}
      <StatusText status={status} />
    </div>
  );
}

// Procesar una foto de cero, como recién llegada: Claude vuelve a proponer todos
// los ajustes. Se le puede dejar una indicación que recibe solo esta vez.
export function FromScratchButton({ accountSlug, editId, missed }: { accountSlug: string; editId: string; missed: boolean }) {
  const { run, pending, status } = useStepAction();
  const [confirming, setConfirming] = useState(false);
  const [note, setNote] = useState('');
  const close = () => {
    setConfirming(false);
    setNote('');
  };
  return (
    <div className={confirming ? 'w-full space-y-2 rounded-md border p-3' : 'flex flex-wrap items-center gap-2'}>
      {confirming ? (
        <>
          <p className="text-sm">¿La procesás de cero? Se pierden los valores que cambiaste y el giro, y Claude vuelve a cobrar.</p>
          <div className="space-y-1.5">
            <Label htmlFor={`nota-${editId}`}>Indicación para Claude, solo para esta vez (opcional)</Label>
            <Textarea
              id={`nota-${editId}`}
              rows={2}
              maxLength={PHOTO_NOTE_MAX}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Por ejemplo: los cuadrados de la caja son parte del dibujo, no los borres. Apagá la segunda pasada."
            />
            <p className="text-xs text-muted-foreground">La recibe en esta corrida de esta foto, por encima de las indicaciones del protocolo.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" pending={pending} disabled={pending} onClick={() => run(() => redoPhotoFromScratchAction(accountSlug, editId, note), close)}>
              Procesar de cero
            </Button>
            <Button size="sm" variant="ghost" disabled={pending} onClick={close}>
              Cancelar
            </Button>
          </div>
        </>
      ) : (
        <Button size="sm" variant={missed ? 'outline' : 'ghost'} disabled={pending} onClick={() => setConfirming(true)}>
          <RefreshCcw className="h-4 w-4" />
          Procesar de cero
        </Button>
      )}
      <StatusText status={status} />
    </div>
  );
}

// Procesar de cero, de una vez, las fotos del producto en que Claude no respondió.
export function RedoUnansweredButton({ accountSlug, publicationId, count }: { accountSlug: string; publicationId: string; count: number }) {
  const { run, pending, status } = useStepAction();
  const [confirming, setConfirming] = useState(false);
  const what = count === 1 ? 'la foto' : `las ${count} fotos`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {confirming ? (
        <>
          <span className="text-sm">¿Procesás de cero {what}? Se pierden los valores que cambiaste y el giro, y Claude vuelve a cobrar.</span>
          <Button size="sm" pending={pending} disabled={pending} onClick={() => run(() => redoUnansweredPhotosAction(accountSlug, publicationId), () => setConfirming(false))}>
            Procesar de cero
          </Button>
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirming(false)}>
            Cancelar
          </Button>
        </>
      ) : (
        <Button size="sm" variant="outline" disabled={pending} onClick={() => setConfirming(true)}>
          <RefreshCcw className="h-4 w-4" />
          Procesar de cero {count === 1 ? 'la foto' : `las ${count}`}
        </Button>
      )}
      <StatusText status={status} />
    </div>
  );
}
