import { markWarrantyMismatch } from '@/lib/warranty';
import { attributeDiff } from '@/domain/channel-sync';
import { parseRemovedAttributes, returnedAttributes } from '@/domain/removed-attributes';
import { parseNameValueList } from '@/domain/name-value';
import { upgradeCatalogPrints } from '@/lib/channel-sync';
import { z } from 'zod';
import { ConnectError } from '@/channels/connect';
import { logActivity } from '@/lib/activity';
import { pushDrafts, PushError, settleIfSharedPhotosMatch, settleSharedPhotos } from '@/lib/channel-push';
import { readOne } from '@/lib/channel-sync';
import { photoSiblings } from '@/lib/media';
import { listToPush } from '@/lib/queries/sync';
import { PUSH_BUDGET_MS } from './price-tools';
import { runInGroups } from '@/lib/pool';
import { parseWarranty, warrantyLabel } from '@/domain/warranty';
import { accountArg, defineTool, findPublications, resolveAccount } from './tool';
import { picturesOverLimit } from '@/lib/category-limits';

// Subir al canal un solo dato que quedó en Por subir, el título, la
// descripción, la garantía o las fotos, como el botón de subir de Por subir pero solo eso. Son de la
// familia: con una medida van todas. Por cada publicación dice si quedó bien o
// el motivo exacto del rechazo del canal; lo que no entra en una vuelta vuelve
// en quedan.

// Cuántas publicaciones se suben a la vez: cada una hace varios pedidos al
// canal (subir y volver a leer), y Mercado Libre pide esperar si llegan demasiados juntos.
export const PUSH_CONCURRENCY = 4;
// Lo mínimo que se sube en cada vuelta, aunque armar la lista haya llevado mucho.
const MIN_PUSH_MS = 6_000;
// El pedido entero dura como mucho un minuto: armar la lista y subir tienen que entrar con margen, así una lista
// larga se parte sola en vueltas en vez de cortarse.
const TOTAL_MS = 40_000;
const RESOLVE_MS = 12_000;
const UPGRADE_MS = 6_000;
// Lo que se usa como mucho para volver a leer del canal las garantías pedidas.
const REREAD_BUDGET_MS = 12_000;
// Lo que se usa como mucho para empezar subidas de fotos en una vuelta: lo que no entra vuelve en quedan.
const PHOTOS_PUSH_MS = 22_000;
/**
 * El canal tarda en pasar las fotos nuevas a las otras formas de cobro de la medida: antes de confirmar, se espera
 * y se vuelven a leer las que todavía muestran las de antes. Hasta `tries` veces, sin pasarse del tiempo de la llamada.
 */
export const photoWait = {
  ms: 4_000,
  tries: 3,
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};

type Field = 'title' | 'description' | 'warranty' | 'photos' | 'attributes';

