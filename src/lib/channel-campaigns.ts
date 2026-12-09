import type { PrismaClient } from '@/generated/prisma/client';
import { getChannelAdapter } from '@/channels';
import { getChannelPublisher, PublishError, type ChannelPublisher } from '@/channels/publish';
import type { ChannelCampaign } from '@/channels/publish-types';
import { ConnectError } from '@/channels/connect';
import { formatPrice } from '@/domain/money';
import { campaignPrice } from '@/domain/promotions';
import { withAccessToken } from '@/lib/connections';
import { readPromotions } from '@/lib/channel-promotions';
import { familyCampaigns, planFamilyAction } from '@/domain/family-campaigns';

// Sumarse a una campaña del canal o salir. Desde el Pipeline queda pedido y
// se manda con los demás cambios desde Por subir; desde la página de la
// publicación se manda en el momento. En los dos casos queda en el Registro
// de la publicación. Recibe la base por parámetro para poder probarlo.

export type CampaignAction = 'join' | 'leave';

/** Lo que se pide: la campaña por su ref del canal, cómo se llama y, al sumarse eligiendo el precio, el precio. */
export type CampaignChoice = {
  action: CampaignAction;
  ref: string;
  name: string;
  kind: string;
  price: number | null;
  // Si mientras está en la campaña el canal frena el descuento propio: al subir, el descuento no va.
  pausesOwnDiscount?: boolean;
  // Las unidades reservadas, en una oferta relámpago. Solo al mandar en el momento.
  stock?: number | null;
};

export type CampaignOutcome = { ref: string; name: string; kind: string; action: CampaignAction; price: number | null; ok: boolean; message?: string };

export type PendingCampaign = CampaignChoice & { id: string; publicationId: string; rejection: string | null; requestedBy: string | null; createdAt: Date };

export class CampaignError extends Error {}

const ACTION = { join: 'JOIN', leave: 'LEAVE' } as const;
const fromAction = (a: 'JOIN' | 'LEAVE'): CampaignAction => (a === 'JOIN' ? 'join' : 'leave');

/** Cómo queda en el Registro: qué se hizo con qué campaña. */
export function campaignText(c: Pick<CampaignChoice, 'action' | 'name' | 'kind' | 'price'>): string {
  const what = c.name === c.kind ? c.name : `${c.name} (${c.kind})`;
  if (c.action === 'leave') return `Salir de ${what}`;
  return `Sumarse a ${what}${c.price !== null ? `, el comprador paga ${formatPrice(c.price)}` : ''}`;
}

function cleanChoice(c: CampaignChoice): CampaignChoice {
  const ref = typeof c.ref === 'string' ? c.ref.trim() : '';
  if (!ref || ref.length > 500) throw new CampaignError('No se reconoce la campaña: volvé a consultar las promociones.');
  if (c.action !== 'join' && c.action !== 'leave') throw new CampaignError('Elegí si sumarse o salir.');
  const price = c.action === 'join' && c.price !== null && c.price !== undefined ? campaignPrice(Number(c.price)) : null;
  if (price !== null && !(price > 0)) throw new CampaignError('El precio para el comprador tiene que ser mayor que cero.');
  const text = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : fallback);
  const stock = c.action === 'join' && typeof c.stock === 'number' && c.stock > 0 ? Math.floor(c.stock) : null;
  return { action: c.action, ref, name: text(c.name, 'Campaña'), kind: text(c.kind, 'Campaña'), price, pausesOwnDiscount: c.action === 'join' && c.pausesOwnDiscount === true, stock };
}

async function loadPublication(db: PrismaClient, accountId: string, publicationId: string) {
  const p = await db.publication.findFirst({
    where: { id: publicationId, store: { accountId } },
    select: { id: true, externalId: true, store: { select: { id: true, channel: { select: { kind: true, name: true } }, connection: { select: { status: true } } } } },
  });
  if (!p) throw new CampaignError('La publicación no es de esta cuenta.');
  const channelName = getChannelAdapter(p.store.channel.kind, p.store.channel.name).name;
  if (!p.externalId) throw new CampaignError(`Todavía no está publicada en ${channelName}.`);
  return { ...p, externalId: p.externalId, channelName, publisher: getChannelPublisher(p.store.channel.kind) };
}

