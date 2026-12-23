import { z } from 'zod';
import { planLabel } from '@/domain/pricing';
import { CatalogError } from '@/domain/catalog-data';
import { ConnectError } from '@/channels/connect';
import { applyRecreate, planRecreate, RecreateError, type RecreatePlan } from '@/lib/recreate';
import { CreateError } from '@/lib/channel-create';
import { McpToolError, accountArg, defineTool, publicationArg, resolveAccount, resolvePublication } from './tool';

// Recrear un producto en otra categoría del canal, cuando el canal le cambió la
// categoría a una opción y el producto ya no acepta opciones nuevas.

const planOut = (p: RecreatePlan, keepOld = false) => ({
  producto: p.product.name,
  categoria_destino: `${p.category.name} (${p.category.id})${p.category.path ? `, en ${p.category.path}` : ''}`,
  ...(p.proposedCategory ? { categoria_propuesta: 'No se pidió categoría: es la que tiene la mayoría de las opciones activas del producto.' } : {}),
  ...(p.measure ? { medida: p.measure.label, medidas_que_no_se_tocan: p.untouched.map((u) => ({ medida: u.measure, publicaciones: u.codes })) } : {}),
  publicacion_nueva: p.newMain.created
    ? 'Se crea en la app copiando la principal vieja.'
    : { id: p.newMain.id, titulo: p.newMain.title, categoria_en_la_app: p.newMain.categoryNow ?? 'la del tipo de producto' },
  opciones_vivas: p.old.map((o) => ({
    codigo: o.externalId,
    forma_de_cobro: o.planLabel,
    precio: o.price,
    estado: o.statusLabel,
    ...(o.statusReason ? { motivo_del_estado: o.statusReason } : {}),
    visitas_90d: o.visits,
    ventas_90d: o.sales,
    ...(o.main ? { principal: true } : {}),
    al_final: keepOld ? 'Queda activa hasta que se confirme con finalizar_viejas.' : o.closeBlocked ? `No se puede finalizar ahora: ${o.closeBlocked}` : 'Se finaliza.',
  })),
  ...(p.resume
    ? { ya_creadas: p.resume.existing.map((e) => ({ codigo: e.externalId, forma_de_cobro: planLabel(e.plan), principal: e.id === p.resume!.newMainId })) }
    : {}),
  se_crea: p.toCreate.map((t) => ({ forma_de_cobro: t.label, precio: t.price, como: t.main ? 'principal nueva, otro producto del canal' : 'opción de venta de la nueva' })),
  falta_antes_de_aplicar: p.missing,
  avisos: p.notes,
});

