import { z } from 'zod';
import { CHANNEL_STATUS_LABEL, channelStatusLabel, STATUS_ACTIONS } from '@/domain/channel-status';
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
    'Pausa una publicación activa, reactiva una pausada o inactiva, o finaliza una activa, pausada o inactiva, en el canal. Pausada no se ve ni se vende. Finalizada tampoco, y no tiene vuelta atrás: para volver a venderla hay que republicarla, con otro código, y pierde sus visitas. Para finalizar, repetí el código de la publicación en confirmar_codigo. Una que se quedó sin stock conviene reactivarla después de cargar el stock del producto: si el canal no deja, devuelve el motivo. Si es una publicación vieja con varias medidas adentro, el cambio va a todas. Eliminar se hace en la app. Antes de cambiarlo, mostrale a la persona qué publicación vas a cambiar y esperá que confirme; para finalizar, que confirme el código.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    accion: z.enum(['pausar', 'reactivar', 'finalizar']).describe('pausar = deja de verse y de venderse; reactivar = vuelve a la venta; finalizar = se cierra para siempre.'),
    confirmar_codigo: z.string().optional().describe('Para finalizar: el código de la publicación en el canal, por ejemplo MLA123456789, el mismo que confirmó la persona.'),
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
    if (failed) throw new McpToolError(`No se pudo ${STATUS_ACTIONS[action].label.toLowerCase()}: ${failed.message}`);
    return { listo: true, estado: CHANNEL_STATUS_LABEL[STATUS_ACTIONS[action].to], publicacion: r.done[0]?.title ?? null };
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

export const STATUS_TOOLS = [setPublicationStatusTool, deletePublicationTool];
