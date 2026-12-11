import { z } from 'zod';
import { scopePreviewText } from '@/domain/competitors';
import { matchOption } from '@/domain/product-options';
import type { CompetitorScope } from '@/generated/prisma/enums';
import { logActivity } from '@/lib/activity';
import { changeScope, previewScopeChange, type ScopeChangePreview } from '@/lib/competitors';
import { McpToolError, accountArg, defineTool, resolveAccount, type McpContext } from './tool';

// De quién es la competencia de cada tipo de producto: de cada publicación o
// del producto, que la comparte entre todas las suyas. Es el ajuste de
// Ajustes, Tipos y marcas, Competencia por tipo de producto.

const LABEL: Record<CompetitorScope, string> = { PUBLICATION: 'Por publicación', PRODUCT: 'Por producto' };
const SCOPES = { por_publicacion: 'PUBLICATION', por_producto: 'PRODUCT' } as const;

async function typesOf(ctx: McpContext, accountId: string) {
  const [options, counts] = await Promise.all([
    ctx.db.productOption.findMany({ where: { accountId, kind: 'TYPE' }, orderBy: { name: 'asc' }, select: { name: true, competitorScope: true } }),
    ctx.db.product.groupBy({ by: ['productType'], where: { accountId, productType: { not: null } }, _count: { _all: true } }),
  ]);
  const productsOf = new Map(counts.map((c) => [c.productType, c._count._all]));
  return options.map((o) => ({ name: o.name, scope: o.competitorScope, products: productsOf.get(o.name) ?? 0 }));
}

const previewOut = (p: ScopeChangePreview) => ({
  productos_del_tipo: p.products,
  productos_con_competencia: p.productsWithCompetitors,
  competidores_cargados: p.competitors,
  ...(p.to === 'PRODUCT'
    ? { se_juntan_por_repetidos: p.repeated, competidores_que_quedan: p.competitors - p.repeated }
    : { publicaciones_que_reciben_la_lista: p.publications }),
});

const getScopesTool = defineTool({
  name: 'get_competitor_scopes',
  section: 'productos',
  title: 'Ver de quién es la competencia de cada tipo de producto',
  description:
    'Lista los tipos de producto de la cuenta y, de cada uno, de quién es su competencia: "Por publicación" (cada publicación tiene su propia lista de competidores) o "Por producto" (la lista es del producto y la comparten todas sus publicaciones: medidas y formas de cobro). Con cuántos productos tiene cada tipo. Es el ajuste de Ajustes, Tipos y marcas, Competencia por tipo de producto. Un producto sin tipo, o con uno que no está en la lista, tiene la competencia por publicación. Solo lee. Se cambia con set_competitor_scope.',
  input: z.object({ cuenta: accountArg }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const types = await typesOf(ctx, account.id);
    return {
      cuenta: account.slug,
      por_producto: types.filter((t) => t.scope === 'PRODUCT').length,
      por_publicacion: types.filter((t) => t.scope === 'PUBLICATION').length,
      tipos: types.map((t) => ({ tipo_de_producto: t.name, competencia: LABEL[t.scope], productos: t.products })),
    };
  },
});

const setScopeTool = defineTool({
  name: 'set_competitor_scope',
  section: 'productos',
  title: 'Cambiar de quién es la competencia de un tipo de producto',
  description:
    'Cambia la competencia de un tipo de producto entre "Por publicación" y "Por producto", como el ajuste de Ajustes, Tipos y marcas, Competencia por tipo de producto. Al pasar a por_producto, la competencia de todas las publicaciones de cada producto se junta en una sola lista del producto: los repetidos (mismo link) quedan una vez, con el de fecha de relevamiento más nueva. Al pasar a por_publicacion, la lista del producto se copia a cada una de sus publicaciones, junto a lo que tuviera cada una. Nunca se pierde una lista. Con solo_mostrar devuelve lo mismo que el aviso de la pantalla, sin cambiar nada: cuántos productos tiene el tipo, cuántos tienen competencia, cuántos competidores se juntan y cuántos quedan por repetidos. Usalo así primero, mostrale el resultado a la persona, y aplicalo cuando confirme. Al aplicar devuelve el estado nuevo del tipo. No toca nada en el canal.',
  input: z.object({
    cuenta: accountArg,
    tipo_de_producto: z.string().min(1).max(200).describe('El tipo, como figura en la lista de la cuenta (get_competitor_scopes), sin importar mayúsculas ni acentos.'),
    competencia: z.enum(['por_publicacion', 'por_producto']).describe('por_publicacion = cada publicación tiene su lista; por_producto = la lista es del producto y la comparten todas sus publicaciones.'),
    solo_mostrar: z.boolean().optional().describe('true = solo dice qué pasaría, sin cambiar nada.'),
  }),
  readOnly: false,
  destructive: true,
  logsItself: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const types = await typesOf(ctx, account.id);
    const name = matchOption(
      types.map((t) => t.name),
      args.tipo_de_producto,
    );
    if (!name) throw new McpToolError(`«${args.tipo_de_producto}» no está en la lista de tipos de la cuenta. Los tipos: ${types.map((t) => t.name).join(', ')}.`);
    const to = SCOPES[args.competencia];
    const now = types.find((t) => t.name === name)!.scope;
    const base = { tipo_de_producto: name };
    if (now === to) return { ...base, competencia: LABEL[now], sin_cambios: true, mensaje: `«${name}» ya tiene la competencia ${LABEL[now].toLowerCase()}: no hay nada que cambiar.` };
    if (args.solo_mostrar) {
      const preview = await previewScopeChange(ctx.db, account.id, name, to);
      return {
        modo: 'solo mostrar: no se cambió nada',
        ...base,
        competencia_hoy: LABEL[preview.from],
        pasaria_a: LABEL[to],
        ...previewOut(preview),
        aviso: scopePreviewText(preview),
        como_seguir: 'Si la persona confirma, llamala de nuevo sin solo_mostrar.',
      };
    }
    let done: ScopeChangePreview;
    try {
      done = await changeScope(ctx.db, account.id, name, to);
    } catch (e) {
      throw new McpToolError(e instanceof Error ? e.message : 'No se pudo cambiar.');
    }
    const after = (await typesOf(ctx, account.id)).find((t) => t.name === name);
    await logActivity(ctx.db, {
      userId: ctx.userId,
      accountId: account.id,
      section: 'productos',
      summary: 'Cambió de quién es la competencia de un tipo de producto',
      targetLabel: name,
      detail: `${LABEL[done.from]} → ${LABEL[to]}`,
      via: 'CLAUDE',
    });
    return {
      listo: true,
      ...base,
      competencia_antes: LABEL[done.from],
      competencia: after ? LABEL[after.scope] : LABEL[to],
      ...previewOut(done),
      mensaje: scopePreviewText(done),
    };
  },
});

export const COMPETITOR_SCOPE_TOOLS = [getScopesTool, setScopeTool];
