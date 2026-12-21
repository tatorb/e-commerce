import type { PrismaClient } from '@/generated/prisma/client';
import type { ChannelStatus } from '@/generated/prisma/enums';
import { getChannelAdapter } from '@/channels';
import { ConnectError } from '@/channels/connect';
import { getChannelPublisher, PublishError } from '@/channels/publish';
import { CHANNEL_STATUS_LABEL, STATUS_ACTIONS, type StatusAction } from '@/domain/channel-status';
import { parseVariantListings, parseVariations, variantKey, type VariantLike } from '@/domain/media';
import { readOne } from '@/lib/channel-sync';
import { settleReactivations } from '@/lib/restock';
import { withAccessToken } from '@/lib/connections';
import { listingTargets } from '@/lib/variant-listings';

// Cambiar el estado de las publicaciones en el canal desde la app: pausar,
// reactivar, finalizar, eliminar y republicar. Si el canal guarda cada medida
// como una publicación aparte, el cambio va a todas. Cada intento queda en el
// registro. Recibe la base por parámetro para poder probarlo.

type Db = PrismaClient;

export class StatusError extends Error {}

async function load(db: Db, accountId: string, publicationId: string) {
  const p = await db.publication.findFirst({
    where: { id: publicationId, product: { accountId } },
    select: {
      id: true,
      title: true,
      externalId: true,
      channelStatus: true,
      variantListings: true,
      price: true,
      store: { select: { id: true, channel: { select: { kind: true, name: true } }, connection: { select: { status: true } } } },
      channelCopy: { select: { variations: true, closedByChannel: true, statusReason: true } },
    },
  });
  if (!p) throw new StatusError('La publicación no está en la cuenta.');
  return p;
}

type Loaded = Awaited<ReturnType<typeof load>>;

const channelNameOf = (p: Loaded) => getChannelAdapter(p.store.channel.kind, p.store.channel.name).name;

/** Por qué no se puede hacer, o null si se puede. */
function blockedReason(p: Loaded, action: StatusAction): string | null {
  const channelName = channelNameOf(p);
  if (!p.externalId) return `Todavía no está publicada en ${channelName}.`;
  if (!getChannelPublisher(p.store.channel.kind)) return `Todavía no se puede cambiar el estado en ${channelName} desde la app.`;
  if (p.store.connection?.status !== 'ACTIVE') return `La tienda no está conectada con ${channelName}, conectala en Conexión.`;
  const step = STATUS_ACTIONS[action];
  // La que finalizó el canal por sus políticas no se republica: volvería a caer por lo mismo.
  if (action === 'relist' && p.channelCopy?.closedByChannel) {
    return `${channelName} la finalizó por sus políticas: no se puede republicar. ${p.channelCopy.statusReason ?? ''}`.trim();
  }
  if (!step.from.includes(p.channelStatus)) {
    return `Está ${CHANNEL_STATUS_LABEL[p.channelStatus].toLowerCase()}, no se puede ${step.label.toLowerCase()}.`;
  }
  return null;
}

export type StatusResult = {
  done: { id: string; title: string | null }[];
  failed: { id: string; title: string | null; message: string }[];
};

/**
 * Pausa, reactiva, finaliza o elimina esas publicaciones en el canal, de a
 * una. Lo que no se pudo vuelve con el motivo; lo que el canal no aceptó
 * también queda en el registro.
 */
