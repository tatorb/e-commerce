import { z } from 'zod';
import { can } from '@/domain/access';
import {
  addToPhotoList,
  finishPhotoListItem,
  loadPhotoList,
  movePhotoListItem,
  PHOTO_LIST_STATE_LABEL,
  PhotoListError,
  removePhotoListItem,
  resolveListTargets,
  type PhotoListRow,
  type PhotoListState,
} from '@/lib/photo-list';
import { ShootError } from '@/lib/shoot';
import { McpToolError, accountArg, defineTool, resolveAccount, type McpContext } from './tool';

// La lista de fotos de Registro de productos, para Claude: verla, agregarle
// productos, reordenarla, sacar filas y finalizar una a mano. Editarla pide el
// permiso «Armar la lista de fotos», igual que en la pantalla.

const STATE_BY_WORD: Record<string, PhotoListState> = { pendiente: 'PENDING', pendientes: 'PENDING', 'en proceso': 'IN_PROGRESS', registrado: 'DONE', registrados: 'DONE' };
const yesNo = (v: unknown) => (v === 'true' ? true : v === 'false' ? false : v);
const asList = (v: unknown) => {
  if (typeof v !== 'string') return v;
  try {
    const parsed: unknown = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [v];
  }
};

const rowOut = (ctx: McpContext, slug: string, r: PhotoListRow) => ({
  fila: r.id,
  orden: r.order,
  sku: r.sku,
  codigo: r.code,
  producto: r.name,
  marca: r.brand,
  medida: r.measure,
  stock_cordoba: r.stockCordoba,
  stock_santa_fe: r.stockSantaFe,
  protocolo: r.protocol,
  estado: r.stateLabel,
  pasos_hechos: r.stepsDone,
  pasos_que_faltan: r.stepsLeft,
  ...(r.finishedByHand ? { finalizado_a_mano_por: r.finishedBy ?? 'alguien que ya no está' } : {}),
  agregado_por: r.addedBy,
  link_registro: `${ctx.baseUrl}/a/${slug}/registro-productos?${r.query}`,
});

const fail = (e: unknown): never => {
  if (e instanceof PhotoListError || e instanceof ShootError) throw new McpToolError(e.message);
  throw e;
};

const canEdit = (ctx: McpContext) => can(ctx.access, 'lista_fotos', 'write');
const NO_EDIT = 'El usuario de la persona no tiene el permiso «Armar la lista de fotos»: puede ver la lista, no editarla. Un administrador se lo da en Usuarios.';

const getPhotoList = defineTool({
  name: 'get_photo_list',
  section: 'captura',
  title: 'Ver la lista de fotos',
  description:
    'Muestra la lista de fotos de Registro de productos: la cola de productos y medidas que hay que fotografiar, en orden. Una fila por producto y medida, con su SKU, nombre, marca, medida, el stock de Córdoba y de Santa Fe que viene del cruce con Insur, el protocolo, el estado y los pasos hechos y los que faltan. Estados: Pendiente (nada registrado), En proceso (algún paso del protocolo registrado para esa medida) y Registrado (todos los pasos, o finalizada a mano). El estado se calcula solo con lo que se registra. Sin pedir estado trae Pendientes y En proceso. puede_editar dice si la persona tiene el permiso «Armar la lista de fotos».',
  input: z.object({
    cuenta: accountArg,
    estado: z.preprocess(asList, z.array(z.string()).optional()).describe('Los estados que se quieren: "pendiente", "en proceso", "registrado". Sin mandarlo, pendiente y en proceso. Con ["todos"], todos.'),
  }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const words = (args.estado ?? []).map((s) => s.trim().toLowerCase());
    const unknown = words.filter((w) => w !== 'todos' && !STATE_BY_WORD[w]);
    if (unknown.length > 0) throw new McpToolError(`No hay un estado ${unknown.map((u) => `«${u}»`).join(', ')}. Los estados son pendiente, en proceso y registrado.`);
    const states: PhotoListState[] | undefined = words.includes('todos') ? undefined : words.length > 0 ? words.map((w) => STATE_BY_WORD[w]) : ['PENDING', 'IN_PROGRESS'];
    const all = await loadPhotoList(ctx.db, account.id);
    const rows = states ? all.filter((r) => states.includes(r.state)) : all;
    const count = (s: PhotoListState) => all.filter((r) => r.state === s).length;
    return {
      cuenta: account.slug,
      puede_editar: canEdit(ctx),
      resumen: { pendientes: count('PENDING'), en_proceso: count('IN_PROGRESS'), registrados: count('DONE') },
      se_muestran: states ? states.map((s) => PHOTO_LIST_STATE_LABEL[s]) : 'todos',
      filas: rows.map((r) => rowOut(ctx, account.slug, r)),
    };
  },
});

