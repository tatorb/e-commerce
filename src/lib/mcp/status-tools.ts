import { z } from 'zod';
import { CHANNEL_STATUS_LABEL, channelStatusLabel, CLOSE_MAX_TRIES, STATUS_ACTIONS } from '@/domain/channel-status';
import { changeStatus, deleteInChannel, deletePlan } from '@/lib/channel-status';
import { McpToolError, accountArg, defineTool, publicationArg, resolveAccount, resolvePublication } from './tool';

// Pausar, reactivar y finalizar una publicación en el canal desde Claude, con
// las mismas reglas y el mismo permiso que en la app. Finalizar pide repetir el
// código, porque no tiene vuelta atrás: para volver a vender hay que
// republicarla y le da otro código. Eliminar queda en la app.

const ACTION = { pausar: 'pause', reactivar: 'activate', finalizar: 'close' } as const;

const setPublicationStatusTool = defineTool({
  name: 'set_publication_status',
  section: 'subir',
  title: 'Pausar, reactivar o finalizar una publicación en el canal',
  description:
    `Pausa una publicación activa, reactiva una pausada o inactiva, o finaliza una activa, pausada o inactiva, en el canal. Pausada no se ve ni se vende. Finalizada tampoco, y no tiene vuelta atrás: para volver a venderla hay que republicarla, con otro código, y pierde sus visitas. Para finalizar, repetí el código de la publicación en confirmar_codigo. Una que se quedó sin stock conviene reactivarla después de cargar el stock del producto: si el canal no deja, devuelve el motivo. Si es una publicación vieja con varias medidas adentro, el cambio va a todas. Eliminar se hace en la app. Con dejar_pendiente, si no se puede finalizar ahora (por ejemplo porque el canal la tiene en revisión y pide corregir datos), queda anotada por finalizar, con una tarea: la app se lo pide al canal en el momento y después cada hora, primero finalizar y, si el canal no deja, eliminar, que es lo que ofrece su panel. La respuesta trae lo que contestó el canal, tal cual. Si el canal dice que no ${CLOSE_MAX_TRIES} veces, la app deja de reintentar y la tarea pide eliminarla a mano en el panel del canal; se cierra sola cuando la lee finalizada o eliminada. Sirve para las viejas de un producto que se recreó en otra categoría. Antes de cambiarlo, mostrale a la persona qué publicación vas a cambiar y esperá que confirme; para finalizar, que confirme el código.`,
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    accion: z.enum(['pausar', 'reactivar', 'finalizar']).describe('pausar = deja de verse y de venderse; reactivar = vuelve a la venta; finalizar = se cierra para siempre.'),
    confirmar_codigo: z.string().optional().describe('Para finalizar: el código de la publicación en el canal, por ejemplo MLA123456789, el mismo que confirmó la persona.'),
    dejar_pendiente: z
      .preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() === 'true' : v), z.boolean().optional())
      .describe('Para finalizar: true = si ahora no se puede, queda anotada por finalizar con una tarea, y la app lo intenta en el momento y después cada hora (finalizar y, si no, eliminar).'),
    motivo: z.string().max(300).optional().describe('Con dejar_pendiente: por qué hay que finalizarla, para la tarea.'),
  }),
  readOnly: false,
  destructive: true,
  run: async (ctx, args) => {
    const account = await resolveAccount(ctx, args.cuenta);
    const publicationId = await resolvePublication(ctx, account.id, args.publicacion);
    const action = ACTION[args.accion];
    if (action === 'close') {
      const pub = await ctx.db.publication.findUniqueOrThrow({ where: { id: publicationId }, select: { externalId: true } });
      const sent = args.confirmar_codigo?.trim().toUpperCase().replace(/-/g, '');
      if (!pub.externalId || sent !== pub.externalId.toUpperCase()) {
        throw new McpToolError(`Para finalizar, repetí el código de la publicación en confirmar_codigo${pub.externalId ? ` (${pub.externalId})` : ''}, después de que la persona lo confirme.`);
      }
    }
    const r = await changeStatus(ctx.db, { accountId: account.id, publicationIds: [publicationId], action, userId: ctx.userId });
    const failed = r.failed[0];
    if (failed && action === 'close' && args.dejar_pendiente) {
      // Queda anotada, y se le pide al canal ahora mismo por los dos caminos: finalizar y, si no deja, eliminar.
      // Se carga recién acá: trae media base consigo, y este archivo lo usan pruebas que no la tienen.
      const { closePendingPass, markPendingClose } = await import('@/lib/recreate');
      const why = args.motivo?.trim() || 'Hay que sacarla de la venta: ya fue reemplazada.';
      const marked = await markPendingClose(ctx.db, { accountId: account.id, publicationIds: [publicationId], why, userId: ctx.userId });
      const pass = await closePendingPass(ctx.db, { publicationIds: [publicationId] });
      const now = await ctx.db.publication.findUniqueOrThrow({ where: { id: publicationId }, select: { channelStatus: true, closeTries: true, closeLastError: true, closeManual: true, closeTaskId: true } });
      if (pass.closed > 0) return { listo: true, estado: CHANNEL_STATUS_LABEL[now.channelStatus], como: now.channelStatus === 'DELETED' ? 'El canal no dejó finalizarla en el estado en que estaba, pero sí eliminarla.' : 'Estaba en revisión o inactiva: se le pidió igual al canal, y la finalizó.' };
      return {
        listo: false,
        quedo_por_finalizar: true,
        ...(marked.taskId ? { tarea_nueva: marked.taskId } : { ya_estaba_anotada: true }),
        estado: CHANNEL_STATUS_LABEL[now.channelStatus],
        intentos: now.closeTries,
        respuesta_del_canal: now.closeLastError ?? failed.message,
        como_sigue: now.closeManual
          ? 'El canal no deja finalizarla ni eliminarla desde la app: hay que eliminarla a mano en su panel. La app ya no reintenta, y cierra la tarea cuando la lea finalizada o eliminada.'
          : `La app lo reintenta cada hora, hasta ${CLOSE_MAX_TRIES} veces. Si el canal sigue diciendo que no, la tarea pide eliminarla a mano en su panel.`,
      };
    }
    if (failed) throw new McpToolError(`No se pudo ${STATUS_ACTIONS[action].label.toLowerCase()}: ${failed.message}`);
    return { listo: true, estado: CHANNEL_STATUS_LABEL[STATUS_ACTIONS[action].to], publicacion: r.done[0]?.title ?? null };
  },
});

