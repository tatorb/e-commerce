import { z } from 'zod';
import { loadOptionTable } from '@/lib/option-table';
import { familyMemberIds } from '@/domain/family-members';
import { createChecks, createInChannel, CreateError, type CreateInfo } from '@/lib/channel-create';
import { syncStock } from '@/lib/stock';
import { McpToolError, accountArg, defineTool, publicationArg, resolveAccount, resolvePublication } from './tool';

// Crear en el canal, desde Claude, una publicación que todavía no está
// publicada: lo mismo que la tarjeta "Crear en el canal" del paso Publicación,
// con la misma revisión de lo que falta. Con varias medidas se crea una
// publicación por medida, en la misma familia.

/** Cómo va la medida al canal: el nombre de la característica, el nombre de familia y el valor de cada una. */
const shapeOut = (info: CreateInfo) => {
  const f = info.familyShape;
  if (!f) return {};
  return {
    familia_en_el_canal: {
      caracteristica_de_variante: f.variantName,
      family_name: f.familyName,
      valores: info.measures.map((m) => ({ medida: m.label, valor_que_se_manda: f.values[m.key] ?? null })),
      de_donde_sale:
        f.source === 'canal'
          ? 'Leído de las medidas ya publicadas: va con su mismo nombre de característica y el valor escrito como el de ellas.'
          : f.source === 'nueva'
            ? 'La familia no tiene medidas publicadas: va «Medida» y el título.'
            : 'No se pudo leer del canal: revisalo antes de crear.',
      ...(f.references.length > 0
        ? {
            medidas_publicadas: f.references.map((r) => ({
              publicacion: r.externalId,
              medida: r.measure,
              caracteristica: r.variantName,
              valor: r.value,
              family_name: r.familyName,
              producto_en_el_canal: r.channelProductId,
              familia_en_el_canal: r.familyId,
            })),
          }
        : {}),
      ...(f.notes.length > 0 ? { avisos: f.notes } : {}),
    },
  };
};

// El conector a veces manda la lista como texto: se lee igual.
const asList = (v: unknown) => {
  if (typeof v !== 'string') return v;
  try {
    const parsed: unknown = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : [v];
  } catch {
    return v.includes(';') ? v.split(';').map((x) => x.trim()).filter(Boolean) : [v];
  }
};

// Cuánto puede llevar una vuelta de create_in_channel antes de dejar el resto para la próxima llamada: crear una
// medida, leerla del canal y subirle las compatibilidades lleva varios segundos, y con varias la llamada se cortaba.
export const createBudget = { ms: 12_000 };

const measuresArg = z
  .preprocess(asList, z.array(z.string().min(1).max(200)).min(1).max(50))
  .optional()
  .describe('Con varias medidas: las que se crean, por su nombre en get_create_step, por ejemplo ["STD"] o ["+0,50"]. Las demás quedan en la app sin publicar, sin archivar, para crearlas después en la misma familia. Sin mandarlo, todas.');

/** Cada medida que falta crear: si entra en esta creación y si está lista, con el motivo. */
const measuresOut = (info: CreateInfo) => [
  ...info.measures.map((m) => ({
    medida: m.label,
    estado: m.notReady.length === 0 ? 'lista para crear' : 'no se crea',
    ...(m.notReady.length > 0 ? { motivo: m.notReady.join(' ') } : {}),
    ...(m.price !== null ? { precio_propio: m.price } : {}),
    ...(info.stock ? { stock: info.stock.quantities[m.key] ?? null } : {}),
  })),
  ...info.skipped.map((m) => ({
    medida: m.label,
    estado: 'no se crea',
    motivo: m.notReady.join(' ') || 'No se pidió en medidas.',
    ...(info.stock ? { stock: info.stock.quantities[m.key] ?? null } : {}),
    queda: 'En la app sin publicar, para crearla después en la misma familia.',
  })),
];

