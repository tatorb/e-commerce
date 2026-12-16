import { z } from 'zod';
import { stepInput } from '@/domain/shoot';
import { combosWithProductSteps, comboPhotoPlan, syncComboPhotos, type ComboPhotoPlan } from '@/lib/combo-photos';
import { DriveError } from '@/lib/drive';
import { PhotoError } from '@/lib/photos';
import { addStep, listProtocols, placeShotPhotos, ShootError, updateStep } from '@/lib/shoot';
import { McpToolError, accountArg, defineTool, resolveAccount, resolvePublication } from './tool';

// Las fotos de producto de los combos desde Claude: armar en el protocolo del combo los pasos
// "Foto de producto", que traen la foto de un paso del protocolo de los productos que lo
// forman, y llenar los combos que ya tienen sus fotos sacadas.

// Hay clientes que mandan texto donde va una lista.
const asList = (v: unknown) => {
  if (typeof v !== 'string') return v;
  if (v.trim().startsWith('[')) {
    try {
      return JSON.parse(v);
    } catch {
      // No era una lista escrita.
    }
  }
  return v.split(',').map((x) => x.trim()).filter(Boolean);
};

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const stepTool = defineTool({
  name: 'set_product_photo_step',
  section: 'protocolos',
  title: 'Armar un paso Foto de producto en el protocolo de un combo',
  description:
    'En el protocolo de un combo, agrega o cambia un paso «Foto de producto»: no se saca, trae sola la foto de un paso del protocolo de los productos que forman el combo. Por ejemplo, en el protocolo «Biela con cojinetes», un paso que trae «Frente» del protocolo «Bielas» y otro que trae «Frente» del protocolo «Cojinetes». Cada paso trae una foto de cada producto del combo que la tenga. El combo queda con esas fotos elegidas en el lugar del paso en Organización de multimedia, las suma solas cuando el producto las tiene listas y las cambia si el producto las rehace. Sin trae_del_protocolo, solo muestra los protocolos de la cuenta con sus pasos de foto y sus pasos Foto de producto. Con paso, cambia ese paso en vez de agregar uno. Los combos que ya tienen sus fotos se llenan con fill_combo_photos.',
  input: z.object({
    cuenta: accountArg,
    protocolo: z.string().min(1).optional().describe('El protocolo del combo, por su nombre o su id.'),
    trae_del_protocolo: z.string().min(1).optional().describe('El protocolo de los productos que forman el combo, por su nombre o su id.'),
    trae_del_paso: z.string().min(1).optional().describe('El paso de foto de ese protocolo del que se trae la foto, por su título o su id.'),
    titulo: z.string().min(1).max(120).optional().describe('Cómo se llama el paso en el protocolo del combo. Sin mandar: «protocolo: paso».'),
    paso: z.string().min(1).optional().describe('El id de un paso Foto de producto que ya existe, para cambiarlo.'),
  }),
  readOnly: false,
  destructive: false,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const protocols = await listProtocols(ctx.db, account.id);
    const show = (list: typeof protocols) =>
      list.map((p) => ({
        protocolo: p.name,
        id: p.id,
        tipo_de_producto: p.productType,
        pasos_de_foto: p.steps.filter((s) => s.kind === 'PHOTO').map((s) => ({ paso: s.title, id: s.id })),
        pasos_foto_de_producto: p.steps
          .filter((s) => s.kind === 'PRODUCT')
          .map((s) => ({ paso: s.title, id: s.id, trae: s.source ? `${s.source.title}, del protocolo ${s.source.protocolName}` : 'El paso del que traía la foto ya no está: hay que elegir otro.' })),
      }));
    if (!args.trae_del_protocolo) return { protocolos: show(protocols), link_app: `${ctx.baseUrl}/a/${account.slug}/protocolos` };
    const find = (name: string, what: string) => {
      const found = protocols.filter((p) => p.id === name.trim() || same(p.name, name));
      if (found.length !== 1) throw new McpToolError(`${found.length === 0 ? 'No hay' : 'Hay más de'} un protocolo «${name}» (${what}). Los protocolos son: ${protocols.map((p) => p.name).join(', ')}.`);
      return found[0];
    };
    if (!args.protocolo) throw new McpToolError('Decí en protocolo cuál es el protocolo del combo.');
    if (!args.trae_del_paso) throw new McpToolError('Decí en trae_del_paso de qué paso de foto se trae.');
    const target = find(args.protocolo, 'el del combo');
    const from = find(args.trae_del_protocolo, 'el de los productos');
    const sources = from.steps.filter((s) => s.kind === 'PHOTO' && (s.id === args.trae_del_paso!.trim() || same(s.title, args.trae_del_paso!)));
    if (sources.length !== 1) {
      throw new McpToolError(`${sources.length === 0 ? 'No hay' : 'Hay más de'} un paso de foto «${args.trae_del_paso}» en ${from.name}. Sus pasos de foto son: ${from.steps.filter((s) => s.kind === 'PHOTO').map((s) => s.title).join(', ') || 'ninguno'}.`);
    }
    const existing = args.paso ? target.steps.find((s) => s.id === args.paso!.trim() && s.kind === 'PRODUCT') : null;
    if (args.paso && !existing) throw new McpToolError(`No hay un paso Foto de producto con ese id en ${target.name}.`);
    const input = stepInput.parse({
      title: args.titulo ?? existing?.title ?? `${from.name}: ${sources[0].title}`,
      kind: 'PRODUCT',
      explanation: existing?.explanation ?? '',
      sourceStepId: sources[0].id,
    });
    try {
      if (existing) await updateStep(ctx.db, { accountId: account.id, stepId: existing.id, input });
      else await addStep(ctx.db, { accountId: account.id, protocolId: target.id, input });
    } catch (e) {
      if (e instanceof ShootError) throw new McpToolError(e.message);
      throw e;
    }
    const after = await listProtocols(ctx.db, account.id);
    return {
      listo: true,
      protocolo: show(after.filter((p) => p.id === target.id))[0],
      aviso: 'Los combos de este protocolo se llenan solos cuando una foto suya o de sus productos queda lista, y en la revisión de cada hora. Para llenar ahora los que ya tienen fotos, fill_combo_photos.',
      link_app: `${ctx.baseUrl}/a/${account.slug}/protocolos?ver=${target.id}`,
    };
  },
});