export async function changeStatus(
  db: Db,
  args: { accountId: string; publicationIds: string[]; action: Exclude<StatusAction, 'relist'>; userId: string | null },
): Promise<StatusResult> {
  const step = STATUS_ACTIONS[args.action];
  const result: StatusResult = { done: [], failed: [] };
  for (const publicationId of [...new Set(args.publicationIds)]) {
    let p: Loaded;
    try {
      p = await load(db, args.accountId, publicationId);
    } catch (e) {
      if (!(e instanceof StatusError)) throw e;
      result.failed.push({ id: publicationId, title: null, message: e.message });
      continue;
    }
    // El estado que decide es el de ahora en el canal, no el de la última lectura: por ejemplo, una que el canal pausó al quedar en 0.
    try {
      await readOne(db, { accountId: args.accountId, publicationId });
      p = await load(db, args.accountId, publicationId);
    } catch (e) {
      // Sin poder leerla, se decide con lo que se sabe.
      console.error('No se pudo leer el estado en el canal', e instanceof Error ? e.message : e);
    }
    const blocked = blockedReason(p, args.action);
    if (blocked) {
      result.failed.push({ id: p.id, title: p.title, message: blocked });
      continue;
    }
    const publisher = getChannelPublisher(p.store.channel.kind)!;
    try {
      await withAccessToken(db, p.store.id, async (token) => {
        for (const target of listingTargets(p)) await publisher.setStatus(token, target, args.action);
      });
    } catch (e) {
      if (!(e instanceof PublishError) && !(e instanceof ConnectError)) throw e;
      result.failed.push({ id: p.id, title: p.title, message: e.message });
      await db.channelSyncChange.create({
        data: { publicationId: p.id, field: 'status', kind: 'STATUS_FAILED', before: p.channelStatus, after: step.to, message: e.message, userId: args.userId },
      });
      continue;
    }
    await db.$transaction([
      db.publication.update({ where: { id: p.id }, data: { channelStatus: step.to } }),
      db.channelCopy.updateMany({ where: { publicationId: p.id }, data: { status: step.to } }),
      db.channelSyncChange.create({
        data: { publicationId: p.id, field: 'status', kind: 'STATUS_CHANGED', before: p.channelStatus, after: step.to, userId: args.userId },
      }),
    ]);
    result.done.push({ id: p.id, title: p.title });
  }
  // Las reactivadas ya no necesitan su tarea de reactivar.
  if (args.action === 'activate' && result.done.length > 0) await settleReactivations(db, { publicationIds: result.done.map((d) => d.id) });
  return result;
}

export type OffSaleAttempt = { step: 'close' | 'delete'; error: string; transient: boolean };

// Una falla pasajera del canal o de la conexión: no dice nada sobre si el canal deja hacerlo.
const PASSING = /\(código (5\d\d|429)\)|demasiados pedidos|no respondi|tard[oó] demasiado|fetch failed|timeout|volver a conectar|no est[aá] conectada/i;

/**
 * Sacar de la venta, para siempre, una publicación que ya fue reemplazada: se finaliza y, si el canal no deja
 * finalizarla en el estado en que está (en revisión o inactiva porque pide corregir datos), se prueba eliminarla, que
 * es lo que ofrece su panel. Cada camino se le pide al canal de verdad, con el estado de ese momento, y lo que
 * responde vuelve tal cual. No decide por el estado que conoce la app: una en revisión también se intenta.
 */