const archiveTool = defineTool({
  name: 'archive_unpublished_publication',
  section: ['pipeline', 'productos'],
  title: 'Archivar una publicación que nunca se publicó',
  description:
    'Archiva publicaciones de la app que nunca se publicaron en el canal y ya no van, por ejemplo las de una medida que se sacó de la ficha. La saca de su familia (si era la principal, la familia pasa a otra medida; si era la única, la familia se deshace), la saca del pipeline, queda como descartada y deja el motivo en su historial. Con eso Organización de multimedia y check_photo_measures dejan de pedirle medida. Se niega si la publicación tiene código en el canal: esa se finaliza con set_publication_status o se elimina con delete_publication_in_channel. Sin confirmar no cambia nada: devuelve la vista previa de cada una, con su medida, si la medida ya no está en la ficha, si está en una familia y por qué no se puede, si no se puede. Con confirmar, después de que la persona lo acepte, las archiva. No toca el canal.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.array(z.string().min(1)).min(1).max(30).describe('Las publicaciones a archivar: su id en la app.'),
    motivo: z.string().max(300).optional().describe('Por qué se archivan, para el historial.'),
    confirmar: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() === 'true' : v), z.boolean().optional()),
  }),
  readOnly: false,
  destructive: true,
  run: async (ctx, args) => {
    const account = await resolveAccount(ctx, args.cuenta);
    const { archivePlan, archiveUnpublished, ArchiveError } = await import('@/lib/publication-archive');
    const out = [];
    for (const ref of [...new Set(args.publicaciones.map((r) => r.trim()))]) {
      try {
        const plan = args.confirmar ? await archiveUnpublished(ctx.db, { accountId: account.id, publicationId: ref, why: args.motivo, userId: ctx.userId }) : await archivePlan(ctx.db, { accountId: account.id, publicationId: ref });
        out.push({
          publicacion: plan.id,
          titulo: plan.title,
          producto: plan.product,
          medida: plan.measure ?? (plan.measureGone ? 'una que ya no está en la ficha' : 'sin medida'),
          en_familia: plan.inFamily,
          ...(plan.familyLead ? { era_la_principal_de_la_familia: true } : {}),
          ...(args.confirmar ? { archivada: true } : plan.blocked ? { se_puede: false, motivo: plan.blocked } : { se_puede: true }),
        });
      } catch (e) {
        if (!(e instanceof ArchiveError)) throw e;
        out.push({ publicacion: ref, ...(args.confirmar ? { archivada: false } : { se_puede: false }), motivo: e.message });
      }
    }
    if (!args.confirmar) return { vista_previa: true, publicaciones: out, como_sigue: 'Mostrale esto a la persona y, con su confirmación, volvé a llamar con confirmar: true.' };
    return { archivadas: out.filter((o) => 'archivada' in o && o.archivada === true).length, no_se_pudo: out.filter((o) => 'archivada' in o && o.archivada === false).length, publicaciones: out };
  },
});

