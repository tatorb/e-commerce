import type { SalesPoint } from '@/domain/sales';
import { formatPrice } from '@/domain/money';

const money = (n: number) => formatPrice(n, 'ARS');

// La curva de lo vendido en el período elegido, con la del período anterior superpuesta:
// el primer día de uno contra el primer día del otro. Es un dibujo, sin nada que cargar en
// el navegador: al pasar el mouse por un día, el navegador muestra sus dos cifras.

const W = 1000;
const H = 220;
const PAD = 6;

/** Un número redondo por encima del máximo, para que la curva no toque el borde. */
function ceiling(max: number): number {
  if (max <= 0) return 1;
  const step = 10 ** Math.floor(Math.log10(max));
  return Math.ceil(max / (step / 2)) * (step / 2);
}

function path(points: SalesPoint[], slots: number, top: number): string {
  const x = (i: number) => (slots <= 1 ? W / 2 : PAD + (i * (W - 2 * PAD)) / (slots - 1));
  const y = (v: number) => H - PAD - (v / top) * (H - 2 * PAD);
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.sold).toFixed(1)}`).join(' ');
}

export function SalesCurve({ current, previous, label, previousLabel }: { current: SalesPoint[]; previous: SalesPoint[]; label: string; previousLabel: string }) {
  const slots = Math.max(current.length, previous.length);
  if (slots === 0) return null;
  const top = ceiling(Math.max(...current.map((p) => p.sold), ...previous.map((p) => p.sold)));
  const total = (list: SalesPoint[]) => list.reduce((s, p) => s + p.sold, 0);
  const sales = (n: number) => `${n} ${n === 1 ? 'venta' : 'ventas'}`;
  const monthly = current[0]?.key.length === 7;
  const marks = [0, Math.floor((slots - 1) / 2), slots - 1].filter((i, at, list) => list.indexOf(i) === at);
  const band = W / slots;
  return (
    <figure className="min-w-0 space-y-2">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="text-sm font-medium">Vendido por {monthly ? 'mes' : 'día'}</span>
        <span className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-5 rounded bg-primary" aria-hidden />
            {label}: <strong className="font-semibold tabular-nums text-foreground">{money(total(current))}</strong>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-5 border-t-2 border-dashed border-muted-foreground/60" aria-hidden />
            {previousLabel}: <strong className="font-semibold tabular-nums text-foreground">{money(total(previous))}</strong>
          </span>
        </span>
      </figcaption>
      <div className="flex gap-2">
        <div className="flex h-40 flex-col justify-between text-right text-[11px] leading-none tabular-nums text-muted-foreground sm:h-48">
          <span>{money(top)}</span>
          <span>{money(top / 2)}</span>
          <span>{money(0)}</span>
        </div>
        <div className="min-w-0 flex-1">
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-40 w-full sm:h-48" role="img" aria-label={`Lo vendido por ${monthly ? 'mes' : 'día'}: ${label} contra ${previousLabel}.`}>
            {[0, 0.5, 1].map((f) => (
              <line key={f} x1={0} x2={W} y1={PAD + f * (H - 2 * PAD)} y2={PAD + f * (H - 2 * PAD)} className="stroke-border" strokeWidth={1} vectorEffect="non-scaling-stroke" />
            ))}
            <path d={path(previous, slots, top)} fill="none" className="stroke-muted-foreground/60" strokeWidth={2} strokeDasharray="6 5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            <path d={path(current, slots, top)} fill="none" className="stroke-primary" strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            {/* Con un solo día no hay línea que dibujar: van los dos puntos. */}
            {slots === 1
              ? [
                  { p: previous[0], cls: 'stroke-muted-foreground/60' },
                  { p: current[0], cls: 'stroke-primary' },
                ].map(({ p, cls }, i) =>
                  // Un trazo sin largo y con punta redonda: un punto que no se deforma al estirar el dibujo.
                  p ? <path key={i} d={`M${W / 2 + (i === 0 ? -16 : 16)},${(H - PAD - (p.sold / top) * (H - 2 * PAD)).toFixed(1)} h0.01`} fill="none" className={cls} strokeWidth={12} strokeLinecap="round" vectorEffect="non-scaling-stroke" /> : null,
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
