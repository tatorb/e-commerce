import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { serverReadDeps, serverReadPass } from '@/lib/competitor-read';
import { prisma } from '@/lib/db';

// La cola de lecturas de competencia que Mercado Libre le frenó al servidor de la app. Cada diez minutos toma la
// más vieja y lee una búsqueda entera, con pausas entre páginas. Si Mercado Libre frena de nuevo, espera casi una
// hora antes de insistir. Cuando una lectura termina, le avisa a quien la pidió. La llama el cron, con CRON_SECRET.

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const digest = (s: string) => createHash('sha256').update(s).digest();

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: 'Falta configurar CRON_SECRET.' }, { status: 503 });
  if (!timingSafeEqual(digest(request.headers.get('authorization') ?? ''), digest(`Bearer ${secret}`))) return NextResponse.json({ error: 'No autorizado.' }, { status: 401 });
  const r = await serverReadPass(prisma, serverReadDeps(prisma), { budgetMs: 42_000 });
  return NextResponse.json(r ? { lectura: r.id, paginas: r.pages, resultado: r.outcome } : { lectura: null }, { headers: { 'Cache-Control': 'no-store' } });
}
