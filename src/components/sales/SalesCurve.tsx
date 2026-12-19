'use client';

import { useState } from 'react';
import type { SalesPoint } from '@/domain/sales';
import { cn } from '@/lib/utils/cn';
import { formatPrice } from '@/domain/money';

const money = (n: number) => formatPrice(n, 'ARS');

// La curva de lo vendido en el período elegido, con la del período anterior superpuesta:
// el primer día de uno contra el primer día del otro. Se puede ver por monto o por cantidad
// de ventas. Al pasar el mouse por un día, el navegador muestra sus dos cifras.

type Metric = 'monto' | 'cantidad';
const METRICS: { value: Metric; label: string }[] = [
  { value: 'monto', label: 'Monto' },
  { value: 'cantidad', label: 'Cantidad' },
];

const W = 1000;
const H = 220;
const PAD = 6;

/** Un número redondo por encima del máximo, para que la curva no toque el borde. */
function ceiling(max: number): number {
  if (max <= 0) return 1;
  const step = 10 ** Math.floor(Math.log10(max));
  return Math.ceil(max / (step / 2)) * (step / 2);
}

function path(points: number[], slots: number, top: number): string {
  const x = (i: number) => (slots <= 1 ? W / 2 : PAD + (i * (W - 2 * PAD)) / (slots - 1));
  const y = (v: number) => H - PAD - (v / top) * (H - 2 * PAD);
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p).toFixed(1)}`).join(' ');
}

export function SalesCurve({ current, previous, label, previousLabel }: { current: SalesPoint[]; previous: SalesPoint[]; label: string; previousLabel: string }) {
  const [metric, setMetric] = useState<Metric>('monto');
  const slots = Math.max(current.length, previous.length);
  if (slots === 0) return null;
  const byCount = metric === 'cantidad';
  const of = (p: SalesPoint) => (byCount ? p.count : p.sold);
  const sales = (n: number) => `${n.toLocaleString('es-AR')} ${n === 1 ? 'venta' : 'ventas'}`;
  // La cifra como se muestra: en plata, o en ventas. En el eje, la cantidad va sin la palabra.
  const show = (n: number) => (byCount ? sales(n) : money(n));
  const axis = (n: number) => (byCount ? n.toLocaleString('es-AR') : money(n));
  // Por cantidad el eje va en enteros: el medio tiene que ser un número de ventas.
  const max = Math.max(...current.map(of), ...previous.map(of));
  const top = byCount ? Math.max(2, Math.ceil(ceiling(max) / 2) * 2) : ceiling(max);
  const total = (list: SalesPoint[]) => list.reduce((s, p) => s + of(p), 0);
  const monthly = current[0]?.key.length === 7;
  const marks = [0, Math.floor((slots - 1) / 2), slots - 1].filter((i, at, list) => list.indexOf(i) === at);
  const band = W / slots;
  return (
    <figure className="min-w-0 space-y-2">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="flex flex-wrap items-center gap-3">
          <span className="text-sm font-medium">{byCount ? 'Ventas' : 'Vendido'} por {monthly ? 'mes' : 'día'}</span>
          <span role="radiogroup" aria-label="Qué muestra el gráfico" className="inline-flex rounded-md border bg-muted/40 p-0.5 text-xs">
            {METRICS.map((m) => (
              <button
                key={m.value}
                type="button"
                role="radio"
                aria-checked={metric === m.value}
                onClick={() => setMetric(m.value)}
                className={cn('rounded px-2.5 py-1 font-medium transition-colors', metric === m.value ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}
              >
                {m.label}
              </button>
            ))}
          </span>
        </span>
        <span className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-5 rounded bg-primary" aria-hidden />
            {label}: <strong className="font-semibold tabular-nums text-foreground">{show(total(current))}</strong>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-5 border-t-2 border-dashed border-muted-foreground/60" aria-hidden />
            {previousLabel}: <strong className="font-semibold tabular-nums text-foreground">{show(total(previous))}</strong>
          </span>
        </span>
      </figcaption>
      <div className="flex gap-2">
        <div className="flex h-40 flex-col justify-between text-right text-[11px] leading-none tabular-nums text-muted-foreground sm:h-48">
          <span>{axis(top)}</span>
          <span>{axis(top / 2)}</span>
          <span>{axis(0)}</span>
        </div>
        <div className="min-w-0 flex-1">
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-40 w-full sm:h-48" role="img" aria-label={`${byCount ? 'Las ventas' : 'Lo vendido'} por ${monthly ? 'mes' : 'día'}: ${label} contra ${previousLabel}.`}>
            {[0, 0.5, 1].map((f) => (
              <line key={f} x1={0} x2={W} y1={PAD + f * (H - 2 * PAD)} y2={PAD + f * (H - 2 * PAD)} className="stroke-border" strokeWidth={1} vectorEffect="non-scaling-stroke" />
            ))}
            <path d={path(previous.map(of), slots, top)} fill="none" className="stroke-muted-foreground/60" strokeWidth={2} strokeDasharray="6 5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            <path d={path(current.map(of), slots, top)} fill="none" className="stroke-primary" strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            {/* Con un solo día no hay línea que dibujar: van los dos puntos. */}
            {slots === 1
              ? [
                  { p: previous[0], cls: 'stroke-muted-foreground/60' },
                  { p: current[0], cls: 'stroke-primary' },
                ].map(({ p, cls }, i) =>
                  // Un trazo sin largo y con punta redonda: un punto que no se deforma al estirar el dibujo.
                  p ? <path key={i} d={`M${W / 2 + (i === 0 ? -16 : 16)},${(H - PAD - (of(p) / top) * (H - 2 * PAD)).toFixed(1)} h0.01`} fill="none" className={cls} strokeWidth={12} strokeLinecap="round" vectorEffect="non-scaling-stroke" /> : null,
                )
              : null}
            {/* Una franja por día: al pasar el mouse, sus dos cifras. */}
            {Array.from({ length: slots }, (_, i) => {
              const now = current[i];
              const was = previous[i];
              return (
                <rect key={i} x={i * band} y={0} width={band} height={H} className="fill-transparent hover:fill-foreground/5">
                  <title>
                    {[now ? `${now.label}: ${money(now.sold)}, ${sales(now.count)}` : null, was ? `Antes, ${was.label}: ${money(was.sold)}, ${sales(was.count)}` : null].filter(Boolean).join('\n')}
                  </title>
                </rect>
              );
            })}
          </svg>
          <div className="relative mt-1 h-4 text-[11px] tabular-nums text-muted-foreground">
            {marks.map((i) => (
              <span key={i} className="absolute whitespace-nowrap" style={i === 0 ? { left: 0 } : i === slots - 1 ? { right: 0 } : { left: '50%', transform: 'translateX(-50%)' }}>
                {current[i]?.label ?? previous[i]?.label}
              </span>
            ))}
          </div>
        </div>
      </div>
    </figure>
  );
}