/** Lo pendiente de unas publicaciones, lo más viejo primero. */
export async function pendingCampaigns(db: PrismaClient, publicationIds: string[]): Promise<PendingCampaign[]> {
  if (publicationIds.length === 0) return [];
  const rows = await db.campaignRequest.findMany({
    where: { publicationId: { in: publicationIds } },
    orderBy: { createdAt: 'asc' },
    include: { requestedBy: { select: { name: true } } },
  });
  return rows.map((r) => ({
    id: r.id,
    publicationId: r.publicationId,
    action: fromAction(r.action),
    ref: r.ref,
    name: r.name,
    kind: r.kind,
    price: r.price === null ? null : Number(r.price),
    pausesOwnDiscount: r.pausesOwnDiscount,
    rejection: r.rejection,
    requestedBy: r.requestedBy?.name ?? null,
    createdAt: r.createdAt,
  }));
}

/** Deja pedido sumarse o salir, para Por subir. Lo que ya había pedido para esa campaña se reemplaza. */
export async function queueCampaign(db: PrismaClient, args: { accountId: string; publicationId: string; choice: CampaignChoice; userId: string | null }): Promise<PendingCampaign> {
  const choice = cleanChoice(args.choice);
  const p = await loadPublication(db, args.accountId, args.publicationId);
  const data = {
    action: ACTION[choice.action],
    name: choice.name,
    kind: choice.kind,
    price: choice.price,
    pausesOwnDiscount: choice.pausesOwnDiscount === true,
    rejection: null,
    requestedById: args.userId,
    createdAt: new Date(),
  };
  await db.campaignRequest.upsert({
    where: { publicationId_ref: { publicationId: p.id, ref: choice.ref } },
    create: { publicationId: p.id, ref: choice.ref, ...data },
    update: data,
  });
  return (await pendingCampaigns(db, [p.id])).find((r) => r.ref === choice.ref)!;
}