const addToPhotoListTool = defineTool({
  name: 'add_to_photo_list',
  section: 'captura',
  title: 'Agregar productos a la lista de fotos',
  description:
    'Agrega a la lista de fotos uno o varios productos con su medida, con protocolo y posición opcionales: sin protocolo va el del tipo de producto, y sin posición va al final. Si ese producto con esa medida ya está en la lista y no está Registrado, no lo repite y lo avisa. Con crear_si_no_existe crea el producto o la medida que falte con lo mínimo (tipo y marca de las listas de la cuenta, número de pieza, nombre y SKU) e intenta el cruce con Insur por el SKU para traer el stock; si no cruza, lo avisa y lo deja igual. Primero con solo_mostrar (así viene): dice qué agregaría y qué crearía, sin cambiar nada. Se aplica con solo_mostrar false cuando la persona confirma. Pide el permiso «Armar la lista de fotos».',
  input: z.object({
    cuenta: accountArg,
    productos: z
      .preprocess(
        asList,
        z
          .array(
            z.object({
              producto: z.string().min(1).max(300).describe('El producto: su número de pieza, un SKU, su id o su nombre.'),
              medida: z.string().max(100).optional().describe('La medida, como en la ficha: "STD", "0,50". Sin mandarla, si el producto tiene una sola va esa.'),
              protocolo: z.string().max(200).optional().describe('El protocolo de fotos, por su nombre o su id. Sin mandarlo, el del tipo de producto.'),
              posicion: z.coerce.number().int().min(1).max(100_000).optional().describe('El lugar en la lista, desde 1. Sin mandarlo, al final.'),
              crear_si_no_existe: z
                .object({
                  nombre: z.string().max(300).optional(),
                  tipo: z.string().max(200).optional().describe('El tipo de producto, de la lista de la cuenta.'),
                  marca: z.string().max(200).optional().describe('La marca, de la lista de la cuenta.'),
                  numero_de_pieza: z.string().max(200).optional(),
                  sku: z.string().max(200).optional().describe('El SKU de la medida.'),
                })
                .optional()
                .describe('Para crear el producto, o la medida, si no existe.'),
            }),
          )
          .min(1)
          .max(50),
      )
      .describe('Las filas a agregar, en orden.'),
    solo_mostrar: z.preprocess(yesNo, z.boolean().default(true)).describe('true (así viene) = no cambia nada. false = lo hace.'),
  }),
  readOnly: false,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    if (!canEdit(ctx)) throw new McpToolError(NO_EDIT);
    try {
      const { items, notes, wouldCreate } = await resolveListTargets(ctx.db, {
        accountId: account.id,
        userId: ctx.userId,
        dryRun: args.solo_mostrar,
        targets: args.productos.map((p) => ({
          product: p.producto,
          measure: p.medida,
          protocol: p.protocolo,
          position: p.posicion,
          create: p.crear_si_no_existe
            ? { name: p.crear_si_no_existe.nombre, productType: p.crear_si_no_existe.tipo, brand: p.crear_si_no_existe.marca, partNumber: p.crear_si_no_existe.numero_de_pieza, sku: p.crear_si_no_existe.sku }
            : null,
        })),
      });
      const added = await addToPhotoList(ctx.db, { accountId: account.id, items, userId: ctx.userId, dryRun: args.solo_mostrar });
      return {
        cuenta: account.slug,
        solo_mostrar: args.solo_mostrar,
        ...(args.solo_mostrar ? { mensaje: 'No se cambió nada.' } : {}),
        [args.solo_mostrar ? 'se_agregarian' : 'agregadas']: added.filter((a) => a.added).map((a) => ({ producto: a.name, medida: a.measure, protocolo: a.protocol ?? 'sin protocolo', posicion: a.position, ...(a.why ? { aviso: a.why } : {}) })),
        ...(added.some((a) => !a.added) ? { no_se_agregan: added.filter((a) => !a.added).map((a) => ({ producto: a.name, medida: a.measure, motivo: a.why })) } : {}),
        ...(wouldCreate.length > 0 ? { se_crearian: wouldCreate, y_despues: 'Lo que se crea también se agrega a la lista al aplicar.' } : {}),
        ...(notes.length > 0 ? { avisos: notes } : {}),
      };
    } catch (e) {
      return fail(e);
    }
  },
});