const getCreateStep = defineTool({
  name: 'get_create_step',
  section: 'subir',
  title: 'Ver qué falta para crear en el canal',
  description:
    'Muestra lo mismo que la tarjeta "Crear en el canal" del paso Publicación, para una publicación que todavía no está publicada en el canal: qué está listo y qué falta (título, categoría, datos obligatorios, fotos de cada medida, medidas, descripción, garantía), las medidas que se van a crear (con varias medidas, una publicación por medida, en la misma familia), el precio guardado en el paso Precio, el stock de cada medida y los tipos de publicación que acepta el canal. Con medidas, familia_en_el_canal dice con qué nombre de característica de variante, qué family_name y qué valor va cada medida: si la familia ya tiene medidas publicadas, se leen de Mercado Libre y van iguales («Medida» o «Medidas»), con el valor escrito como el de las publicadas (al lado de «0.50» va «0.25», al lado de «0,50» va «0,25» y al lado de «-060» va «-030»): valores trae en valor_que_se_manda el valor final de cada medida, porque con otro nombre queda suelta, sin selector de medida; «Medida» y el título solo en una familia nueva. Alcanza con una foto en cada medida (sin medidas, en la publicación). Tampoco pueden ser más que las que acepta la categoría en el canal, que se lee de Mercado Libre (por ejemplo 12 en Kits de Filtros): si se pasa, el renglón Fotos queda no listo con «La categoría acepta X fotos y tiene Y» y no se puede crear hasta sacar las que sobran. La regla de fotos del Estándar solo suma al puntaje: no frena la creación. Usala antes de create_in_channel. Con varias medidas, cada una dice su estado: «lista para crear» o «no se crea», con el motivo (sin stock para una unidad de venta, o sin fotos propias porque solo tiene la imagen con texto). Una medida que solo tiene la imagen con texto no cuenta como lista en Fotos. Con medidas, revisa solo esas, como las va a crear create_in_channel.',
  input: z.object({ cuenta: accountArg, publicacion: publicationArg, medidas: measuresArg }),
  readOnly: true,
  run: async (ctx, args) => {
    const account = await resolveAccount(ctx, args.cuenta);
    const id = await resolvePublication(ctx, account.id, args.publicacion);
    try {
      const info = await createChecks(ctx.db, { accountId: account.id, publicationId: id, measures: args.medidas });
      const missing = info.checks.filter((c) => c.blocking && !c.ok);
      const notReady = info.measures.filter((m) => m.notReady.length > 0);
      const ready = info.measures.filter((m) => m.notReady.length === 0);
      return {
        canal: info.channelName,
        se_puede_crear: info.ready,
        ...(info.blocked ? { motivo: info.blocked } : missing.length > 0 ? { falta: missing.map((c) => `${c.label}: ${c.detail}`) } : {}),
        revision: info.checks.map((c) => ({ dato: c.label, listo: c.ok, detalle: c.detail, ...(c.blocking ? {} : { se_puede_crear_sin_esto: true }) })),
        ...(info.measures.length > 0
          ? {
              medidas: measuresOut(info),
              ...(notReady.length > 0
                ? {
                    medidas_que_no_se_crean: `${notReady.map((m) => `${m.label}: ${m.notReady.join(' ')}`).join(' ')} ${ready.length > 0 ? `Para crear solo ${ready.map((m) => m.label).join(', ')}, pasá medidas: ${JSON.stringify(ready.map((m) => m.label))} en create_in_channel.` : 'Ninguna medida está lista para crear.'}`,
                  }
                : {}),
            }
          : info.stock
            ? { stock: info.stock.quantity }
            : {}),
        ...(info.published.length > 0 ? { ya_publicadas: info.published.map((x) => ({ medida: x.label, publicacion: x.externalId })) } : {}),
        ...shapeOut(info),
        precio_guardado: info.price,
        tipos_de_publicacion: info.listingTypes.map((t) => ({ tipo: t.value, nombre: t.label })),
        cantidad: info.stock ? 'Arranca con el stock del producto; después la app la mantiene con cada venta.' : 'El producto no lleva stock en la app: pasá la cantidad.',
      };
    } catch (e) {
      if (e instanceof CreateError) throw new McpToolError(e.message);
      throw e;
    }
  },
});

