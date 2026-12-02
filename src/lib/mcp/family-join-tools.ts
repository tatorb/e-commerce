import { z } from 'zod';
import { FamilyError, joinMeasures } from '@/lib/families';
import { titleOrUntitled } from '@/domain/publication-title';
import { McpToolError, accountArg, defineTool, findPublication, resolveAccount } from './tool';
import { readVariantInfo, renameVariant, type VariantInfo } from '@/channels/mercadolibre/family-repair';
import { withAccessToken } from '@/lib/connections';

// Juntar en una familia de la app medidas que en el canal ya son de la misma
// familia, como la pantalla Familias de Importar.

const joinTool = defineTool({
  name: 'join_family_measures',
  section: 'importar',
  title: 'Juntar medidas en una familia',
  description:
    'Como la pantalla Familias de Importar: junta en una familia de la app publicaciones del mismo producto y de la misma tienda que en el canal ya son medidas de la misma familia (por ejemplo la -0,30 y la -0,60). Si una ya está en una familia de la app, suma las otras a esa. Lo de la familia queda igual en todas, tomado de la principal: el título, la descripción, los datos de catálogo, las preguntas frecuentes y las reglas del bot (si eran distintas, se juntan) y el paso del pipeline; cada una conserva su precio si era distinto. Cada una tiene que saber qué medida vende: si no se sabe por el SKU, pasala en medidas, con el nombre de la medida de la ficha. Con solo_mostrar (así viene) dice qué haría y qué lo frena; se aplica cuando la persona confirma. No cambia nada en el canal.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.array(z.string().min(1)).min(2).max(30).describe('Las medidas a juntar: su código del canal, link o id.'),
    medidas: z
      .array(z.object({ publicacion: z.string().min(1), medida: z.string().min(1).describe('La medida de la ficha, por ejemplo "-0,30" o "STD".') }))
      .optional()
      .describe('La medida que vende cada publicación, para las que no se sabe por el SKU.'),
    solo_mostrar: z.boolean().default(true),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const ids: string[] = [];
    for (const ref of args.publicaciones) ids.push(await findPublication(ctx.db, account.id, ref));
    const measures: Record<string, string> = {};
    const keyOf = (label: string, options: { key: string; label: string }[]) => {
      const norm = (s: string) => s.replace(/\s+/g, '').replace(',', '.').toLowerCase();
      return options.find((o) => norm(o.label) === norm(label) || norm(o.key) === norm(label))?.key ?? label;
    };
    // Primero sin aplicar: para conocer las medidas de la ficha.
    let plan = await joinMeasures(ctx.db, { accountId: account.id, publicationIds: ids, apply: false, userId: ctx.userId });
    for (const m of args.medidas ?? []) measures[await findPublication(ctx.db, account.id, m.publicacion)] = keyOf(m.medida, plan.measures);
    try {
      plan = await joinMeasures(ctx.db, { accountId: account.id, publicationIds: ids, measures, apply: !args.solo_mostrar, userId: ctx.userId });
    } catch (e) {
      if (e instanceof FamilyError) throw new McpToolError(e.message);
      throw e;
    }
    const blocking = plan.problems.filter((p) => !p.startsWith('Todavía no se leyó'));
    const applied = 'familyId' in plan && plan.familyId;
    if (applied) ctx.touched = { ...ctx.touched, publicationId: ids[0] };
    return {
      producto: plan.productName,
      familia_en_el_canal: plan.channelFamilyId ?? 'sin leer',
      medidas: plan.members.map((m) => ({ publicacion: m.externalId ?? m.id, titulo: titleOrUntitled(m.title), medida: m.measure ?? 'sin elegir', ya_en_una_familia: m.family !== null })),
      medidas_de_la_ficha: plan.measures.map((m) => m.label),
      ...(plan.problems.length > 0 ? { avisos: plan.problems } : {}),
      resultado: applied
        ? `Juntadas en la familia: se sumaron ${'joined' in plan ? plan.joined : 0}.`
        : blocking.length > 0
          ? 'No se puede juntar todavía: mirá avisos.'
          : args.solo_mostrar
            ? 'Se pueden juntar. Mostrale a la persona las medidas y, si confirma, llamá con solo_mostrar false.'
            : 'No se juntaron.',
    };
  },
});


const infoOut = (v: VariantInfo) => ({
  publicacion: v.itemId,
  estado: v.status,
  nombre_de_familia: v.familyName,
  producto_en_el_canal: v.userProductId,
  familia_en_el_canal: v.familyId,
  caracteristica_de_variante: v.variant.map((a) => `${a.name}: ${a.value ?? 'sin valor'}`),
});

