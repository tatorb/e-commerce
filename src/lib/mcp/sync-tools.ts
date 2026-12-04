import { z } from 'zod';
import { FACE_FIELD_LABEL, FACE_FIELDS, SYNC_CHANGE_LABEL, type FaceField } from '@/domain/channel-sync';
import { fieldLabel } from '@/domain/sync-log';
import { titleOrUntitled } from '@/domain/publication-title';
import { chooseFaces, readOne, runSyncStep, startSync, syncableStores, SyncError } from '@/lib/channel-sync';
import { ConnectError } from '@/channels/connect';
import { assignSaleOptions } from '@/lib/sale-options';
import { loadSyncOverview } from '@/lib/queries/sync';
import { differenceGroup, listCatalogDifferences, summarizeDifferences, type CatalogDifference } from '@/lib/catalog-differences';
import { PIPELINE_STATUS_LABEL, PIPELINE_STEP_LABEL } from '@/domain/pipeline';
import { recognizeCorrected } from './media-tools';
import { McpToolError, accountArg, defineTool, findPublication, resolveAccount, when, type AccountRef, type McpContext } from './tool';

// La sección Sincronización desde Claude: cómo va la lectura del canal, lo que
// hay para elegir entre la app y el canal, elegir y pedir una lectura ahora.

// El nombre de cada dato para Claude, y al revés.
const flag = (v: unknown) => v === true || v === 'true';

const FIELD_ARG = Object.fromEntries(FACE_FIELDS.map((f) => [FACE_FIELD_LABEL[f].toLowerCase(), f])) as Record<string, FaceField>;
const FIELD_NAMES = Object.keys(FIELD_ARG) as [string, ...string[]];
const clip = (s: string, n = 600) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const link = (ctx: McpContext, account: AccountRef, id: string) => `${ctx.baseUrl}/a/${account.slug}/publicaciones/${id}`;

type Overview = Awaited<ReturnType<typeof loadSyncOverview>>;

function runOut(run: Overview['runs'][number] | null, account: AccountRef) {
  if (!run) return null;
  const errors = Array.isArray(run.errors) ? (run.errors as { message?: string }[]) : [];
  return {
    empezo: when(run.startedAt, account),
    termino: when(run.finishedAt, account),
    como: run.trigger === 'SCHEDULE' ? 'automática' : `pedida por ${run.user?.name ?? 'alguien del equipo'}`,
    estado: run.status === 'RUNNING' ? 'en curso' : run.status === 'DONE' ? 'terminó' : 'no terminó',
    leyo: `${run.read} de ${run.total}`,
    con_cambios_traidos: run.updated,
    ...(run.newInChannel ? { en_el_canal_y_no_en_la_app: run.newInChannel } : {}),
    ...(errors.length > 0 ? { avisos: errors.slice(-8).map((e) => e.message ?? '') } : {}),
  };
}

