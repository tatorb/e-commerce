import { NextResponse } from 'next/server';
import { can } from '@/domain/access';
import { getCurrentUser } from '@/lib/auth/session';
import { claimCompetitorRead, CompetitorReadError, pauseBefore, READ_PAUSE_MS, receiveCompetitorPage, type ReadStep } from '@/lib/competitor-read';
import { prisma } from '@/lib/db';
import { visibleAccounts } from '@/lib/queries/accounts';

// La lectura de competencia desde el navegador, para la extensión de Chrome. La extensión
// pregunta con la sesión de la persona: GET toma la lectura pedida más vieja de las cuentas
// que ve y devuelve qué página abrir; POST manda el HTML de esa página, o que apareció un
// captcha, y recibe la página siguiente. La app lee el HTML: la extensión no interpreta nada.

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const headers = { 'Cache-Control': 'no-store' };
const none = (status: number, error: string) => NextResponse.json({ error }, { status, headers });
// Una página de Mercado Libre pesa entre 1 y 3 MB: más que eso no es una página de publicación.
const MAX_HTML = 4_000_000;

async function reader() {
  const user = await getCurrentUser();
  if (!user) return null;
  return can(user.access, ['pipeline', 'productos'], 'write') ? user : null;
}

// La pausa antes de abrir cada página la decide la app: corta entre páginas, larga entre una búsqueda y la otra.
const stepOut = (id: string, step: ReadStep) => ({ lectura: id, paso: { clave: step.key, tipo: step.kind, url: step.url }, pausa_ms: pauseBefore(step) });

export async function GET() {
  const user = await reader();
  if (!user) return none(401, 'Hace falta la sesión de la app, con permiso para trabajar el pipeline.');
  const accounts = await visibleAccounts(user.access);
  const job = await claimCompetitorRead(prisma, { accountIds: accounts.map((a) => a.id) });
  return NextResponse.json(job ? stepOut(job.id, job.step) : { lectura: null, pausa_ms: READ_PAUSE_MS }, { headers });
}

export async function POST(req: Request) {
  const user = await reader();
  if (!user) return none(401, 'Hace falta la sesión de la app, con permiso para trabajar el pipeline.');
  let body: { lectura?: unknown; clave?: unknown; html?: unknown; captcha?: unknown; error?: unknown };
  try {
    body = await req.json();
  } catch {
    return none(400, 'Pedido inválido.');
  }
  if (typeof body.lectura !== 'string' || typeof body.clave !== 'string') return none(400, 'Pedido inválido.');
  const html = typeof body.html === 'string' ? body.html.slice(0, MAX_HTML) : null;
  const accounts = await visibleAccounts(user.access);
  try {
    const r = await receiveCompetitorPage(prisma, {
      accountIds: accounts.map((a) => a.id),
      readId: body.lectura,
      key: body.clave,
      html,
      captcha: body.captcha === true,
      error: typeof body.error === 'string' ? body.error : null,
    });
    // en_pausa: apareció un captcha. La lectura no se pierde: cuando la persona lo resuelve, la extensión manda esa misma página y sigue.
    return NextResponse.json(r.step ? stepOut(body.lectura, r.step) : { lectura: body.lectura, paso: null, terminada: r.done, frenada: r.stopped, en_pausa: r.paused === true }, { headers });
  } catch (e) {
    if (e instanceof CompetitorReadError) return none(404, e.message);
    throw e;
  }
}
