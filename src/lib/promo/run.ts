import type { PrismaClient } from '@/generated/prisma/client';
import { applyDue } from './apply';
import { classifyAccount } from './classify';
import { measureDue } from './measure';
import { evaluateProduct, generatePlan, replanChangedPrices } from './plan';
import { loadProductPromo } from './product';
import { loadPromoSettings } from './settings';
import { sweepInvitations } from './sweep';

// La pasada automática de promociones, con la lectura de cada hora: lee las
// invitaciones del canal, reclasifica y rearma el almanaque cuando toca, y,
// si la cuenta lo tiene prendido, prende y apaga las ofertas del día y mide
// las que cumplieron su plazo. Cada parte usa su tiempo y sigue en la vuelta
// siguiente. Solo corre en las cuentas que ya usan Promociones. Primero va
// lo que hay que prender y apagar, que es lo que apura: lo demás usa el
// tiempo que queda. Cada corrida queda anotada, haya hecho algo o no, y
// mientras una está en curso no arranca otra en la misma cuenta.

type Db = PrismaClient;

const DAY = 86_400_000;
const HOUR = 3_600_000;
// Las invitaciones se releen enteras cada tantas horas.
const SWEEP_EVERY_MS = 6 * HOUR;
// Una corrida que no cerró en este tiempo se da por cortada: ya no frena a las siguientes.
// Una corrida dura hasta unos 4 minutos y medio: pasado eso sin cerrar, se cortó.
const RUN_STALE_MS = 330_000;
// De cada corrida, la parte del tiempo que se reserva para leer invitaciones, armar almanaques y medir.
const REST_SHARE = 0.25;
// Cuánto de cada vuelta se usa, como mucho, en rearmar almanaques por un cambio de precio.
const REPLAN_MS = 6_000;
// Reclasificar la cuenta entera es largo: solo arranca con este tiempo por delante, en una vuelta sin ofertas esperando.
const CLASSIFY_NEEDS_MS = 25_000;
// Las corridas se guardan estos días.
const KEEP_RUNS_MS = 30 * DAY;

export type PromotionsPass = { pending: boolean; busy: boolean; accounts: number; swept: number; planned: number; applied: number; failed: number; measured: number };

