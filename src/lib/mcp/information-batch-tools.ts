import { z } from 'zod';
import type { PrismaClient } from '@/generated/prisma/client';
import { logActivity } from '@/lib/activity';
import { loadRulesByChannel, scoreOfPublication } from '@/lib/queries/scoring';
import { appErrorMessage } from './known-errors';
import { NOTE_TOOLS } from './note-tools';
import { McpToolError, accountArg, defineTool, findPublications, resolveAccount, type McpContext, type McpTool } from './tool';
import { WARRANTY_TOOLS } from './warranty-tools';
import { WRITE_TOOLS } from './write-tools';

// El paso Información de varios productos en una llamada. Cada sección se guarda con la
// herramienta suelta de siempre, así valen las mismas reglas y queda igual en el registro;
// acá solo se juntan. Cada producto va en una transacción: si una sección falla, no se
// guarda nada de ese producto y los demás siguen. Con solo_validar se hace todo y se
// deshace, así la revisión es la misma que al guardar.

const MAX_PRODUCTS = 25;
// Lo más que puede pesar el archivo que viene en content.
const MAX_CONTENT_BYTES = 64 * 1024;
// Cuánto dura una vuelta: lo que no entra, vuelve en quedan.
const TOTAL_MS = 38_000;
const PRODUCT_MS = 30_000;
// Cuántos productos se trabajan a la vez. Cada uno va en su transacción, con su conexión a la base.
const AT_ONCE = 6;

const tool = (name: string): McpTool => {
  const t = [...WRITE_TOOLS, ...WARRANTY_TOOLS, ...NOTE_TOOLS].find((x) => x.name === name);
  if (!t) throw new Error(`Falta la herramienta ${name}.`);
  return t;
};

const list = z.array(z.record(z.string(), z.unknown()));

const productInput = z.object({
  publicacion: z.string().min(1).describe('Una publicación del producto: su id en la app o su código en el canal.'),
  ficha: z
    .object({
      linea: z.string().optional(),
      origen: z.string().optional(),
      garantia: z.string().max(500).optional().describe('La garantía del producto, en texto.'),
      medidas: list.max(100).optional().describe('[{ medida, sku }]. Reemplaza la lista entera.'),
      compatibilidades: list.max(500).optional().describe('Como en update_product_info. Reemplaza la lista entera.'),
    })
    .optional()
    .describe('La ficha del producto. Lo que no venga queda como está.'),
  ficha_tecnica: z.array(z.object({ nombre: z.string().min(1), valor: z.string().nullable() })).optional().describe('Cambia o suma dato por dato.'),
  contenido_del_kit: z.string().optional(),
  fabricante: z.object({ sitio: z.string().optional(), pagina_del_producto: z.string().optional(), texto: z.string().optional() }).optional(),
  lo_que_sabe_la_tienda: z.string().optional(),
  aclaraciones_para_imagenes: z.string().optional(),
  garantia_canal: z
    .object({ tipo: z.enum(['vendedor', 'fabrica', 'sin_garantia']), tiempo: z.coerce.number().int().optional(), unidad: z.enum(['dias', 'meses', 'anios']).optional() })
    .optional()
    .describe('La garantía de la publicación en el canal, como set_warranty. Queda en Por subir.'),
  competencia: list.optional().describe('Como en save_competitors. Reemplaza la lista entera.'),
  preguntas_competencia: z.string().optional().describe('Las preguntas de las publicaciones de la competencia.'),
  dolores: z.array(z.string()).optional().describe('Se agregan al final.'),
  objeciones: z.array(z.string()).optional().describe('Se agregan al final.'),
  datos_de_catalogo: z
    .object({
      categoria: z.string().nullable().optional(),
      valores: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()])).optional(),
      por_medida: z.array(z.object({ medida: z.string().min(1), valores: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()])) })).max(30).optional(),
    })
    .optional()
    .describe('Como en save_catalog_data. por_medida: los campos que cambian con la medida, por medida de la ficha; si la medida todavía no tiene su publicación, quedan guardados en el producto y pasan solos cuando se crea.'),
  nota: z.string().optional().describe('Una nota del equipo, a nombre de "Claude, por <persona>".'),
});