const TEXTS: Record<Field, { name: string; title: string; the: string; it: string; done: string; none: string; from: string; show: string; more?: string }> = {
  title: {
    name: 'push_titles',
    title: 'Subir títulos al canal',
    the: 'el título',
    it: 'subido',
    done: 'Subió el título',
    none: 'No hay títulos por subir en la cuenta.',
    from: 'set_publication_title, approve_title o el paso Título',
    show: 'qué título se va a mandar y a cuáles',
  },
  description: {
    name: 'push_descriptions',
    title: 'Subir descripciones al canal',
    the: 'la descripción',
    it: 'subida',
    done: 'Subió la descripción',
    none: 'No hay descripciones por subir en la cuenta.',
    from: 'save_description o el paso Descripción',
    show: 'qué descripción se va a mandar y a cuáles',
  },
  photos: {
    name: 'push_media',
    title: 'Subir las fotos al canal',
    the: 'las fotos',
    it: 'subida',
    done: 'Subió las fotos',
    none: 'No hay fotos por subir en la cuenta.',
    from: 'set_publication_media u Organización de multimedia',
    show: 'qué fotos se van a mandar, en qué orden y a cuáles',
    more:
      'Sube exactamente las elegidas de get_publication_media, en ese orden: la primera es la portada. Si una publicación tiene más fotos elegidas que las que acepta su categoría en el canal (por ejemplo 12 en Kits de Filtros), no la manda: va en salteadas con «La categoría acepta X fotos y tiene Y». Van también las imágenes con texto, las generadas y las del Drive. En una familia, cada medida lleva sus fotos según las medidas marcadas. Las fotos que ya están en el canal se reusan por su código, sin volver a subirlas. Los clips no se tocan: se suben a mano desde el paso Videos. Después de subir vuelve a leer las fotos del canal: confirmado_en_el_canal es true solo si quedaron las mismas y en el mismo orden. Las formas de cobro de una medida comparten las fotos en el canal: se sube una vez por medida, desde la principal, y las demás figuran subidas con el aviso de con cuál las comparten. Antes de confirmar lee las fotos de cada forma de cobro; si alguna todavía muestra las de antes, espera unos segundos y la vuelve a leer hasta tres veces, y recién si sigue atrasada da confirmado_en_el_canal false con el aviso de cuáles. Las que ya tienen en el canal las mismas fotos que otra ya subida vuelven en ya_las_tienen: no son un conflicto. Con muchas familias la tanda se parte sola: lo que no entra vuelve en quedan.',
  },
  attributes: {
    name: 'push_catalog_data',
    title: 'Subir los datos de catálogo al canal',
    the: 'los datos de catálogo',
    it: 'subidos',
    done: 'Subió los datos de catálogo',
    none: 'No hay datos de catálogo por subir en la cuenta.',
    from: 'save_catalog_data, normalize_sale_options o el paso Información',
    show: 'qué datos de catálogo se van a mandar y a cuáles',
    more:
      'Borra en el canal los datos del formulario que la app sacó (save_catalog_data con null); si el canal no los borra, lo dice en motivo. También manda marca, número de pieza y origen de la ficha del producto cuando el canal tiene otro valor: eso solo ya deja los datos de catálogo por subir. de_la_ficha dice qué se mandó; después vuelve a leer la publicación y, si el canal no lo tomó, lo dice en motivo.',
  },
  warranty: {
    name: 'push_warranties',
    title: 'Subir garantías al canal',
    the: 'la garantía',
    it: 'subida',
    done: 'Subió la garantía',
    none: 'No hay garantías por subir en la cuenta.',
    from: 'set_warranty o la publicación',
    more: 'La garantía puesta en la app manda: las publicaciones pedidas que figuran sin nada por subir se vuelven a leer del canal y, si allá hay otra garantía, se suben igual (distintas_en_el_canal dice cuántas).',
    show: 'qué garantía se va a mandar y a cuántas',
  },
};

