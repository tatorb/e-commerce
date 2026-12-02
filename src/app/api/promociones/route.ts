import { createHash, timingSafeEqual } from 'node:crypto';
import { after, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { kickPromotions } from '@/lib/promo/kick';
import { promotionsPass } from '@/lib/promo/run';

// La pasada automática de promociones, con su propio tiempo: prende y apaga
// las ofertas que tocan, lee las invitaciones del canal, rearma almanaques y
// mide. Cada pedido hace lo que entra en su tiempo y, si quedó algo, se pide
// a sí misma la vuelta siguiente: así sigue sola hasta terminar, sin depender
// de cada cuánto la llamen. Vercel le corta esa cadena a las pocas vueltas,
// así que además la sostiene la tarea de GitHub
// (.github/workflows/promociones.yml), que pide una vuelta tras otra mientras
// quede algo. La llaman también Vercel varias veces por día (vercel.json), la
// tarea de cada hora, y la app al soltar el freno o cuando una herramienta
// dejó cambios sin mandar. Va con la clave CRON_SECRET.

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Cuatro minutos de trabajo por pedido, bien por debajo de los cinco que dura: con muchos cambios pendientes
// entran varias decenas por vuelta. Una oferta que se está mandando cuando se acaba el tiempo termina igual.
const BUDGET_MS = 240_000;
// Cuántas vueltas seguidas como mucho: alrededor de una hora. Lo que quede lo sigue el pedido siguiente.
const MAX_HOPS = 15;

const digest = (s: string) => createHash('sha256').update(s).digest();

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: 'Falta configurar CRON_SECRET.' }, { status: 503 });
  if (!timingSafeEqual(digest(request.headers.get('authorization') ?? ''), digest(`Bearer ${secret}`))) return NextResponse.json({ error: 'No autorizado.' }, { status: 401 });
  const url = new URL(request.url);
  const hop = Math.max(0, Number(url.searchParams.get('vuelta')) || 0);
  const trigger = (url.searchParams.get('pedido') ?? 'programada').slice(0, 40);
  const pass = await promotionsPass(prisma, { budgetMs: BUDGET_MS, trigger: hop > 0 ? `${trigger}, vuelta ${hop + 1}` : trigger });
  // Quedó algo: la vuelta siguiente arranca sola. Si otra corrida está en curso, sigue ella.
  const again = pass.pending && !pass.busy && hop + 1 < MAX_HOPS;
  if (again) after(() => kickPromotions({ hop: hop + 1, trigger, origin: url.origin }));
  return NextResponse.json({ ...pass, sigue_sola: again });
}
