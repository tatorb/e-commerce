import { runInGroups } from '@/lib/pool';
import { readOne } from '@/lib/channel-sync';
import { Prisma, type PrismaClient } from '@/generated/prisma/client';
import { familyMemberIds } from '@/domain/family-members';
import { parseWarranty, sameWarranty, WarrantyError, warrantyFromText, warrantyKey, warrantyLabel, type Warranty } from '@/domain/warranty';

export { WarrantyError };

// La garantía de las publicaciones y la de la cuenta. Cargarla en una
// publicación la deja en el borrador: se sube desde Por subir, o sola. En una
// familia es de la familia: se guarda en todas sus medidas. Recibe la base por
// parámetro para poder probarlo.

type Db = PrismaClient;

/** La garantía de la cuenta, o null si no se definió. */
export async function accountWarranty(db: Db, accountId: string): Promise<Warranty | null> {
  const a = await db.account.findUnique({ where: { id: accountId }, select: { warranty: true } });
  return parseWarranty(a?.warranty);
}

/** Guarda la garantía de la cuenta. No cambia ninguna publicación. */
export async function setAccountWarranty(db: Db, accountId: string, warranty: Warranty | null): Promise<void> {
  await db.account.update({ where: { id: accountId }, data: { warranty: warranty === null ? Prisma.DbNull : warranty } });
}

/**
 * La garantía con la que se crea una publicación en el canal: la de la
 * publicación, si tiene; si no, la de la cuenta; si no, la que dice la ficha
 * con la forma "6 meses". De dónde salió, para decirlo.
 */
export function warrantyForCreate(
  publication: unknown,
  account: Warranty | null,
  fichaText: string | null,
): { warranty: Warranty | null; from: 'publicación' | 'cuenta' | 'ficha' | null } {
  const own = parseWarranty(publication);
  if (own) return { warranty: own, from: 'publicación' };
  if (account) return { warranty: account, from: 'cuenta' };
  const ficha = warrantyFromText(fichaText);
  return ficha ? { warranty: ficha, from: 'ficha' } : { warranty: null, from: null };
}

export type WarrantyRow = {
  id: string;
  externalId: string | null;
  title: string | null;
  // La que tiene hoy: la de la app o, si no la cambió, la del canal.
  current: string;
};

export type WarrantyPlan = {
  warranty: string;
  // Cuántas se miraron, contando las otras medidas de cada familia.
  total: number;
  // Las que van a cambiar en la app y quedan para subir.
  changing: WarrantyRow[];
  // Las que ya tienen esa garantía.
  same: number;
  // De las que ya la tienen, las que seguían a la del canal y quedan elegidas en la app.
  marked: number;
  // Las que todavía no están en el canal: la usan al crearse.
  unpublished: number;
  // Las pedidas que no son de la cuenta.
  notFound: string[];
};

/**
 * Carga esa garantía en las publicaciones (todas las de la cuenta sin la
 * lista). Una familia lleva la misma en todas sus medidas, aunque se pida una
 * sola. Con dryRun solo cuenta: no cambia nada. Las eliminadas no se tocan.
 */
export async function setWarranties(
  db: Db,
  args: { accountId: string; publicationIds?: string[]; warranty: Warranty; dryRun?: boolean },
): Promise<WarrantyPlan> {
  const notFound: string[] = [];
  let ids: string[];
  if (args.publicationIds) {
    const own = await db.publication.findMany({ where: { id: { in: args.publicationIds }, product: { accountId: args.accountId } }, select: { id: true } });
    const found = new Set(own.map((p) => p.id));
    notFound.push(...args.publicationIds.filter((id) => !found.has(id)));
    // Las demás medidas de sus familias, en una sola consulta.
    const families = await db.publication.findMany({ where: { id: { in: [...found] }, familyId: { not: null } }, select: { familyId: true } });
    const familyIds = [...new Set(families.map((f) => f.familyId!))];
    const members = familyIds.length ? await db.publication.findMany({ where: { familyId: { in: familyIds } }, select: { id: true } }) : [];
    ids = [...new Set([...found, ...members.map((m) => m.id)])];
  } else {
    ids = (await db.publication.findMany({ where: { product: { accountId: args.accountId } }, select: { id: true } })).map((p) => p.id);
  }
  const rows = await db.publication.findMany({
    where: { id: { in: ids }, channelStatus: { not: 'DELETED' } },
    select: { id: true, externalId: true, title: true, warranty: true, channelCopy: { select: { warranty: true } } },
    orderBy: [{ externalId: 'asc' }, { id: 'asc' }],
  });
  const plan: WarrantyPlan = { warranty: warrantyLabel(args.warranty), total: rows.length, changing: [], same: 0, marked: 0, unpublished: 0, notFound };
  // Las que siguen a la del canal y el canal ya tiene esa: no hay nada que subir, pero quedan elegidas en la app.
  const toMark: string[] = [];
  for (const p of rows) {
    const own = parseWarranty(p.warranty);
    const current = own ?? parseWarranty(p.channelCopy?.warranty);
    if (!p.externalId) plan.unpublished++;
    // Si la app ya la tiene puesta, o sigue al canal y el canal ya la tiene, no cambia.
    if (sameWarranty(current, args.warranty) && (own !== null || p.channelCopy?.warranty)) {
      plan.same++;
      if (own === null) toMark.push(p.id);
      continue;
    }
    plan.changing.push({ id: p.id, externalId: p.externalId, title: p.title, current: current ? warrantyLabel(current) : 'Sin leer del canal' });
  }
  plan.marked = toMark.length;
  if (args.dryRun) return plan;
  // Elegida a propósito, aunque sea la misma que ya tiene el canal: deja de "seguir a la del canal".
  for (let i = 0; i < toMark.length; i += 500) {
    await db.publication.updateMany({ where: { id: { in: toMark.slice(i, i + 500) } }, data: { warranty: args.warranty } });
  }
  if (plan.changing.length === 0) return plan;
  // De a tandas, para no armar un pedido enorme.
  for (let i = 0; i < plan.changing.length; i += 500) {
    await db.publication.updateMany({ where: { id: { in: plan.changing.slice(i, i + 500).map((r) => r.id) } }, data: { warranty: args.warranty } });
  }
  return plan;
}

