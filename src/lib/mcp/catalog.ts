import { BOOLEAN_OPTIONS, differsFromChannel, type CatalogFieldType } from '@/domain/catalog-data';
import type { CatalogData } from '@/lib/catalog-data';

// Los datos de catálogo como los ve Claude: la categoría, lo que sale de la
// ficha y cada campo con su tipo, sus opciones y lo cargado.

const TYPE_LABEL: Record<CatalogFieldType, string> = {
  text: 'texto',
  list: 'opción',
  boolean: 'sí o no',
  number: 'número',
  number_unit: 'número con unidad',
};

const SOURCE_LABEL = { family: 'por el tipo de producto', manual: 'a mano' } as const;

export function catalogForClaude(data: CatalogData | null) {
  if (!data) return null;
  const name = (c: { id: string; name: string }) => `${c.name} (${c.id})`;
  return {
    canal: data.channelName,
    categoria: data.category ? name(data.category) : null,
    categoria_elegida: data.source ? SOURCE_LABEL[data.source] : 'falta elegirla',
    categoria_en_el_canal: data.inChannel ? name(data.inChannel) : 'todavía no se leyó',
    ...(data.productInChannel.length > 1
      ? { categorias_del_producto_en_el_canal: data.productInChannel.map((g) => ({ categoria: `${g.name} (${g.categoryId})`, publicaciones_activas: g.externalIds })) }
      : {}),
    ...(data.categoryWarning ? { aviso_de_categoria: data.categoryWarning } : {}),
    ...(data.categoryAlert
      ? {
          alerta_de_categoria: {
            que_paso: data.categoryAlert.text,
            ...(data.categoryAlert.changedAt ? { cuando: data.categoryAlert.changedAt.toISOString().slice(0, 10) } : {}),
            producto_en_dos_categorias: data.categoryAlert.split,
            ...(data.categoryAlert.split ? { como_se_resuelve: 'Si el producto ya no acepta opciones nuevas, recreate_product_in_category lo crea de nuevo en la categoría que va y finaliza las viejas al final.' } : {}),
          },
        }
      : {}),
    // La acción directa para resolver el aviso: tomar en la app la categoría del canal.
    ...(data.categoryWarning && data.inChannel && data.productInChannel.length <= 1 && data.inChannel.id !== data.category?.id
      ? {
          usar_la_del_canal: {
            herramienta: 'save_catalog_data',
            categoria: data.inChannel.id,
            que_hace: `Pone en la app la categoría de ${data.channelName}, ${name(data.inChannel)}, en toda la familia, con los campos de su formulario. No cambia nada en ${data.channelName}.`,
          },
        }
      : {}),
    ...(data.category
      ? {}
      : { categorias_para_elegir: data.categories.map(name), otra_categoria: `Sirve cualquier categoría de ${data.channelName}: pasá su código en save_catalog_data.` }),
    // Cuántos campos tienen en la app un valor distinto del leído del canal: lo que falta subir.
    ...(data.channelValues
      ? {
          leido_del_canal: data.channelReadAt ? data.channelReadAt.toISOString() : null,
          campos_distintos_del_canal: [...data.fichaDiffs.map((d) => d.id), ...data.fields.filter((f) => differsFromChannel(data.values[f.id], data.channelValues![f.id])).map((f) => f.id)],
        }
      : { leido_del_canal: null }),
    // Marca, número de pieza y origen salen de la ficha. Si el canal tiene otro, o la ficha tiene el origen vacío y el canal no, falta subirlo.
    de_la_ficha: [
      ...data.fromProduct.map(({ field, value }) => ({ campo: field.id, nombre: field.label, valor: value, source: field.fromProduct })),
      // Lo que la categoría no lista y el canal igual tiene distinto, como un origen para borrar.
      ...data.fichaDiffs.filter((d) => !data.fromProduct.some((x) => x.field.id === d.id)).map((d) => ({ campo: d.id, nombre: d.label, valor: d.to, source: d.field })),
    ].map(({ source, ...row }) => {
      const diff = data.fichaDiffs.find((d) => d.id === row.campo);
      return {
        ...row,
        ...(data.fichaInChannel && source ? { valor_en_el_canal: data.fichaInChannel[source] } : {}),
        ...(diff ? { distinto_del_canal: true, al_subir: diff.to === null ? 'push_catalog_data lo borra en el canal, porque la ficha lo tiene vacío' : 'push_catalog_data manda el de la ficha' } : {}),
      };
    }),
    campos: data.fields.map((f) => ({
      campo: f.id,
      nombre: f.label,
      tipo: TYPE_LABEL[f.type],
      ...(f.type === 'list' ? { opciones: f.options } : {}),
      ...(f.type === 'boolean' ? { opciones: BOOLEAN_OPTIONS } : {}),
      ...(f.type === 'text' && f.options?.length ? { sugerencias: f.options } : {}),
      ...(f.units ? { unidades: f.units } : {}),
      ...(f.multiple ? { varios_valores: true } : {}),
      ...(f.required ? { obligatorio: true } : {}),
      // El canal lo acepta aunque su formulario no lo muestre de entrada.
      ...(f.extra ? { fuera_del_formulario_del_canal: true } : {}),
      valor: data.values[f.id] ?? null,
      // Lo último leído del canal de este campo. distinto_del_canal: lo de la app todavía no está allá, falta subirlo con push_catalog_data.
      ...(data.channelValues
        ? {
            valor_en_el_canal: data.channelValues[f.id] ?? null,
            ...(differsFromChannel(data.values[f.id], data.channelValues[f.id]) ? { distinto_del_canal: true } : {}),
          }
        : {}),
      // La ficha técnica del producto tiene el dato: no está guardado, se guarda con save_catalog_data.
      ...(data.fromSpecs[f.id] ? { propuesto_de_la_ficha_tecnica: data.fromSpecs[f.id].value, sale_del_dato: data.fromSpecs[f.id].spec } : {}),
    })),
    // Lo que cambia con la medida, como el diámetro: el valor de cada medida de la familia.
    ...(data.byMeasure.length > 0
      ? {
          por_medida: data.byMeasure.map((m) => ({
            medida: m.label,
            publicacion: m.externalId ?? m.id,
            valores: Object.fromEntries(Object.entries(m.values).map(([id, v]) => [data.fields.find((f) => f.id === id)?.label ?? id, v || null])),
          })),
        }
      : {}),
  };
}
