import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { stockSlots } from '@/domain/stock';
import type { McpContext } from '@/lib/mcp/tool';
import { TRANSACTION_OPTIONS } from '@/lib/transaction-options';

// El origen de cada producto y el resumen de optimización por marca. Datos inventados.

const url = process.env.TEST_DATABASE_URL;
// Las consultas compartidas con las pantallas cargan la conexión de la app al importarse.
process.env.DATABASE_URL ??= url ?? 'postgresql://localhost/sin-base';

describe.skipIf(!url)('origen del producto y optimización por marca', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }), transactionOptions: TRANSACTION_OPTIONS });
  let accountId = '';
  let storeId = '';

  afterAll(async () => {
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE product_stock, channel_syncs, channel_copies, channel_sync_changes, measurements, publications, products, stores, channels, accounts, users CASCADE');
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Prueba' } })).id;
    storeId = (await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA' } })).id;
    await db.user.create({ data: { id: 'u-1', email: 'persona@ejemplo.com', name: 'Persona de prueba', isAdmin: true } });
  });

  type Pub = { code: string | null; status?: 'ACTIVE' | 'PAUSED' | 'UNPUBLISHED' | 'CLOSED'; created?: boolean; pipeline?: 'CORRECTED' | 'UNTOUCHED' };
  const product = async (name: string, brand: string | null, pubs: Pub[], stock = 0) => {
    const variants = [{ sku: name, measure: null }];
    const p = await db.product.create({ data: { accountId, name, brand, stockSince: new Date(), variants: { create: variants.map((v, i) => ({ ...v, position: i })) } } });
    await db.productStock.createMany({ data: stockSlots(variants).map((x) => ({ productId: p.id, key: x.key, label: x.label, quantity: stock })) });
    for (const x of pubs) {
      const pub = await db.publication.create({ data: { productId: p.id, storeId, externalId: x.code, title: name, attributes: [], channelStatus: x.status ?? (x.code ? 'ACTIVE' : 'UNPUBLISHED'), pipelineStatus: x.pipeline ?? 'UNTOUCHED' } });
      if (x.created) await db.channelSyncChange.create({ data: { publicationId: pub.id, field: 'publication', kind: 'CREATED', after: { externalId: x.code } } });
    }
    return p.id;
  };

  it('cuenta productos por marca, con su origen, y la suma coincide con el total', async () => {
    // Importado y optimizado, con una opción que después creó la app y otra Sin publicar: cuenta una vez.
    await product('A-1', 'Ábaco', [{ code: 'MLA1', pipeline: 'CORRECTED' }, { code: 'MLA2', created: true }, { code: null }], 3);
    // Creado en la app y optimizado. La marca escrita distinto es la misma.
    await product('A-2', 'abaco ', [{ code: 'MLA3', created: true, pipeline: 'CORRECTED' }]);
    // Sin optimizar.
    await product('A-3', 'Ábaco', [{ code: 'MLA4', status: 'PAUSED' }]);
    // Solo Sin publicar, con stock.
    await product('B-1', 'Bornes', [{ code: null }], 2);
    // Sin marca en la ficha, y con "Sin marca" escrito.
    await product('S-1', null, [{ code: 'MLA5' }], 1);
    await product('S-2', 'Sin marca', [{ code: 'MLA6' }]);
    // Solo finalizada: no entra.
    await product('F-1', 'Ábaco', [{ code: 'MLA7', status: 'CLOSED' }], 5);

    const ctx: McpContext = { db, userId: 'u-1', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    const { READ_TOOLS } = await import('@/lib/mcp/read-tools');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (name: string, args: Record<string, unknown>): Promise<any> => {
      const t = READ_TOOLS.find((x) => x.name === name)!;
      return t.run(ctx, t.input.parse({ cuenta: 'prueba', ...args }));
    };

    const published = await run('brand_optimization_summary', { universo: 'publicados' });
    expect(published.total).toEqual({ productos: 5, optimizados_importados_del_canal: 1, optimizados_creados_en_la_app: 1, sin_optimizar: 3, solo_sin_publicar: 0 });
    expect(published.marcas).toEqual([
      { marca: 'Ábaco', total: 3, optimizados_importados_del_canal: 1, optimizados_creados_en_la_app: 1, sin_optimizar: 1, solo_sin_publicar: 0 },
      { marca: 'Sin marca', total: 2, optimizados_importados_del_canal: 0, optimizados_creados_en_la_app: 0, sin_optimizar: 2, solo_sin_publicar: 0 },
    ]);
    expect(published.productos_sin_marca.map((p: { producto_nombre: string; marca_en_la_ficha: string | null }) => [p.producto_nombre, p.marca_en_la_ficha]).sort()).toEqual([['S-1', null], ['S-2', 'Sin marca']]);

    const stocked = await run('brand_optimization_summary', { universo: 'con stock' });
    expect(stocked.total).toMatchObject({ productos: 3, solo_sin_publicar: 1 });
    expect(stocked.marcas.map((m: { marca: string; total: number }) => [m.marca, m.total])).toEqual([['Ábaco', 1], ['Bornes', 1], ['Sin marca', 1]]);
    // El mismo total que search_catalog con stock "con", agrupando por producto.
    const search = await run('search_catalog', { estado_en_canal: ['UNPUBLISHED', 'ACTIVE', 'PAUSED', 'UNDER_REVIEW', 'INACTIVE'], stock: ['con'], agrupar_por_producto: true });
    expect(search.total).toBe(3);

    // El origen, en la lista y como filtro.
    const made = await run('search_catalog', { origen_del_producto: 'creado en la app', agrupar_por_producto: true });
    expect(made.publicaciones.map((p: { producto_nombre: string }) => p.producto_nombre).sort()).toEqual(['A-2', 'B-1']);
    expect(made.publicaciones.every((p: { origen_del_producto: string }) => p.origen_del_producto === 'creado en la app')).toBe(true);
    expect((await run('search_catalog', { origen_del_producto: ['importado del canal'], agrupar_por_producto: true })).total).toBe(5);
  });
});
