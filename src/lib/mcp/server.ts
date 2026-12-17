import { z } from 'zod';
import { OptionError } from '@/lib/product-options';
import { CatalogError } from '@/domain/catalog-data';
import { ComboError } from '@/domain/combos';
import { PipelineError } from '@/domain/pipeline';
import { ResearchError } from '@/domain/research';
import { TitleError } from '@/domain/title-work';
import { TechnicalSheetError } from '@/domain/technical-sheet';
import { TaskError } from '@/domain/tasks';
import { StockError } from '@/domain/stock';
import { READ_TOOLS } from './read-tools';
import { WRITE_TOOLS } from './write-tools';
import { TASK_TOOLS } from './task-tools';
import { STOCK_TOOLS } from './stock-tools';
import { PRICE_TOOLS } from './price-tools';
import { STATUS_TOOLS } from './status-tools';
import { FLEX_TOOLS } from './flex-tools';
import { BRANCH_TOOLS } from './branch-tools';
import { INSUR_TOOLS } from './insur-tools';
import { PRODUCT_MERGE_TOOLS } from './product-merge-tools';
import { PRODUCT_NAME_TOOLS } from './product-name-tools';
import { SEARCH_POSITION_TOOLS } from './search-position-tools';
import { RECREATE_TOOLS } from './recreate-tools';
import { FAMILY_JOIN_TOOLS } from './family-join-tools';
import { VOLUME_TOOLS } from './volume-tools';
import { RECONCILE_TOOLS } from './reconcile-tools';
import { COMPATIBILITY_TOOLS } from './compatibility-tools';
import { SALE_OPTION_COPY_TOOLS } from './sale-option-copy-tools';
import { MEDIA_TOOLS } from './media-tools';
import { DESCRIPTION_TOOLS } from './description-tools';
import { PUSH_TOOLS } from './push-tools';
import { MEASURE_TOOLS } from './measure-tools';
import { WARRANTY_TOOLS } from './warranty-tools';
import { VISITS_TOOLS } from './visits-tools';
import { SALES_TOOLS } from './sales-tools';
import { CREATE_TOOLS } from './create-tools';
import { TEXT_IMAGE_TOOLS } from './text-image-tools';
import { VIDEO_TOOLS } from './video-tools';
import { PHOTO_MEASURE_TOOLS } from './photo-measure-tools';
import { COMBO_PHOTO_TOOLS } from './combo-photo-tools';
import { INFORMATION_BATCH_TOOLS } from './information-batch-tools';
import { QUESTION_TOOLS } from './question-tools';
import { COMPETITOR_SEARCH_TOOLS } from './competitor-search-tools';
import { NOTE_TOOLS } from './note-tools';
import { SYNC_TOOLS } from './sync-tools';
import { CATEGORY_TOOLS } from './category-tools';
import { PROMO_TOOLS } from './promo-tools';
import { PIECE_TOOLS } from './piece-tools';
import { CHECKLIST_TOOLS } from './checklist-tools';
import { COMPETITOR_SCOPE_TOOLS } from './competitor-scope-tools';
import { MCP_INSTRUCTIONS } from './instructions';
import { McpToolError, type McpContext, type McpTool } from './tool';
import { can, SECTIONS } from '@/domain/access';
import { logActivity } from '@/lib/activity';

// El protocolo MCP resuelto a mano: mensajes JSON-RPC, una respuesta por
// pedido, sin conexión abierta. Así anda bien en Vercel.

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'ecommerce-studio-mrb', title: 'E-commerce Studio MRB', version: '1.0.0' };

export const TOOLS: McpTool[] = [...READ_TOOLS, ...WRITE_TOOLS, ...TASK_TOOLS, ...STOCK_TOOLS, ...STATUS_TOOLS, ...FLEX_TOOLS, ...VOLUME_TOOLS, ...MEDIA_TOOLS, ...DESCRIPTION_TOOLS, ...PUSH_TOOLS, ...CREATE_TOOLS, ...PRICE_TOOLS, ...SALES_TOOLS, ...TEXT_IMAGE_TOOLS, ...VIDEO_TOOLS, ...PHOTO_MEASURE_TOOLS, ...COMBO_PHOTO_TOOLS, ...INFORMATION_BATCH_TOOLS, ...QUESTION_TOOLS, ...COMPETITOR_SEARCH_TOOLS, ...WARRANTY_TOOLS, ...VISITS_TOOLS, ...RECONCILE_TOOLS, ...SALE_OPTION_COPY_TOOLS, ...COMPATIBILITY_TOOLS, ...NOTE_TOOLS, ...SYNC_TOOLS, ...MEASURE_TOOLS, ...CATEGORY_TOOLS, ...PRODUCT_NAME_TOOLS, ...SEARCH_POSITION_TOOLS, ...RECREATE_TOOLS, ...FAMILY_JOIN_TOOLS, ...BRANCH_TOOLS, ...INSUR_TOOLS, ...PRODUCT_MERGE_TOOLS, ...PROMO_TOOLS, ...PIECE_TOOLS, ...CHECKLIST_TOOLS, ...COMPETITOR_SCOPE_TOOLS];