type ProductInput = z.infer<typeof productInput>;

const productList = z.array(productInput).min(1, 'No trae ningún producto.').max(MAX_PRODUCTS, `Son más de ${MAX_PRODUCTS} productos: mandalos en tandas.`);

/** Los productos que vienen en content: el texto de un archivo JSON con la lista, sola o en { productos: [...] }. */
function productsFromContent(text: string): ProductInput[] {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_CONTENT_BYTES) throw new McpToolError(`content pesa ${Math.ceil(bytes / 1024)} KB y puede tener hasta 64 KB: mandá menos productos por llamada.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new McpToolError(`content no es un JSON válido: ${e instanceof Error ? e.message.slice(0, 200) : 'no se pudo leer'}. Tiene que ser la lista de productos, sola o como { "productos": [...] }.`);
  }
  const list = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as { productos?: unknown }).productos : parsed;
  if (!Array.isArray(list)) throw new McpToolError('content tiene que ser la lista de productos, sola o como { "productos": [...] }.');
  const checked = productList.safeParse(list);
  if (!checked.success) throw new McpToolError(`content: ${checked.error.issues.slice(0, 8).map((i) => (i.path.length > 0 ? `productos.${i.path.join('.')}: ${i.message}` : i.message)).join('; ')}`);
  return checked.data;
}

/** La lista puede venir escrita, como el contenido de un archivo JSON: la lista sola o { productos: [...] }. */
function asProducts(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray((parsed as { productos?: unknown }).productos)) return (parsed as { productos: unknown }).productos;
    return parsed;
  } catch {
    return raw;
  }
}

class Rollback extends Error {}

/**
 * La base adentro de una transacción, para pasarle a las herramientas sueltas: lo que ellas abren como
 * transacción propia corre en esta misma, así todo el producto se guarda junto o no se guarda.
 */
function nestedDb(tx: unknown): PrismaClient {
  const nested: PrismaClient = new Proxy(tx as PrismaClient, {
    get(target, key) {
      if (key === '$transaction') {
        return async (arg: unknown) => {
          if (typeof arg === 'function') return (arg as (db: PrismaClient) => Promise<unknown>)(nested);
          const out: unknown[] = [];
          for (const p of arg as Promise<unknown>[]) out.push(await p);
          return out;
        };
      }
      return Reflect.get(target, key, target);
    },
  });
  return nested;
}

/** Lo que una herramienta suelta dice cuando no hizo lo pedido sin tirar error. */
function refusal(out: unknown): string | null {
  if (!out || typeof out !== 'object') return null;
  const o = out as { salteadas?: { motivo?: string }[]; listo?: unknown; error?: unknown };
  if (Array.isArray(o.salteadas) && o.salteadas.length > 0) return o.salteadas.map((s) => s.motivo ?? 'No se pudo.').join(' ');
  if (typeof o.error === 'string') return o.error;
  return null;
}

/** Las secciones de un producto, en orden, cada una con la herramienta que la guarda y lo que le manda. */
function sections(p: ProductInput, validating: boolean): { section: string; tool: string; args: Record<string, unknown> }[] {
  const out: { section: string; tool: string; args: Record<string, unknown> }[] = [];
  const has = (o: object | undefined) => o !== undefined && Object.values(o).some((v) => v !== undefined);
  if (has(p.ficha)) out.push({ section: 'ficha', tool: 'update_product_info', args: { ...p.ficha } });
  if (p.ficha_tecnica) out.push({ section: 'ficha_tecnica', tool: 'save_technical_sheet', args: { accion: 'completar', datos: p.ficha_tecnica } });
  if (p.contenido_del_kit !== undefined) out.push({ section: 'contenido_del_kit', tool: 'save_kit_contents', args: { contenido: p.contenido_del_kit } });
  if (has(p.fabricante)) out.push({ section: 'fabricante', tool: 'save_manufacturer_info', args: { ...p.fabricante } });
  if (p.lo_que_sabe_la_tienda !== undefined) out.push({ section: 'lo_que_sabe_la_tienda', tool: 'save_store_knowledge', args: { texto: p.lo_que_sabe_la_tienda } });
  if (p.aclaraciones_para_imagenes !== undefined) out.push({ section: 'aclaraciones_para_imagenes', tool: 'save_image_clarifications', args: { texto: p.aclaraciones_para_imagenes } });
  if (p.datos_de_catalogo && has(p.datos_de_catalogo)) out.push({ section: 'datos_de_catalogo', tool: 'save_catalog_data', args: { ...p.datos_de_catalogo } });
  if (p.competencia) out.push({ section: 'competencia', tool: 'save_competitors', args: { accion: 'reemplazar', competencia: p.competencia } });
  if (p.preguntas_competencia !== undefined) out.push({ section: 'preguntas_competencia', tool: 'save_buyer_questions', args: { competencia: p.preguntas_competencia } });
  if (p.dolores?.length) out.push({ section: 'dolores', tool: 'save_buyer_insights', args: { lista: 'dolores', accion: 'agregar', items: p.dolores } });
  if (p.objeciones?.length) out.push({ section: 'objeciones', tool: 'save_buyer_insights', args: { lista: 'objeciones', accion: 'agregar', items: p.objeciones } });
  if (p.garantia_canal) out.push({ section: 'garantia_canal', tool: 'set_warranty', args: { ...p.garantia_canal } });
  // La nota va última y, al validar, no se escribe: avisa a las personas mencionadas, y eso no se deshace.
  if (p.nota?.trim() && !validating) out.push({ section: 'nota', tool: 'add_note', args: { texto: p.nota } });
  return out;
}

/** El mensaje de un error para mostrar: los de la app tal cual; uno inesperado, sin detalles internos. */
function messageOf(e: unknown): string {
  const known = appErrorMessage(e);
  if (known !== null) return known;
  if (e instanceof z.ZodError) return e.issues.map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');
  console.error('[mcp] save_information_batch', e);
  return 'Falló por un error de la app. Probá de nuevo; si sigue, avisá.';
}

const batchTool = defineTool({
  name: 'save_information_batch',
  section: ['pipeline', 'productos'],
  title: 'Cargar el paso Información de varios productos',
  description:
    'Carga el paso Información de hasta 25 productos en una sola llamada. De cada producto va una publicación y las secciones que se quieran guardar; lo que no viene queda como está. ficha (línea, origen, garantía en texto, medidas y compatibilidades, que reemplazan la lista entera, como update_product_info), ficha_tecnica (cambia o suma dato por dato), contenido_del_kit, fabricante (sitio, pagina_del_producto, texto), lo_que_sabe_la_tienda, aclaraciones_para_imagenes, datos_de_catalogo (categoria y valores, como save_catalog_data), competencia (reemplaza la lista, como save_competitors), preguntas_competencia, dolores y objeciones (se agregan), garantia_canal (tipo, tiempo y unidad, como set_warranty: queda en Por subir) y nota (una nota del equipo). Cada sección se guarda con las mismas reglas que su herramienta suelta y queda igual en el registro. Cada producto se guarda entero o no se guarda: si una sección tiene un error (un tipo o una marca que no está en la lista, una opción que el campo del canal no tiene, una publicación que no existe), ese producto no se guarda y los demás sí. Con solo_validar revisa todo con esas mismas reglas y no guarda nada; la nota ahí no se escribe. Los productos van en productos, como lista, o en content, como el texto de un archivo JSON con la lista (sola o en { "productos": [...] }), hasta 64 KB: uno de los dos, no ambos. Con content se puede mandar el archivo entero por su referencia, sin escribir el JSON en la llamada, y se valida y se guarda igual. La respuesta es corta, una línea por producto: publicación, número de pieza, guardado, secciones guardadas, errores y el puntaje de antes y de después; no devuelve los textos ni los campos del formulario. Trabaja 6 productos a la vez y cada vuelta empieza productos durante 38 segundos: el corte es por tiempo, no por cantidad. Si no llega a todos, devuelve quedan con las publicaciones que faltan: se llama de nuevo con esos productos. La respuesta dice cuánto tardó la vuelta (tardo_segundos), por qué cortó (corte) y cuánto tardó cada producto (tardo_ms); con medir: true suma cuánto tardó cada sección. No sube nada al canal.',
  input: z.object({
    cuenta: accountArg,
    solo_validar: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean().default(false)).describe('true: revisa todo y no guarda nada.'),
    productos: z.preprocess(asProducts, productList.optional()).describe('Hasta 25 productos, como lista. O content, no los dos.'),
    medir: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean().optional()).describe('true: suma cuánto tardó cada sección, por producto y en promedio. Para diagnosticar.'),
    content: z
      .string()
      .optional()
      .describe('En vez de productos: el texto de un archivo JSON con la lista de productos, sola o como { "productos": [...] }, hasta 64 KB. Sirve para mandar el archivo entero sin escribirlo en la llamada. O productos, no los dos.'),
  }),
  readOnly: false,
  destructive: true,
  logsItself: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const started = Date.now();
    if (args.productos && args.content !== undefined) throw new McpToolError('Mandá productos o content, no los dos.');
    const products = args.content !== undefined ? productsFromContent(args.content) : args.productos;
    if (!products) throw new McpToolError('Faltan los productos: mandalos en productos, como lista, o en content, como el texto de un archivo JSON.');
    const found = await findPublications(ctx.db, account.id, products.map((p) => p.publicacion));
    const missing = new Map(found.missing.map((m) => [m.publicacion, m.motivo]));
    // Primero se ubica cada producto, en el orden en que vino. Los que no se pueden trabajar ya tienen su fila.
    const slots: (Record<string, unknown> | null)[] = [];
    const jobs: { at: number; code: string; id: string; p: ProductInput }[] = [];
    const seen = new Set<string>();
    for (const p of products) {
      const code = p.publicacion.trim();
      const id = found.byRef.get(code);
      if (!id) slots.push({ publicacion: code, guardado: false, errores: [missing.get(code) ?? 'No hay una publicación con ese id o ese código en la cuenta.'] });
      else if (seen.has(id)) slots.push({ publicacion: code, guardado: false, errores: ['Está dos veces en la lista: se guardó la primera.'] });
      else {
        seen.add(id);
        jobs.push({ at: slots.length, code, id, p });
        slots.push(null);
      }
    }
    const pubs = new Map(
      (await ctx.db.publication.findMany({ where: { id: { in: jobs.map((j) => j.id) } }, select: { id: true, externalId: true, productId: true, product: { select: { partNumber: true } } } })).map((x) => [x.id, x]),
    );
    // Dos publicaciones del mismo producto van una atrás de la otra: tocan la misma ficha.
    const groups = new Map<string, typeof jobs>();
    for (const j of jobs) {
      const key = pubs.get(j.id)?.productId ?? j.id;
      groups.set(key, [...(groups.get(key) ?? []), j]);
    }
    // Las reglas del Estándar no cambian durante la vuelta: se leen una vez.
    const rules = await loadRulesByChannel(account.id, ctx.db);
    const left: string[] = [];
    const timings: Record<string, number[]> = {};
    const one = async (job: (typeof jobs)[number]): Promise<Record<string, unknown>> => {
      const { id, p } = job;
      const began = Date.now();
      const pub = pubs.get(id)!;
      const base = { publicacion: pub.externalId ?? id, numero_de_pieza: pub.product.partNumber };
      const todo = sections(p, args.solo_validar);
      if (todo.length === 0) return { ...base, guardado: false, errores: ['No trae ninguna sección para guardar.'] };
      const took: Record<string, number> = {};
      const timed = async <T,>(name: string, run: () => Promise<T>): Promise<T> => {
        const t0 = Date.now();
        try {
          return await run();
        } finally {
          took[name] = (took[name] ?? 0) + (Date.now() - t0);
          (timings[name] ??= []).push(Date.now() - t0);
        }
      };
      // Solo el puntaje, con las reglas ya leídas: la lista entera de Publicaciones hace muchas consultas que acá no hacen falta.
      const scoreOf = (db: PrismaClient) => scoreOfPublication(account.id, id, db, rules);
      // El puntaje de antes se lee mientras se guarda: no depende de lo que cambia.
      const beforeP = timed('puntaje_antes', () => scoreOf(ctx.db));
      beforeP.catch(() => null);
      let after: number | null = null;
      let failed: { section: string; message: string } | null = null;
      const done: string[] = [];
      try {
        await ctx.db.$transaction(
          async (tx) => {
            const db = nestedDb(tx);
            const inner: McpContext = { ...ctx, db, touched: {}, known: { account, publicationIds: new Set([id]) } };
            for (const s of todo) {
              try {
                const t = tool(s.tool);
                const input = t.input.parse(s.tool === 'set_warranty' ? { cuenta: account.slug, publicaciones: [id], ...s.args } : { cuenta: account.slug, publicacion: id, ...s.args });
                const refused = refusal(await timed(s.section, () => t.run(inner, input)));
                if (refused) throw new McpToolError(refused);
                done.push(s.section);
              } catch (e) {
                failed = { section: s.section, message: messageOf(e) };
                throw new Rollback();
              }
            }
            after = await timed('puntaje_despues', () => scoreOf(db));
            if (args.solo_validar) throw new Rollback();
          },
          { timeout: PRODUCT_MS, maxWait: 10_000 },
        );
      } catch (e) {
        if (!(e instanceof Rollback)) failed = failed ?? { section: 'guardar', message: messageOf(e) };
      }
      const before = await beforeP.catch(() => null);
      const time = { tardo_ms: Date.now() - began, ...(args.medir ? { tiempos_ms: took } : {}) };
      const problem = failed as { section: string; message: string } | null;
      if (problem) return { ...base, guardado: false, errores: [`${problem.section}: ${problem.message}`], puntaje: before, ...time };
      if (!args.solo_validar) {
        await logActivity(ctx.db, { userId: ctx.userId, accountId: account.id, section: 'pipeline', summary: 'Cargó el paso Información', publicationId: id, detail: done.join(', '), via: 'CLAUDE' });
      }
      return {
        ...base,
        guardado: !args.solo_validar,
        ...(args.solo_validar ? { valido: true } : {}),
        secciones: done,
        ...(p.nota?.trim() && args.solo_validar ? { nota: 'Se escribe al guardar.' } : {}),
        puntaje_antes: before,
        puntaje_despues: after,
        ...time,
      };
    };
    // Varios productos a la vez. Pasado el tiempo de la vuelta no se empieza ninguno más: vuelven en quedan.
    const queue = [...groups.values()];
    let startedCount = 0;
    const worker = async () => {
      for (let group = queue.shift(); group; group = queue.shift()) {
        for (const job of group) {
          if (startedCount > 0 && Date.now() - started > TOTAL_MS) {
            left.push(job.code);
            continue;
          }
          startedCount++;
          slots[job.at] = await one(job);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, worker));
    const rows = slots.filter((r): r is Record<string, unknown> => r !== null);
    // En el orden en que vinieron.
    const order = new Map(jobs.map((j, n) => [j.code, n]));
    left.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const elapsed = Date.now() - started;
    const saved = rows.filter((r) => r.guardado === true).length;
    const bad = rows.filter((r) => Array.isArray(r.errores)).length;
    return {
      solo_validar: args.solo_validar,
      resumen: args.solo_validar ? `${rows.length - bad} sin errores, ${bad} con errores. No se guardó nada.` : `${saved} guardados, ${bad} con errores.`,
      productos: rows,
      tardo_segundos: Math.round(elapsed / 100) / 10,
      corte:
        left.length > 0
          ? `Por tiempo: una vuelta empieza productos durante ${TOTAL_MS / 1000} segundos, de a ${AT_ONCE} a la vez, y a los ${Math.round(elapsed / 1000)} quedaban ${left.length} sin empezar.`
          : 'No cortó: entraron todos.',
      ...(args.medir
        ? { tiempos_por_seccion_ms: Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, { veces: v.length, promedio: Math.round(v.reduce((a, b) => a + b, 0) / v.length), maximo: Math.max(...v) }])) }
        : {}),
      ...(left.length > 0 ? { quedan: left, aviso: 'No entraron todos en esta vuelta: volvé a llamar con los productos de quedan.' } : {}),
    };
  },
});

export const INFORMATION_BATCH_TOOLS = [batchTool];