/** Saca un pedido de Por subir sin mandarlo. */
export async function cancelCampaign(db: PrismaClient, args: { accountId: string; requestId: string }): Promise<void> {
  const r = await db.campaignRequest.deleteMany({ where: { id: args.requestId, publication: { store: { accountId: args.accountId } } } });
  if (r.count === 0) throw new CampaignError('Ese pedido ya no está en Por subir.');
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Si el pedido es de alguna de esas campañas, dichas por su ref o por su nombre. */
export function matchesCampaign(r: Pick<PendingCampaign, 'ref' | 'name'>, wanted: string[]): boolean {
  return wanted.some((w) => r.ref === w.trim() || same(r.name, w));
}

/**
 * Saca de Por subir lo pedido de unas publicaciones, sin mandarlo: con
 * campaigns, solo esas campañas (por su ref o su nombre); sin decirlo, todo.
 * Devuelve lo que sacó.
 */
export async function cancelPendingCampaigns(db: PrismaClient, args: { accountId: string; publicationIds: string[]; campaigns?: string[] }): Promise<PendingCampaign[]> {
  const owned = await db.publication.findMany({ where: { id: { in: args.publicationIds }, store: { accountId: args.accountId } }, select: { id: true } });
  const gone = (await pendingCampaigns(db, owned.map((p) => p.id))).filter((r) => !args.campaigns || matchesCampaign(r, args.campaigns));
  if (gone.length > 0) await db.campaignRequest.deleteMany({ where: { id: { in: gone.map((r) => r.id) } } });
  return gone;
}

/** Lo manda al canal y lo anota en el Registro. Lanza PublishError o ConnectError si no se pudo. */
async function send(db: PrismaClient, p: Awaited<ReturnType<typeof loadPublication>>, publisher: ChannelPublisher, choice: CampaignChoice, userId: string | null) {
  const record = (kind: 'SENT' | 'REJECTED', message: string | null) =>
    db.channelSyncChange.create({ data: { publicationId: p.id, field: 'campaign', kind, before: undefined, after: campaignText(choice), message, userId } });
  try {
    await withAccessToken(db, p.store.id, (token) =>
      choice.action === 'join' ? publisher.joinCampaign!(token, p.externalId, choice.ref, choice.price, choice.stock ?? null) : publisher.leaveCampaign!(token, p.externalId, choice.ref),
    );
  } catch (e) {
    if (e instanceof PublishError || e instanceof ConnectError) await record('REJECTED', e.message);
    throw e;
  }
  await record('SENT', null);
}

function checkPublisher(p: Awaited<ReturnType<typeof loadPublication>>): ChannelPublisher {
  const publisher = p.publisher;
  if (!publisher?.joinCampaign || !publisher.leaveCampaign) throw new CampaignError(`Todavía no se puede manejar las campañas de ${p.channelName} desde la app.`);
  if (p.store.connection?.status !== 'ACTIVE') throw new CampaignError(`La tienda no está conectada con ${p.channelName}: conectala en Conexión.`);
  return publisher;
}

/** Desde la página de la publicación: se manda en el momento. Lo pendiente para esa campaña deja de estarlo. */
export async function sendCampaignNow(
  db: PrismaClient,
  args: { accountId: string; publicationId: string; choice: CampaignChoice; userId: string | null },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const choice = cleanChoice(args.choice);
  const p = await loadPublication(db, args.accountId, args.publicationId);
  const publisher = checkPublisher(p);
  try {
    await send(db, p, publisher, choice, args.userId);
  } catch (e) {
    if (e instanceof PublishError || e instanceof ConnectError) return { ok: false, error: e.message };
    throw e;
  }
  await db.campaignRequest.deleteMany({ where: { publicationId: p.id, ref: choice.ref } });
  return { ok: true };
}

/**
 * Cambia el precio de una publicación que ya está adentro de una campaña, sin sacarla, donde el canal lo permite.
 * Queda en el Registro. Devuelve el motivo si no se pudo.
 */
export async function repriceCampaignNow(
  db: PrismaClient,
  args: { accountId: string; publicationId: string; ref: string; name: string; price: number; userId: string | null },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const p = await loadPublication(db, args.accountId, args.publicationId);
  const publisher = checkPublisher(p);
  const text = `${args.name}: cambio de precio a ${formatPrice(args.price)}`;
  const record = (kind: 'SENT' | 'REJECTED', message: string | null) => db.channelSyncChange.create({ data: { publicationId: p.id, field: 'campaign', kind, before: undefined, after: text, message, userId: args.userId } });
  if (!publisher.updateCampaignPrice || !publisher.canUpdateCampaignPrice?.(args.ref)) return { ok: false, error: `En este tipo de campaña ${p.channelName} no deja cambiar el precio de una publicación que ya participa.` };
  try {
    await withAccessToken(db, p.store.id, (token) => publisher.updateCampaignPrice!(token, p.externalId, args.ref, args.price));
  } catch (e) {
    if (e instanceof PublishError || e instanceof ConnectError) {
      await record('REJECTED', e.message);
      return { ok: false, error: e.message };
    }
    throw e;
  }
  await record('SENT', null);
  return { ok: true };
}

/** Si a una publicación que ya está adentro de esa campaña se le puede cambiar el precio sin sacarla. */
export function canRepriceCampaign(channelKind: Parameters<typeof getChannelPublisher>[0], ref: string): boolean {
  return getChannelPublisher(channelKind)?.canUpdateCampaignPrice?.(ref) ?? false;
}

/**
 * Desde Por subir: manda lo pedido de la publicación, en el orden en que se
 * pidió. Lo que sale bien deja de estar pendiente; lo que el canal no acepta
 * queda con su motivo. Una conexión cortada corta el resto.
 */
export async function sendPendingCampaigns(
  db: PrismaClient,
  // only: solo esas campañas, por su ref o su nombre; las demás quedan pedidas.
  args: { accountId: string; publicationId: string; userId: string | null; only?: string[] },
): Promise<CampaignOutcome[]> {
  const pending = (await pendingCampaigns(db, [args.publicationId])).filter((r) => !args.only || matchesCampaign(r, args.only));
  if (pending.length === 0) return [];
  const p = await loadPublication(db, args.accountId, args.publicationId);
  const publisher = checkPublisher(p);
  const out: CampaignOutcome[] = [];
  for (const r of pending) {
    try {
      await send(db, p, publisher, r, args.userId);
    } catch (e) {
      if (!(e instanceof PublishError)) throw e;
      await db.campaignRequest.update({ where: { id: r.id }, data: { rejection: e.message } });
      out.push({ ref: r.ref, name: r.name, kind: r.kind, action: r.action, price: r.price, ok: false, message: e.message });
      continue;
    }
    await db.campaignRequest.delete({ where: { id: r.id } });
    out.push({ ref: r.ref, name: r.name, kind: r.kind, action: r.action, price: r.price, ok: true });
  }
  return out;
}

// ───────────────────────────── Toda la familia ─────────────────────────────

/** Qué pasó con cada medida: pedido (en Por subir), hecho (mandado), ya_estaba, no_entra, otro_precio o rechazado. */
export type FamilyCampaignResult = {
  publicationId: string;
  label: string;
  externalId: string | null;
  result: 'pedido' | 'hecho' | 'ya_estaba' | 'no_entra' | 'otro_precio' | 'rechazado';
  message: string | null;
};

/**
 * Sumarse a una campaña o salir, para todas las medidas de la familia de
 * esas publicaciones a la vez, cada una con su propia campaña del canal y su
 * rango de precio. samePrice: las que comparten el precio, que son las únicas
 * que se suman eligiendo el precio. campaign: la de cualquiera de las medidas,
 * por su ref o su clave. queue la deja en Por subir; now la manda en el momento.
 * La medida que no puede lo dice, con su motivo.
 */
export async function familyCampaignAction(
  db: PrismaClient,
  args: {
    accountId: string;
    publicationIds: string[];
    samePrice?: string[];
    campaign: string;
    action: CampaignAction;
    price: number | null;
    mode: 'queue' | 'now';
    userId: string | null;
  },
): Promise<{ name: string; kind: string; channelName: string; results: FamilyCampaignResult[]; lead: ChannelCampaign }> {
  const read = await readPromotions(db, { accountId: args.accountId, publicationIds: args.publicationIds, family: true });
  if (!read.ok) throw new CampaignError(read.error);
  const measures = [...read.read, ...read.family];
  const groups = familyCampaigns(measures.map((m) => ({ publicationId: m.publicationId, label: m.label, campaigns: m.promotions.campaigns })));
  const g = groups.find((x) => x.key === args.campaign || x.members.some((m) => m.campaign?.ref === args.campaign));
  if (!g) throw new CampaignError(`Esa campaña ya no aparece en ${read.channelName}: volvé a consultar las promociones.`);
  const samePrice = args.samePrice ?? read.read.map((r) => r.publicationId);
  const plans = planFamilyAction(g, { action: args.action, price: args.price, samePrice, channelName: read.channelName });
  const code = new Map(measures.map((m) => [m.publicationId, m.externalId]));
  const results: FamilyCampaignResult[] = [];
  for (const plan of plans) {
    const base = { publicationId: plan.publicationId, label: plan.label, externalId: code.get(plan.publicationId) ?? null };
    if (plan.outcome !== 'do') {
      results.push({ ...base, result: plan.outcome === 'already' ? 'ya_estaba' : plan.outcome === 'elsewhere' ? 'otro_precio' : 'no_entra', message: plan.message });
      continue;
    }
    const campaign = g.members.find((m) => m.publicationId === plan.publicationId)!.campaign!;
    const choice: CampaignChoice = { action: args.action, ref: plan.ref!, name: g.name, kind: g.kind, price: plan.price, pausesOwnDiscount: campaign.pausesOwnDiscount };
    if (args.mode === 'queue') {
      await queueCampaign(db, { accountId: args.accountId, publicationId: plan.publicationId, choice, userId: args.userId });
      results.push({ ...base, result: 'pedido', message: null });
      continue;
    }
    const r = await sendCampaignNow(db, { accountId: args.accountId, publicationId: plan.publicationId, choice, userId: args.userId });
    results.push(r.ok ? { ...base, result: 'hecho', message: null } : { ...base, result: 'rechazado', message: `Medida ${plan.label}: ${r.error}` });
  }
  // La campaña de la medida que se mira, para el margen: la primera que comparte el precio.
  const lead = (g.members.find((m) => samePrice.includes(m.publicationId) && m.campaign) ?? g.members.find((m) => m.campaign))!.campaign!;
  return { name: g.name, kind: g.kind, channelName: read.channelName, results, lead };
}

/**
 * Lo mismo para varias publicaciones a la vez, cada una con su precio: las
 * opciones de venta de una familia, que tienen cada una su forma de cobro y
 * su precio. Lee las promociones de todas una sola vez. also: otra publicación
 * de la que salió la campaña, por si la campaña viene por su ref.
 */
export async function optionsCampaignAction(
  db: PrismaClient,
  args: {
    accountId: string;
    options: { publicationId: string; price: number | null }[];
    also?: string;
    campaign: string;
    action: CampaignAction;
    mode: 'queue' | 'now';
    userId: string | null;
  },
): Promise<{ name: string; kind: string; channelName: string; results: (FamilyCampaignResult & { price: number | null; campaign: ChannelCampaign | null })[] }> {
  const ids = [...new Set([...args.options.map((o) => o.publicationId), ...(args.also ? [args.also] : [])])];
  const read = await readPromotions(db, { accountId: args.accountId, publicationIds: ids, family: false });
  if (!read.ok) throw new CampaignError(read.error);
  const groups = familyCampaigns(read.read.map((m) => ({ publicationId: m.publicationId, label: m.externalId, campaigns: m.promotions.campaigns })));
  const g = groups.find((x) => x.key === args.campaign || x.members.some((m) => m.campaign?.ref === args.campaign));
  if (!g) throw new CampaignError(`Esa campaña ya no aparece en ${read.channelName}: volvé a consultar las promociones.`);
  const code = new Map(read.read.map((m) => [m.publicationId, m.externalId]));
  const results: (FamilyCampaignResult & { price: number | null; campaign: ChannelCampaign | null })[] = [];
  for (const o of args.options) {
    const member = g.members.find((m) => m.publicationId === o.publicationId);
    const base = { publicationId: o.publicationId, label: code.get(o.publicationId) ?? o.publicationId, externalId: code.get(o.publicationId) ?? null, price: null, campaign: member?.campaign ?? null };
    if (!member) {
      results.push({ ...base, result: 'no_entra', message: code.has(o.publicationId) ? `A ${base.label} no la invitan a ${g.name}.` : `${base.label} todavía no está publicada en ${read.channelName}.` });
      continue;
    }
    // Cada una con su precio: se planea sola, como si fuera la única.
    const plan = planFamilyAction({ ...g, members: [member] }, { action: args.action, price: o.price, samePrice: [o.publicationId], channelName: read.channelName })[0];
    if (plan.outcome !== 'do') {
      results.push({ ...base, result: plan.outcome === 'already' ? 'ya_estaba' : 'no_entra', message: `${base.label}: ${plan.message}` });
      continue;
    }
    const choice: CampaignChoice = { action: args.action, ref: plan.ref!, name: g.name, kind: g.kind, price: plan.price, pausesOwnDiscount: member.campaign!.pausesOwnDiscount };
    if (args.mode === 'queue') {
      await queueCampaign(db, { accountId: args.accountId, publicationId: o.publicationId, choice, userId: args.userId });
      results.push({ ...base, price: plan.price, result: 'pedido', message: null });
      continue;
    }
    const r = await sendCampaignNow(db, { accountId: args.accountId, publicationId: o.publicationId, choice, userId: args.userId });
    results.push(r.ok ? { ...base, price: plan.price, result: 'hecho', message: null } : { ...base, result: 'rechazado', message: `${base.label}: ${r.error}` });
  }
  return { name: g.name, kind: g.kind, channelName: read.channelName, results };
}

/** Lo que pasó, en una frase por medida, para la pantalla y para Claude. */
export function familyResultText(r: FamilyCampaignResult, action: CampaignAction, mode: 'queue' | 'now'): string {
  if (r.result === 'pedido') return `${r.label}: quedó en Por subir ${action === 'join' ? 'sumarse' : 'salir'}.`;
  if (r.result === 'hecho') return `${r.label}: ${action === 'join' ? 'se sumó' : 'salió'}${mode === 'now' ? ' en el canal' : ''}.`;
  return r.message ?? `${r.label}: no se pudo.`;
}