export async function promotionsPass(db: Db, args: { budgetMs: number; trigger?: string; now?: Date }): Promise<PromotionsPass> {
  const now = args.now ?? new Date();
  const started = Date.now();
  const left = () => Math.max(0, args.budgetMs - (Date.now() - started));
  const out: PromotionsPass = { pending: false, busy: false, accounts: 0, swept: 0, planned: 0, applied: 0, failed: 0, measured: 0 };
  const accounts = await db.promotionSettings.findMany({ select: { accountId: true, sweep: true, sweptAt: true } });
  for (const a of accounts) {
    if (left() <= 0) {
      out.pending = true;
      break;
    }
    // Otra corrida de esta cuenta en curso: esta no hace nada, la otra sigue.
    const stale = new Date(Date.now() - RUN_STALE_MS);
    const running = await db.promotionRun.findFirst({ where: { accountId: a.accountId, finishedAt: null, startedAt: { gt: stale } }, select: { id: true } });
    if (running) {
      out.busy = true;
      continue;
    }
    // Las que quedaron abiertas de antes se cortaron: se anotan así.
    await db.promotionRun.updateMany({ where: { accountId: a.accountId, finishedAt: null, startedAt: { lte: stale } }, data: { finishedAt: new Date(), note: 'Se cortó por tiempo antes de terminar. La siguiente sigue desde donde quedó.' } });
    out.accounts++;
    const settings = await loadPromoSettings(db, a.accountId);
    const run = await db.promotionRun.create({ data: { accountId: a.accountId, trigger: args.trigger ?? 'programada', paused: settings.paused }, select: { id: true, startedAt: true } });
    // Si otra corrida arrancó en el mismo instante, sigue una sola: la que se anotó primero.
    const rival = await db.promotionRun.findFirst({
      where: { accountId: a.accountId, finishedAt: null, id: { not: run.id }, OR: [{ startedAt: { gt: stale, lt: run.startedAt } }, { startedAt: run.startedAt, id: { lt: run.id } }] },
      select: { id: true },
    });
    if (rival) {
      await db.promotionRun.delete({ where: { id: run.id } });
      out.busy = true;
      out.accounts--;
      continue;
    }
    const row = { due: 0, applied: 0, failed: 0, skipped: 0, remaining: 0, swept: 0, planned: 0, measured: 0 };
    const notes: string[] = [];
    let more = false;
    try {
      // 0. Los productos en Automático a los que les cambió el precio: su almanaque se rearma antes de mandar nada.
      const unplanned: string[] = [];
      const replanned = await replanChangedPrices(db, { accountId: a.accountId, now, limit: 15, budgetMs: REPLAN_MS, failed: unplanned }).catch((e) => {
        console.error('Promociones: no se pudo rearmar por un cambio de precio.', e instanceof Error ? e.message : e);
        return 0;
      });
      if (replanned > 0) notes.push(`Se rearmó el almanaque de ${replanned} ${replanned === 1 ? 'producto' : 'productos'} por un cambio de precio o de parámetros.`);
      if (unplanned.length > 0) notes.push(`No se pudo rearmar el almanaque de ${unplanned.length} ${unplanned.length === 1 ? 'producto' : 'productos'}: se vuelve a probar en el próximo armado general.`);
      row.planned += replanned;
      // 1. Prender y apagar lo que toca, en Manual y en Automático, salvo con el freno de emergencia puesto.
      if (settings.paused) notes.push('Con el freno de emergencia puesto: no se prende ni se apaga nada.');
      else {
        const r = await applyDue(db, { accountId: a.accountId, auto: true, userId: null, budgetMs: left() * (1 - REST_SHARE), now });
        row.due = r.due;
        if (r.ahead > 0) notes.push(`Además, ${r.ahead} para anotar por adelantado en campañas que empiezan en los próximos días.`);
        if (r.slow.length > 0) notes.push(`No se llegó a trabajar en esta vuelta: ${r.slow.slice(0, 5).join('; ')}.`);
        if (r.transient > 0) notes.push(`El canal falló ${r.transient} ${r.transient === 1 ? 'vez' : 'veces'}: se reintenta en unos minutos.`);
        row.applied = r.done.filter((d) => d.ok).length;
        row.failed = r.done.filter((d) => !d.ok).length;
        row.skipped = r.skipped.length;
        row.remaining = r.pending;
        if (r.pending > 0) more = true;
      }
      // Con ofertas esperando, la vuelta es solo para ellas: lo demás va cuando no quede nada por mandar.
      if (!more) {
        // 2. Las invitaciones del canal: una lectura a medias sigue; una completa se repite cada tantas horas.
        const midway = !!a.sweep && typeof a.sweep === 'object' && !Array.isArray(a.sweep) && 'promotions' in a.sweep;
        if (left() > 0 && (midway || !a.sweptAt || now.getTime() - a.sweptAt.getTime() > SWEEP_EVERY_MS)) {
          // Con ofertas esperando, la lectura usa la mitad de lo que queda; sin ellas, casi todo: el canal vence el "seguir desde acá" a los pocos minutos.
          const r = await sweepInvitations(db, { accountId: a.accountId, budgetMs: left() * 0.5, now: () => now }).catch((e) => {
            console.error('Promociones: no se pudieron leer las invitaciones.', e instanceof Error ? e.message : e);
            return null;
          });
          if (r) {
            row.swept = r.items;
            if (r.error) notes.push(`Invitaciones: ${r.error}`);
            // Con un error del canal no se insiste en la misma vuelta.
            if (r.pending && !r.error) more = true;
          }
        }
        // 3. Reclasificar y rearmar el almanaque, cada tantos días: de a los productos que entran en el tiempo.
        const every = settings.rules.timing.reclassifyDays * DAY;
        if (left() > CLASSIFY_NEEDS_MS && (!settings.classifiedAt || now.getTime() - settings.classifiedAt.getTime() > every)) {
          // Se anota antes de empezar: si se corta por tiempo, no se queda repitiéndola en cada vuelta.
          await db.promotionSettings.update({ where: { accountId: a.accountId }, data: { classifiedAt: now } });
          await classifyAccount(db, { accountId: a.accountId, apply: true, now }).catch((e) => console.error('Promociones: no se pudo reclasificar.', e instanceof Error ? e.message : e));
        }
        const old = await db.productPromotion.findMany({
          where: { mode: 'AUTO', lifecycle: { not: null }, product: { accountId: a.accountId }, OR: [{ plannedAt: null }, { plannedAt: { lt: new Date(now.getTime() - every) } }] },
          orderBy: { plannedAt: { sort: 'asc', nulls: 'first' } },
          select: { productId: true },
          take: 200,
        });
        let planFailed = 0;
        for (const p of old) {
          if (left() <= 0) {
            more = true;
            break;
          }
          try {
            await generatePlan(db, { accountId: a.accountId, productId: p.productId, now });
            row.planned++;
          } catch (e) {
            // El que falla no se reintenta en cada vuelta ni frena a los demás: se da por visto hasta el próximo armado general.
            console.error('Promociones: no se pudo armar el almanaque.', p.productId, e instanceof Error ? e.message.slice(0, 300) : e);
            await db.productPromotion.updateMany({ where: { productId: p.productId }, data: { plannedAt: now } });
            planFailed++;
          }
        }
        if (planFailed > 0) notes.push(`No se pudo armar el almanaque de ${planFailed} ${planFailed === 1 ? 'producto' : 'productos'}: se vuelve a probar en el próximo armado general.`);
        // Un almanaque recién armado puede traer algo para hoy: lo manda la vuelta siguiente.
        if (row.planned > 0 && !settings.paused) more = true;
        // Las reservas que esperan la invitación del canal: se miran con las invitaciones recién leídas.
        const reserved = await db.promotionSlot.findMany({ where: { accountId: a.accountId, kind: 'CAMPAIGN', group: null, eventId: { not: null }, cancelled: false, finish: { gt: now } }, distinct: ['productId'], select: { productId: true }, take: 50 });
        for (const r of reserved) {
          if (left() <= 0) break;
          const promo = await loadProductPromo(db, a.accountId, r.productId);
          if (promo) await evaluateProduct(db, { promo, settings, now }).catch((e) => console.error('Promociones: no se pudo mirar una reserva.', e instanceof Error ? e.message : e));
        }
        // Las sacadas para volver a evaluar: con las invitaciones recién leídas, vuelven a entrar si el canal las invita y
        // el precio de las reglas entra. Lo que quede por entrar lo manda la vuelta siguiente.
        const waiting = await db.promotionSlotItem.findMany({
          where: { state: 'OUT', reason: 'REEVALUATE', slot: { accountId: a.accountId, cancelled: false, finish: { gt: now } } },
          distinct: ['slotId'],
          select: { slot: { select: { productId: true } } },
          take: 500,
        });
        for (const productId of new Set(waiting.map((w) => w.slot.productId))) {
          if (left() <= 0) break;
          const promo = await loadProductPromo(db, a.accountId, productId);
          if (!promo) continue;
          await evaluateProduct(db, { promo, settings, now }).catch((e) => console.error('Promociones: no se pudo volver a evaluar una sacada.', e instanceof Error ? e.message : e));
          const back = await db.promotionSlotItem.count({ where: { state: 'PLANNED', appliedAt: null, slot: { productId, kind: 'CAMPAIGN', cancelled: false, finish: { gt: now } } } });
          if (back > 0 && !settings.paused) more = true;
        }
        // 4. Medir las que cumplieron su plazo.
        if (left() > 0) {
          const m = await measureDue(db, { accountId: a.accountId, budgetMs: left(), now });
          row.measured = m.measured.length;
          if (m.pending) more = true;
        }
      }
    } catch (e) {
      notes.push(`Se cortó: ${e instanceof Error ? e.message.slice(0, 300) : 'error sin detalle'}`);
      console.error('Promociones: se cortó la corrida.', e instanceof Error ? e.message : e);
    } finally {
      if (row.due === 0 && row.applied + row.failed + row.skipped === 0 && !settings.paused) notes.unshift('No había nada vigente para prender ni apagar.');
      await db.promotionRun.update({ where: { id: run.id }, data: { ...row, finishedAt: new Date(), note: notes.join(' ') || null } });
    }
    out.applied += row.applied;
    out.failed += row.failed;
    out.swept += row.swept;
    out.planned += row.planned;
    out.measured += row.measured;
    if (more) out.pending = true;
  }
  await db.promotionRun.deleteMany({ where: { startedAt: { lt: new Date(Date.now() - KEEP_RUNS_MS) } } });
  return out;
}

/** Las últimas corridas de la cuenta, de la más nueva a la más vieja. */
export function lastRuns(db: Db, accountId: string, take = 20) {
  return db.promotionRun.findMany({ where: { accountId }, orderBy: { startedAt: 'desc' }, take });
}