const recreateTool = defineTool({
  name: 'recreate_product_in_category',
  section: 'pipeline',
  title: 'Recrear el producto en otra categoría',
  description:
    'Recrea un producto, o una sola de sus medidas, en otra categoría del canal. Si la medida ya tiene una publicación viva en la categoría destino, creada por otro camino, mientras las viejas siguen en la otra categoría, esa se toma como la nueva: no se crea otra principal ni se la finaliza, figura en ya_creadas y se_crea trae solo las formas de cobro que le faltan. Las viejas que el canal tiene en revisión quedan por finalizar con una tarea: la app se lo pide al canal cada hora, finalizar y, si no deja, eliminar, y si el canal dice que no tres veces la tarea pide eliminarlas a mano en su panel. También sirve para una medida que en el canal quedó suelta de su familia (sin selector de medida) cuando join_family_in_channel no logra unirla: con unir_a_la_familia_de y medida, crea esa medida de nuevo como una publicación más de la familia de la otra medida, con el nombre de característica, el formato de valor y el nombre de familia leídos del canal (por ejemplo «Medidas» con valor «STD»), vuelve a leer el canal para confirmar que quedó en esa familia (quedo_en_la_familia) y no finaliza las viejas: quedan activas hasta llamarla de nuevo con finalizar_viejas, que solo finaliza si la nueva quedó en la familia. En Mercado Libre cada medida es su propio producto dentro de una familia: no se puede meter una medida adentro del producto de otra, se suma a su familia. En un producto con medidas, sin decir nada recrea solo la medida de la publicación pedida; con medida, esa; con medida "todas", el producto entero. Por medida: cuando una sola medida quedó en la categoría equivocada (list_category_clashes dice qué medida es cada código), recrea solo sus opciones en la categoría destino, como otro producto del canal y con su SKU de medida, con los mismos precios por forma de cobro, y al final finaliza solo las viejas de esa medida; las demás medidas no se tocan y el plan las lista. Sin categoría, propone la que tiene la mayoría de las opciones activas del producto. Lo demás es igual que recrear el producto entero: para cuando el canal le cambió la categoría a una opción de venta y el producto del canal ya no acepta opciones nuevas. Recrea un producto en otra categoría del canal: para cuando el canal le cambió la categoría a una opción de venta y el producto del canal ya no acepta opciones nuevas ("Item\'s category domain differs from UserProduct domain"). Con solo_mostrar (así viene) no cambia nada: lista las opciones vivas del producto con su forma de cobro, precio, estado, visitas y ventas, qué se va a crear y lo que falta. Al aplicar, en este orden: pone la categoría en la publicación nueva (una sin publicar del producto, o una copia de la principal), la crea en el canal como otro producto, crea sus opciones con los mismos precios por forma de cobro, las confirma leyéndolas del canal, le pasa el trabajo del pipeline (paso, historial, título y descripción en trabajo, competencia, búsquedas, posiciones, notas) y recién al final finaliza las viejas. Si algo de la creación falla, no finaliza ninguna. Si se corta a mitad, volver a llamarla retoma: reconoce la nueva ya creada (ya_creadas), crea solo las formas de cobro que le faltan y finaliza las viejas que quedan, sin duplicar. Si la nueva no tiene fotos elegidas, le copia las de la principal vieja en el mismo orden: las del canal tal cual y las imágenes con texto como esas imágenes (las de cada publicación, copiadas a la nueva). No hereda el Tipo de vehículo ni lo que no es del formulario de la categoría destino. Las que el canal no deja finalizar (en revisión) quedan en una tarea, se reintentan solas cada hora y se ven en Por subir, Por finalizar. La categoría puede ser cualquier código de categoría del canal. Crea y finaliza publicaciones de verdad: antes mostrale a la persona el plan y esperá que confirme. Al terminar, la nueva hereda sola de la vieja (heredado_de_la_vieja): responder solo si estaba prendido; el clip elegido, que queda en la cola de subida si la vieja ya lo tenía subido; las notas del equipo, con una nota que dice desde qué publicación se recreó; y el almanaque de promociones, rearmado con reiniciar_base, con las formas de cobro que estaban afuera de promociones todavía afuera. pasos_pendientes lista en palabras lo que no se llegó a hacer (formas de cobro sin confirmar, viejas sin finalizar, compatibilidades, lo que no se pudo heredar): vacío quiere decir que no falta nada. Si la llamada se corta, se vuelve a llamar igual y retoma sin duplicar.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg.describe('Cualquier publicación del producto: la nueva sin publicar, o una de las viejas.'),
    categoria: z.string().min(1).optional().describe('El código de la categoría destino, por ejemplo MLA458790. Sin mandar, se propone la que tiene la mayoría de las opciones activas del producto, y lo dice.'),
    medida: z.string().min(1).max(80).optional().describe('Una sola medida del producto, como en la ficha, por ejemplo "STD" o "0,50": recrea solo las opciones de esa medida en la categoría destino, con su SKU, y al final finaliza solo las viejas de esa medida. Las demás medidas no se tocan. Sin decirla, en un producto con medidas va la medida de la publicación pedida. "todas" = el producto entero, con todas sus medidas (no se puede en un producto con medidas en familia).'),
    todas_las_formas_de_cobro: z.boolean().optional().describe('true (así viene) = crea también las opciones con cuotas que el producto tiene hoy, con sus precios. false = solo la principal sin cuotas.'),
    unir_a_la_familia_de: publicationArg
      .optional()
      .describe('Para una medida que en el canal quedó suelta, sin selector de medida: la publicación de la otra medida del mismo producto (su código, por ejemplo MLA3440339808). La medida suelta se crea de nuevo en la categoría de esa, con el mismo nombre de característica (por ejemplo "Medidas"), su formato de valores y su nombre de familia, leídos del canal. Hay que decir la medida suelta en medida.'),
    finalizar_viejas: z.boolean().optional().describe('Solo con unir_a_la_familia_de. false (así viene) = crea la nueva y deja las viejas activas. true = además finaliza las viejas de esa medida, y solo si al volver a leer el canal la nueva quedó en la familia de la otra medida. Pasalo recién cuando la persona lo confirme.'),
    solo_mostrar: z.boolean().optional().describe('true (así viene) = no cambia nada, muestra el plan. false = lo hace.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const id = await resolvePublication(ctx, account.id, args.publicacion);
    const joinId = args.unir_a_la_familia_de ? await resolvePublication(ctx, account.id, args.unir_a_la_familia_de) : null;
    const keepOld = !!joinId && args.finalizar_viejas !== true;
    const base = {
      accountId: account.id,
      publicationId: id,
      categoryId: args.categoria ?? null,
      measure: args.medida ?? null,
      allPlans: args.todas_las_formas_de_cobro !== false,
      joinFamilyOfId: joinId,
      closeOld: args.finalizar_viejas === true,
    };
    try {
      if (args.solo_mostrar !== false) return { solo_mostrar: true, mensaje: 'No se cambió nada.', ...planOut(await planRecreate(ctx.db, base), keepOld) };
      const r = await applyRecreate(ctx.db, { ...base, userId: ctx.userId });
      return {
        solo_mostrar: false,
        ...planOut(r.plan, keepOld),
        creadas: r.created.map((c) => ({ forma_de_cobro: c.label, codigo: c.externalId, confirmada_en_el_canal: c.confirmed })),
        finalizadas: r.closed,
        ...(joinId
          ? {
              quedo_en_la_familia: r.joined === true ? 'Sí: se volvió a leer el canal y está en la misma familia que la otra medida.' : r.joined === false ? 'No: en el canal quedó en otra familia.' : 'No se pudo confirmar leyendo el canal.',
              viejas_que_siguen_activas: r.keptOld,
            }
          : {}),
        quedan_por_finalizar: r.pending.map((p) => ({ codigo: p.externalId, motivo: p.why })),
        ...(r.compatibilities ? { compatibilidades: {
            lineas_en_la_ficha: r.compatibilities.fichaLines,
            vehiculos_cargados: r.compatibilities.loaded.map((l) => ({ publicacion: l.externalId, vehiculos: l.vehicles ?? 'sin leer' })),
            subidas: r.compatibilities.done,
            ...(r.compatibilities.toReview > 0 ? { lineas_a_revisar: r.compatibilities.toReview } : {}),
            nota: r.compatibilities.note,
          } } : {}),
        ...(r.warnings.length > 0 ? { avisos_del_canal: r.warnings } : {}),
        heredado_de_la_vieja: r.inherited.map((s) => ({ que: s.label, hecho: s.done, detalle: s.detail })),
        pasos_pendientes: r.pendingSteps,
      };
    } catch (e) {
      if (e instanceof RecreateError || e instanceof CatalogError || e instanceof ConnectError || e instanceof CreateError) throw new McpToolError(e.message);
      throw e;
    }
  },
});

export const RECREATE_TOOLS = [recreateTool];