const planView = (p: ComboPhotoPlan) => ({
  combo: p.comboName,
  protocolo: p.protocols.join(', '),
  a_sumar: p.add.filter((a) => !a.replaces).map((a) => ({ paso: a.stepTitle, del_producto: a.productName, foto: `corregida:${a.fromEditId}` })),
  a_cambiar_porque_se_rehizo: p.add.filter((a) => a.replaces).map((a) => ({ paso: a.stepTitle, del_producto: a.productName, foto: `corregida:${a.fromEditId}` })),
  a_sacar_porque_ya_no_van: p.remove.map((r) => ({ foto: `corregida:${r.editId}`, paso: r.stepTitle })),
  ya_estan: p.kept,
  faltan_sacar: p.missing.map((m) => ({ paso: m.stepTitle, producto: m.productName, falta_la_foto_del_paso: m.sourceTitle })),
});

// Cuánto dura una vuelta: lo que no entra, queda para la siguiente.
const FILL_MS = 22_000;

const fillTool = defineTool({
  name: 'fill_combo_photos',
  section: ['pipeline', 'productos'],
  title: 'Llenar las fotos de producto de los combos',
  description:
    'Llena las fotos de producto de los combos según los pasos «Foto de producto» de su protocolo: copia al combo la foto de cada producto que lo forma, la cambia si el producto la rehízo y saca las que ya no van (el producto salió del combo o el paso se sacó del protocolo). Las fotos quedan elegidas en las publicaciones del combo, en el lugar de su paso. Con solo_mostrar (así viene) no cambia nada: muestra, por combo, qué sumaría, qué cambiaría, qué sacaría y qué fotos les falta sacar a los productos. Con solo_mostrar: false lo hace. Sin publicaciones, recorre todos los combos de la cuenta; si no llega a todos, devuelve seguir_desde. No sube nada al canal. Mostrale a la persona lo que haría y esperá que confirme.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.preprocess(asList, z.array(z.string().min(1)).max(50).optional()).describe('Una publicación de cada combo: su id, su código en el canal o su link. Sin la lista, todos los combos de la cuenta.'),
    solo_mostrar: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean().default(true)).describe('true: solo muestra lo que haría. false: lo hace.'),
    desde: z.coerce.number().int().min(0).default(0).describe('Para seguir: el valor de seguir_desde de la vuelta anterior.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const began = Date.now();
    let ids: string[];
    if (args.publicaciones?.length) {
      const pubs = await Promise.all(args.publicaciones.map((p) => resolvePublication(ctx, account.id, p)));
      ids = [...new Set((await ctx.db.publication.findMany({ where: { id: { in: pubs } }, select: { productId: true } })).map((p) => p.productId))];
    } else {
      const all = await combosWithProductSteps(ctx.db);
      ids = (await ctx.db.product.findMany({ where: { id: { in: all }, accountId: account.id }, orderBy: { name: 'asc' }, select: { id: true } })).map((p) => p.id);
    }
    const rows: Record<string, unknown>[] = [];
    const skipped: string[] = [];
    let next: number | null = null;
    try {
      for (const [i, id] of ids.entries()) {
        if (i < args.desde) continue;
        if (rows.length > 0 && Date.now() - began > FILL_MS) {
          next = i;
          break;
        }
        if (args.solo_mostrar) {
          const plan = await comboPhotoPlan(ctx.db, id);
          if (plan) rows.push(planView(plan));
          else skipped.push(id);
        } else {
          const r = await syncComboPhotos(ctx.db, id, { userId: ctx.userId });
          if (!r) skipped.push(id);
          else {
            if (r.added > 0) await placeShotPhotos(ctx.db, id);
            rows.push({ ...planView(r.plan), hecho: { sumadas: r.added, cambiadas: r.replaced, sacadas: r.removed } });
          }
        }
      }
    } catch (e) {
      if (e instanceof DriveError || e instanceof PhotoError || e instanceof ShootError) throw new McpToolError(e.message);
      throw e;
    }
    const names = skipped.length > 0 ? (await ctx.db.product.findMany({ where: { id: { in: skipped } }, select: { name: true } })).map((p) => p.name) : [];
    return {
      solo_mostrar: args.solo_mostrar,
      combos: rows,
      ...(names.length > 0 ? { sin_pasos_foto_de_producto: names, motivo: 'No son combos, o su protocolo no tiene pasos Foto de producto. Se arman con set_product_photo_step.' } : {}),
      ...(next !== null ? { seguir_desde: next } : {}),
      ...(args.solo_mostrar ? { aviso: 'No se cambió nada. Para hacerlo, solo_mostrar: false.' } : {}),
    };
  },
});

export const COMBO_PHOTO_TOOLS = [stepTool, fillTool];
