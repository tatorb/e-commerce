import { publicAppUrl } from '@/lib/public-url';

// Le pide a la app que corra la pasada de promociones ahora, sin esperar el
// resultado: la pasada corre aparte y sigue sola hasta terminar. Se usa al
// soltar el freno, cuando una herramienta dejó cambios sin mandar y desde la
// tarea programada. Sin CRON_SECRET no hace nada.

// Cuánto se espera a que el pedido salga. La respuesta no se espera.
const SEND_MS = 2_000;

export async function kickPromotions(args: { hop?: number; trigger: string; origin?: string }): Promise<boolean> {
  const secret = process.env.CRON_SECRET;
  if (!secret || process.env.NODE_ENV === 'test') return false;
  const url = `${args.origin ?? publicAppUrl()}/api/promociones?vuelta=${args.hop ?? 0}&pedido=${encodeURIComponent(args.trigger)}`;
  try {
    await fetch(url, { headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(SEND_MS), cache: 'no-store' });
  } catch {
    // Lo normal: se corta la espera y la pasada sigue corriendo del otro lado.
  }
  return true;
}