const statusTool = defineTool({
  name: 'get_sync_status',
  section: 'sincronizacion',
  title: 'Ver cómo va la sincronización con el canal',
  description:
    'La sección Sincronización: la app lee las publicaciones del canal cada hora y trae sola lo que cambió allá si en la app no se tocó. Muestra, por tienda, la última lectura (cuándo, si fue automática o pedida, cuántas leyó, cuántas trajeron cambios y sus avisos) y si hay una en curso; cuántas publicaciones están al día, cuántas tienen cambios de la app sin subir (borrador) y cuántas tienen datos para elegir (distintos en la app y en el canal, sin contar las del pipeline, sus opciones de venta y su familia ni las finalizadas: se ven con list_sync_choices); las que la lectura ya no encuentra en el canal (pueden estar borradas allá) y los últimos cambios. Las publicaciones del canal que no están en la app se traen desde Importar.',
  input: z.object({ cuenta: accountArg }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const o = await loadSyncOverview(account.id, ctx.db);
    const differences = summarizeDifferences(await listCatalogDifferences(ctx.db, account.id), pipelineOf);
    const catalogSummary = {
      familias: differences.families,
      por_estado_en_el_pipeline: differences.byPipeline,
      por_campo: differences.byField.slice(0, 25).map((f) => ({ campo: f.id, nombre: f.name, publicaciones: f.publications, familias: f.families })),
    };
    return {
      cuenta: account.slug,
      tiendas: o.stores.map((s) => ({
        tienda: `${s.channelName} · ${s.name}`,
        conectada: s.connected,
        ...(s.connected ? {} : { aviso: 'Hay que volver a conectar la tienda en Conexión.' }),
        leyendo_ahora: s.running ? `${s.running.position} de ${s.running.total}` : null,
        ultima_lectura: runOut(s.last, account),
      })),
      al_dia: o.upToDate,
      con_borrador_sin_subir: o.drafts,
      para_elegir: o.toChoose.length,
      // Las publicaciones con algún dato de catálogo cargado en la app distinto del leído del canal, sin contar los
      // datos internos del canal ni las unidades. sin_estado tiene que ser 0: si no, es una diferencia que no figura
      // ni por subir ni para elegir, y va la lista por familia.
      datos_de_catalogo_distintos_del_canal: {
        publicaciones: o.catalog.total,
        por_subir: o.catalog.draft,
        para_elegir: o.catalog.choose,
        sin_estado: o.catalog.stateless.length,
        // El detalle, publicación por publicación, con list_catalog_differences.
        resumen: catalogSummary,
        // Datos borrados a propósito que el canal volvió a poner: la app no los copió y quedan por subir para borrarlos otra vez.
        ...(o.catalog.returned.length > 0 ? { borrados_que_volvieron_en_el_canal: o.catalog.returned.slice(0, 50).map((r) => ({ publicacion: r.externalId ?? r.id, titulo: titleOrUntitled(r.title), datos: r.names })) } : {}),
        ...(o.catalog.stateless.length > 0
          ? {
              sin_estado_por_familia: [...Map.groupBy(o.catalog.stateless, (x) => x.familyId ?? x.id).values()].map((list) => ({
                familia: titleOrUntitled(list[0].title),
                publicaciones: list.map((x) => x.externalId ?? x.id),
                campos: [...new Set(list.flatMap((x) => x.fields))],
              })),
            }
          : {}),
      },
      ya_no_estan_en_el_canal: o.missing.slice(0, 50).map((m) => ({
        titulo: titleOrUntitled(m.title),
        codigo: m.externalId,
        desde: when(m.since, account),
        link_app: link(ctx, account, m.id),
      })),
      ...(o.missing.length > 50 ? { ya_no_estan_en_el_canal_en_total: o.missing.length } : {}),
      ultimos_cambios: o.changes.slice(0, 15).map((c) => ({
        cuando: when(c.createdAt, account),
        publicacion: `${titleOrUntitled(c.publication.title)} · ${c.publication.externalId ?? 'sin código'}`,
        dato: fieldLabel(c.field),
        que_paso: SYNC_CHANGE_LABEL[c.kind],
        quien: c.user?.name ?? 'automático',
      })),
    };
  },
});

const PAGE = 20;

const choicesTool = defineTool({
  name: 'list_sync_choices',
  section: 'sincronizacion',
  title: 'Ver los datos para elegir entre la app y el canal',
  description:
    'Las publicaciones con datos distintos en la app y en el canal, cuando cambiaron en los dos lados: la app no pisa ninguno hasta que alguien elige. Por cada dato, lo que dice la app y lo que dice el canal, uno al lado del otro (los textos largos, recortados). De a 20, con pagina. Para elegir, choose_sync_side. No aparecen las que están en el pipeline o corregidas, ni sus opciones de venta ni las otras medidas de su familia (el equipo ya sabe que tienen diferencias), ni las finalizadas en el canal. Las descartadas del pipeline se marcan: ahí lo de la app suele ser lo trabajado.',
  input: z.object({ cuenta: accountArg, pagina: z.number().int().min(1).default(1) }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const o = await loadSyncOverview(account.id, ctx.db);
    const from = (args.pagina - 1) * PAGE;
    return {
      total: o.toChoose.length,
      pagina: args.pagina,
      ...(from + PAGE < o.toChoose.length ? { hay_mas: `Pedí la página ${args.pagina + 1}.` } : {}),
      publicaciones: o.toChoose.slice(from, from + PAGE).map((r) => ({
        titulo: titleOrUntitled(r.title),
        codigo: r.externalId,
        tienda: `${r.channelName} · ${r.storeName}`,
        descartada_del_pipeline: r.worked,
        link_app: link(ctx, account, r.id),
        datos: r.fields.map((f) => ({ dato: FACE_FIELD_LABEL[f.field].toLowerCase(), en_la_app: clip(f.app) || '(vacío)', en_el_canal: clip(f.channel) || '(vacío)' })),
      })),
    };
  },
});

