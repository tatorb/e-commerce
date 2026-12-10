import { z } from 'zod';
import { PIPELINE_STEP_LABEL } from '@/domain/pipeline';
import { warrantyLabel } from '@/domain/warranty';
import { brandChecklist, type ChecklistLine } from '@/lib/brand-checklist';
import type { PipelineStep } from '@/generated/prisma/enums';
import { accountArg, defineTool, McpToolError, resolveAccount } from './tool';

// El checklist de una marca o de un tipo de producto, para Claude. Solo lee.

const lineOut = (l: ChecklistLine) => {
  const { formas_de_pago_n, fotos_n, imagenes_con_texto_n, ...checks } = l.row;
  return {
    medida: l.measure,
    principal: l.main.externalId,
    ...checks,
    formas_de_pago_cuantas: formas_de_pago_n,
    fotos_en_el_canal: fotos_n,
    imagenes_con_texto_en_el_canal: imagenes_con_texto_n,
    garantia_en_la_app: l.appWarranty ? warrantyLabel(l.appWarranty) : 'sin definir: nadie la eligió, sigue a la del canal',
    garantia_en_el_canal: l.channelWarranty ? warrantyLabel(l.channelWarranty) : 'sin leer',
    ...(l.skipped.length > 0 ? { pasos_salteados: l.skipped.map((s) => PIPELINE_STEP_LABEL[s as PipelineStep]) } : {}),
  };
};

const checklistTool = defineTool({
  name: 'brand_checklist',
  section: 'publicaciones',
  title: 'Ver el checklist de una marca o de un tipo de producto',
  description:
    'El checklist de optimización de una marca o de un tipo de producto: una fila por producto y medida publicada, agrupadas por familia (el producto). Las finalizadas y las eliminadas no cuentan. Cada columna dice ok, falta o no_aplica. publicada: la principal de la medida está activa en el canal. formas_de_pago: las 6 (sin cuotas, cuota promocionada, 3, 6, 9 y 12) creadas y activas, con formas_de_pago_cuantas "n/6". Los pasos del pipeline dicen ok si tienen guardado su resultado, hayan pasado o no por el paso; un paso salteado sin resultado guardado es falta. informacion: la investigación del fabricante cargada y los datos de catálogo sin campos distintos del canal (la competencia no cuenta). titulo: título aprobado y el mismo que el del canal. compatibilidades: la ficha tiene y en el canal hay vehículos cargados (no_aplica si la ficha no tiene). descripcion: guardada y subida después de entrar al pipeline, e igual a la del canal. preguntas_y_respuestas: preguntas frecuentes cargadas. precio: precio guardado en el paso Precio. promociones: modo de promoción definido. fotos: las del canal llegan al mínimo de la cuenta, con la cantidad. imagenes_con_texto: al menos una en el canal, con la cantidad. videos: clip en el canal. multimedia: el orden de la galería guardado o subido. garantia: la publicación tiene la garantía definida a propósito, con tiempo o "Sin garantía" (se carga con set_warranty), y el canal tiene esa misma; falta si nadie la eligió, como en una publicación nueva creada sin set_warranty, o si el canal tiene otra. Devuelve la de la app y la del canal. corregida: la principal está Corregida. completa: todas las anteriores en ok. Arriba, el resumen: familias, medidas publicadas y medidas completas, y cuántas medidas tienen cada columna en falta. Solo lee.',
  input: z.object({
    cuenta: accountArg,
    marca: z.string().min(1).max(100).optional().describe('La marca del repuesto, por ejemplo RIK. Sin importar mayúsculas ni acentos.'),
    tipo_de_producto: z.string().min(1).max(200).optional().describe('El tipo de producto, por ejemplo "Kit de embrague".'),
    solo_incompletas: z.boolean().optional().describe('true = solo las medidas que no están completas.'),
    solo_resumen: z.boolean().optional().describe('true = solo el resumen, sin las filas.'),
  }),
  readOnly: true,
  async run(ctx, args) {
    if (!args.marca && !args.tipo_de_producto) throw new McpToolError('Pasá la marca, el tipo_de_producto o los dos.');
    const account = await resolveAccount(ctx, args.cuenta);
    const lines = await brandChecklist(ctx.db, { accountId: account.id, brand: args.marca, productType: args.tipo_de_producto });
    const missing: Record<string, number> = {};
    for (const l of lines) for (const [k, v] of Object.entries(l.row)) if (v === 'falta' && k !== 'completa') missing[k] = (missing[k] ?? 0) + 1;
    const shown = args.solo_incompletas ? lines.filter((l) => l.row.completa !== 'ok') : lines;
    return {
      cuenta: account.slug,
      resumen: {
        familias: new Set(lines.map((l) => l.productId)).size,
        medidas_publicadas: lines.length,
        medidas_completas: lines.filter((l) => l.row.completa === 'ok').length,
        medidas_con_falta_por_columna: missing,
      },
      ...(args.solo_resumen
        ? {}
        : {
            familias: [...Map.groupBy(shown, (l) => l.productId).values()].map((rows) => ({ familia: rows[0].product, marca: rows[0].brand, medidas: rows.map(lineOut) })),
          }),
    };
  },
});

export const CHECKLIST_TOOLS = [checklistTool];