const STEP_TEXT = { close: 'finalizarla', delete: 'eliminarla' } as const;

const deletePublicationTool = defineTool({
  name: 'delete_publication_in_channel',
  section: 'subir',
  title: 'Eliminar del canal una publicación finalizada o inactiva por repetida',
  description:
    'Elimina del canal una publicación que ya no se vende, para no tener que hacerlo a mano en su panel. Sirve para tres casos: una finalizada por la tienda; una que el canal finalizó por sus políticas (en su panel, "Finalizada por Mercado Libre": categoría incorrecta, igual a otra opción de venta, etc.); y una inactiva que el canal apagó por repetida, o sea que su medida tiene otra opción a la venta con la misma forma de cobro: esa primero se finaliza y después se elimina. No tiene vuelta atrás: en el canal desaparece para siempre; en la app queda archivada, con su historial. Sin confirmar_codigo solo lee su estado de ahora en el canal y dice qué haría, sin cambiar nada: usalo así primero y mostrale a la persona el resultado. Para eliminar, repetí en confirmar_codigo el código de la publicación, después de que la persona lo confirme. Una activa, pausada o en revisión no se elimina con esta herramienta. Si el canal no acepta, devuelve su motivo y no cambia nada.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    confirmar_codigo: z.string().optional().describe('El código de la publicación en el canal, por ejemplo MLA123456789, el mismo que confirmó la persona. Sin mandarlo, solo muestra qué haría.'),
  }),
  readOnly: false,
  destructive: true,
  run: async (ctx, args) => {
    const account = await resolveAccount(ctx, args.cuenta);
    const publicationId = await resolvePublication(ctx, account.id, args.publicacion);
    const out = (p: Awaited<ReturnType<typeof deletePlan>>) => ({
      codigo: p.externalId,
      titulo: p.title,
      estado_en_canal: channelStatusLabel(p.status, p.closedByChannel),
      ...(p.statusReason ? { motivo_del_estado: p.statusReason } : {}),
      ...(p.twin ? { repetida_de: p.twin } : {}),
    });
    const sent = args.confirmar_codigo?.trim().toUpperCase().replace(/-/g, '');
    if (!sent) {
      const plan = await deletePlan(ctx.db, { accountId: account.id, publicationId });
      return {
        modo: 'solo mostrar: no se cambió nada',
        ...out(plan),
        se_puede_eliminar: plan.blocked === null,
        ...(plan.blocked ? { motivo: plan.blocked } : { que_haria: plan.steps.map((s) => STEP_TEXT[s]), como_seguir: `Para eliminarla, confirmar_codigo: "${plan.externalId}", después de que la persona lo confirme. No tiene vuelta atrás.` }),
      };
    }
    const pub = await ctx.db.publication.findUniqueOrThrow({ where: { id: publicationId }, select: { externalId: true } });
    if (!pub.externalId || sent !== pub.externalId.toUpperCase()) {
      throw new McpToolError(`El código de confirmar_codigo no es el de la publicación${pub.externalId ? ` (${pub.externalId})` : ''}. Repetilo tal cual, después de que la persona lo confirme.`);
    }
    const r = await deleteInChannel(ctx.db, { accountId: account.id, publicationId, userId: ctx.userId });
    if (!r.done) throw new McpToolError(`No se eliminó. ${r.failed}`);
    return { listo: true, ...out(r), mensaje: 'Eliminada del canal. En la app queda archivada, con su historial.' };
  },
});

export const STATUS_TOOLS = [setPublicationStatusTool, deletePublicationTool, archiveTool];