const updatePhotoListTool = defineTool({
  name: 'update_photo_list',
  section: 'captura',
  title: 'Reordenar, sacar o finalizar filas de la lista de fotos',
  description:
    'Cambia la lista de fotos: reordenar lleva una fila a otra posición; sacar la quita de la lista, sin tocar lo ya registrado del producto; finalizar la marca Registrado a mano aunque falten pasos, y queda quién lo hizo. La fila es su clave «fila» de get_photo_list. Reordenar y sacar piden el permiso «Armar la lista de fotos»; finalizar lo puede hacer quien registra. Finalizar y sacar piden confirmar: true, después de que la persona lo confirme.',
  input: z.object({
    cuenta: accountArg,
    accion: z.enum(['reordenar', 'sacar', 'finalizar']),
    fila: z.string().min(1).max(60).describe('La clave «fila» de get_photo_list.'),
    a_posicion: z.coerce.number().int().min(1).max(100_000).optional().describe('Solo con reordenar: el lugar al que va, desde 1.'),
    confirmar: z.preprocess(yesNo, z.boolean().default(false)).describe('Con sacar y finalizar: true cuando la persona lo confirmó.'),
  }),
  readOnly: false,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    if (args.accion !== 'finalizar' && !canEdit(ctx)) throw new McpToolError(NO_EDIT);
    const before = (await loadPhotoList(ctx.db, account.id)).find((r) => r.id === args.fila);
    if (!before) throw new McpToolError('Esa fila no está en la lista. Mirá las claves con get_photo_list.');
    const what = `${before.name}${before.measure ? `, medida ${before.measure}` : ''}`;
    try {
      if (args.accion === 'reordenar') {
        if (!args.a_posicion) throw new McpToolError('Para reordenar, decí a qué posición con a_posicion.');
        await movePhotoListItem(ctx.db, { accountId: account.id, itemId: args.fila, to: args.a_posicion - 1 });
      } else if (!args.confirmar) {
        return { listo: false, falta_confirmar: `${args.accion === 'sacar' ? 'Sacar de la lista' : 'Marcar Registrado a mano'}: ${what}.${args.accion === 'finalizar' && before.stepsLeft.length > 0 ? ` Le faltan ${before.stepsLeft.length} pasos: ${before.stepsLeft.join(', ')}.` : ''} Volvé a llamar con confirmar: true cuando la persona lo confirme.` };
      } else if (args.accion === 'sacar') await removePhotoListItem(ctx.db, { accountId: account.id, itemId: args.fila });
      else await finishPhotoListItem(ctx.db, { accountId: account.id, itemId: args.fila, userId: ctx.userId });
    } catch (e) {
      return fail(e);
    }
    const after = await loadPhotoList(ctx.db, account.id);
    const row = after.find((r) => r.id === args.fila);
    return { listo: true, que: `${args.accion === 'reordenar' ? 'Se movió' : args.accion === 'sacar' ? 'Se sacó de la lista' : 'Quedó Registrado a mano'}: ${what}.`, ...(row ? { fila: rowOut(ctx, account.slug, row) } : {}), orden: after.filter((r) => r.state !== 'DONE').map((r) => `${r.order}. ${r.code ?? r.name}${r.measure ? ` ${r.measure}` : ''}`) };
  },
});

export const PHOTO_LIST_TOOLS = [getPhotoList, addToPhotoListTool, updatePhotoListTool];