export async function takeOffSale(db: Db, args: { accountId: string; publicationId: string; userId: string | null }): Promise<{ done: boolean; status: ChannelStatus; attempts: OffSaleAttempt[] }> {
  let p = await load(db, args.accountId, args.publicationId);
  try {
    await readOne(db, { accountId: args.accountId, publicationId: args.publicationId });
    p = await load(db, args.accountId, args.publicationId);
  } catch (e) {
    console.error('No se pudo leer el estado en el canal', e instanceof Error ? e.message : e);
  }
  if (p.channelStatus === 'CLOSED' || p.channelStatus === 'DELETED') return { done: true, status: p.channelStatus, attempts: [] };
  const channelName = channelNameOf(p);
  const publisher = getChannelPublisher(p.store.channel.kind);
  const cannot = !p.externalId ? `Todavía no está publicada en ${channelName}.` : !publisher ? `Todavía no se puede cambiar el estado en ${channelName} desde la app.` : p.store.connection?.status !== 'ACTIVE' ? `La tienda no está conectada con ${channelName}, conectala en Conexión.` : null;
  if (cannot || !publisher) return { done: false, status: p.channelStatus, attempts: [{ step: 'close', error: cannot ?? '', transient: true }] };
  const attempts: OffSaleAttempt[] = [];
  // Eliminar sin finalizar antes solo se prueba en las que el canal tiene frenadas: en una viva, finalizar tiene que andar.
  const steps: ('close' | 'delete')[] = p.channelStatus === 'UNDER_REVIEW' || p.channelStatus === 'INACTIVE' ? ['close', 'delete'] : ['close'];
  for (const step of steps) {
    const to = STATUS_ACTIONS[step].to;
    try {
      await withAccessToken(db, p.store.id, async (token) => {
        for (const target of listingTargets(p)) await publisher.setStatus(token, target, step, { exact: true });
      });
    } catch (e) {
      if (!(e instanceof PublishError) && !(e instanceof ConnectError)) throw e;
      attempts.push({ step, error: e.message, transient: e instanceof ConnectError || PASSING.test(e.message) });
      await db.channelSyncChange.create({ data: { publicationId: p.id, field: 'status', kind: 'STATUS_FAILED', before: p.channelStatus, after: to, message: e.message, userId: args.userId } });
      continue;
    }
    await db.$transaction([
      db.publication.update({ where: { id: p.id }, data: { channelStatus: to } }),
      db.channelCopy.updateMany({ where: { publicationId: p.id }, data: { status: to } }),
      db.channelSyncChange.create({ data: { publicationId: p.id, field: 'status', kind: 'STATUS_CHANGED', before: p.channelStatus, after: to, userId: args.userId } }),
    ]);
    return { done: true, status: to, attempts };
  }
  return { done: false, status: p.channelStatus, attempts };
}

type RelistMeasure = VariantLike & { key: string; label: string; externalId: string | null };

/** Las medidas de la publicación en el canal, para pedir la cantidad de cada una. Vacío si tiene una sola. */
function measuresOf(p: Loaded): RelistMeasure[] {
  const family = parseVariantListings(p.variantListings);
  const list = family.length >= 2 ? family : parseVariations(p.channelCopy?.variations);
  if (list.length < 2) return [];
  return list.map((v, i) => ({
    key: variantKey(v) ?? `variante-${i + 1}`,
    label: v.measure ?? v.sku ?? `Variante ${i + 1}`,
    sku: v.sku,
    measure: v.measure,
    externalId: 'externalId' in v && v.externalId ? v.externalId : null,
  }));
}

/** Lo que hace falta para republicar: el tipo de publicación, el precio de antes y las medidas, si tiene. */
export async function relistInfo(db: Db, args: { accountId: string; publicationId: string }) {
  const p = await load(db, args.accountId, args.publicationId);
  return {
    channelName: channelNameOf(p),
    blocked: blockedReason(p, 'relist'),
    listingTypes: getChannelPublisher(p.store.channel.kind)?.listingTypes ?? [],
    price: p.price === null ? null : Number(p.price),
    measures: measuresOf(p).map((m) => ({ key: m.key, label: m.label })),
  };
}

export type RelistInfo = Awaited<ReturnType<typeof relistInfo>>;

const quantityOk = (n: number | undefined): n is number => n !== undefined && Number.isInteger(n) && n >= 1;

/**
 * Republica una finalizada: el canal crea otra con los mismos datos y otro
 * código. En la app sigue siendo la misma publicación, con el código nuevo.
 * Si el canal guarda cada medida aparte, se republica cada una.
 */
