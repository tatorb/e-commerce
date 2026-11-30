'use client';

import { BAND } from '@/components/ui/band';
import { usePageHeaderHeight } from '@/components/dashboard/use-page-header-height';
import { useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Upload, X } from 'lucide-react';
import { useReadOnly } from '@/components/access/AccessProvider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { PipelineBadge } from '@/components/stages/StageBadge';
import { FACE_FIELD_LABEL } from '@/domain/channel-sync';
import { titleOrUntitled } from '@/domain/publication-title';
import type { ToPushRow } from '@/lib/queries/sync';
import { plural } from '@/lib/format';
import { cn } from '@/lib/utils/cn';
import { pushDraftsAction } from '@/app/a/[cuenta]/publicaciones/sync-actions';
import { cancelCampaignAction } from '@/app/a/[cuenta]/pipeline/price-actions';

// Por subir: todas las publicaciones con cambios de la app que todavía no
// están en el canal, vengan del pipeline o de un cambio suelto. Se suben de a
// una o varias juntas; las que tienen datos para elegir se resuelven antes en
// su página.

type Outcome = { kind: 'ok' | 'error'; text: string };

const labels = (fields: ToPushRow['draft']) => fields.map((f) => FACE_FIELD_LABEL[f].toLowerCase()).join(', ');