const chooseTool = defineTool({
  name: 'choose_sync_side',
  section: ['sincronizacion', 'publicaciones', 'pipeline'],
  title: 'Elegir entre lo de la app y lo del canal',
  description:
    'En los datos para elegir de una o varias publicaciones (list_sync_choices), elige con qué queda: canal = se trae a la app lo del canal, y lo de la app se pierde; app = queda lo de la app como borrador para subir después (no se sube solo). Con dato, solo ese dato; sin dato, todos los que estén para elegir. Lo que no está para elegir no se toca. Antes, mostrale a la persona qué publicaciones, qué datos y qué lado, y esperá que confirme: elegir el canal pisa lo trabajado en la app.',
  input: z.object({
    cuenta: accountArg,
    publicaciones: z.array(z.string().min(1)).min(1).max(200).describe('Las publicaciones: su código del canal, link o id.'),
    lado: z.enum(['canal', 'app']),
    dato: z.enum(FIELD_NAMES).optional().describe('Solo este dato. Sin esto, todos los que estén para elegir.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const ids: string[] = [];
    for (const ref of args.publicaciones) ids.push(await findPublication(ctx.db, account.id, ref));
    if (ids.length === 1) ctx.touched = { ...ctx.touched, publicationId: ids[0] };
    const r = await chooseFaces(ctx.db, {
      accountId: account.id,
      publicationIds: ids,
      side: args.lado === 'canal' ? 'channel' : 'app',
      fields: args.dato ? [FIELD_ARG[args.dato]] : undefined,
      userId: ctx.userId,
    });
    if (r.publications === 0) return { cambio: false, motivo: 'Ninguna de esas publicaciones tenía ese dato para elegir.' };
    return {
      cambio: true,
      publicaciones: r.publications,
      datos: r.fields,
      quedo: args.lado === 'canal' ? 'con lo del canal, ya en la app' : 'con lo de la app, como borrador para subir (push_titles, push_descriptions, push_prices, etc.)',
    };
  },
});

// Lo más que lee en una llamada: la conexión con Claude corta al minuto.
const READ_BUDGET_MS = 40_000;

const syncNowTool = defineTool({
  name: 'sync_now',
  section: 'sincronizacion',
  title: 'Leer ahora las publicaciones del canal',
  description:
    'Como el botón Leer ahora de Sincronización: empieza una lectura de las publicaciones de la tienda en el canal, o sigue la que está en curso, y lee lo que alcanza en unos 40 segundos. Si no terminó, dice cuánto falta: volvé a llamarla para seguir, o dejala, que sigue sola con la lectura de cada hora. Con publicaciones, lee solo esas, enseguida y con su descripción, sin esperar la lectura completa: sirve para una que figura "Todavía no se leyó" o para ver ya algo que cambió allá. Con reconocer_fotos_corregidas, después de leerlas compara sus fotos con las corregidas del producto (find_corrected_photos_in_channel). Solo lee: no sube nada al canal. Con varias tiendas, pasá la tienda.',
  input: z.object({
    cuenta: accountArg,
    tienda: z.string().optional().describe('El nombre de la tienda, si la cuenta tiene más de una.'),
    publicaciones: z.array(z.string().min(1)).min(1).max(30).optional().describe('Solo estas publicaciones: su código del canal, link o id, hasta 30.'),
    reconocer_fotos_corregidas: z.union([z.boolean(), z.string()]).optional().describe('Con publicaciones: después de leerlas, compara sus fotos del canal con las corregidas del producto y guarda las que reconoce, como find_corrected_photos_in_channel.'),
    solo_mostrar: z.union([z.boolean(), z.string()]).optional().describe('Con reconocer_fotos_corregidas: dice qué reconocería, sin guardar.'),
  }),
  readOnly: false,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    if (args.publicaciones) {
      const started = Date.now();
      const leidas: Record<string, unknown>[] = [];
      const quedan: string[] = [];
      for (const ref of args.publicaciones) {
        if (Date.now() - started > READ_BUDGET_MS) {
          quedan.push(ref);
          continue;
        }
        try {
          const id = await findPublication(ctx.db, account.id, ref);
          const taken = await readOne(ctx.db, { accountId: account.id, publicationId: id });
          leidas.push(
            taken === null
              ? { publicacion: ref, resultado: 'el canal no la devolvió', motivo: 'Puede estar borrada o ser de otra cuenta.' }
              : { publicacion: ref, resultado: 'leída', datos_traidos: taken.map((f) => FACE_FIELD_LABEL[f].toLowerCase()) },
          );
        } catch (e) {
          if (!(e instanceof McpToolError || e instanceof SyncError || e instanceof ConnectError)) throw e;
          leidas.push({ publicacion: ref, resultado: 'no se leyó', motivo: e.message });
        }
      }
      // Con lo leído, las opciones de venta vuelven a quedar con su principal, como al final de una lectura completa.
      if (leidas.some((l) => l.resultado === 'leída')) {
        const stores = await syncableStores(ctx.db, account.id);
        for (const st of stores) await assignSaleOptions(ctx.db, st.id).catch((e) => console.error('No se pudieron agrupar las opciones de venta', e instanceof Error ? e.message : e));
      }
      if (args.publicaciones.length === 1 && leidas[0]?.resultado === 'leída') {
        ctx.touched = { ...ctx.touched, publicationId: await findPublication(ctx.db, account.id, args.publicaciones[0]) };
      }
      // Con las fotos recién leídas: cuál es cada foto corregida que ya estaba en el canal, como en la lectura de cada hora.
      let fotos: Record<string, unknown> | null = null;
      if (flag(args.reconocer_fotos_corregidas)) {
        const ids: string[] = [];
        for (const ref of args.publicaciones) ids.push(await findPublication(ctx.db, account.id, ref).catch(() => ''));
        fotos = await recognizeCorrected(ctx.db, ids.filter(Boolean), { dryRun: flag(args.solo_mostrar), budgetMs: 40_000 });
      }
      return { leidas, ...(fotos ? { fotos_corregidas_en_el_canal: fotos } : {}), ...(quedan.length > 0 ? { quedan, aviso: 'No entraron todas en esta vuelta: volvé a llamar con la lista de quedan.' } : {}) };
    }
    const stores = await syncableStores(ctx.db, account.id);
    if (stores.length === 0) throw new McpToolError('La cuenta no tiene una tienda conectada que se pueda leer. Se conecta en Conexión.');
    const wanted = args.tienda?.trim().toLowerCase();
    const store = wanted ? stores.find((s) => s.name.toLowerCase().includes(wanted)) : stores.length === 1 ? stores[0] : null;
    if (!store) throw new McpToolError(`Decí qué tienda: ${stores.map((s) => s.name).join(', ')}.`);
    const run = await startSync(ctx.db, { storeId: store.id, trigger: 'MANUAL', userId: ctx.userId });
    if (!run) throw new McpToolError('No se pudo empezar la lectura. Probá de nuevo en un rato.');
    const progress = await runSyncStep(ctx.db, run.id, { budgetMs: READ_BUDGET_MS });
    if (progress.busy) return { estado: 'ya se está leyendo desde otro lado', leidas: `${progress.position} de ${progress.total}` };
    if (progress.status === 'RUNNING') return { estado: 'en curso', leidas: `${progress.position} de ${progress.total}`, siguiente: 'Llamá de nuevo a sync_now para seguir, o dejala: sigue sola.' };
    const done = await ctx.db.channelSync.findUnique({ where: { id: run.id }, select: { read: true, updated: true, toChoose: true, newInChannel: true, status: true, errors: true } });
    const errors = Array.isArray(done?.errors) ? (done.errors as { message?: string }[]) : [];
    return {
      estado: progress.status === 'DONE' ? 'terminó' : 'no terminó',
      leidas: done?.read ?? progress.position,
      con_cambios_traidos: done?.updated ?? 0,
      para_elegir: done?.toChoose ?? null,
      en_el_canal_y_no_en_la_app: done?.newInChannel ?? null,
      ...(errors.length > 0 ? { avisos: errors.slice(-8).map((e) => e.message ?? '') } : {}),
    };
  },
});

const DIFFERENCE_STATES = ['por subir', 'para elegir', 'llega del canal', 'sin estado'] as const;
const PAGE_OF_DIFFERENCES = 50;
const pipelineOf = (d: CatalogDifference) => (d.pipelineStatus === 'IN_PIPELINE' && d.pipelineStep ? `${PIPELINE_STATUS_LABEL[d.pipelineStatus]} · ${PIPELINE_STEP_LABEL[d.pipelineStep]}` : PIPELINE_STATUS_LABEL[d.pipelineStatus]);

const differencesTool = defineTool({
  name: 'list_catalog_differences',
  section: 'sincronizacion',
  title: 'Ver los datos de catálogo distintos del canal',
  description:
    'Lista las publicaciones con algún dato de catálogo cargado en la app distinto del leído del canal, sin contar los datos internos del canal ni las unidades (62 mm y 6.2 cm son lo mismo). Son las de datos_de_catalogo_distintos_del_canal de get_sync_status, incluidas las que list_sync_choices no muestra: las del pipeline, las corregidas y sus opciones de venta y medidas. Agrupadas por familia (producto y medida), cada publicación con su código, su título, su estado en el pipeline (sin tocar, en el pipeline y en qué paso, corregida, descartada), el estado de la diferencia y, por cada campo distinto, el valor en la app y en el canal. Estado de la diferencia: por subir (cambió solo en la app), para elegir (cambió en los dos lados), llega del canal (cambió solo en el canal: la próxima lectura lo trae a la app) o sin estado (no debería haber ninguna). solo_en_el_canal son los datos que tiene el canal y la app no: no cuentan como campo distinto, pero explican por qué una diferencia quedó para elegir. Arriba, el resumen de todo lo que pasa los filtros: cuántas publicaciones y familias por campo, por estado de la diferencia y por estado en el pipeline. De a 50 publicaciones, con pagina. Solo lee: no cambia nada en la app ni en el canal.',
  input: z.object({
    cuenta: accountArg,
    estado_de_la_diferencia: z.array(z.enum(DIFFERENCE_STATES)).optional().describe('Solo las diferencias en ese estado.'),
    pipeline: z.array(z.enum(['UNTOUCHED', 'IN_PIPELINE', 'CORRECTED', 'DISCARDED'])).optional().describe('Estado en el pipeline: UNTOUCHED = Sin tocar; IN_PIPELINE = En pipeline; CORRECTED = Corregida; DISCARDED = Descartada.'),
    campo: z.string().optional().describe('Solo las que tienen distinto ese campo: su código en el canal (por ejemplo OEM o ENGINE_PISTON_PIN_LENGTH) o su nombre.'),
    marca: z.array(z.string()).optional().describe('Marca del repuesto, de la ficha. Sin importar mayúsculas ni acentos.'),
    tipo_de_producto: z.array(z.string()).optional().describe('Tipo de producto exacto, sin importar mayúsculas ni acentos.'),
    pagina: z.number().int().min(1).default(1),
    solo_resumen: z.boolean().optional().describe('true = solo el resumen, sin la lista.'),
  }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const all = await listCatalogDifferences(ctx.db, account.id, { state: args.estado_de_la_diferencia, pipeline: args.pipeline, field: args.campo, brand: args.marca, productType: args.tipo_de_producto });
    const summary = summarizeDifferences(all, pipelineOf);
    const from = (args.pagina - 1) * PAGE_OF_DIFFERENCES;
    const page = all.slice(from, from + PAGE_OF_DIFFERENCES);
    return {
      cuenta: account.slug,
      resumen: {
        publicaciones: summary.publications,
        familias: summary.families,
        por_estado_de_la_diferencia: summary.byState,
        por_estado_en_el_pipeline: summary.byPipeline,
        por_campo: summary.byField.map((f) => ({ campo: f.id, nombre: f.name, publicaciones: f.publications, familias: f.families })),
      },
      ...(args.solo_resumen
        ? {}
        : {
            pagina: args.pagina,
            mostrando: page.length > 0 ? `${from + 1} a ${from + page.length} de ${all.length}` : 'ninguna',
            familias: [...Map.groupBy(page, differenceGroup).values()].map((list) => ({
              producto: list[0].productName,
              marca: list[0].brand,
              tipo_de_producto: list[0].productType,
              medida: list[0].measure,
              publicaciones: list.map((d) => ({
                codigo: d.externalId ?? d.id,
                titulo: titleOrUntitled(d.title),
                pipeline: pipelineOf(d),
                estado_de_la_diferencia: d.state,
                campos_distintos: d.fields.map((f) => ({ campo: f.id, nombre: f.name, en_la_app: f.app, en_el_canal: f.channel })),
                ...(d.onlyInChannel.length > 0 ? { solo_en_el_canal: d.onlyInChannel.map((f) => ({ campo: f.id, nombre: f.name, valor: f.value })) } : {}),
                link_app: link(ctx, account, d.id),
              })),
            })),
          }),
    };
  },
});

export const SYNC_TOOLS = [statusTool, choicesTool, differencesTool, chooseTool, syncNowTool];