function pushFieldTool(field: Field) {
  const t = TEXTS[field];
  const upper = t.the.charAt(0).toUpperCase() + t.the.slice(1);
  return defineTool({
    name: t.name,
    section: 'subir',
    title: t.title,
    description: `Manda al canal ${t.the} que ${field === 'photos' || field === 'attributes' ? 'quedaron' : 'quedó'} en Por subir (${t.from}), como el botón de subir de Por subir, pero solo ${t.the}: lo demás que esté por subir queda donde está.${t.more ? ` ${t.more}` : ''} En publicaciones pasá ids de la app o códigos del canal (por ejemplo MLA123456789), hasta 100; sin la lista, van todas las de la cuenta con ${t.the} por subir. ${field === 'photos' || field === 'attributes' ? `En una familia van todas sus medidas que tengan ${t.the} por subir, aunque pases una sola.` : `En una familia sube ${t.the} de todas sus medidas, aunque pases una sola.`} Saltea las que todavía no están publicadas en el canal, las que no tienen ${t.the} por subir y las que cambiaron también en el canal, y dice por qué. Por cada una devuelve si quedó bien o el motivo exacto del rechazo del canal${field === 'title' ? '; un título bloqueado por ventas no se sube: eso se decide en el paso Título' : ''}. Si son muchas, sube las que entran en una vuelta y devuelve en quedan las que faltan: volvé a llamar con esa lista. Cambia la publicación en el canal de verdad: antes de subir, mostrale a la persona ${t.show}, y esperá que confirme.`,
    input: z.object({
      cuenta: accountArg,
      publicaciones: z
        .array(z.string().min(1))
        .min(1)
        .max(100)
        .optional()
        .describe(`Las publicaciones: su id en la app o su código en el canal, hasta 100. Sin la lista, todas las de la cuenta con ${t.the} por subir.`),
    }),
    readOnly: false,
    destructive: true,
    logsItself: true,
    run: async (ctx, args) => {
      const account = await resolveAccount(ctx, args.cuenta);
      const started = Date.now();
      // Lo guardado con la comparación vieja de los datos de catálogo pasa a la nueva antes de mirar qué hay por subir.
      if (field === 'attributes') await upgradeCatalogPrints(ctx.db, { budgetMs: UPGRADE_MS }).catch(() => null);
      let pending = new Map((await listToPush(account.id, ctx.db)).map((r) => [r.id, r]));
      // Las que tienen datos de catálogo de la app distintos de los del canal sin figurar por subir: se mandan igual.
      const forced = new Set<string>();
      // draft: cambió en la app; choose: cambió también en el canal y hay que elegir.
      const stateOf = (id: string) => {
        const row = pending.get(id);
        return row?.draft.includes(field) ? 'draft' : row?.choose.includes(field) ? 'choose' : null;
      };

      const salteadas: { publicacion: string; motivo: string }[] = [];
      // Las pedidas; las otras medidas de su familia se suman sin avisar si no tienen nada por subir.
      const asked = new Set<string>();
      let ids: string[] = [];
      // Las que no se llegaron a buscar en esta vuelta.
      let sinBuscar: string[] = [];
      if (args.publicaciones) {
        // Todas juntas, en pocas consultas: con una lista larga, buscarlas de a una se llevaba el tiempo de la vuelta.
        const found = await findPublications(ctx.db, account.id, args.publicaciones, { until: started + RESOLVE_MS });
        salteadas.push(...found.missing);
        sinBuscar = found.left;
        for (const id of found.ids) asked.add(id);
        // Es de la familia: van todas sus medidas.
        const own = await ctx.db.publication.findMany({ where: { id: { in: found.ids } }, select: { id: true, familyId: true } });
        const familyIds = [...new Set(own.flatMap((p) => (p.familyId ? [p.familyId] : [])))];
        const members = familyIds.length ? await ctx.db.publication.findMany({ where: { familyId: { in: familyIds } }, orderBy: { id: 'asc' }, select: { id: true, familyId: true } }) : [];
        for (const id of found.ids) {
          const familyId = own.find((p) => p.id === id)?.familyId ?? null;
          for (const member of familyId ? members.filter((m) => m.familyId === familyId).map((m) => m.id) : [id]) if (!ids.includes(member)) ids.push(member);
        }
      } else ids = [...pending.keys()].filter((id) => stateOf(id) !== null);

      const pubs = new Map(
        (
          await ctx.db.publication.findMany({
            where: { id: { in: ids } },
            select: {
              id: true,
              familyId: true,
              externalId: true,
              title: true,
              description: true,
              warranty: true,
              mainOptionId: true,
              productId: true,
              storeId: true,
              variantKey: true,
              store: { select: { channel: { select: { name: true } } } },
              channelCopy: { select: { variations: true, details: true } },
            },
          })
        ).map((p) => [p.id, p]),
      );

      // Las que tienen más fotos que las que acepta su categoría en el canal: el canal las rechaza. No se mandan.
      if (field === 'photos' && ids.length > 0) {
        const over = await picturesOverLimit(ctx.db, ids).catch(() => new Map<string, { max: number; count: number; text: string }>());
        if (over.size > 0) {
          for (const [id, o] of over) {
            const p = pubs.get(id);
            salteadas.push({ publicacion: p?.externalId ?? id, motivo: `${o.text}: el canal no la acepta así. Sacá ${o.count - o.max === 1 ? '1 foto' : `${o.count - o.max} fotos`} con set_publication_media y volvé a subir.` });
          }
          ids = ids.filter((id) => !over.has(id));
        }
      }

      // La garantía puesta en la app manda. Las pedidas que figuran sin nada por subir se vuelven a leer
      // del canal: si allá hay otra, quedan por subir. Pasa cuando el canal la cambia por su cuenta.
      let releidas = 0;
      if (field === 'warranty' && args.publicaciones) {
        const check = ids.filter((id) => stateOf(id) !== 'draft' && pubs.get(id)?.externalId && parseWarranty(pubs.get(id)!.warranty) !== null);
        if (check.length > 0) {
          const marked = await markWarrantyMismatch(ctx.db, { accountId: account.id, publicationIds: check, budgetMs: REREAD_BUDGET_MS });
          releidas = marked.length;
          if (marked.length > 0) pending = new Map((await listToPush(account.id, ctx.db)).map((r) => [r.id, r]));
        }
      }

      // De las pedidas, las que tienen algún dato de catálogo cargado en la app distinto del leído del canal.
      const differing = new Set<string>();
      if (field === 'attributes' && args.publicaciones) {
        const rows = await ctx.db.publication.findMany({ where: { id: { in: ids } }, select: { id: true, attributes: true, removedAttributes: true, channelCopy: { select: { attributes: true } } } });
        for (const r of rows) {
          if (!r.channelCopy) continue;
          const d = attributeDiff(parseNameValueList(r.attributes), parseNameValueList(r.channelCopy.attributes));
          // También lo que se borró a propósito y sigue, o volvió, en el canal.
          const back = returnedAttributes(parseRemovedAttributes(r.removedAttributes), parseNameValueList(r.channelCopy.attributes)).filter((b) => d.removed.some((x) => x.name === b.name));
          if (d.changed.length + d.added.length + back.length > 0) differing.add(r.id);
        }
      }

      // Las fotos se comparten en el canal entre las formas de cobro de una medida. Las que ya tienen allá las mismas
      // que otra que no tiene nada pendiente quedaron bien al subir esa otra: no son un conflicto ni hay que subirlas.
      const yaLasTienen: { publicacion: string; comparte_las_fotos_con: string }[] = [];
      const settled = new Set<string>();
      if (field === 'photos') {
        for (const id of ids) {
          // Solo las que figuran para elegir: una galería por subir se compara con el canal y se sube.
          if (stateOf(id) !== 'choose' || Date.now() - started > RESOLVE_MS) continue;
          const other = await settleIfSharedPhotosMatch(ctx.db, id);
          if (other) settled.add(id);
          if (other) yaLasTienen.push({ publicacion: pubs.get(id)!.externalId ?? id, comparte_las_fotos_con: other });
        }
        if (yaLasTienen.length > 0) pending = new Map((await listToPush(account.id, ctx.db)).map((r) => [r.id, r]));
        // La principal de cada medida primero: las demás quedan cubiertas con su subida.
        ids = [...ids.filter((id) => !pubs.get(id)!.mainOptionId), ...ids.filter((id) => pubs.get(id)!.mainOptionId)];
      }
      // Las que comparten las fotos con una que ya se subió en esta vuelta, y con cuál.
      const covered = new Map<string, string>();
      // Las que figuran para elegir: si las cubre la subida de otra, no hay nada que elegir.
      const deferred = new Set<string>();

      // Primero lo que se saltea; lo que hay que subir va a la cola, en el orden pedido.
      const queue: string[] = [];
      for (const id of ids) {
        const p = pubs.get(id)!;
        const code = p.externalId ?? id;
        const channelName = p.store.channel.name;
        const state = stateOf(id);
        if (settled.has(id)) continue;
        if (!p.externalId) {
          if (asked.has(id)) salteadas.push({ publicacion: code, motivo: `Todavía no está publicada en ${channelName}: primero hay que crearla allá.` });
          continue;
        }
        if (state === 'choose' && field === 'photos') {
          deferred.add(id);
          queue.push(id);
          continue;
        }
        if (state === 'choose') {
          salteadas.push({ publicacion: code, motivo: `${upper} cambió también en ${channelName}: primero hay que elegir cuál queda, en la publicación o en Por subir.` });
          continue;
        }
        if (state === null && field === 'attributes' && differing.has(id)) {
          forced.add(id);
          queue.push(id);
          continue;
        }
        if (state === null) {
          if (asked.has(id)) salteadas.push({ publicacion: code, motivo: `No tiene ${t.the} por subir.` });
          continue;
        }
        queue.push(id);
      }

      const pushOne = async (id: string): Promise<Record<string, unknown>> => {
        const p = pubs.get(id)!;
        const code = p.externalId!;
        const value = (field === 'title' ? p.title : field === 'description' ? p.description : null)?.trim() ?? '';
        const warranty = field === 'warranty' ? parseWarranty(p.warranty) : null;
        const base = {
          publicacion: code,
          titulo: p.title,
          ...(field === 'description' ? { caracteres: value.length } : {}),
          ...(field === 'warranty' ? { garantia: warrantyLabel(warranty) } : {}),
        };
        // Se sube una vez por medida: la que comparte las fotos con una ya subida en esta vuelta quedó con ellas.
        if (field === 'photos' && covered.has(id)) {
          return { ...base, resultado: t.it, aviso: `Comparte las fotos con ${covered.get(id)} en ${p.store.channel.name}: quedaron al subir esa.`, confirmado_en_el_canal: true, _id: id };
        }
        if (deferred.has(id)) return { ...base, _skip: `${upper} cambió también en ${p.store.channel.name}: primero hay que elegir cuál queda, en la publicación o en Por subir.` };
        try {
          const r = await pushDrafts(ctx.db, { accountId: account.id, publicationId: id, fields: [field], campaigns: false, userId: ctx.userId, ...(forced.has(id) ? { force: [field] } : {}) });
          // Las que comparten las fotos con esta: quedan cubiertas, y se confirma leyendo las fotos de cada una.
          let shared: { total: number; different: string[] } | null = null;
          if (field === 'photos' && r.sent.includes(field)) {
            const siblings = await photoSiblings(ctx.db, { id: p.id, productId: p.productId, storeId: p.storeId, variantKey: p.variantKey, copy: p.channelCopy });
            for (const s of siblings) covered.set(s.id, code);
            if (siblings.length > 0) {
              const behind = async () => {
                const copies = await ctx.db.channelCopy.findMany({ where: { publicationId: { in: [p.id, ...siblings.map((s) => s.id)] } }, select: { publicationId: true, photoIds: true } });
                const mine = JSON.stringify(copies.find((c) => c.publicationId === p.id)?.photoIds ?? []);
                return siblings.filter((s) => JSON.stringify(copies.find((c) => c.publicationId === s.id)?.photoIds ?? null) !== mine);
              };
              let late = await behind();
              // Las atrasadas: se espera y se vuelven a leer del canal antes de dar la respuesta.
              for (let i = 0; late.length > 0 && i < photoWait.tries && Date.now() - started + photoWait.ms < TOTAL_MS; i++) {
                await photoWait.sleep(photoWait.ms);
                for (const s of late) await readOne(ctx.db, { accountId: account.id, publicationId: s.id }).catch(() => null);
                await settleSharedPhotos(ctx.db, late.map((s) => s.id));
                late = await behind();
              }
              shared = { total: siblings.length, different: late.map((s) => s.externalId) };
            }
          }
          const rejected = r.rejected.find((x) => x.field === field);
          const sent = r.sent.includes(field);
          // Como el botón de Por subir: queda en la actividad de la persona, hecho por Claude.
          await logActivity(ctx.db, {
            userId: ctx.userId,
            accountId: account.id,
            section: 'subir',
            summary: 'Subió cambios al canal',
            publicationId: id,
            detail: sent ? t.done : (rejected?.message ?? null),
            via: 'CLAUDE',
          });
          return {
            ...base,
            // Sin nada que subir porque la única diferencia la pone el canal: no es un rechazo.
            resultado: sent ? t.it : !rejected && r.notes?.some((n) => n.field === field) ? 'sin cambios' : 'rechazado',
            ...(rejected ? { motivo: rejected.message } : {}),
            ...(r.notes?.some((n) => n.field === field) ? { aviso: r.notes.filter((n) => n.field === field).map((n) => n.message).join(' ') } : {}),
            // Si releído sigue algo que se mandó a borrar, no se da por confirmado.
            confirmado_en_el_canal: r.confirmed && !(sent && rejected) && !(shared && shared.different.length > 0),
            ...(shared
              ? {
                  formas_de_cobro_con_las_mismas_fotos: `${shared.total - shared.different.length}/${shared.total}`,
                  ...(shared.different.length > 0 ? { aviso: `Releídas del canal, estas todavía no muestran las mismas fotos que ${code}: ${shared.different.join(', ')}. Se esperó y se volvieron a leer, y Mercado Libre puede tardar unos minutos más en pasarlas: volvé a leerlas con sync_now.` } : {}),
                }
              : {}),
            ...(r.ficha
              ? {
                  de_la_ficha: r.ficha.sent.map((f) => ({ dato: f.label, en_el_canal_antes: f.from, se_mando: f.to ?? 'borrarlo, porque la ficha lo tiene vacío', lo_tomo: r.confirmed ? !r.ficha!.notTaken.some((n) => n.field === f.field) : 'sin confirmar' })),
                }
              : {}),
            ...(field === 'photos' && sent ? { _id: id } : {}),
          };
        } catch (e) {
          if (!(e instanceof PushError || e instanceof ConnectError)) {
            console.error(`${t.name}: no se pudo subir`, e instanceof Error ? e.message : e);
          }
          return {
            ...base,
            resultado: 'error',
            motivo: e instanceof PushError || e instanceof ConnectError ? e.message : 'No se pudo subir: hubo un error en la app. Probá de nuevo.',
          };
        }
      };

      // Cada una se sube y se vuelve a leer del canal: varias a la vez, las de
      // una misma familia de a una (comparten lo que se lee del canal).
      // Las fotos, las del mismo producto de a una: las formas de cobro de una medida las comparten aunque no sean de una familia.
      const { done, left } = await runInGroups(queue, (id) => pubs.get(id)!.familyId ?? (field === 'photos' ? pubs.get(id)!.productId : id), pushOne, {
        concurrency: PUSH_CONCURRENCY,
        // Armar la lista puede llevar su tiempo con muchas: igual queda un rato para subir, así cada vuelta avanza.
        // Y nunca más que lo que queda del minuto que dura el pedido: lo que no entra vuelve en quedan.
        // Subir fotos es lo más lento: cada una manda todas sus fotos y vuelve a leer a las que las comparten.
        budgetMs: Math.max(MIN_PUSH_MS, Math.min(field === 'photos' ? PHOTOS_PUSH_MS : PUSH_BUDGET_MS, TOTAL_MS - (Date.now() - started))),
      });
      const subidas = queue.flatMap((id) => {
        const r = done.get(id);
        if (!r) return [];
        if (r._skip) {
          salteadas.push({ publicacion: String(r.publicacion), motivo: String(r._skip) });
          return [];
        }
        return [r];
      });
      const quedan = [...left.map((id) => pubs.get(id)!.externalId!), ...sinBuscar];
      // Las fotos: confirmadas solo si, releídas del canal, son las mismas y en el mismo orden que las elegidas.
      if (field === 'photos' && subidas.some((x) => x._id)) {
        const after = new Map((await listToPush(account.id, ctx.db)).map((r) => [r.id, r]));
        for (const x of subidas) {
          if (!x._id) continue;
          const row = after.get(x._id as string);
          const same = !row || (!row.draft.includes('photos') && !row.choose.includes('photos'));
          if (x.confirmado_en_el_canal && !same) {
            x.confirmado_en_el_canal = false;
            x.aviso = 'Releídas del canal, las fotos no quedaron iguales o en el mismo orden que las elegidas: mirá la publicación.';
          }
          delete x._id;
        }
      }
      return {
        subidas,
        ...(releidas > 0 ? { distintas_en_el_canal: releidas, aviso_de_garantia: `Releídas del canal, ${releidas} tenían otra garantía que la de la app: quedaron por subir.` } : {}),
        ...(yaLasTienen.length > 0 ? { ya_las_tienen: yaLasTienen, aviso_de_fotos_compartidas: 'Estas comparten las fotos en el canal con otra que ya se subió: ya tienen las fotos correctas, no había nada que subir ni que elegir.' } : {}),
        ...(salteadas.length > 0 ? { salteadas } : {}),
        ...(quedan.length > 0 ? { quedan, aviso: 'No entraron todas en esta vuelta: volvé a llamar con la lista de quedan.' } : {}),
        ...(ids.length === 0 && salteadas.length === 0 ? { aviso: t.none } : {}),
      };
    },
  });
}

export const PUSH_TOOLS = [pushFieldTool('title'), pushFieldTool('description'), pushFieldTool('warranty'), pushFieldTool('photos'), pushFieldTool('attributes')];