export async function relistInChannel(
  db: Db,
  args: {
    accountId: string;
    publicationId: string;
    price: number;
    quantity?: number;
    quantities?: Record<string, number>;
    listingType: string;
    userId: string | null;
  },
): Promise<{ externalId: string; warnings: string[] }> {
  const p = await load(db, args.accountId, args.publicationId);
  const blocked = blockedReason(p, 'relist');
  if (blocked) throw new StatusError(blocked);
  const publisher = getChannelPublisher(p.store.channel.kind)!;
  if (!(args.price > 0)) throw new StatusError('Cargá el precio.');
  if (!publisher.listingTypes.some((t) => t.value === args.listingType)) throw new StatusError('Elegí el tipo de publicación.');
  const measures = measuresOf(p);
  if (measures.length === 0 && !quantityOk(args.quantity)) throw new StatusError('La cantidad tiene que ser 1 o más.');
  const short = measures.filter((m) => !quantityOk(args.quantities?.[m.key])).map((m) => m.label);
  if (short.length > 0) throw new StatusError(`La cantidad de ${short.join(', ')} tiene que ser 1 o más.`);

  const before = p.externalId!;
  const separate = measures.length > 0 && measures.every((m) => m.externalId);
  const warnings: string[] = [];
  let head: { externalId: string; url: string | null } | null = null;
  let family = parseVariantListings(p.variantListings);
  try {
    await withAccessToken(db, p.store.id, async (token) => {
      if (!separate) {
        head = await publisher.relist(token, before, {
          price: args.price,
          quantity: args.quantity ?? 0,
          listingType: args.listingType,
          variants: measures.map((m) => ({ sku: m.sku, measure: m.measure, quantity: args.quantities![m.key] })),
        });
        return;
      }
      // Cada medida aparte: si una no se pudo, queda finalizada y se avisa.
      family = [];
      for (const m of measures) {
        try {
          const r = await publisher.relist(token, m.externalId!, { price: args.price, quantity: args.quantities![m.key], listingType: args.listingType, variants: [] });
          head ??= r;
          family.push({ externalId: r.externalId, sku: m.sku, measure: m.measure });
        } catch (e) {
          if (!(e instanceof PublishError) || !head) throw e;
          warnings.push(`La medida ${m.label} no se republicó: ${e.message}`);
          family.push({ externalId: m.externalId!, sku: m.sku, measure: m.measure });
        }
      }
    });
  } catch (e) {
    if (!(e instanceof PublishError) && !(e instanceof ConnectError)) throw e;
    await db.channelSyncChange.create({
      data: { publicationId: p.id, field: 'status', kind: 'STATUS_FAILED', before: p.channelStatus, after: 'ACTIVE', message: e.message, userId: args.userId },
    });
    throw new StatusError(e.message);
  }
  const created = head as { externalId: string; url: string | null } | null;
  if (!created) throw new StatusError('El canal no devolvió el código de la publicación republicada.');

  await db.$transaction([
    db.publication.update({
      where: { id: p.id },
      data: {
        externalId: created.externalId,
        url: created.url,
        channelStatus: 'ACTIVE',
        price: args.price,
        ...(separate ? { variantListings: family } : {}),
      },
    }),
    db.channelCopy.updateMany({ where: { publicationId: p.id }, data: { status: 'ACTIVE', url: created.url, missingSince: null } }),
    db.channelSyncChange.create({
      data: { publicationId: p.id, field: 'publication', kind: 'RELISTED', before: { externalId: before }, after: { externalId: created.externalId }, userId: args.userId },
    }),
  ]);
  // Lo que guardó el canal en la nueva, para que la app quede al día.
  try {
    await readOne(db, { accountId: args.accountId, publicationId: p.id });
  } catch (e) {
    console.error('No se pudo leer la publicación republicada', e instanceof Error ? e.message : e);
  }
  return { externalId: created.externalId, warnings };
}

// ───────────────────────────── Eliminar del canal ─────────────────────────────

export type DeletePlan = {
  id: string;
  externalId: string | null;
  title: string | null;
  status: ChannelStatus;
  closedByChannel: boolean;
  statusReason: string | null;
  // Lo que se haría, en orden. Vacío si no se puede.
  steps: ('close' | 'delete')[];
  // Por qué no se puede, o null.
  blocked: string | null;
  // La opción viva con la misma forma de cobro, si está inactiva por repetida.
  twin: string | null;
};

/**
 * Qué haría falta para eliminar una publicación del canal. Se puede con una
 * finalizada, por la tienda o por el canal, y con una inactiva que el canal
 * apagó por repetida: tiene otra opción a la venta de la misma medida con la
 * misma forma de cobro. Esa primero se finaliza. No cambia nada.
 */
