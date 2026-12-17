import type { Prisma } from '@/generated/prisma/client';
import { normalizeText } from './catalog-data';

// Un combo de una sola pieza, por ejemplo el juego de 4 armado con 2 unidades
// del mismo producto, es la misma pieza vendida de a varias: sus
// compatibilidades, su ficha técnica y la investigación del fabricante son
// las de la pieza. Se copian de ella cada vez que cambian, así todo lo que lee
// la ficha del combo sigue funcionando igual. Lo propio del combo es su
// nombre, su contenido del kit, sus fotos y sus publicaciones. Un combo de
// varias piezas no hereda nada: su ficha es suya.
//
// La ficha técnica del combo parte de la de su pieza y puede cambiar datos: uno
// que dice otra cosa ("Presentación: 4 pistones") o uno que no lleva. Esos
// cambios se guardan aparte y se aplican encima cada vez que hereda, así lo
// que se corrige en la pieza sigue llegando al combo.

type Tx = Prisma.TransactionClient;

/** La única pieza de un combo, o null si no es un combo de una sola pieza. */
export async function solePiece(tx: Tx, productId: string): Promise<string | null> {
  const p = await tx.product.findUnique({ where: { id: productId }, select: { kind: true, comboItems: { select: { productId: true } } } });
  return p?.kind === 'COMBO' && p.comboItems.length === 1 ? p.comboItems[0].productId : null;
}

type Spec = { name: string; value: string };
type Override = { name: string; value: string | null };

const specsOf = (raw: unknown): Spec[] =>
  Array.isArray(raw) ? raw.flatMap((x) => (x && typeof x === 'object' && typeof (x as Spec).name === 'string' && typeof (x as Spec).value === 'string' ? [{ name: (x as Spec).name, value: (x as Spec).value }] : [])) : [];
const overridesOf = (raw: unknown): Override[] =>
  Array.isArray(raw)
    ? raw.flatMap((x) => (x && typeof x === 'object' && typeof (x as Override).name === 'string' ? [{ name: (x as Override).name, value: typeof (x as Override).value === 'string' ? (x as Override).value : null }] : []))
    : [];
const same = (a: string, b: string) => normalizeText(a) === normalizeText(b);

/** Lo que cambia la ficha técnica pedida contra la de la pieza: los datos distintos o nuevos, y los que no lleva. */
export function specOverrides(piece: unknown, wanted: unknown): Override[] {
  const base = specsOf(piece);
  const next = specsOf(wanted);
  return [
    ...next.filter((w) => !base.some((b) => same(b.name, w.name) && b.value === w.value)),
    ...base.filter((b) => !next.some((w) => same(w.name, b.name))).map((b) => ({ name: b.name, value: null })),
  ];
}

/** La ficha técnica de la pieza con los cambios del combo encima, en el orden de la pieza y lo nuevo al final. */
export function withOverrides(piece: unknown, overrides: unknown): Spec[] {
  const out = specsOf(piece).map((s) => ({ ...s }));
  for (const o of overridesOf(overrides)) {
    const at = out.findIndex((s) => same(s.name, o.name));
    if (o.value === null) {
      if (at >= 0) out.splice(at, 1);
    } else if (at >= 0) out[at] = { name: o.name, value: o.value };
    else out.push({ name: o.name, value: o.value });
  }
  return out;
}

async function copyFicha(tx: Tx, pieceId: string, comboId: string): Promise<void> {
  const piece = await tx.product.findUnique({
    where: { id: pieceId },
    select: {
      specs: true,
      compatibilities: { orderBy: { position: 'asc' } },
      research: { select: { manufacturerSite: true, manufacturerProductUrl: true, manufacturerText: true, clarifications: true, storeKnowledge: true, competitorQuestions: true } },
    },
  });
  if (!piece) return;
  const combo = await tx.product.findUnique({ where: { id: comboId }, select: { specOverrides: true } });
  await tx.product.update({ where: { id: comboId }, data: { specs: withOverrides(piece.specs, combo?.specOverrides) as Prisma.InputJsonValue } });
  await tx.compatibility.deleteMany({ where: { productId: comboId } });
  if (piece.compatibilities.length > 0) {
    await tx.compatibility.createMany({
      data: piece.compatibilities.map((c) => ({
        productId: comboId,
        vehicleBrand: c.vehicleBrand,
        model: c.model,
        engine: c.engine,
        displacement: c.displacement,
        fuel: c.fuel,
        power: c.power,
        excludedVersions: c.excludedVersions,
        yearFrom: c.yearFrom,
        yearTo: c.yearTo,
        note: c.note,
        position: c.position,
      })),
    });
  }
  if (piece.research) {
    await tx.productResearch.upsert({ where: { productId: comboId }, update: piece.research, create: { productId: comboId, ...piece.research } });
  }
}

/**
 * Deja al día la ficha heredada después de un cambio en ese producto: si es un
 * combo de una sola pieza, toma la de su pieza; si es la única pieza de algún
 * combo, se la pasa. Devuelve los combos que actualizó.
 */
export async function syncComboFicha(tx: Tx, productId: string): Promise<string[]> {
  const done: string[] = [];
  const piece = await solePiece(tx, productId);
  if (piece) {
    await copyFicha(tx, piece, productId);
    done.push(productId);
  }
  // Los combos que tienen a este producto como única pieza.
  const combos = await tx.product.findMany({
    where: { kind: 'COMBO', comboItems: { some: { productId } } },
    select: { id: true, _count: { select: { comboItems: true } } },
  });
  for (const c of combos) {
    if (c._count.comboItems !== 1) continue;
    await copyFicha(tx, productId, c.id);
    done.push(c.id);
  }
  return done;
}
