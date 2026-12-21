import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { wordKey } from '@/domain/titles';
import type { McpContext } from '@/lib/mcp/tool';

// Datos inventados.

const url = process.env.TEST_DATABASE_URL;

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://sin-base@localhost/sin-base';
});

const { handleRpc, toolList } = await import('@/lib/mcp/server');

describe('herramientas de escritura en la lista', () => {
  it('marcadas como de escritura, y las que pisan algo como destructivas', () => {
    const tools = new Map(toolList().map((t) => [t.name, t.annotations]));
    expect(tools.get('add_to_pipeline')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.get('approve_title')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('remove_from_pipeline')).toMatchObject({ destructiveHint: true });
    expect(tools.get('get_publication')).toEqual(expect.not.objectContaining({ destructiveHint: expect.anything() }));
    expect(tools.get('save_catalog_data')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('create_publication')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.get('update_publication')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    for (const name of ['save_technical_sheet', 'save_kit_contents', 'set_publication_title', 'copy_publication_data', 'save_store_knowledge', 'save_publication_qa']) {
      expect(tools.get(name)).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    expect(tools.get('create_task')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.get('update_task')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.get('set_product_stock')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('set_product_cost')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('save_price')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('update_pricing_settings')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('set_publication_status')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('push_prices')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('choose_campaign')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.get('create_in_channel')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('set_warranty')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.get('push_warranties')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('push_compatibilities')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('push_media')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('read_visits')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.get('set_auto_answer')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('set_main_sale_option')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('reconcile_publications')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('audit_compatibilities')).toMatchObject({ readOnlyHint: true });
    expect(tools.get('add_note')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.get('delete_note')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('choose_sync_side')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('set_publication_measure')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('push_skus')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('set_publication_flex')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('create_volume_campaign')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('delete_volume_campaign')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('rename_products')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('measure_search_positions')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.get('recreate_product_in_category')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('save_branch')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('get_branches')).toMatchObject({ readOnlyHint: true });
    expect(tools.get('assign_sale_branch')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('set_units_per_sale')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('sync_flex_by_stock')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('set_stock_bulk')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('cancel_campaign_request')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    // Promociones: lo que cambia etiquetas, reglas o el canal pide confirmación.
    for (const name of ['update_promotion_settings', 'set_promotion_mode', 'enroll_in_promotion', 'set_promotion_tags', 'exclude_from_promotions', 'apply_promotion_changes', 'set_promotion_slot', 'manage_event_calendar']) {
      expect(tools.get(name)).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    for (const name of ['classify_promotions', 'generate_promotion_plan', 'measure_promotion_result']) expect(tools.get(name)).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.size).toBe(167);
  });
});

describe.skipIf(!url)('herramientas de escritura', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  const ctx: McpContext = { db, userId: 'u1', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
  let accountId = '';
  let productId = '';
  let kitId = '';
  let copyId = '';
  let bombaId = '';

  beforeEach(async () => {
    await db.$executeRawUnsafe(
      'TRUNCATE title_rule_sets, title_approvals, title_works, search_positions, search_suggestions, competitor_listings, pipeline_movements, measurements, publications, products, stores, channels, accounts, users CASCADE',
    );
    await db.user.create({ data: { id: 'u1', name: 'Persona', email: 'persona@example.com' } });
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Cuenta de prueba' } })).id;
    const store = await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA' } });
    const kit = await db.product.create({
      data: {
        accountId,
        name: 'Kit de embrague Gol',
        productType: 'Kit de embrague',
        brand: 'Marca Uno',
        partNumber: 'P-100',
        line: 'Liviano nafta',
        variants: { create: [{ sku: 'SKU-1', measure: 'STD', position: 0 }] },
        compatibilities: { create: [{ vehicleBrand: 'Volkswagen', model: 'Gol', engine: '1.6 8v' }] },
      },
    });
    productId = kit.id;
    const pub = (externalId: string, title: string, extra = {}) =>
      db.publication.create({ data: { productId: kit.id, storeId: store.id, externalId, title, price: '987654.00', ...extra } });
    kitId = (await pub('MLA1110001', 'Kit Embrague Gol', { measurements: { create: [{ takenAt: new Date(), metrics: { sales_90d: 0 } }] } })).id;
    copyId = (await pub('MLA1110002', 'Kit Embrague Gol Cuotas')).id;
    const bomba = await db.product.create({ data: { accountId, name: 'Bomba de agua', productType: 'Bomba de agua' } });
    bombaId = (
      await db.publication.create({
        data: {
          productId: bomba.id,
          storeId: store.id,
          externalId: 'MLA2220002',
          title: 'Bomba Agua Fiat',
          measurements: { create: [{ takenAt: new Date(), metrics: { sales_90d: 4 } }] },
        },
      })
    ).id;
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  async function call(name: string, args: Record<string, unknown> = {}) {
    const r = (await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ctx)) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    const text = r.result.content[0].text;
    return { text, isError: r.result.isError === true, data: r.result.isError ? null : JSON.parse(text) };
  }
  const state = (id: string) =>
    db.publication.findUniqueOrThrow({ where: { id }, select: { pipelineStatus: true, pipelineStep: true, pipelineRemoval: true, title: true } });
  const toTitle = async (codigo: string) => {
    await call('add_to_pipeline', { publicaciones: [codigo] });
    await call('move_pipeline_step', { publicacion: codigo, desde_paso: 'INFO', accion: 'avanzar' });
  };

  it('add_to_pipeline: por código o link, con aviso de las del mismo producto, a nombre de la persona', async () => {
    const first = await call('add_to_pipeline', { publicaciones: ['https://articulo.mercadolibre.com.ar/MLA-1110001-kit', 'MLA9990009', 'cualquiera'] });
    expect(first.data).toMatchObject({ listo: true, agregadas: 1, no_estan_en_el_catalogo: ['MLA9990009'], no_se_entienden: ['cualquiera'] });
    const move = await db.pipelineMovement.findFirstOrThrow({ where: { publicationId: kitId } });
    expect(move).toMatchObject({ step: 'INFO', userId: 'u1' });

    // La otra del mismo producto entra igual, con aviso.
    const dup = await call('add_to_pipeline', { publicaciones: ['MLA1110002'] });
    expect(dup.data).toMatchObject({
      listo: true,
      agregadas: 1,
      avisos: [expect.objectContaining({ codigo: 'MLA1110002', motivo: 'Es del mismo producto que otra' })],
    });
    expect((await state(copyId)).pipelineStatus).toBe('IN_PIPELINE');
    expect((await call('add_to_pipeline', { publicaciones: ['MLA0000000'] })).isError).toBe(true);
  });

  it('create_publication y update_publication: nueva sin publicar, en Información, y después su código', async () => {
    expect((await call('create_publication', {})).text).toContain('producto o producto_nuevo');
    expect((await call('create_publication', { producto: 'P-100', tienda: 'Otra' })).text).toContain('No encontré la tienda');

    const existing = await call('create_publication', { producto: 'P-100' });
    expect(existing.data).toMatchObject({
      listo: true,
      producto: 'Kit de embrague Gol',
      tienda: 'TIENDA',
      codigo: null,
      pipeline: 'En pipeline · Información',
    });
    const nuevo = await call('create_publication', { producto_nuevo: { nombre: 'Combo Gol', tipo: 'Kit de embrague', individual_o_combo: 'combo' } });
    expect(nuevo.data).toMatchObject({ listo: true, producto: 'Combo Gol', codigo: null });
    const pubId = nuevo.data.link_app.split('/').pop();
    const created = await db.publication.findUniqueOrThrow({ where: { id: pubId }, include: { product: true } });
    expect(created).toMatchObject({ channelStatus: 'UNPUBLISHED', pipelineStep: 'INFO', product: { kind: 'COMBO', productType: 'Kit de embrague' } });

    // El código se busca por id, porque todavía no tiene código.
    expect((await call('update_publication', { publicacion: pubId, codigo: 'MLA1110001' })).text).toContain('Ya hay una publicación con ese ID');
    const coded = await call('update_publication', { publicacion: pubId, codigo: 'https://articulo.mercadolibre.com.ar/MLA-5550001-combo-_JM' });
    expect(coded.data).toMatchObject({ listo: true, codigo: 'MLA5550001', link_canal: 'https://articulo.mercadolibre.com.ar/MLA-5550001' });
    expect((await db.publication.findUniqueOrThrow({ where: { id: pubId } })).channelStatus).toBe('ACTIVE');
  });

  it('move_pipeline_step y remove_from_pipeline: con el paso esperado, igual que en la app', async () => {
    await call('add_to_pipeline', { publicaciones: ['MLA2220002'] });
    const next = await call('move_pipeline_step', { publicacion: 'MLA2220002', desde_paso: 'INFO', accion: 'avanzar' });
    expect(next.data).toMatchObject({ listo: true, pipeline: 'En pipeline · Título', link_app: `https://app.ejemplo.com/a/prueba/pipeline/${bombaId}` });
    const twice = await call('move_pipeline_step', { publicacion: 'MLA2220002', desde_paso: 'INFO', accion: 'avanzar' });
    expect(twice.isError).toBe(true);
    expect(twice.text).toContain('Volvé a consultarla');
    expect((await call('move_pipeline_step', { publicacion: 'MLA2220002', desde_paso: 'TITLE', accion: 'marcar_corregida' })).text).toContain('faltan pasos');
    expect((await call('move_pipeline_step', { publicacion: 'MLA2220002', desde_paso: 'TITLE', accion: 'mover' })).text).toContain('a_paso');
    expect((await call('move_pipeline_step', { publicacion: 'MLA2220002', desde_paso: 'TITLE', accion: 'mover', a_paso: 'PRICE' })).data.pipeline).toBe(
      'En pipeline · Precio',
    );
    expect((await call('move_pipeline_step', { publicacion: 'MLA2220002', desde_paso: 'PRICE', accion: 'mover', a_paso: 'TITLE' })).data.pipeline).toBe(
      'En pipeline · Título',
    );
    expect((await call('move_pipeline_step', { publicacion: 'MLA2220002', desde_paso: 'TITLE', accion: 'volver' })).data.pipeline).toBe(
      'En pipeline · Información',
    );

    const removed = await call('remove_from_pipeline', { publicacion: 'MLA2220002', desde_paso: 'INFO', motivo: 'LATER' });
    expect(removed.data.pipeline).toBe('Descartada · más adelante');
    expect(await db.pipelineMovement.findFirst({ where: { publicationId: bombaId, exitKind: 'REMOVED' } })).toMatchObject({
      removal: 'LATER',
      exitedById: 'u1',
    });
    expect((await call('remove_from_pipeline', { publicacion: 'MLA2220002', desde_paso: 'INFO', motivo: 'OTRO' })).isError).toBe(true);
  });

  it('datos de catálogo por medida antes de que exista la familia, y sacar del pipeline una sola de una familia', async () => {
    // Un producto sin publicar, con una sola publicación y dos medidas en la ficha.
    const store = await db.store.findFirstOrThrow();
    const product = await db.product.create({
      data: { accountId, name: 'Kit de embrague Corsa', productType: 'Kit de embrague', brand: 'Marca Uno', partNumber: 'P-200', variants: { create: [{ sku: 'P-200-00', measure: 'STD', position: 0 }, { sku: 'P-200-50', measure: '0,50', position: 1 }] } },
    });
    const only = (await db.publication.create({ data: { productId: product.id, storeId: store.id, title: 'Kit Embrague Corsa', channelStatus: 'UNPUBLISHED' } })).id;

    // Un valor que no es una opción del campo no se guarda, ni pendiente.
    const bad = await call('save_catalog_data', { publicacion: only, por_medida: [{ medida: 'STD', valores: { CLUTCH_TYPE: 'Tridisco' } }] });
    expect(bad.isError).toBe(true);
    expect((await call('save_catalog_data', { publicacion: only, por_medida: [{ medida: '1,00', valores: { CLUTCH_TYPE: 'Monodisco' } }] })).text).toContain('La ficha no tiene la medida «1,00»');
    expect((await db.product.findUniqueOrThrow({ where: { id: product.id } })).catalogByMeasure).toBeNull();

    // Sin familia todavía: queda guardado en el producto, por medida.
    const saved = await call('save_catalog_data', {
      publicacion: only,
      por_medida: [
        { medida: 'STD', valores: { CLUTCH_TYPE: 'Monodisco' } },
        { medida: '0.50', valores: { CLUTCH_TYPE: 'Bidisco' } },
      ],
    });
    expect(saved.isError).toBe(false);
    expect(saved.data.por_medida_pendientes_de_la_familia.medidas).toEqual(['STD', '0,50']);
    const shown = await call('get_publication', { publicacion: only });
    expect(shown.data.por_medida_pendientes_de_la_familia.medidas).toEqual([
      { medida: 'STD', valores: { 'Tipo de embrague': 'Monodisco' } },
      { medida: '0,50', valores: { 'Tipo de embrague': 'Bidisco' } },
    ]);
    // Lo mismo por save_information_batch.
    const batch = await call('save_information_batch', { solo_validar: true, productos: [{ publicacion: only, datos_de_catalogo: { por_medida: [{ medida: 'STD', valores: { CLUTCH_TYPE: 'Bidisco' } }] } }] });
    expect(batch.data.productos[0]).toMatchObject({ valido: true, secciones: ['datos_de_catalogo'] });

    // Al crear las medidas, cada publicación recibe lo suyo y deja de estar pendiente.
    const { familyByMeasure } = await import('@/lib/families');
    const { applyPendingCatalog } = await import('@/lib/catalog-data');
    await db.$transaction((tx) => familyByMeasure(tx, { publicationId: only, userId: 'u1' }));
    const applied = await applyPendingCatalog(db, product.id);
    expect(applied.map((x) => x.measure).sort()).toEqual(['0,50', 'STD']);
    const members = await db.publication.findMany({ where: { productId: product.id }, orderBy: { createdAt: 'asc' }, select: { id: true, variantKey: true, attributes: true, familyId: true } });
    expect(members).toHaveLength(2);
    const typeOf = (m: (typeof members)[number]) => (m.attributes as { name: string; value: string }[]).find((x) => x.name === 'Tipo de embrague')?.value;
    expect(members.map(typeOf)).toEqual(['Monodisco', 'Bidisco']);
    expect((await db.product.findUniqueOrThrow({ where: { id: product.id } })).catalogByMeasure).toBeNull();
    expect((await call('get_publication', { publicacion: only })).data.por_medida_pendientes_de_la_familia).toBeUndefined();

    // Sacar del pipeline una de la familia: primero avisa cuántas se van, sin cambiar nada.
    await call('add_to_pipeline', { publicaciones: [only] });
    const other = members.find((m) => m.id !== only)!.id;
    const preview = await call('remove_from_pipeline', { publicacion: other, desde_paso: 'INFO', motivo: 'NOT_WORTH' });
    expect(preview.data).toMatchObject({ vista_previa: true });
    expect(preview.data.aviso).toContain('familia de 2 publicaciones, y no es la principal');
    expect(preview.data.se_sacarian).toHaveLength(2);
    expect((await db.publication.findUniqueOrThrow({ where: { id: only } })).pipelineStatus).toBe('IN_PIPELINE');
    // Solo esa, que nunca se publicó: se archiva y la familia sigue.
    const alone = await call('remove_from_pipeline', { publicacion: other, desde_paso: 'INFO', motivo: 'NOT_WORTH', alcance: 'solo_esta' });
    expect(alone.data).toMatchObject({ listo: true, archivada: true, la_familia_sigue: 1 });
    expect(await db.publication.findUniqueOrThrow({ where: { id: other } })).toMatchObject({ familyId: null, pipelineStatus: 'DISCARDED' });
    expect((await db.publication.findUniqueOrThrow({ where: { id: only } })).pipelineStatus).toBe('IN_PIPELINE');
  });

  it('update_product_info: cambia solo lo que se manda, conserva las medidas y saca la cilindrada del motor', async () => {
    const variantId = (await db.productVariant.findFirstOrThrow({ where: { productId } })).id;
    const r = await call('update_product_info', {
      publicacion: 'MLA1110001',
      marca: 'Marca Dos',
      linea: '',
      medidas: [{ medida: 'STD', sku: 'sku-1' }, { medida: '0.25', sku: 'SKU-2' }],
    });
    expect(r.data).toMatchObject({ listo: true });
    const p = await db.product.findUniqueOrThrow({
      where: { id: productId },
      include: { variants: { orderBy: { position: 'asc' } }, compatibilities: true },
    });
    expect(p).toMatchObject({ brand: 'Marca Dos', line: null, productType: 'Kit de embrague', partNumber: 'P-100' });
    expect(p.variants.map((v) => [v.id === variantId, v.measure, v.sku])).toEqual([
      [true, 'STD', 'sku-1'],
      [false, '0.25', 'SKU-2'],
    ]);
    expect(p.compatibilities).toHaveLength(1);

    await call('update_product_info', {
      publicacion: 'MLA1110001',
      compatibilidades: [{ marca: 'Volkswagen', modelo: 'Gol', motor: '1.6 8v', potencia: '101 cv', versiones_que_no: 'GTi', desde: 2010, hasta: 2015 }],
    });
    const c = await db.compatibility.findFirstOrThrow({ where: { productId } });
    expect(c).toMatchObject({ displacement: '1.6', power: '101 cv', excludedVersions: 'GTi', yearFrom: 2010, yearTo: 2015 });
    // Cambiar otra cosa de la ficha no borra la potencia ni las versiones que no van.
    await call('update_product_info', { publicacion: 'MLA1110001', marca: 'Marca Dos' });
    expect(await db.compatibility.findFirstOrThrow({ where: { productId } })).toMatchObject({ power: '101 cv', excludedVersions: 'GTi' });
    const bad = await call('update_product_info', { publicacion: 'MLA1110001', compatibilidades: [{ marca: 'VW', desde: 2015, hasta: 2010 }] });
    expect(bad).toMatchObject({ isError: true });
    expect(bad.text).toContain('año desde');
  });

  it('update_product_info: corrige el nombre del producto y lo deja en su registro', async () => {
    expect((await call('update_product_info', { publicacion: 'MLA1110001', nombre: '  Kit de embrague P-100 ' })).data).toMatchObject({ listo: true });
    expect((await db.product.findUniqueOrThrow({ where: { id: productId } })).name).toBe('Kit de embrague P-100');
    const log = await db.activityLog.findFirstOrThrow({ where: { productId, summary: 'Cambió el nombre del producto' } });
    expect(log).toMatchObject({ detail: 'Antes: Kit de embrague Gol · Ahora: Kit de embrague P-100', via: 'CLAUDE', userId: 'u1' });
    // Sin mandar el nombre, queda como está.
    await call('update_product_info', { publicacion: 'MLA1110001', marca: 'Marca Uno' });
    expect((await db.product.findUniqueOrThrow({ where: { id: productId } })).name).toBe('Kit de embrague P-100');
  });

  it('rename_products: cuenta sin cambiar, avisa lo que no se puede y los conflictos, y renombra con registro', async () => {
    await db.productOption.createMany({
      data: [
        { accountId, kind: 'TYPE', name: 'Subconjunto (pistones + aros)', shortName: 'Subconjunto' },
        { accountId, kind: 'TYPE', name: 'Kit de embrague' },
        { accountId, kind: 'BRAND', name: 'Persan' },
      ],
    });
    const make = (name: string, partNumber: string | null, extra = {}) =>
      db.product.create({ data: { accountId, name, productType: 'Subconjunto (pistones + aros)', brand: 'Persan', partNumber, ...extra } });
    const a = await make('Subconjunto Gol viejo', 'SP-1');
    await make('Subconjunto SP-2', 'SP-2');
    const noPart = await make('Sin número', null);
    const twin1 = await make('Gemelo uno', 'SP-9');
    const twin2 = await make('Gemelo dos', 'sp-9');
    const clash = await make('Choca', 'SP-3');
    // Otro producto, de otra marca, ya se llama así.
    await db.product.create({ data: { accountId, name: 'Subconjunto SP-3', brand: 'Otra' } });

    const preview = (await call('rename_products', { formato: '[tipo_corto] [numero_de_pieza]', marca: ['PERSAN'] })).data;
    expect(preview).toMatchObject({ solo_contar: true, a_renombrar: 1, ya_cumplen: 1, no_se_pueden: 1, en_conflicto: 3 });
    expect(preview.cambios).toEqual([{ producto_id: a.id, nombre_actual: 'Subconjunto Gol viejo', nombre_nuevo: 'Subconjunto SP-1' }]);
    expect(preview.sin_renombrar).toEqual([{ producto_id: noPart.id, nombre_actual: 'Sin número', motivo: 'Sin número de pieza en la ficha.' }]);
    expect(preview.conflictos.map((c: { producto_id: string }) => c.producto_id).sort()).toEqual([twin1.id, twin2.id, clash.id].sort());
    expect(preview.conflictos.find((c: { producto_id: string }) => c.producto_id === clash.id).choca_con).toEqual(['Subconjunto SP-3']);
    // No cambió nada.
    expect((await db.product.findUniqueOrThrow({ where: { id: a.id } })).name).toBe('Subconjunto Gol viejo');

    // El tipo exacto primero: "Aros" no toma "Subconjunto (pistones + aros)".
    await db.productOption.create({ data: { accountId, kind: 'TYPE', name: 'Aros', shortName: 'Aros' } });
    const aros = await db.product.create({ data: { accountId, name: 'Juego de aros', productType: 'Aros', partNumber: 'AR-1' } });
    const onlyRings = (await call('rename_products', { formato: '[tipo_corto] [numero_de_pieza]', tipo_de_producto: ['ÁROS'] })).data;
    expect(onlyRings.tipos_usados).toEqual(['Aros']);
    expect(onlyRings.cambios).toEqual([{ producto_id: aros.id, nombre_actual: 'Juego de aros', nombre_nuevo: 'Aros AR-1' }]);
    // Sin uno exacto, los que lo contienen.
    const partial = (await call('rename_products', { formato: '[tipo_corto] [numero_de_pieza]', tipo_de_producto: ['pistones'] })).data;
    expect(partial.tipos_usados).toEqual(['Subconjunto (pistones + aros)']);
    expect(partial.a_renombrar + partial.ya_cumplen + partial.no_se_pueden + partial.en_conflicto).toBe(6);
    await db.product.delete({ where: { id: aros.id } });

    // Un tipo sin nombre corto no se puede; se puede probar uno sin guardarlo.
    const kit = (await call('rename_products', { formato: '[tipo_corto] [numero_de_pieza]', producto_ids: [productId] })).data;
    expect(kit.sin_renombrar[0].motivo).toContain('no tiene nombre corto');
    const tried = (await call('rename_products', { formato: '[tipo_corto] [numero_de_pieza]', producto_ids: [productId], nombres_cortos: [{ tipo: 'kit de embrague', nombre_corto: 'Kit' }] })).data;
    expect(tried.cambios[0].nombre_nuevo).toBe('Kit P-100');
    expect((await db.productOption.findFirstOrThrow({ where: { accountId, name: 'Kit de embrague' } })).shortName).toBeNull();
    expect((await call('rename_products', { formato: '[tipo] [modelo]' })).text).toContain('[modelo]');

    // De verdad: renombra y deja el nombre anterior en el registro del producto.
    const done = (await call('rename_products', { formato: '[tipo_corto] [numero_de_pieza]', marca: ['persan'], solo_contar: false })).data;
    expect(done).toMatchObject({ solo_contar: false, a_renombrar: 1 });
    expect((await db.product.findUniqueOrThrow({ where: { id: a.id } })).name).toBe('Subconjunto SP-1');
    expect((await db.product.findUniqueOrThrow({ where: { id: twin1.id } })).name).toBe('Gemelo uno');
    const log = await db.activityLog.findFirstOrThrow({ where: { productId: a.id } });
    expect(log).toMatchObject({ summary: 'Cambió el nombre del producto', detail: 'Antes: Subconjunto Gol viejo · Ahora: Subconjunto SP-1', via: 'CLAUDE' });
    // Guarda el nombre corto que se manda.
    await call('rename_products', { formato: '[tipo_corto] [numero_de_pieza]', producto_ids: [productId], nombres_cortos: [{ tipo: 'Kit de embrague', nombre_corto: 'Kit' }], solo_contar: false });
    expect((await db.product.findUniqueOrThrow({ where: { id: productId } })).name).toBe('Kit P-100');
    expect((await db.productOption.findFirstOrThrow({ where: { accountId, name: 'Kit de embrague' } })).shortName).toBe('Kit');
  });

  it('update_product_info: carga y borra la garantía de la ficha', async () => {
    const r = await call('update_product_info', { publicacion: 'MLA1110001', garantia: '  15 días de garantía de fábrica ' });
    expect(r.data).toMatchObject({ listo: true });
    expect((await db.product.findUniqueOrThrow({ where: { id: productId } })).warranty).toBe('15 días de garantía de fábrica');
    await call('update_product_info', { publicacion: 'MLA1110001', marca: 'Marca Tres' });
    expect((await db.product.findUniqueOrThrow({ where: { id: productId } })).warranty).toBe('15 días de garantía de fábrica');
    await call('update_product_info', { publicacion: 'MLA1110001', garantia: '' });
    expect((await db.product.findUniqueOrThrow({ where: { id: productId } })).warranty).toBeNull();
  });

  it('save_competitors: reemplaza la lista, también con más de 5', async () => {
    const r = await call('save_competitors', {
      publicacion: 'MLA1110001',
      competencia: [{ titulo: 'Kit Embrague Gol Original', vendidos: 120, link: 'https://ejemplo.com/a', marca: 'Sachs' }, { titulo: 'Kit Embrague Vw Gol' }],
    });
    expect(r.data).toMatchObject({ listo: true, guardadas: 2 });
    expect(await db.competitorListing.count({ where: { publicationId: kitId } })).toBe(2);
    expect((await db.competitorListing.findFirstOrThrow({ where: { publicationId: kitId }, orderBy: { position: 'asc' } })).brand).toBe('Sachs');
    const seven = Array.from({ length: 7 }, (_, i) => ({ titulo: `Kit Embrague Gol ${i + 1}` }));
    expect((await call('save_competitors', { publicacion: 'MLA1110001', competencia: seven })).data.guardadas).toBe(7);
    expect((await call('save_competitors', { publicacion: 'MLA1110001', competencia: [] })).data.guardadas).toBe(0);
    expect((await call('save_competitors', { publicacion: 'MLA1110001', competencia: [{ titulo: 'x', link: 'no-es-link' }] })).isError).toBe(true);
  });

  it('save_competitors: con precio, descuento, cuotas y envío; sin fecha queda la de hoy', async () => {
    const r = await call('save_competitors', {
      publicacion: 'MLA1110001',
      competencia: [
        { titulo: 'Kit Embrague Gol A', vendedor: 'Repuestos A', precio_de_lista: 100000, descuento_pct: 10, cuotas_sin_interes: 6, envio_gratis: true, notas: 'Lleva regalo' },
        { titulo: 'Kit Embrague Gol B', precio_de_lista: 80000, relevado: '2026-10-01' },
        { titulo: 'Kit Embrague Gol C' },
      ],
    });
    expect(r.data).toMatchObject({ listo: true, guardadas: 3 });
    const rows = await db.competitorListing.findMany({ where: { publicationId: kitId }, orderBy: { position: 'asc' } });
    expect(rows[0]).toMatchObject({ sellerName: 'Repuestos A', installments: 6, freeShipping: true, notes: 'Lleva regalo' });
    expect(Number(rows[0].listPrice)).toBe(100000);
    expect(Number(rows[0].discountPct)).toBe(10);
    expect(rows[0].surveyedAt).not.toBeNull();
    expect(rows[1].surveyedAt?.toISOString().slice(0, 10)).toBe('2026-10-01');
    expect(rows[2]).toMatchObject({ listPrice: null, surveyedAt: null, installments: 0, freeShipping: false });

    const { data } = await call('get_publication', { publicacion: 'MLA1110001' });
    expect(data.competencia[0]).toMatchObject({ vendedor: 'Repuestos A', precio_de_lista: 100000, precio_final: 90000, valor_cuota: 15000, envio_gratis: true });
    expect(data.competencia[2]).toMatchObject({ precio_de_lista: null, precio_final: null, valor_cuota: null });

    expect((await call('save_competitors', { publicacion: 'MLA1110001', competencia: [{ titulo: 'x', cuotas_sin_interes: 4 }] })).isError).toBe(true);
    expect((await call('save_competitors', { publicacion: 'MLA1110001', competencia: [{ titulo: 'x', relevado: '2026-02-30' }] })).isError).toBe(true);
  });

  it('el trabajo del título: semillas, sugerencias, palabras, búsquedas y posiciones', async () => {
    await toTitle('MLA1110001');
    expect((await call('save_title_seeds', { publicacion: 'MLA1110001', semillas: ['Kit Embrague Gol', 'kit embrague gol'] })).data.semillas).toEqual([
      'kit embrague gol',
    ]);
    const s = await call('save_search_suggestions', {
      publicacion: 'MLA1110001',
      semilla: 'kit embrague gol',
      sugerencias: ['1. Kit Embrague Gol Trend', '- kit embrague gol power 1.6', 'kit embrague gol trend'],
    });
    expect(s.data.guardadas).toBe(2);
    const words = await call('set_title_words', { publicacion: 'MLA1110001', palabras: ['kit', 'embrague', 'trend', 'inventada'], estado: 'usar' });
    expect(words.data).toMatchObject({ marcadas: ['kit', 'embrague', 'trend'], no_estan_en_el_mapa: ['inventada'] });
    expect((await call('set_title_words', { publicacion: 'MLA1110001', palabras: ['inventada'], estado: 'usar' })).isError).toBe(true);
    await call('set_title_words', { publicacion: 'MLA1110001', palabras: ['trend'], estado: 'sin_marcar' });
    const work = await db.titleWork.findUniqueOrThrow({ where: { publicationId: kitId } });
    expect(work.words).toEqual({ [wordKey('kit')]: 'use', [wordKey('embrague')]: 'use' });

    expect((await call('set_main_searches', { publicacion: 'MLA1110001', busquedas: ['Kit Embrague Gol', 'kit embrague gol trend'] })).data.busquedas_principales).toEqual([
      'kit embrague gol',
      'kit embrague gol trend',
    ]);
    expect((await call('save_search_position', { publicacion: 'MLA1110001', busqueda: 'kit embrague gol', pagina: 2, posicion: 14 })).data.listo).toBe(true);
    expect((await call('save_search_position', { publicacion: 'MLA1110001', busqueda: 'kit embrague gol trend', pagina: null })).data.listo).toBe(true);
    expect((await call('save_search_position', { publicacion: 'MLA1110001', busqueda: 'x', pagina: 2 })).text).toContain('posición');

    const ws = (await call('get_title_workspace', { publicacion: 'MLA1110001' })).data;
    expect(ws.sugerencias_del_buscador[0]).toMatchObject({ semilla: 'kit embrague gol', origen: 'cargado a mano' });
    expect(ws.palabras_tildadas).toEqual(['kit', 'embrague']);
    expect(ws.posiciones.map((p: { pagina: number | null }) => p.pagina).sort()).toEqual([2, null]);
  });

  it('propuestas y aprobación: con el mismo control de la app', async () => {
    await toTitle('MLA1110001');
    const saved = await call('save_title_proposals', {
      publicacion: 'MLA1110001',
      propuestas: [
        { titulo: 'Kit Embrague Gol 1.6 8v', motivo: 'Cubre la búsqueda principal' },
        { titulo: 'Kit Embrague Gol 1.6 8v', motivo: 'repetida' },
        { titulo: 'Kit Embrague Gol Oferta!', motivo: 'con errores' },
      ],
    });
    expect(saved.data.propuestas).toEqual([
      expect.objectContaining({ titulo: 'Kit Embrague Gol 1.6 8v', se_puede_aprobar: true }),
      expect.objectContaining({ titulo: 'Kit Embrague Gol Oferta!', se_puede_aprobar: false }),
    ]);
    const work = await db.titleWork.findUniqueOrThrow({ where: { publicationId: kitId } });
    expect(work.proposals).toHaveLength(2);
    expect(work.proposalUsage).toBeNull();
    expect((await call('save_title_proposals', { publicacion: 'MLA1110001', propuestas: [] })).isError).toBe(true);

    expect((await call('approve_title', { publicacion: 'MLA1110001', titulo: 'Kit Embrague Gol Oferta!' })).text).toContain('Para aprobar falta');
    const ok = await call('approve_title', { publicacion: 'MLA1110001', titulo: 'Kit Embrague Gol 1.6 8v', propuesta_elegida: 'Kit Embrague Gol 1.6 8v' });
    expect(ok.data).toMatchObject({ listo: true, titulo: 'Kit Embrague Gol 1.6 8v', pipeline: 'En pipeline · Compatibilidades' });
    expect(await db.titleApproval.findFirstOrThrow({ where: { publicationId: kitId } })).toMatchObject({
      outcome: 'WRITTEN',
      before: 'Kit Embrague Gol',
      aiTitle: 'Kit Embrague Gol 1.6 8v',
      edited: false,
      userId: 'u1',
    });
    // Desde otro paso también se aprueba, sin mover la publicación.
    const again = await call('approve_title', { publicacion: 'MLA1110001', titulo: 'Kit Embrague Gol 1.6 8v Sachs' });
    expect(again.data).toMatchObject({ listo: true, pipeline: 'En pipeline · Compatibilidades' });
  });

  it('título bloqueado: no deja aprobar sin decidir; mantener completa el paso', async () => {
    await toTitle('MLA2220002');
    expect((await call('approve_title', { publicacion: 'MLA2220002', titulo: 'Bomba Agua Fiat Uno' })).text).toContain('bloqueado');
    const keep = await call('decide_title_lock', { publicacion: 'MLA2220002', decision: 'mantener' });
    expect(keep.data).toMatchObject({ pipeline: 'En pipeline · Compatibilidades', titulo: 'Bomba Agua Fiat' });
    expect((await db.titleApproval.findFirstOrThrow({ where: { publicationId: bombaId } })).outcome).toBe('KEPT');
  });

  it('título bloqueado: probar en la copia guarda el título sin escribirlo', async () => {
    await toTitle('MLA2220002');
    await call('decide_title_lock', { publicacion: 'MLA2220002', decision: 'probar_en_copia' });
    const r = await call('approve_title', { publicacion: 'MLA2220002', titulo: 'Bomba Agua Fiat Uno 1.3' });
    expect(r.data).toMatchObject({ mensaje: 'Título guardado para la copia con cuotas.', titulo: 'Bomba Agua Fiat' });
  });

  it('investigación del producto: fabricante, aclaraciones, preguntas, dolores y objeciones', async () => {
    const m = await call('save_manufacturer_info', {
      publicacion: 'MLA1110001',
      sitio: 'https://fabricante.com',
      texto: 'Diámetro 200 mm\nPrecio de lista 777999',
    });
    expect(m.data.listo).toBe(true);
    expect((await call('save_manufacturer_info', { publicacion: 'MLA1110001', pagina_del_producto: 'fabricante.com/kit' })).isError).toBe(true);
    await call('save_manufacturer_info', { publicacion: 'MLA1110001', pagina_del_producto: 'https://fabricante.com/kit' });
    await call('save_image_clarifications', { publicacion: 'MLA1110001', texto: 'Sirve para **Gol 1.6**\n- No confundir con 1.4' });
    await call('save_store_knowledge', { publicacion: 'MLA1110001', texto: '- No incluye las juntas\n- La garantía vale con la factura del taller' });
    await call('save_buyer_questions', { publicacion: 'MLA1110001', propia: '¿Sirve para Gol 2012?', competencia: '¿Es original?' });
    await call('save_buyer_insights', { publicacion: 'MLA1110001', lista: 'dolores', accion: 'agregar', items: ['No sabe si le sirve'] });
    await call('save_buyer_insights', { publicacion: 'MLA1110001', lista: 'dolores', accion: 'agregar', items: ['Teme que no sea la medida'] });
    const obj = await call('save_buyer_insights', { publicacion: 'MLA1110001', lista: 'objeciones', accion: 'reemplazar', items: ['Duda de la calidad'] });
    expect(obj.data.objeciones).toEqual(['Duda de la calidad']);
    expect((await call('save_buyer_insights', { publicacion: 'MLA1110001', lista: 'dolores', accion: 'agregar', items: [] })).isError).toBe(true);

    const r = await db.productResearch.findUniqueOrThrow({ where: { productId } });
    expect(r).toMatchObject({
      manufacturerSite: 'https://fabricante.com',
      manufacturerProductUrl: 'https://fabricante.com/kit',
      clarifications: '<p>Sirve para <strong>Gol 1.6</strong></p><ul><li><p>No confundir con 1.4</p></li></ul>',
      storeKnowledge: '<ul><li><p>No incluye las juntas</p></li><li><p>La garantía vale con la factura del taller</p></li></ul>',
      competitorQuestions: '¿Es original?',
      updatedById: 'u1',
    });
    const mine = await call('get_publication', { publicacion: 'MLA1110001' });
    expect(mine.data.investigacion.preguntas).toEqual({ recibidas: [], propia: '¿Sirve para Gol 2012?', competencia: '¿Es original?' });
    expect(mine.data.ficha.publicaciones_que_la_comparten).toBe(2);

    // Lo ve también la otra publicación del mismo producto, sin la línea del
    // precio. Las preguntas propias no: son de cada publicación.
    const { data, text } = await call('get_publication', { publicacion: 'MLA1110002' });
    expect(text).not.toContain('777999');
    expect(data.investigacion).toMatchObject({
      fabricante: { sitio: 'https://fabricante.com', texto: 'Diámetro 200 mm', aviso: 'Se ocultó una línea que parecía un precio.', archivos: [] },
      aclaraciones_para_imagenes: 'Sirve para **Gol 1.6**\n- No confundir con 1.4',
      lo_que_sabe_la_tienda: '- No incluye las juntas\n- La garantía vale con la factura del taller',
      preguntas: { propia: null, competencia: '¿Es original?' },
      dolores: ['No sabe si le sirve', 'Teme que no sea la medida'],
      objeciones: ['Duda de la calidad'],
    });
  });

  it('set_auto_answer: prende y apaga Responder solo en varias publicaciones', async () => {
    const r = await call('set_auto_answer', { publicaciones: ['MLA1110001', 'MLA1110002', 'MLA9999999'], prendido: true });
    expect(r.data).toMatchObject({
      listo: true,
      claude_responde_solo: true,
      cambiadas: [
        { publicacion: 'MLA1110001', codigo: 'MLA1110001', medidas_de_la_familia: 1 },
        { publicacion: 'MLA1110002', codigo: 'MLA1110002', medidas_de_la_familia: 1 },
      ],
      no_encontradas: [{ publicacion: 'MLA9999999' }],
    });
    const on = await db.publication.findMany({ where: { externalId: { in: ['MLA1110001', 'MLA1110002'] } }, select: { autoAnswer: true } });
    expect(on.map((p) => p.autoAnswer)).toEqual([true, true]);
    await call('set_auto_answer', { publicaciones: ['MLA1110002'], prendido: false });
    expect((await db.publication.findFirstOrThrow({ where: { externalId: 'MLA1110002' } })).autoAnswer).toBe(false);
    expect((await db.publication.findFirstOrThrow({ where: { externalId: 'MLA1110001' } })).autoAnswer).toBe(true);
    // Sin publicar en el canal: queda prendido, con el aviso de cuándo empieza.
    const draft = await db.publication.create({ data: { productId: (await db.publication.findFirstOrThrow({ where: { externalId: 'MLA1110001' } })).productId, storeId: (await db.store.findFirstOrThrow()).id, title: 'Borrador' } });
    expect((await call('set_auto_answer', { publicaciones: [draft.id], prendido: true })).data.cambiadas[0].aviso).toBe('Empieza cuando la publicación esté en Mercado Libre.');
    const none = await call('set_auto_answer', { publicaciones: ['MLA9999999'], prendido: true });
    expect(none).toMatchObject({ isError: true });
    expect(none.text).toContain('No se cambió ninguna.');
  });

  it('preguntas y respuestas: son de la publicación y el interruptor no se toca desde acá', async () => {
    const saved = await call('save_publication_qa', {
      publicacion: 'MLA1110001',
      preguntas_frecuentes: '- ¿Trae juntas? No, se venden aparte.',
      reglas: 'Si preguntan por **otro motor**, que responda una persona.',
    });
    expect(saved.isError).toBeFalsy();
    // Lo que no se manda queda como está.
    await call('save_publication_qa', { publicacion: 'MLA1110001', reglas: 'Si preguntan por **otro motor**, que responda una persona.' });
    expect(await db.publication.findFirstOrThrow({ where: { externalId: 'MLA1110001' }, select: { faq: true, answerRules: true, autoAnswer: true } })).toEqual({
      faq: '<ul><li><p>¿Trae juntas? No, se venden aparte.</p></li></ul>',
      answerRules: '<p>Si preguntan por <strong>otro motor</strong>, que responda una persona.</p>',
      autoAnswer: false,
    });
    expect((await call('get_publication', { publicacion: 'MLA1110001' })).data.preguntas_y_respuestas).toEqual({
      preguntas_frecuentes: '- ¿Trae juntas? No, se venden aparte.',
      cuando_responde_una_persona: 'Si preguntan por **otro motor**, que responda una persona.',
      claude_responde_solo: false,
    });
    // La otra publicación del mismo producto no las hereda.
    expect((await call('get_publication', { publicacion: 'MLA1110002' })).data.preguntas_y_respuestas.preguntas_frecuentes).toBeNull();
    // Vacío lo borra; sin nada, avisa.
    await call('save_publication_qa', { publicacion: 'MLA1110001', preguntas_frecuentes: '' });
    expect((await db.publication.findFirstOrThrow({ where: { externalId: 'MLA1110001' }, select: { faq: true } })).faq).toBeNull();
    expect((await call('save_publication_qa', { publicacion: 'MLA1110001' })).isError).toBe(true);
  });

  it('datos de catálogo: los campos con sus opciones, y solo valores válidos', async () => {
    await call('update_product_info', { publicacion: 'MLA1110001', origen: 'Brasil' });
    const before = await call('get_publication', { publicacion: 'MLA1110001' });
    expect(before.data.ficha.origen).toBe('Brasil');
    expect(before.data.datos_de_catalogo).toMatchObject({
      canal: 'Mercado Libre',
      categoria: 'Kits de Embrague (MLA373460)',
      categoria_elegida: 'por el tipo de producto',
      de_la_ficha: [
        expect.objectContaining({ campo: 'BRAND', nombre: 'Marca', valor: 'Marca Uno' }),
        expect.objectContaining({ campo: 'PART_NUMBER', nombre: 'Número de pieza', valor: 'P-100' }),
      ],
    });
    expect(before.data.datos_de_catalogo.campos).toContainEqual({
      campo: 'CLUTCH_TYPE',
      nombre: 'Tipo de embrague',
      tipo: 'opción',
      opciones: ['Multidisco', 'Bidisco', 'Monodisco'],
      valor: null,
    });

    const r = await call('save_catalog_data', {
      publicacion: 'MLA1110001',
      valores: { CLUTCH_TYPE: 'Monodisco', 'Incluye disco': 'Sí', OEM: ['A-1', 'B-2'] },
    });
    expect(r.data.datos_de_catalogo.campos.filter((c: { valor: string | null }) => c.valor)).toEqual([
      expect.objectContaining({ campo: 'CLUTCH_TYPE', valor: 'Monodisco' }),
      expect.objectContaining({ campo: 'INCLUDES_DISC', valor: 'Sí' }),
      expect.objectContaining({ campo: 'OEM', valor: 'A-1, B-2', varios_valores: true }),
    ]);
    const bad = await call('save_catalog_data', { publicacion: 'MLA1110001', valores: { CLUTCH_TYPE: 'Tridisco' } });
    expect(bad).toMatchObject({ isError: true, text: expect.stringContaining('no es una opción') });
    expect((await call('save_catalog_data', { publicacion: 'MLA1110001', valores: { BRAND: 'Otra' } })).text).toContain('sale de la ficha');
    expect((await call('save_catalog_data', { publicacion: 'MLA1110001' })).isError).toBe(true);

    // La bomba de agua tiene la suya; se puede cambiar a mano y volver a la del tipo de producto.
    const bomba = await call('save_catalog_data', { publicacion: 'MLA2220002', categoria: 'Bombas de Aceite' });
    expect(bomba.data.datos_de_catalogo).toMatchObject({ categoria: 'Bombas de Aceite (MLA60626)', categoria_elegida: 'a mano' });
    const back = await call('save_catalog_data', { publicacion: 'MLA2220002', categoria: null });
    expect(back.data.datos_de_catalogo).toMatchObject({ categoria: 'Bombas de Agua (MLA60598)', categoria_elegida: 'por el tipo de producto' });
  });

  it('combos: armar un combo con individuales y verlo en las publicaciones', async () => {
    const r = await call('update_product_info', {
      publicacion: 'MLA2220002',
      individual_o_combo: 'combo',
      productos_del_combo: [{ producto: 'p-100', cantidad: 2 }],
    });
    expect(r.data.productos_del_combo).toEqual([{ nombre: 'Kit de embrague Gol', cantidad: 2, numero_de_pieza: 'P-100' }]);
    const combo = await call('get_publication', { publicacion: 'MLA2220002' });
    expect(combo.data.ficha).toMatchObject({
      individual_o_combo: 'Combo',
      productos_del_combo: [{ nombre: 'Kit de embrague Gol', cantidad: 2, marca: 'Marca Uno', numero_de_pieza: 'P-100' }],
    });
    expect(combo.data.individual_o_combo).toBe('Combo');
    // "tipo" es solo el tipo de producto.
    expect(combo.data.ficha.tipo).not.toBe('Combo');
    const ws = await call('get_title_workspace', { publicacion: 'MLA2220002' });
    expect(ws.data.ficha).toMatchObject({
      individual_o_combo: 'Combo',
      productos_del_combo: [{ nombre: 'Kit de embrague Gol', cantidad: 2, marca: 'Marca Uno', numero_de_pieza: 'P-100' }],
    });
    const part = await call('get_publication', { publicacion: 'MLA1110001' });
    expect(part.data.ficha).toMatchObject({ individual_o_combo: 'Individual', forma_parte_de_combos: [{ nombre: 'Bomba de agua', cantidad: 2 }] });

    expect((await call('update_product_info', { publicacion: 'MLA1110001', individual_o_combo: 'combo' })).text).toContain('Forma parte de «Bomba de agua»');
    expect((await call('update_product_info', { publicacion: 'MLA2220002', productos_del_combo: [{ producto: 'no existe', cantidad: 1 }] })).text).toContain(
      'No encontré el producto «no existe»',
    );
    // Lo que falló no cambió nada.
    expect((await call('get_publication', { publicacion: 'MLA2220002' })).data.ficha.productos_del_combo).toHaveLength(1);

    const combos = await call('search_catalog', { individual_o_combo: ['combo'] });
    expect(combos.data.publicaciones.map((p: { codigo: string }) => p.codigo)).toEqual(['MLA2220002']);
    expect((await call('search_catalog', { individual_o_combo: ['individual'] })).data.total).toBe(2);
    const board = await call('get_pipeline_board', { individual_o_combo: ['combo'] });
    expect(board.isError).toBeFalsy();
  });

  it('save_technical_sheet en un combo de una sola pieza: guarda su ficha propia sin tocar la de la pieza, y lo de la pieza le sigue llegando', async () => {
    const store = await db.store.findFirstOrThrow();
    const piece = await db.product.create({
      data: { accountId, name: 'Caja de 2 pistones', specs: [{ name: 'Diámetro', value: '91,48 mm' }, { name: 'Presentación', value: 'Par: 2 pistones' }, { name: 'Unidades a comprar', value: '4.203: 2 unidades' }] },
    });
    await db.publication.create({ data: { productId: piece.id, storeId: store.id, externalId: 'MLA5550001', title: 'Caja de 2' } });
    const combo = await db.product.create({ data: { accountId, name: 'Combo de 4', kind: 'COMBO', specs: piece.specs as never, comboItems: { create: [{ productId: piece.id, quantity: 2 }] } } });
    await db.publication.create({ data: { productId: combo.id, storeId: store.id, externalId: 'MLA5550002', title: 'Combo de 4' } });
    const specsOf = async (id: string) => (await db.product.findUniqueOrThrow({ where: { id } })).specs;

    const r = await call('save_technical_sheet', { publicacion: 'MLA5550002', accion: 'completar', datos: [{ nombre: 'Presentación', valor: '4 pistones, en 2 cajas' }, { nombre: 'Unidades a comprar', valor: null }] });
    expect(r.isError).toBe(false);
    expect(r.data.listo).toBe(true);
    expect(r.data.es_un_combo_de_una_pieza).toBeTruthy();
    expect(r.data.ficha_tecnica).toEqual([{ nombre: 'Diámetro', valor: '91,48 mm' }, { nombre: 'Presentación', valor: '4 pistones, en 2 cajas' }]);
    expect(await specsOf(combo.id)).toEqual([{ name: 'Diámetro', value: '91,48 mm' }, { name: 'Presentación', value: '4 pistones, en 2 cajas' }]);
    // La pieza sigue con la suya.
    expect(await specsOf(piece.id)).toEqual(piece.specs);
    // Lo que se corrige en la pieza le llega al combo, que conserva lo propio.
    await call('save_technical_sheet', { publicacion: 'MLA5550001', accion: 'completar', datos: [{ nombre: 'Diámetro', valor: '91,50 mm' }, { nombre: 'Material', valor: 'Aluminio' }, { nombre: 'Presentación', valor: 'Par' }] });
    expect(await specsOf(combo.id)).toEqual([{ name: 'Diámetro', value: '91,50 mm' }, { name: 'Presentación', value: '4 pistones, en 2 cajas' }, { name: 'Material', value: 'Aluminio' }]);
    expect((await call('get_publication', { publicacion: 'MLA5550002' })).data.ficha.ficha_tecnica).toEqual([{ name: 'Diámetro', value: '91,50 mm' }, { name: 'Presentación', value: '4 pistones, en 2 cajas' }, { name: 'Material', value: 'Aluminio' }]);
    // Reemplazar en el combo: queda con esa lista, y lo que no lleva de la pieza no vuelve.
    await call('save_technical_sheet', { publicacion: 'MLA5550002', accion: 'reemplazar', datos: [{ nombre: 'Presentación', valor: '4 pistones' }] });
    expect(await specsOf(combo.id)).toEqual([{ name: 'Presentación', value: '4 pistones' }]);
    await call('save_technical_sheet', { publicacion: 'MLA5550001', accion: 'completar', datos: [{ nombre: 'Diámetro', valor: '91,52 mm' }] });
    expect(await specsOf(combo.id)).toEqual([{ name: 'Presentación', value: '4 pistones' }]);
  });

  it('save_technical_sheet: completa por nombre, borra con vacío y dice qué campos del tipo de producto faltan', async () => {
    const first = await call('save_technical_sheet', {
      publicacion: 'MLA1110001',
      datos: [
        { nombre: 'Diámetro del disco', valor: '200 mm' },
        { nombre: 'Cantidad de estrías', valor: '28' },
      ],
    });
    expect(first.data).toMatchObject({ listo: true, datos_cargados: 2 });
    // Es del producto: la otra publicación ve la misma ficha técnica.
    const other = await call('save_technical_sheet', {
      publicacion: 'MLA1110002',
      datos: [
        { nombre: 'diametro del DISCO', valor: '  210   mm ' },
        { nombre: 'Cantidad de estrías', valor: '' },
        { nombre: 'Material', valor: 'Acero' },
      ],
    });
    expect(other.data.ficha_tecnica).toEqual([
      { nombre: 'diametro del DISCO', valor: '210 mm' },
      { nombre: 'Material', valor: 'Acero' },
    ]);
    const expected = other.data.campos_esperados_por_el_tipo;
    expect(Array.isArray(expected)).toBe(true);
    expect(expected[0]).toMatchObject({ canal: 'Mercado Libre' });
    expect(expected[0].faltan.length).toBeGreaterThan(0);
    // Marca, número de pieza y origen salen de la ficha: no se piden en la ficha técnica.
    expect(expected[0].campos.map((c: { nombre: string }) => c.nombre)).not.toContain('Marca');

    const replaced = await call('save_technical_sheet', { publicacion: 'MLA1110001', accion: 'reemplazar', datos: [{ nombre: 'Peso', valor: '3,2 kg' }] });
    expect(replaced.data.ficha_tecnica).toEqual([{ nombre: 'Peso', valor: '3,2 kg' }]);
    expect((await call('save_technical_sheet', { publicacion: 'MLA1110001', datos: [{ nombre: '  ', valor: 'x' }] })).text).toContain('necesita un nombre');
    expect((await call('save_technical_sheet', { publicacion: 'MLA1110001', datos: [] })).isError).toBe(true);

    // Sin tipo de producto no hay campos esperados: lo dice en lugar de inventarlos.
    await db.product.updateMany({ where: { name: 'Bomba de agua' }, data: { productType: null } });
    const bomba = await call('save_technical_sheet', { publicacion: 'MLA2220002', datos: [{ nombre: 'Caudal', valor: '40 l/min' }] });
    expect(typeof bomba.data.campos_esperados_por_el_tipo).toBe('string');
  });

  it('save_kit_contents: es del producto, reemplaza el texto y vacío lo borra', async () => {
    const r = await call('save_kit_contents', { publicacion: 'MLA1110002', contenido: '  4 pistones, 4 juegos de aros, 4 pernos, 8 seguros ' });
    expect(r.data).toMatchObject({ listo: true, contenido_del_kit: '4 pistones, 4 juegos de aros, 4 pernos, 8 seguros' });
    expect((await db.product.findUniqueOrThrow({ where: { id: productId } })).kitContents).toBe('4 pistones, 4 juegos de aros, 4 pernos, 8 seguros');
    expect((await call('get_publication', { publicacion: 'MLA1110001' })).data.ficha.contenido_del_kit).toBe('4 pistones, 4 juegos de aros, 4 pernos, 8 seguros');
    await call('save_kit_contents', { publicacion: 'MLA1110001', contenido: '' });
    expect((await db.product.findUniqueOrThrow({ where: { id: productId } })).kitContents).toBeNull();
  });

  it('set_publication_title: pone el título sin aprobarlo ni mover el paso, con el mismo chequeo', async () => {
    await call('add_to_pipeline', { publicaciones: ['MLA1110001'] });
    const r = await call('set_publication_title', { publicacion: 'MLA1110001', titulo: '  Kit Embrague Volkswagen Gol 1.6 Marca Uno  ' });
    expect(r.data).toMatchObject({ listo: true, antes: 'Kit Embrague Gol', titulo: 'Kit Embrague Volkswagen Gol 1.6 Marca Uno', pipeline: 'En pipeline · Información' });
    expect(await state(kitId)).toMatchObject({ pipelineStep: 'INFO', title: 'Kit Embrague Volkswagen Gol 1.6 Marca Uno' });
    expect(await db.titleApproval.count()).toBe(0);

    const tooLong = await call('set_publication_title', { publicacion: 'MLA1110001', titulo: 'Kit '.repeat(20) });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.text).toContain('No se guardó');
    expect((await state(kitId)).title).toBe('Kit Embrague Volkswagen Gol 1.6 Marca Uno');
    expect((await call('set_publication_title', { publicacion: 'MLA1110001', titulo: 'Kit Embrague Gol!!' })).isError).toBe(true);

    // Con ventas, el canal no deja cambiar el título.
    const locked = await call('set_publication_title', { publicacion: 'MLA2220002', titulo: 'Bomba de Agua Fiat Palio' });
    expect(locked.text).toContain('bloqueado');
    expect((await state(bombaId)).title).toBe('Bomba Agua Fiat');
  });

  it('create_publication con título: chequeado, y no crea nada si tiene errores', async () => {
    const bad = await call('create_publication', { producto: 'P-100', titulo: 'Kit '.repeat(20) });
    expect(bad.text).toContain('No se creó');
    expect(await db.publication.count()).toBe(3);
    const ok = await call('create_publication', { producto: 'P-100', titulo: 'Kit Embrague Gol Trend 1.6 Marca Uno' });
    expect(ok.data).toMatchObject({ listo: true, titulo: 'Kit Embrague Gol Trend 1.6 Marca Uno', producto: 'Kit de embrague Gol' });
    // Sin título, queda sin título: no toma el nombre del producto.
    const untitled = await call('create_publication', { producto: 'P-100' });
    expect(untitled.data.titulo).toBeNull();
    const board = (await call('get_pipeline_board', {})).data;
    expect(JSON.stringify(board)).not.toContain('"titulo":"Kit de embrague Gol"');
  });

  it('save_information_batch: carga el paso Información de varios productos, cada uno entero o nada, y valida sin guardar', async () => {
    const kit = await db.publication.findFirstOrThrow({ where: { externalId: 'MLA1110001' }, select: { id: true, productId: true } });
    const other = await db.publication.findFirstOrThrow({ where: { externalId: 'MLA2220002' }, select: { id: true, productId: true } });
    const full = {
      publicacion: 'MLA1110001',
      ficha: { linea: 'Liviano nafta', origen: 'Brasil' },
      ficha_tecnica: [{ nombre: 'Diámetro del disco', valor: '200 mm' }],
      contenido_del_kit: '1 placa, 1 disco y 1 rulemán',
      fabricante: { sitio: 'https://fabricante.example.com', texto: 'Kit completo de embrague.' },
      lo_que_sabe_la_tienda: 'Se vende con garantía.',
      aclaraciones_para_imagenes: 'No mostrar la caja abierta.',
      competencia: [{ titulo: 'Kit Embrague Otro', vendidos: 30, vendedor: 'Otro', precio_de_lista: 50000, cuotas_sin_interes: 3, relevado: '2026-10-02' }],
      preguntas_competencia: '¿Trae el rulemán?',
      dolores: ['No saber si le sirve'],
      objeciones: ['Es caro'],
      garantia_canal: { tipo: 'vendedor', tiempo: 15, unidad: 'dias' },
      nota: 'Información cargada en tanda.',
    };
    const snapshot = async () => ({
      kit: await db.product.findUniqueOrThrow({ where: { id: kit.productId }, select: { line: true, origin: true, specs: true, kitContents: true } }),
      other: await db.product.findUniqueOrThrow({ where: { id: other.productId }, select: { specs: true } }),
      competitors: await db.competitorListing.count(),
      insights: await db.buyerInsight.count(),
      notes: await db.publicationNote.count(),
      warranty: (await db.publication.findUniqueOrThrow({ where: { id: kit.id }, select: { warranty: true } })).warranty,
    });
    const empty = await snapshot();

    // Validar: revisa con las mismas reglas y no guarda nada.
    const checked = await call('save_information_batch', { solo_validar: true, productos: [full] });
    expect(checked.isError).toBe(false);
    expect(checked.data.productos).toHaveLength(1);
    expect(checked.data.productos[0]).toMatchObject({ publicacion: 'MLA1110001', guardado: false, valido: true });
    // Dice cuánto tardó la vuelta y por qué cortó; con medir, cuánto tardó cada sección.
    expect(checked.data).toMatchObject({ tardo_segundos: expect.any(Number), corte: 'No cortó: entraron todos.' });
    expect(checked.data.productos[0].tardo_ms).toEqual(expect.any(Number));
    // El puntaje es el mismo que muestra la lista de Publicaciones.
    const { listScoredPublications } = await import('@/lib/queries/scoring');
    const listed = (await listScoredPublications(accountId, { id: kit.id }, db))[0].score;
    expect(checked.data.productos[0].puntaje_antes).toBe(listed);
    expect(checked.data.tiempos_por_seccion_ms).toBeUndefined();
    const measured = await call('save_information_batch', { solo_validar: true, medir: true, productos: [full] });
    expect(Object.keys(measured.data.tiempos_por_seccion_ms)).toEqual(expect.arrayContaining(['ficha', 'competencia', 'garantia_canal', 'puntaje_antes', 'puntaje_despues']));
    expect(measured.data.productos[0].tiempos_ms.ficha).toEqual(expect.any(Number));
    expect(checked.data.productos[0].secciones).toEqual(['ficha', 'ficha_tecnica', 'contenido_del_kit', 'fabricante', 'lo_que_sabe_la_tienda', 'aclaraciones_para_imagenes', 'competencia', 'preguntas_competencia', 'dolores', 'objeciones', 'garantia_canal']);
    expect(await snapshot()).toEqual(empty);

    // Guardar: el que tiene un error no guarda nada suyo, ni lo que estaba bien; los demás sí.
    const r = await call('save_information_batch', {
      productos: JSON.stringify({
        productos: [
          full,
          { publicacion: 'MLA2220002', ficha_tecnica: [{ nombre: 'Largo', valor: '10 cm' }], competencia: [{ vendidos: 3 }] },
          { publicacion: 'MLA9999999', contenido_del_kit: 'Nada' },
          { publicacion: 'MLA1110001', contenido_del_kit: 'Otra vez' },
        ],
      }),
    });
    expect(r.isError).toBe(false);
    expect(r.data.resumen).toBe('1 guardados, 3 con errores.');
    const [first, second, third, fourth] = r.data.productos;
    expect(first).toMatchObject({ publicacion: 'MLA1110001', guardado: true });
    expect(first.secciones).toContain('nota');
    // El puntaje de antes y el de después, el mismo que muestra la publicación.
    expect(first).toHaveProperty('puntaje_antes');
    expect(first.puntaje_despues).toBe((await call('get_publication', { publicacion: 'MLA1110001' })).data.puntaje.valor);
    expect(second).toMatchObject({ publicacion: 'MLA2220002', guardado: false });
    expect(second.errores[0]).toMatch(/^competencia: /);
    expect(third).toMatchObject({ publicacion: 'MLA9999999', guardado: false });
    expect(fourth.errores[0]).toContain('dos veces');
    // Un dato de catálogo que no va dice cuál y por qué, no un error genérico.
    const bad = await call('save_information_batch', { solo_validar: true, productos: [{ publicacion: 'MLA1110001', datos_de_catalogo: { valores: { CAMPO_QUE_NO_EXISTE: 'Quizás' } } }] });
    expect(bad.data.productos[0].errores[0]).toMatch(/^datos_de_catalogo: /);
    expect(bad.data.productos[0].errores[0]).not.toContain('error de la app');
    // La respuesta es corta: no devuelve los textos.
    expect(r.text).not.toContain('Kit completo de embrague');
    expect(r.text.length).toBeLessThan(1500);

    const after = await snapshot();
    expect(after.kit).toMatchObject({ line: 'Liviano nafta', origin: 'Brasil', kitContents: '1 placa, 1 disco y 1 rulemán' });
    expect(JSON.stringify(after.kit.specs)).toContain('200 mm');
    expect(after.other).toEqual(empty.other);
    expect([after.competitors - empty.competitors, after.insights - empty.insights, after.notes - empty.notes]).toEqual([1, 2, 1]);
    expect(after.warranty).not.toEqual(empty.warranty);
    expect((await db.publicationNote.findFirstOrThrow({ orderBy: { createdAt: 'desc' } })).text).toBe('Información cargada en tanda.');
    // Queda en la actividad, una vez por producto guardado.
    expect(await db.activityLog.count({ where: { summary: 'Cargó el paso Información', publicationId: kit.id } })).toBe(1);
  });

  it('save_information_batch: content trae la lista como el texto de un archivo JSON, en vez de productos', async () => {
    const kit = await db.publication.findFirstOrThrow({ where: { externalId: 'MLA1110001' }, select: { productId: true } });
    const list = [
      { publicacion: 'MLA1110001', contenido_del_kit: '1 placa y 1 disco', lo_que_sabe_la_tienda: 'x'.repeat(8000) },
      { publicacion: 'MLA2220002', ficha_tecnica: [{ nombre: 'Largo', valor: '10 cm' }] },
    ];
    // Valida igual que con productos, con la misma respuesta corta, y no guarda.
    const checked = await call('save_information_batch', { solo_validar: true, content: JSON.stringify({ productos: list }) });
    expect(checked.isError).toBe(false);
    expect(checked.data.resumen).toBe('2 sin errores, 0 con errores. No se guardó nada.');
    expect(checked.data.productos.map((x: { publicacion: string; valido: boolean; secciones: string[] }) => [x.publicacion, x.valido, x.secciones])).toEqual([
      ['MLA1110001', true, ['contenido_del_kit', 'lo_que_sabe_la_tienda']],
      ['MLA2220002', true, ['ficha_tecnica']],
    ]);
    expect(checked.text.length).toBeLessThan(600);
    expect((await db.product.findUniqueOrThrow({ where: { id: kit.productId } })).kitContents).toBeNull();
    // La lista sola también vale, y guarda.
    const saved = await call('save_information_batch', { content: JSON.stringify(list) });
    expect(saved.data.resumen).toBe('2 guardados, 0 con errores.');
    expect((await db.product.findUniqueOrThrow({ where: { id: kit.productId } })).kitContents).toBe('1 placa y 1 disco');
    // Uno de los dos, no ambos ni ninguno.
    expect((await call('save_information_batch', { productos: list, content: JSON.stringify(list) })).text).toBe('Mandá productos o content, no los dos.');
    expect((await call('save_information_batch', { solo_validar: true })).text).toContain('Faltan los productos');
    // Lo que no se puede leer dice por qué.
    expect((await call('save_information_batch', { content: '[{"publicacion": "MLA1"' })).text).toContain('content no es un JSON válido');
    expect((await call('save_information_batch', { content: '{"otra_cosa": 1}' })).text).toContain('tiene que ser la lista de productos');
    expect((await call('save_information_batch', { content: JSON.stringify([{ contenido_del_kit: 'sin publicación' }]) })).text).toContain('productos.0.publicacion');
    expect((await call('save_information_batch', { content: '[]' })).text).toContain('No trae ningún producto');
    expect((await call('save_information_batch', { content: JSON.stringify([{ publicacion: 'MLA1110001', lo_que_sabe_la_tienda: 'x'.repeat(70_000) }]) })).text).toContain('puede tener hasta 64 KB');
  });

  it('copy_publication_data: copia lo elegido desde otra del mismo producto', async () => {
    await call('save_competitors', {
      publicacion: 'MLA1110001',
      competencia: [{ titulo: 'Kit Embrague Otro', vendidos: 30, vendedor: 'Otro', precio_de_lista: 50000, cuotas_sin_interes: 3, relevado: '2026-10-02' }],
    });
    await call('save_buyer_questions', { publicacion: 'MLA1110001', propia: '¿Sirve para el Gol Trend?' });
    await call('set_main_searches', { publicacion: 'MLA1110001', busquedas: ['kit embrague gol'] });
    await call('save_title_seeds', { publicacion: 'MLA1110001', semillas: ['kit embrague gol'] });

    const r = await call('copy_publication_data', {
      publicacion: 'MLA1110002',
      desde: 'MLA1110001',
      copiar: ['competencia', 'preguntas_propias', 'busquedas_principales', 'semillas'],
    });
    expect(r.data).toMatchObject({
      listo: true,
      desde: { codigo: 'MLA1110001' },
      copiado: { competencia: 1, preguntas_propias: true, busquedas_principales: ['kit embrague gol'], semillas: ['kit embrague gol'] },
    });
    const copy = await db.publication.findUniqueOrThrow({ where: { id: copyId }, include: { competitors: true, titleWork: true } });
    expect(copy.ownQuestions).toBe('¿Sirve para el Gol Trend?');
    expect(copy.competitors.map((c) => c.title)).toEqual(['Kit Embrague Otro']);
    expect(copy.competitors[0]).toMatchObject({ sellerName: 'Otro', installments: 3 });
    expect(Number(copy.competitors[0].listPrice)).toBe(50000);
    expect(copy.competitors[0].surveyedAt?.toISOString().slice(0, 10)).toBe('2026-10-02');
    expect(copy.titleWork).toMatchObject({ seeds: ['kit embrague gol'], mainSearches: ['kit embrague gol'] });

    // Lo que la de origen no tiene no se toca.
    const back = await call('copy_publication_data', { publicacion: 'MLA1110001', desde: 'MLA1110002', copiar: ['competencia'] });
    expect(back.data.copiado).toEqual({ competencia: 1 });
    await db.competitorListing.deleteMany({ where: { publicationId: copyId } });
    const none = await call('copy_publication_data', { publicacion: 'MLA1110001', desde: 'MLA1110002', copiar: ['competencia'] });
    expect(none.data).toMatchObject({ listo: false, no_se_copio_porque_la_de_origen_no_tiene: ['la competencia'] });
    expect(await db.competitorListing.count({ where: { publicationId: kitId } })).toBe(1);

    expect((await call('copy_publication_data', { publicacion: 'MLA1110001', desde: 'MLA2220002', copiar: ['semillas'] })).text).toContain('mismo producto');
    expect((await call('copy_publication_data', { publicacion: 'MLA1110001', desde: 'MLA1110001', copiar: ['semillas'] })).text).toContain('la misma');
  });

  it('update_title_rules: cambia solo lo que se manda, y restablecer vuelve a las del canal', async () => {
    const r = await call('update_title_rules', { largo_maximo: 50, palabras_no_permitidas: ['Oferta'] });
    expect(r.data.reglas).toMatchObject({ largo_maximo: 50, palabras_no_permitidas: ['Oferta'], son_de_la_cuenta: true });
    expect(r.data.reglas.signos_no_permitidos.length).toBeGreaterThan(0);
    expect((await db.titleRuleSet.findFirstOrThrow()).updatedById).toBe('u1');
    expect((await call('check_title', { publicacion: 'MLA1110001', titulo: 'Kit '.repeat(13) })).data.largo_maximo).toBe(50);
    expect((await call('update_title_rules', { largo_maximo: 5 })).isError).toBe(true);
    expect((await call('update_title_rules', { canal: 'Otro canal', largo_maximo: 50 })).isError).toBe(true);
    const reset = await call('update_title_rules', { restablecer: true });
    expect(reset.data.reglas).toMatchObject({ largo_maximo: 60, son_de_la_cuenta: false });
  });

  it('set_product_cost: guarda el costo, uno solo o el de cada medida, y Claude lo ve', async () => {
    const single = await call('set_product_cost', { publicacion: 'MLA1110001', costo: 123456.78 });
    expect(single.data).toEqual({ guardado: true, medidas_cambiadas: 1, costo_de_reposicion_sin_iva: 123456.78 });
    expect(Number((await db.productCost.findFirstOrThrow({ where: { productId } })).cost)).toBe(123456.78);
    expect((await call('get_publication', { publicacion: 'MLA1110001' })).data.ficha.costo_de_reposicion_sin_iva).toBe(123456.78);
    expect((await call('set_product_cost', { publicacion: 'MLA1110001', medidas: [{ medida: 'STD', costo: 10 }] })).text).toContain('pasá el costo');

    // Con medidas: las que no se mandan quedan como estaban.
    const store = await db.store.findFirstOrThrow();
    const piston = await db.product.create({
      data: { accountId, name: 'Pistones de prueba', variants: { create: [{ sku: 'PI-00', measure: 'STD', position: 0 }, { sku: 'PI-50', measure: '0.50', position: 1 }] } },
    });
    await db.publication.create({ data: { productId: piston.id, storeId: store.id, externalId: 'MLA3330003', title: 'Pistones' } });
    const first = await call('set_product_cost', { publicacion: 'MLA3330003', medidas: [{ medida: 'STD', costo: 4321 }] });
    expect(first.data.costo_de_reposicion_sin_iva).toEqual([
      { medida: 'STD', costo: 4321 },
      { medida: '0.50', costo: null },
    ]);
    const both = await call('set_product_cost', { publicacion: 'MLA3330003', medidas: [{ medida: 'PI-50', costo: 1975.5 }] });
    expect(both.data).toEqual({
      guardado: true,
      medidas_cambiadas: 1,
      costo_de_reposicion_sin_iva: [
        { medida: 'STD', costo: 4321 },
        { medida: '0.50', costo: 1975.5 },
      ],
    });
    expect((await call('get_publication', { publicacion: 'MLA3330003' })).data.ficha.costo_de_reposicion_sin_iva).toEqual(both.data.costo_de_reposicion_sin_iva);
    const wrong = await call('set_product_cost', { publicacion: 'MLA3330003', medidas: [{ medida: '0.75', costo: 1 }] });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain('Medidas: STD, 0.50');
  });

  it('precios: ver el paso Precio, guardar un precio con los costos propios del producto y cambiar los de la cuenta', async () => {
    // Sin costo no se puede guardar.
    const empty = await call('get_price_step', { publicacion: 'MLA1110001' });
    expect(empty.data.pestanas).toHaveLength(1);
    expect(empty.data.pestanas[0]).toMatchObject({ publicacion_para_guardar: 'MLA1110001', costo_de_reposicion_sin_iva: null, hoy: { precio_publicado: 987654 } });
    expect((await call('save_price', { publicacion: 'MLA1110001', precio_publicado: 200000 })).text).toContain('Cargá el costo');

    await call('set_product_cost', { publicacion: 'MLA1110001', costo: 100000 });
    const step = await call('get_price_step', { publicacion: 'MLA1110001' });
    const tab = step.data.pestanas[0];
    expect(tab).toMatchObject({ costo_de_reposicion_sin_iva: 100000, de_donde_sale_el_costo: 'el del producto', hoy: { precio_publicado: 987654, cuotas: 'sin_cuotas', nivel: 'en el objetivo o arriba' } });
    expect(tab.precio_piso_sin_cuotas_ni_descuento).toBeGreaterThan(100000);
    expect(step.data.costos.de_la_cuenta).toMatchObject({ cargo_del_canal_pct: 14.3, iva_pct: 21 });
    expect(step.data.costos.propios_del_producto).toEqual({});
    expect(step.data.cuotas_que_se_pueden_usar).toContain('sin_cuotas');

    // Debajo del mínimo no guarda sin confirmar.
    const low = await call('save_price', { publicacion: 'MLA1110001', precio_publicado: 120000 });
    expect(low.isError).toBe(true);
    expect(low.text).toContain('debajo del mínimo');
    // Con un costo propio del producto y confirmando.
    const saved = await call('save_price', {
      publicacion: 'MLA1110001',
      precio_publicado: 250000,
      descuento_pct: 10,
      cuotas: 'sin_cuotas',
      costos_propios_del_producto: { publicidad_pct: 3 },
    });
    expect(saved.data).toMatchObject({ guardado: true, precio_final: 225000, nivel: expect.any(String) });
    const pub = await db.publication.findUniqueOrThrow({ where: { id: kitId }, include: { product: true } });
    expect([Number(pub.price), Number(pub.discount), pub.installments]).toEqual([250000, 10, 0]);
    expect(pub.product.pricingOverrides).toEqual({ adsPct: 3 });
    // get_publication muestra el precio y el último guardado.
    const seen = (await call('get_publication', { publicacion: 'MLA1110001' })).data.precio;
    expect(seen.en_la_app).toEqual({ precio_publicado: 250000, descuento_pct: 10, cuotas: 'Sin cuotas' });
    expect(seen.ultimo_guardado).toMatchObject({ precio_publicado: 250000, descuento_pct: 10, precio_final: 225000, quien: 'Persona' });
    // null vuelve al de la cuenta; lo que no se manda queda.
    await call('save_price', { publicacion: 'MLA1110001', precio_publicado: 250000, descuento_pct: 10, costos_propios_del_producto: { publicidad_pct: null, embalaje: 500 } });
    expect((await db.product.findUniqueOrThrow({ where: { id: productId } })).pricingOverrides).toEqual({ packaging: 500 });
    await call('save_price', { publicacion: 'MLA1110001', precio_publicado: 260000 });
    expect((await db.product.findUniqueOrThrow({ where: { id: productId } })).pricingOverrides).toEqual({ packaging: 500 });
    // Finalizar pide repetir el código: sin él no toca nada.
    const close = await call('set_publication_status', { publicacion: 'MLA1110001', accion: 'finalizar' });
    expect(close.isError).toBe(true);
    expect(close.text).toContain('confirmar_codigo (MLA1110001)');
    expect((await call('set_publication_status', { publicacion: 'MLA1110001', accion: 'finalizar', confirmar_codigo: 'MLA999' })).text).toContain('confirmar_codigo');
    // Desde el precio sin cuotas, como la tabla por modo de compra: uno de los dos precios, no los dos.
    expect((await call('save_price', { publicacion: 'MLA1110001', precio_publicado: 260000, precio_sin_cuotas: 260000 })).text).toContain('uno de los dos');
    const flat = await call('save_price', { publicacion: 'MLA1110001', precio_sin_cuotas: 270000 });
    expect(flat.data).toMatchObject({ guardado: true, precio_sin_cuotas: 270000, principal: { codigo: 'MLA1110001', precio_publicado: expect.any(Number) }, otras_opciones_de_venta: [] });
    expect(Number((await db.publication.findUniqueOrThrow({ where: { id: kitId } })).price)).toBe(flat.data.principal.precio_publicado);

    // Los de la cuenta: solo cambia lo que se manda; un plan de cuotas en null queda sin cargar.
    const before = await call('get_pricing_settings', {});
    expect(before.data.costos).toMatchObject({ cargo_del_canal_pct: 14.3, cuotas_3_pct: expect.any(Number) });
    const changed = await call('update_pricing_settings', { costos: { cargo_del_canal_pct: 15, cuotas_3_pct: null } });
    expect(changed.data.costos).toMatchObject({ cargo_del_canal_pct: 15, cuotas_3_pct: null, iva_pct: 21 });
    expect((await call('get_pricing_settings', {})).data.cargados_a_mano.sort()).toEqual(['cargo_del_canal_pct', 'cuotas_3_pct']);
    expect((await call('update_pricing_settings', { costos: { cargo_del_canal_pct: null } })).data.costos).toMatchObject({ cargo_del_canal_pct: 14.3, cuotas_3_pct: null });
    expect((await call('update_pricing_settings', { costos: { margen_minimo_pct: 90, margen_objetivo_pct: 50 } })).text).toContain('no puede ser menor');
    expect((await call('update_pricing_settings', { costos: {} })).isError).toBe(true);
    // Con 3 cuotas sin costo, no se puede guardar en 3 cuotas.
    expect((await call('save_price', { publicacion: 'MLA1110001', precio_publicado: 260000, cuotas: '3' })).text).toContain('Ajustes > Precios');
  });
});