const createInChannelTool = defineTool({
  name: 'create_in_channel',
  section: 'subir',
  title: 'Crear la publicación en el canal',
  description:
    'Crea en el canal una publicación que todavía no está publicada, como el botón "Crear en el canal" del paso Publicación: con el título, la descripción, la categoría, los datos de catálogo y las fotos que tiene en la app. Si el producto tiene varias medidas, crea una publicación por medida, todas en la misma familia, cada una con su SKU, su cantidad y sus fotos; la que tiene precio propio va con el suyo. Alcanza con una foto en cada medida. Antes, mirá con get_create_step que no falte nada. El precio, sin mandarlo, es el guardado en el paso Precio. La cantidad, sin mandarla, es el stock del producto (de cada medida); si el producto no lleva stock en la app, pasala. Al crearla, la app carga el código del canal de cada medida y sube el stock. En una familia que ya tiene medidas publicadas usa el mismo nombre de característica de variante, el mismo family_name y el mismo formato de valor que ellas (lo muestra get_create_step), y después de crear vuelve a leer el canal: familia_en_el_canal dice si quedó con las otras medidas, y si no, avisos lo dice. Devuelve el código y el link de cada una, o el motivo exacto si el canal no la aceptó. Crea la publicación de verdad en el canal: antes, mostrale a la persona el título, las medidas, el precio, la cantidad de cada medida y el tipo de publicación, y esperá que confirme. Con tipo premium, forma_de_cobro dice cuántas cuotas sin interés lleva: se ponen al crearla y el precio, sin mandarlo, es el de esas cuotas. Con medidas crea solo esas: las demás quedan en la app sin publicar, sin archivar, y se crean después en la misma familia llamando de nuevo; el resultado las lista en medidas_sin_crear con el motivo. Regla de los productos nuevos: no se sube la medida sin stock para una unidad de venta ni la que no tiene fotos propias. Con solo_mostrar no crea nada y muestra qué se crearía. Con varias medidas crea de a una por vuelta, para que la llamada no se corte por tiempo: devuelve las creadas en publicaciones y las que faltan en quedan. Mientras venga quedan, volvé a llamar con los mismos datos: una medida ya creada no se crea dos veces. Si alguna vez la llamada se corta igual, antes de repetir mirá get_create_step: ya_publicadas dice cuáles se crearon.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg,
    tipo: z.string().min(1).max(40).describe('El tipo de publicación: su tipo en tipos_de_publicacion de get_create_step, por ejemplo "clasica" o "premium".'),
    forma_de_cobro: z
      .enum(['3', '6', '9', '12'])
      .optional()
      .describe('Con tipo premium, obligatoria: cuántas cuotas sin interés lleva. Se pone apenas se crea, como en create_sale_option, y sin precio va el de esa forma de cobro.'),
    precio: z
      .number()
      .positive()
      .max(1_000_000_000)
      .optional()
      .describe('El precio publicado, en pesos. Sin mandarlo, el guardado en el paso Precio; con forma_de_cobro, el de esa forma de cobro desde el precio sin cuotas guardado.'),
    cantidad: z.number().int().min(1).max(99_999).optional().describe('Sin medidas: la cantidad. Sin mandarla, el stock del producto.'),
    cantidades: z
      .array(z.object({ medida: z.string().min(1).max(200), cantidad: z.number().int().min(1).max(99_999) }))
      .max(50)
      .optional()
      .describe('Con varias medidas: la cantidad de cada una, por su medida en get_create_step. Las que no mandes van con su stock.'),
    medidas: measuresArg,
    solo_mostrar: z.boolean().optional().describe('true = no crea nada: muestra qué medidas se crearían, con qué cantidad y precio, y cuáles quedan sin crear y por qué. false (así viene) = crea.'),
  }),
  readOnly: false,
  destructive: true,
  run: async (ctx, args) => {
    const account = await resolveAccount(ctx, args.cuenta);
    const id = await resolvePublication(ctx, account.id, args.publicacion);
    try {
      const info = await createChecks(ctx.db, { accountId: account.id, publicationId: id, measures: args.medidas });
      if (info.blocked) throw new McpToolError(info.blocked);
      const missing = info.checks.filter((c) => c.blocking && !c.ok);
      if (missing.length > 0) throw new McpToolError(`Todavía no se puede crear: ${missing.map((c) => `${c.label}: ${c.detail}`).join(' ')}`);
      const type = info.listingTypes.find((t) => t.value === args.tipo.trim().toLowerCase());
      if (!type) throw new McpToolError(`Ese tipo de publicación no está. Los que acepta ${info.channelName}: ${info.listingTypes.map((t) => t.value).join(', ')}.`);
      // Premium es con cuotas sin interés: hay que decir cuántas, y el precio es el de esas cuotas.
      if (type.value === 'premium' && !args.forma_de_cobro) {
        throw new McpToolError('Con tipo premium, decí cuántas cuotas sin interés lleva en forma_de_cobro (3, 6, 9 o 12): el precio y las cuotas salen de ahí. Si la medida ya está publicada, para sumarle otra forma de cobro usá create_sale_option.');
      }
      if (args.forma_de_cobro && type.value !== 'premium') throw new McpToolError('Las cuotas sin interés van con tipo premium.');
      const plan = args.forma_de_cobro ? Number(args.forma_de_cobro) : undefined;
      let price = args.precio ?? (plan === undefined ? info.price : null);
      if (plan !== undefined && price === null) {
        const table = await loadOptionTable(ctx.db, { accountId: account.id, publicationId: id, campaigns: false });
        price = table?.groups.flatMap((g) => g.rows).find((r) => r.plan === plan)?.price ?? null;
        if (price === null) throw new McpToolError(`No se pudo calcular el precio de ${plan} cuotas: falta el costo o el precio sin cuotas guardado. Pasá el precio.`);
      }
      if (price === null) throw new McpToolError('Falta el precio: guardalo en el paso Precio con save_price o pasalo en precio.');

      // El stock, si alcanza para empezar.
      const usable = (n: number | null | undefined) => (typeof n === 'number' && n >= 1 ? n : undefined);
      let quantity: number | undefined;
      let quantities: Record<string, number> | undefined;
      if (info.measures.length === 0) {
        quantity = args.cantidad ?? usable(info.stock?.quantity);
        if (quantity === undefined) throw new McpToolError(info.stock ? 'El producto no tiene stock: pasá la cantidad o cargá el stock con set_product_stock.' : 'Pasá la cantidad.');
      } else {
        const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
        // La cantidad de una medida ya publicada, o de una que queda afuera, no molesta: así la misma llamada se puede repetir.
        const others = [...info.published.map((x) => x.label), ...info.skipped.map((x) => x.label)];
        const unknown = (args.cantidades ?? []).filter((c) => !info.measures.some((m) => norm(m.label) === norm(c.medida)) && !others.some((l) => norm(l) === norm(c.medida)));
        if (unknown.length > 0) {
          throw new McpToolError(`No hay una medida ${unknown.map((c) => `«${c.medida}»`).join(', ')} para crear. Las medidas son ${info.measures.map((m) => m.label).join(', ')}.`);
        }
        quantities = {};
        const short: string[] = [];
        for (const m of info.measures) {
          const given = args.cantidades?.find((c) => norm(c.medida) === norm(m.label))?.cantidad;
          const n = given ?? usable(info.stock?.quantities[m.key]);
          if (n === undefined) short.push(m.label);
          else quantities[m.key] = n;
        }
        if (short.length > 0) throw new McpToolError(`Falta la cantidad de ${short.join(', ')}${info.stock ? ', que no tiene stock' : ''}: pasala en cantidades.`);
      }

      const leftOut = info.skipped.map((m) => ({ medida: m.label, motivo: m.notReady.join(' ') || 'No se pidió en medidas.', queda: 'En la app sin publicar, para crearla después en la misma familia.' }));
      if (args.solo_mostrar === true) {
        return {
          solo_mostrar: true,
          mensaje: 'No se creó nada.',
          tipo: type.label,
          precio: price,
          se_crearian:
            info.measures.length > 0
              ? info.measures.map((m) => ({ medida: m.label, cantidad: quantities![m.key], precio: m.price ?? price, ...(m.notReady.length > 0 ? { ojo: m.notReady.join(' ') } : {}) }))
              : [{ cantidad: quantity, precio: price }],
          ...(leftOut.length > 0 ? { medidas_sin_crear: leftOut } : {}),
          ...shapeOut(info),
        };
      }
      // Con varias medidas se crea de a una: la llamada no se corta por tiempo, y lo que no entra en esta vuelta
      // queda para la próxima. Una medida ya creada no se vuelve a crear: deja de estar entre las que faltan.
      const started = Date.now();
      const batches: (string[] | null | undefined)[] = info.measures.length > 1 ? info.measures.map((m) => [m.label]) : [args.medidas];
      const results: Awaited<ReturnType<typeof createInChannel>>[] = [];
      const left: string[] = [];
      let stopped: string | null = null;
      for (const [i, measures] of batches.entries()) {
        if (stopped || (i > 0 && Date.now() - started > createBudget.ms)) {
          left.push(info.measures[i].label);
          continue;
        }
        try {
          results.push(await createInChannel(ctx.db, { accountId: account.id, publicationId: id, price, quantity, quantities, listingType: type.value, plan, userId: ctx.userId, measures }));
        } catch (e) {
          // La primera que falla sin haber creado nada es el error de siempre; después de crear alguna, se cuenta lo hecho.
          if (!(e instanceof CreateError) || results.length === 0) throw e;
          stopped = `${info.measures[i].label} no se creó: ${e.message}`;
          left.push(info.measures[i].label);
        }
      }
      const done = results.flatMap((r) => (r.created.length > 0 ? r.created : [{ label: '', externalId: r.externalId }]));
      const families = results.flatMap((r) => (r.family ? [r.family] : []));
      const joinedAll = families.length === 0 ? null : families.some((f) => f.joined === false) ? false : families.every((f) => f.joined === true) ? true : null;
      const loaded = results.flatMap((r) => (r.compatibilities ? [r.compatibilities] : []));
      const warnings = [...new Set([...results.flatMap((r) => r.warnings), ...(stopped ? [stopped] : [])])];
      // Como el botón: si el producto lleva stock en la app, queda con ese, en cada medida de la familia.
      const members = await familyMemberIds(ctx.db, id);
      await syncStock(ctx.db, { publicationIds: members, userId: ctx.userId, note: 'Al crearla, con el stock del producto.' }).catch((e) =>
        console.error('No se pudo subir el stock', e instanceof Error ? e.message : e),
      );
      const codes = done.map((c) => c.externalId);
      const rows = await ctx.db.publication.findMany({ where: { id: { in: members }, externalId: { in: codes } }, select: { externalId: true, url: true } });
      const link = new Map(rows.map((r) => [r.externalId, r.url]));
      const items = done.map((c) => ({ ...(c.label ? { medida: c.label } : {}), publicacion: c.externalId, link: link.get(c.externalId) ?? results[0].url }));
      const skipped = leftOut;
      return {
        creada: true,
        tipo: type.label,
        precio: price,
        publicaciones: items,
        ...(left.length > 0
          ? {
              quedan: left,
              como_seguir: stopped
                ? 'Una medida no se creó (el motivo está en avisos). Corregilo y volvé a llamar: las ya creadas no se repiten.'
                : 'Se crea de a una medida por vuelta para que la llamada no se corte. Volvé a llamar con los mismos datos hasta que quedan no venga: las ya creadas no se repiten.',
            }
          : {}),
        ...(skipped.length > 0 ? { medidas_sin_crear: skipped } : {}),
        confirmado_en_el_canal: results.every((r) => r.confirmed),
        ...(families.length > 0
          ? {
              familia_en_el_canal: {
                caracteristica_de_variante: families[0].variantName,
                family_name: families[0].familyName,
                quedo_con_las_otras_medidas: joinedAll === null ? (families.every((f) => f.source === 'nueva') ? 'Es una familia nueva.' : 'No se pudo confirmar.') : joinedAll,
                creadas: families.flatMap((f) => f.members).map((m) => ({ medida: m.label, publicacion: m.externalId, producto_en_el_canal: m.channelProductId, familia_en_el_canal: m.familyId })),
              },
            }
          : {}),
        // Las compatibilidades de la ficha se suben al crear: cuántos vehículos quedaron cargados.
        ...(loaded.length > 0
          ? {
              compatibilidades: {
                lineas_en_la_ficha: loaded[0].fichaLines,
                vehiculos_cargados: loaded.flatMap((c) => c.loaded).map((l) => ({ publicacion: l.externalId, vehiculos: l.vehicles ?? 'sin leer' })),
                subidas: loaded.every((c) => c.done),
                ...(Math.max(...loaded.map((c) => c.toReview)) > 0 ? { lineas_a_revisar: Math.max(...loaded.map((c) => c.toReview)) } : {}),
                nota: loaded[loaded.length - 1].note,
              },
            }
          : {}),
        ...(warnings.length > 0 ? { avisos: warnings } : {}),
      };
    } catch (e) {
      if (e instanceof CreateError) throw new McpToolError(e.message);
      throw e;
    }
  },
});

export const CREATE_TOOLS = [getCreateStep, createInChannelTool];
