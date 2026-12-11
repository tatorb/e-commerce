import { z } from 'zod';
import { PIPELINE_STEP_LABEL } from '@/domain/pipeline';
import { warrantyLabel } from '@/domain/warranty';
import { brandChecklist, NO_BRAND, type ChecklistLine } from '@/lib/brand-checklist';
import type { PipelineStep } from '@/generated/prisma/enums';
import { accountArg, defineTool, resolveAccount } from './tool';

// El checklist de una marca o de un tipo de producto, para Claude. Solo lee.

const PAGE = 50;

const lineOut = (l: ChecklistLine) => {
  const { formas_de_pago_n, fotos_n, imagenes_con_texto_n, ...checks } = l.row;
  return {
    medida: l.measure,
    principal: l.main.externalId,
    ...checks,
    formas_de_pago_cuantas: formas_de_pago_n,
    fotos_en_el_canal: fotos_n,
    imagenes_con_texto_en_el_canal: imagenes_con_texto_n,
    ...(l.compatibilityNote ? { compatibilidades_motivo: l.compatibilityNote } : {}),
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
    'El checklist de optimización de una marca, de un tipo de producto o, sin pedir ninguno, de toda la cuenta (con los productos sin marca en "Sin marca" y el resumen por marca): una fila por producto y medida publicada, agrupadas por familia (el producto). Las finalizadas y las eliminadas no cuentan. Cada columna dice ok, falta o no_aplica. publicada: la principal de la medida está activa en el canal. formas_de_pago: las 6 (sin cuotas, cuota promocionada, 3, 6, 9 y 12) creadas y activas, con formas_de_pago_cuantas "n/6". Los pasos del pipeline dicen ok si tienen guardado su resultado, hayan pasado o no por el paso; un paso salteado sin resultado guardado es falta. informacion: la investigación del fabricante cargada y los datos de catálogo sin campos distintos del canal (la competencia no cuenta). titulo: título aprobado, en cualquiera de las medidas de la familia, y el mismo que el del canal sin contar la medida. compatibilidades: la ficha tiene y en el canal hay vehículos cargados (no_aplica, con compatibilidades_motivo, si la ficha no tiene, o si el canal no tiene esos vehículos: todas las líneas de la ficha quedaron a revisar en audit_compatibilities porque la marca o el modelo no están en el catálogo del canal, y no hay nada que se pueda subir). descripcion: igual a la del canal, y subida después de entrar al pipeline o mandada al crear la publicación desde la app. preguntas_y_respuestas: preguntas frecuentes cargadas. precio: precio guardado en el paso Precio. promociones: modo de promoción definido. fotos: las del canal llegan al mínimo de la cuenta, con la cantidad. imagenes_con_texto: al menos una en el canal, con la cantidad. videos: clip en el canal. multimedia: el orden de la galería guardado o subido, o mandado al crear la publicación desde la app. garantia: la publicación tiene la garantía definida a propósito, con tiempo o "Sin garantía" (se carga con set_warranty), y el canal tiene esa misma; falta si nadie la eligió, como en una publicación nueva creada sin set_warranty, o si el canal tiene otra. Devuelve la de la app y la del canal. corregida: la principal está Corregida. completa: todas las anteriores en ok. Arriba, el resumen: familias, medidas publicadas y medidas completas, y cuántas medidas tienen cada columna en falta. Solo lee.',
  input: z.object({
    cuenta: accountArg,
    marca: z.string().min(1).max(100).optional().describe('La marca del repuesto, por ejemplo RIK. Sin importar mayúsculas ni acentos. "Sin marca" trae los productos que no tienen marca en la ficha. Sin mandar marca ni tipo, toda la cuenta.'),
    tipo_de_producto: z.string().min(1).max(200).optional().describe('El tipo de producto, por ejemplo "Kit de embrague".'),
    solo_incompletas: z.boolean().optional().describe('true = solo las medidas que no están completas.'),
    solo_resumen: z.boolean().optional().describe('true = solo el resumen, sin las filas.'),
    pagina: z.number().int().min(1).default(1).describe(`De a ${PAGE} familias por página.`),
  }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const lines = await brandChecklist(ctx.db, { accountId: account.id, brand: args.marca, productType: args.tipo_de_producto });
    const missing: Record<string, number> = {};
    for (const l of lines) for (const [k, v] of Object.entries(l.row)) if (v === 'falta' && k !== 'completa') missing[k] = (missing[k] ?? 0) + 1;
    const shown = args.solo_incompletas ? lines.filter((l) => l.row.completa !== 'ok') : lines;
    const brandOf = (l: ChecklistLine) => l.brand?.trim() || NO_BRAND;
    const byBrand = [...Map.groupBy(lines, brandOf).entries()]
      .map(([marca, rows]) => ({ marca, familias: new Set(rows.map((r) => r.productId)).size, medidas_publicadas: rows.length, medidas_completas: rows.filter((r) => r.row.completa === 'ok').length }))
      .sort((a, b) => Number(a.marca === NO_BRAND) - Number(b.marca === NO_BRAND) || a.marca.localeCompare(b.marca, 'es'));
    const families = [...Map.groupBy(shown, (l) => l.productId).values()];
    const from = (args.pagina - 1) * PAGE;
    const page = families.slice(from, from + PAGE);
    return {
      cuenta: account.slug,
      resumen: {
        familias: new Set(lines.map((l) => l.productId)).size,
        medidas_publicadas: lines.length,
        medidas_completas: lines.filter((l) => l.row.completa === 'ok').length,
        medidas_con_falta_por_columna: missing,
        // Sin pedir una marca: cada una, con los que no tienen marca en la ficha en "Sin marca".
        ...(args.marca ? {} : { por_marca: byBrand }),
      },
      ...(args.solo_resumen
        ? {}
        : {
            pagina: args.pagina,
            mostrando: page.length > 0 ? `familias ${from + 1} a ${from + page.length} de ${families.length}` : 'ninguna',
            familias: page.map((rows) => ({ familia: rows[0].product, marca: brandOf(rows[0]), medidas: rows.map(lineOut) })),
          }),
    };
  },
});

export const CHECKLIST_TOOLS = [checklistTool];