export type RpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

const result = (id: RpcMessage['id'], value: unknown) => ({ jsonrpc: '2.0', id: id ?? null, result: value });
export const rpcError = (id: RpcMessage['id'], code: number, message: string) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message },
});

/** Si la persona puede usar la herramienta: ver en su sección para las que leen, cambiar para las demás. */
export function allowed(ctx: Pick<McpContext, 'access'>, t: McpTool): boolean {
  return !t.section || t.own === true || can(ctx.access, t.section, t.readOnly ? 'read' : 'write');
}

/** Las herramientas que la persona puede usar. */
export function toolList(ctx?: Pick<McpContext, 'access'>) {
  return TOOLS.filter((t) => !ctx || allowed(ctx, t)).map((t) => {
    const schema = z.toJSONSchema(t.input, { io: 'input' }) as Record<string, unknown>;
    delete schema.$schema;
    return {
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: schema,
      annotations: {
        title: t.title,
        readOnlyHint: t.readOnly,
        ...(t.readOnly ? {} : { destructiveHint: t.destructive === true }),
        openWorldHint: false,
      },
    };
  });
}

function zodMessage(error: z.ZodError): string {
  return error.issues.map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');
}

async function callTool(ctx: McpContext, name: string, rawArgs: unknown) {
  const tool = TOOLS.find((t) => t.name === name)!;
  const started = Date.now();
  const text = (t: string, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });
  if (!allowed(ctx, tool)) {
    const section = typeof tool.section === 'string' ? tool.section : tool.section![0];
    return text(`El usuario de la persona no puede ${tool.readOnly ? 'ver' : 'hacer cambios en'} ${SECTIONS[section].label}. Decile que le pida el permiso a un administrador.`, true);
  }
  try {
    const parsed = tool.input.safeParse(rawArgs ?? {});
    if (!parsed.success) return text(`Datos inválidos: ${zodMessage(parsed.error)}`, true);
    ctx.touched = {};
    const out = await tool.run(ctx, parsed.data);
    // Lo que cambia queda en la actividad de la persona, hecho por Claude.
    if (!tool.readOnly && !tool.logsItself) {
      await logActivity(ctx.db, {
        userId: ctx.userId,
        accountId: ctx.touched?.accountId ?? null,
        section: typeof tool.section === 'string' ? tool.section : (tool.section?.[0] ?? null),
        summary: tool.title,
        publicationId: ctx.touched?.publicationId ?? null,
        via: 'CLAUDE',
      });
    }
    // El registro dice qué herramienta se usó, nunca los datos.
    console.info(`[mcp] ${name} ${Date.now() - started} ms`);
    return text(JSON.stringify(out));
  } catch (e) {
    if (e instanceof McpToolError) return text(e.message, true);
    // Los avisos de la app hablan de la pantalla: para Claude, volver a consultar.
    if (
      e instanceof PipelineError ||
      e instanceof TitleError ||
      e instanceof ResearchError ||
      e instanceof CatalogError ||
      e instanceof ComboError ||
      e instanceof TechnicalSheetError ||
      e instanceof TaskError ||
      e instanceof StockError ||
      e instanceof OptionError
    ) {
      return text(e.message.replace(/Recargá la página\./g, 'Volvé a consultarla antes de seguir.'), true);
    }
    console.error(`[mcp] ${name} falló: ${e instanceof Error ? e.name : 'error'}`);
    return text('Algo falló en la app al hacer esto. Probá de nuevo en un rato.', true);
  }
}

/** Responde un mensaje. Devuelve null para las notificaciones, que no llevan respuesta. */
export async function handleRpc(msg: RpcMessage, ctx: McpContext): Promise<object | null> {
  const { id, method, params } = msg ?? {};
  if (typeof method !== 'string') return rpcError(id, -32600, 'Pedido inválido');
  switch (method) {
    case 'initialize': {
      const asked = typeof params?.protocolVersion === 'string' ? params.protocolVersion : null;
      return result(id, {
        protocolVersion: asked && SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: MCP_INSTRUCTIONS,
      });
    }
    case 'ping':
      return result(id, {});
    case 'tools/list':
      return result(id, { tools: toolList(ctx) });
    case 'tools/call': {
      const name = typeof params?.name === 'string' ? params.name : null;
      if (!name || !TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, `Herramienta desconocida: ${name ?? '(sin nombre)'}`);
      return result(id, await callTool(ctx, name, params?.arguments));
    }
    case 'resources/list':
      return result(id, { resources: [] });
    case 'prompts/list':
      return result(id, { prompts: [] });
    default:
      if (method.startsWith('notifications/') || id === undefined) return null;
      return rpcError(id, -32601, `Método no soportado: ${method}`);
  }
}