const joinInChannelTool = defineTool({
  name: 'join_family_in_channel',
  section: 'importar',
  title: 'Unir en el canal medidas que quedaron sueltas',
  description:
    'Para medidas del mismo producto que en Mercado Libre quedaron como publicaciones sueltas, sin selector de medida, porque su característica de variante se llama distinto (por ejemplo «Medida» en una y «Medidas» en la otra). Lee del canal cómo está cada una (su producto, su familia y su característica de variante) y, con solo_mostrar false, prueba cambiarles el nombre de la característica a las sueltas para que sea el mismo de la referencia, conservando su valor. Cada intento queda en el registro de la publicación con lo que respondió Mercado Libre. Después vuelve a leer y dice si quedaron en la misma familia. Si Mercado Libre no lo permite, devuelve su respuesta exacta y el otro camino: crear la medida suelta dentro del producto de la otra y finalizar las sueltas, que no se hace desde acá ni sin que la persona confirme. No finaliza ni crea nada. Con solo_mostrar (así viene) solo lee y dice qué mandaría.',
  input: z.object({
    cuenta: accountArg,
    sueltas: z.array(z.string().min(1)).min(1).max(12).describe('Las publicaciones que quedaron sueltas: las formas de cobro de la medida que no se unió.'),
    referencia: z.string().min(1).describe('Una publicación de la otra medida, la que tiene la característica con el nombre que tiene que quedar.'),
    solo_mostrar: z.boolean().default(true),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const load = async (ref: string) => {
      const id = await findPublication(ctx.db, account.id, ref);
      const p = await ctx.db.publication.findUniqueOrThrow({ where: { id }, select: { id: true, externalId: true, storeId: true, store: { select: { channel: { select: { kind: true } } } } } });
      if (!p.externalId) throw new McpToolError(`${ref} todavía no está publicada en el canal.`);
      if (p.store.channel.kind !== 'MERCADOLIBRE') throw new McpToolError('Esto es solo para Mercado Libre.');
      return { id: p.id, externalId: p.externalId, storeId: p.storeId };
    };
    const reference = await load(args.referencia);
    const loose: { id: string; externalId: string; storeId: string }[] = [];
    for (const ref of args.sueltas) loose.push(await load(ref));
    return withAccessToken(ctx.db, reference.storeId, async (token) => {
      const ref = await readVariantInfo(token, reference.externalId);
      const target = ref.variant[0];
      if (!target) throw new McpToolError(`No encontré la característica de variante de ${reference.externalId} en Mercado Libre: no sé qué nombre tiene que quedar.`);
      const out = [];
      for (const p of loose) {
        const before = await readVariantInfo(token, p.externalId);
        const from = before.variant.find((a) => a.name.toLowerCase() !== target.name.toLowerCase()) ?? null;
        const same = before.variant.some((a) => a.name.toLowerCase() === target.name.toLowerCase());
        const row: Record<string, unknown> = { antes: infoOut(before) };
        if (before.familyId && before.familyId === ref.familyId) row.resultado = 'Ya está en la misma familia que la referencia.';
        else if (!from && same) row.resultado = `Ya tiene la característica «${target.name}» y sigue en otra familia: el nombre no es lo que las separa.`;
        else if (!from || !from.value) row.resultado = 'No encontré su característica de variante con un valor: no hay qué renombrar.';
        else if (args.solo_mostrar) row.se_mandaria = `Sacar «${from.name}: ${from.value}» y poner «${target.name}: ${from.value}».`;
        else {
          const r = await renameVariant(token, p.externalId, from, target.name, from.value);
          const after = await readVariantInfo(token, p.externalId);
          const joined = Boolean(after.familyId && after.familyId === ref.familyId);
          const message = r.ok
            ? `Unir a la familia: se cambió la característica «${from.name}» por «${target.name}» (${from.value}). ${joined ? 'Quedó en la misma familia que ' + reference.externalId + '.' : 'Mercado Libre lo aceptó pero sigue en otra familia.'}`
            : `Unir a la familia: se probó cambiar la característica «${from.name}» por «${target.name}» (${from.value}) y Mercado Libre respondió ${r.error}`;
          await ctx.db.channelSyncChange.create({
            data: { publicationId: p.id, field: 'attributes', kind: r.ok ? 'SENT' : 'REJECTED', before: `${from.name}: ${from.value}`, after: `${target.name}: ${from.value}`, message: message.slice(0, 1500), userId: ctx.userId },
          });
          row.se_mando = r.sent;
          row.mercado_libre = r.ok ? 'lo aceptó' : r.error;
          row.despues = infoOut(after);
          row.resultado = joined ? 'Unida a la familia de la referencia.' : r.ok ? 'Aceptado, pero sigue en otra familia.' : 'Mercado Libre no lo permitió.';
        }
        out.push(row);
      }
      const failed = out.some((r) => typeof r.resultado === 'string' && /no lo permitió|sigue en otra familia/.test(r.resultado));
      return {
        referencia: infoOut(ref),
        sueltas: out,
        ...(args.solo_mostrar ? { como_sigue: 'Mostrale esto a la persona y, si confirma, llamá con solo_mostrar false.' } : {}),
        ...(failed
          ? { otro_camino: 'Crear la medida suelta dentro del producto de la otra medida (create_sale_option o recreate_product_in_category) y finalizar las sueltas al final. No se hizo nada de eso: primero tiene que confirmarlo la persona.' }
          : {}),
      };
    });
  },
});

export const FAMILY_JOIN_TOOLS = [joinTool, joinInChannelTool];