export async function deletePlan(db: Db, args: { accountId: string; publicationId: string; refresh?: boolean }): Promise<DeletePlan> {
  if (args.refresh !== false) {
    try {
      await readOne(db, { accountId: args.accountId, publicationId: args.publicationId });
    } catch (e) {
      // Sin poder leerla, se decide con lo que se sabe.
      console.error('No se pudo leer el estado en el canal', e instanceof Error ? e.message : e);
    }
  }
  const p = await db.publication.findFirst({
    where: { id: args.publicationId, product: { accountId: args.accountId } },
    select: {
      id: true,
      externalId: true,
      title: true,
      channelStatus: true,
      installments: true,
      mainOptionId: true,
      store: { select: { channel: { select: { kind: true, name: true } } } },
      channelCopy: { select: { installments: true, closedByChannel: true, statusReason: true } },
    },
  });
  if (!p) throw new StatusError('La publicación no está en la cuenta.');
  const channelName = getChannelAdapter(p.store.channel.kind, p.store.channel.name).name;
  const base = { id: p.id, externalId: p.externalId, title: p.title, status: p.channelStatus, closedByChannel: p.channelCopy?.closedByChannel ?? false, statusReason: p.channelCopy?.statusReason ?? null };
  const no = (blocked: string): DeletePlan => ({ ...base, steps: [], blocked, twin: null });
  if (!p.externalId) return no(`Todavía no está publicada en ${channelName}.`);
  if (p.channelStatus === 'DELETED') return no(`Ya está eliminada en ${channelName}.`);
  if (p.channelStatus === 'CLOSED') return { ...base, steps: ['delete'], blocked: null, twin: null };
  if (p.channelStatus !== 'INACTIVE') {
    return no(`Está ${CHANNEL_STATUS_LABEL[p.channelStatus].toLowerCase()}: solo se elimina una finalizada o una inactiva por repetida. Para sacar de la venta una que está viva, primero finalizala con set_publication_status.`);
  }
  // Inactiva: solo si el canal la apagó por repetida, o sea que la medida tiene otra opción a la venta con la misma forma de cobro.
  const mainId = p.mainOptionId ?? p.id;
  const plan = p.channelCopy?.installments ?? p.installments;
  const siblings = await db.publication.findMany({
    where: { id: { not: p.id }, OR: [{ id: mainId }, { mainOptionId: mainId }], channelStatus: { in: ['ACTIVE', 'PAUSED'] } },
    select: { externalId: true, installments: true, channelCopy: { select: { installments: true, statusBlocked: true } } },
  });
  const twin = plan === null ? null : (siblings.find((s) => !s.channelCopy?.statusBlocked && (s.channelCopy?.installments ?? s.installments) === plan) ?? null);
  if (!twin) return no('Está inactiva, pero su medida no tiene otra opción a la venta con la misma forma de cobro: no es una repetida. Si de verdad sobra, finalizala con set_publication_status y después eliminala.');
  return { ...base, steps: ['close', 'delete'], blocked: null, twin: twin.externalId };
}

/** Elimina del canal una finalizada o una inactiva por repetida. En la app queda archivada, con su historial. */
export async function deleteInChannel(db: Db, args: { accountId: string; publicationId: string; userId: string | null }): Promise<DeletePlan & { done: boolean; failed: string | null }> {
  const plan = await deletePlan(db, args);
  if (plan.blocked) return { ...plan, done: false, failed: plan.blocked };
  for (const action of plan.steps) {
    const r = await changeStatus(db, { accountId: args.accountId, publicationIds: [args.publicationId], action, userId: args.userId });
    if (r.failed[0]) {
      const panel = plan.closedByChannel && action === 'delete' ? ' El canal no dejó eliminarla desde la app, quizá porque la finalizó él: hay que eliminarla en su panel.' : '';
      return { ...plan, done: false, failed: `No se pudo ${STATUS_ACTIONS[action].label.toLowerCase()}: ${r.failed[0].message}${panel}` };
    }
  }
  return { ...plan, done: true, failed: null, status: 'DELETED' };
}