/**
 * Deja de cargar una garantía propia en la publicación y su familia: vuelven a
 * seguir a la del canal. Lo que estaba para subir deja de estarlo.
 */
export async function clearWarranty(db: Db, args: { accountId: string; publicationId: string }): Promise<number> {
  const p = await db.publication.findFirst({ where: { id: args.publicationId, product: { accountId: args.accountId } }, select: { id: true } });
  if (!p) throw new WarrantyError('La publicación no está en la cuenta.');
  const ids = await familyMemberIds(db, p.id);
  return (await db.publication.updateMany({ where: { id: { in: ids } }, data: { warranty: Prisma.DbNull } })).count;
}

/** La garantía de una publicación para mostrarla: la propia, la del canal y la de la cuenta. */
export async function warrantyOverview(db: Db, args: { accountId: string; publicationId: string }) {
  const [p, account] = await Promise.all([
    db.publication.findFirst({
      where: { id: args.publicationId, product: { accountId: args.accountId } },
      select: { externalId: true, warranty: true, channelCopy: { select: { warranty: true } }, product: { select: { warranty: true } } },
    }),
    accountWarranty(db, args.accountId),
  ]);
  if (!p) return null;
  const own = parseWarranty(p.warranty);
  const channel = parseWarranty(p.channelCopy?.warranty);
  return {
    published: Boolean(p.externalId),
    own,
    channel,
    account,
    // Con la que se crearía hoy, si todavía no está en el canal.
    forCreate: warrantyForCreate(p.warranty, account, p.product.warranty),
    // Si la propia todavía no está en el canal.
    pending: own !== null && p.externalId !== null && !sameWarranty(own, channel),
  };
}

export type WarrantyOverview = NonNullable<Awaited<ReturnType<typeof warrantyOverview>>>;

/**
 * La garantía propia que no coincide con la que tiene el canal, aunque la app
 * crea que no hay nada por subir: pasa cuando el canal la cambió por su
 * cuenta, por ejemplo entre las opciones de venta de un mismo producto. La
 * garantía que se puso en la app manda: se vuelve a leer del canal y, si es
 * distinta, queda por subir. Devuelve las que quedaron por subir.
 */
export async function markWarrantyMismatch(db: PrismaClient, args: { accountId: string; publicationIds: string[]; budgetMs: number }): Promise<string[]> {
  const started = Date.now();
  const rows = await db.publication.findMany({
    where: { id: { in: args.publicationIds }, product: { accountId: args.accountId }, externalId: { not: null }, channelStatus: { not: 'DELETED' } },
    select: { id: true, warranty: true },
  });
  const marked: string[] = [];
  const own = rows.filter((r) => parseWarranty(r.warranty) !== null);
  // De a varias a la vez: cada una es un pedido al canal.
  const { done } = await runInGroups(
    own.map((r) => r.id),
    (id) => id,
    async (id) => {
      // La que puso la app, antes de leer: al leer, un cambio del canal la pisaría.
      const mine = parseWarranty(own.find((r) => r.id === id)!.warranty);
      // Leída de nuevo, para comparar con lo que el canal tiene de verdad.
      await readOne(db, { accountId: args.accountId, publicationId: id }).catch(() => null);
      const p = await db.publication.findUnique({ where: { id }, select: { warranty: true, channelCopy: { select: { warranty: true, fingerprints: true, agreed: true } } } });
      if (!p?.channelCopy || mine === null || sameWarranty(mine, parseWarranty(p.channelCopy.warranty))) return false;
      // La de la app sigue siendo la que se puso.
      if (!sameWarranty(mine, parseWarranty(p.warranty))) await db.publication.update({ where: { id }, data: { warranty: mine } });
      // Lo acordado pasa a ser lo que tiene el canal: así lo de la app queda como un cambio por subir.
      const prints = (p.channelCopy.fingerprints ?? {}) as Record<string, unknown>;
      const agreed = { ...((p.channelCopy.agreed ?? {}) as Record<string, unknown>), warranty: prints.warranty ?? warrantyKey(parseWarranty(p.channelCopy.warranty)) };
      await db.channelCopy.update({ where: { publicationId: id }, data: { agreed: agreed as Prisma.InputJsonValue } });
      return true;
    },
    { concurrency: 4, budgetMs: Math.max(0, args.budgetMs - (Date.now() - started)) },
  );
  for (const [id, yes] of done) if (yes) marked.push(id);
  return marked;
}