export function ToPushList({ accountSlug, rows }: { accountSlug: string; rows: ToPushRow[] }) {
  const router = useRouter();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const headerTop = usePageHeaderHeight();
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const stop = useRef(false);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const readOnly = useReadOnly('subir');

  // Saca el pedido de Por subir sin mandarlo: en el canal no cambia nada.
  async function cancel(rowId: string, requestId: string) {
    setCancelling(requestId);
    const r = await cancelCampaignAction(accountSlug, requestId).catch(() => null);
    setCancelling(null);
    if (!r || !r.ok) setOutcomes((prev) => ({ ...prev, [rowId]: { kind: 'error', text: r ? r.error : 'Se cortó la conexión con la app.' } }));
    else router.refresh();
  }
  const canPushRow = (r: ToPushRow) => !r.blocked && (r.draft.length > 0 || r.campaigns.length > 0 || r.sku !== null);
  const pushable = rows.filter(canPushRow);

  async function push(ids: string[]) {
    stop.current = false;
    setProgress({ done: 0, total: ids.length });
    for (let i = 0; i < ids.length && !stop.current; i++) {
      const r = await pushDraftsAction(accountSlug, ids[i]).catch(() => null);
      const campaignsFailed = r && r.ok ? r.campaigns.filter((c) => !c.ok) : [];
      const campaignsDone = r && r.ok ? r.campaigns.filter((c) => c.ok) : [];
      const done = [
        r && r.ok && r.sent.length > 0 ? labels(r.sent) : null,
        ...campaignsDone.map((c) => `${c.action === 'join' ? 'se sumó a' : 'salió de'} ${c.name}`),
        r && r.ok && r.sku?.ok ? `SKU ${r.sku.sku}` : null,
      ].filter(Boolean);
      const skuFailed = r && r.ok && r.sku && !r.sku.ok ? `SKU ${r.sku.sku}: ${r.sku.message}` : null;
      const outcome: Outcome = !r
        ? { kind: 'error', text: 'Se cortó la conexión con la app.' }
        : !r.ok
          ? { kind: 'error', text: r.error }
          : r.rejected.length > 0 || campaignsFailed.length > 0 || skuFailed
            ? {
                kind: 'error',
                text: [...r.rejected.map((x) => `${FACE_FIELD_LABEL[x.field]}: ${x.message}`), ...campaignsFailed.map((c) => `${c.name}: ${c.message}`), ...(skuFailed ? [skuFailed] : [])].join(' '),
              }
            : { kind: 'ok', text: `Subido: ${done.join(', ')}.` };
      setOutcomes((prev) => ({ ...prev, [ids[i]]: outcome }));
      setProgress({ done: i + 1, total: ids.length });
    }
    setProgress(null);
    setSelected(new Set());
    router.refresh();
  }

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const chosen = [...selected];

  return (
    // overflow-clip y no hidden: con hidden, la primera fila no queda fija al bajar.
    <div className="overflow-clip rounded-2xl border bg-card shadow-card">
      {/* La primera fila queda fija debajo del encabezado de la página. */}
      <div className="sticky z-10 bg-card" style={{ top: headerTop }}>
        <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-3 text-sm', BAND)}>
          <input
            type="checkbox"
            aria-label="Elegir todas las que se pueden subir"
            className="h-4 w-4 accent-[hsl(var(--primary))]"
            checked={pushable.length > 0 && chosen.length === pushable.length}
            disabled={pushable.length === 0 || progress !== null}
            onChange={(e) => setSelected(new Set(e.target.checked ? pushable.map((r) => r.id) : []))}
          />
          <span className="text-muted-foreground">
            {chosen.length > 0 ? `${plural(chosen.length, 'elegida', 'elegidas')}` : `${plural(rows.length, 'publicación', 'publicaciones')} con cambios`}
          </span>
          <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
            {progress ? (
              <>
                <span className="tabular-nums text-muted-foreground" aria-live="polite">
                  Subiendo {progress.done} de {progress.total}
                </span>
                <Button access="subir" size="sm" variant="ghost" onClick={() => (stop.current = true)}>
                  Parar
                </Button>
              </>
            ) : null}
            <Button access="subir" size="sm" disabled={chosen.length === 0 || progress !== null} pending={progress !== null} onClick={() => push(chosen)}>
              <Upload />
              Subir las elegidas{chosen.length > 0 ? ` (${chosen.length})` : ''}
            </Button>
          </div>
        </div>
      </div>

      <ul className="divide-y">
        {rows.map((row) => {
          const outcome = outcomes[row.id];
          const canPush = canPushRow(row);
          return (
            <li key={row.id} className="flex gap-3 px-4 py-3">
              <input
                type="checkbox"
                aria-label={`Elegir ${titleOrUntitled(row.title)}`}
                className="mt-1 h-4 w-4 accent-[hsl(var(--primary))] disabled:opacity-30"
                checked={selected.has(row.id)}
                disabled={!canPush || progress !== null}
                onChange={(e) => toggle(row.id, e.target.checked)}
              />
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <Link href={`/a/${accountSlug}/publicaciones/${row.id}?cara=borrador`} className="font-medium hover:underline">
                      {titleOrUntitled(row.title)}
                    </Link>
                    <p className="text-xs text-muted-foreground">
                      {row.externalId ?? 'Sin publicar'} · {row.storeName}
                    </p>
                  </div>
                  <PipelineBadge state={row.pipeline} />
                </div>
                <div className="flex flex-wrap gap-1.5 text-xs">
                  {row.titleAlert ? <Badge variant="destructive">{row.titleAlert}</Badge> : null}
                  {row.draft.length > 0 ? <Badge variant="secondary">Sin subir: {labels(row.draft)}</Badge> : null}
                  {row.choose.length > 0 ? <Badge variant="destructive">Para elegir: {labels(row.choose)}</Badge> : null}
                  {row.sku ? <Badge variant="secondary">SKU de la medida: {row.sku}</Badge> : null}
                  {row.campaigns.map((c) => (
                    <Badge key={c.id} variant="secondary" className="gap-1">
                      Campaña: {c.text.charAt(0).toLowerCase() + c.text.slice(1)}
                      {readOnly ? null : <button
                        type="button"
                        className="-mr-1 rounded-full p-0.5 hover:bg-foreground/10 disabled:opacity-40"
                        aria-label={`Sacar de Por subir: ${c.text}`}
                        title="Sacar de Por subir sin mandarlo"
                        disabled={progress !== null || cancelling !== null}
                        onClick={() => cancel(row.id, c.id)}
                      >
                        <X className="h-3 w-3" />
                      </button>}
                    </Badge>
                  ))}
                </div>
                {row.ficha.length > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    De la ficha: {row.ficha.map((f) => `${f.label} ${f.from ? `«${f.from}»` : 'vacío'} → ${f.to === null ? 'se borra, la ficha lo tiene vacío' : `«${f.to}»`}`).join(', ')}
                  </p>
                ) : null}
                {row.campaigns
                  .filter((c) => c.rejection)
                  .map((c) => (
                    <p key={c.id} className="text-sm text-destructive">
                      Campaña: {c.rejection}
                    </p>
                  ))}
                {row.rejected.map((r) => (
                  <p key={r.field} className="text-sm text-destructive">
                    {FACE_FIELD_LABEL[r.field]}: {r.message}
                  </p>
                ))}
                {row.blocked ? <p className="text-xs text-muted-foreground">{row.blocked}</p> : null}
                {outcome ? <p className={cn('text-sm', outcome.kind === 'error' ? 'text-destructive' : 'text-foreground')}>{outcome.text}</p> : null}
              </div>
              <div className="flex shrink-0 flex-col items-end gap-2">
                {canPush ? (
                  <Button access="subir" size="sm" variant="outline" disabled={progress !== null} onClick={() => push([row.id])}>
                    Subir
                  </Button>
                ) : (
                  <Button size="sm" variant="ghost" asChild>
                    <Link href={`/a/${accountSlug}/publicaciones/${row.id}?cara=borrador`}>{row.choose.length > 0 ? 'Elegir' : 'Ver'}</Link>
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
