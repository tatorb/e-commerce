import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  AlignLeft,
  Camera,
  CreditCard,
  ExternalLink,
  KanbanSquare,
  ListChecks,
  Package,
  Percent,
  Ruler,
  ShieldCheck,
  Tag,
  Type,
  Boxes,
  Info,
  Calculator,
} from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { EntityHero } from '@/components/navigation/EntityHero';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { InfoStrip } from '@/components/ui/info-strip';
import { NavRow } from '@/components/ui/nav-row';
import { measuresText } from '@/lib/publication-facts';
import { buyerKey, type BuyerFacts } from '@/lib/buyers';
import { loadVisits, readAllVisits } from '@/lib/visits';
import { syncDriveTextImagesFor } from '@/lib/text-images/drive-files';
import { VisitsCard } from '@/components/publication/VisitsCard';
import { SalesHistoryCard } from '@/components/sales/SalesHistoryCard';
import { salesHistory } from '@/lib/sales/queries';
import { PageHeader } from '@/components/dashboard/PageHeader';
import { PageBody } from '@/components/dashboard/PageBody';
import { Breadcrumb } from '@/components/navigation/Breadcrumb';
import { EntityLabel } from '@/components/navigation/EntityLabel';
import { PublicationHistoryPanel } from '@/components/publication/PublicationHistoryPanel';
import { channelInfo } from '@/channels';
import { codeOrUnpublished } from '@/domain/channel-status';
import { isAiConfigured } from '@/ai/claude';
import { firstPhoto, getProduct, productCovers } from '@/lib/queries/products';
import { loadRulesByChannel } from '@/lib/queries/scoring';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { TabLinks } from '@/components/ui/tab-links';
import { SectionBody, SectionCard } from '@/components/ui/section-card';
import { ChannelStatusBadge, PipelineBadge } from '@/components/stages/StageBadge';
import { DraftBar, DraftField, FaceValue, ReadOneButton } from '@/components/publication/FaceControls';
import { CatalogCard } from '@/components/pipeline/info/CatalogCard';
import { MediaOrganizer, PhotoStrip } from '@/components/publication/MediaOrganizer';
import { prisma } from '@/lib/db';
import { loadCompatibilityView, loadedCompatibilitiesData } from '@/lib/compatibility-view';
import { AuditCompatibilitiesButton, LoadedCompatibilities } from '@/components/compatibilities/LoadedCompatibilities';
import { loadMediaSources } from '@/lib/media';
import { createChecks } from '@/lib/channel-create';
import { CreateInChannelCard } from '@/components/publication/CreateInChannelCard';
import { ChannelStatusCard } from '@/components/publication/ChannelStatusCard';
import { FlexCard } from '@/components/publication/FlexCard';
import { getChannelFlex } from '@/channels/flex';
import { relistInfo } from '@/lib/channel-status';
import { FACE_FIELDS, FACE_FIELD_LABEL, priceFaceText, SYNC_CHANGE_LABEL, type FaceField, type FaceValues } from '@/domain/channel-sync';
import { quantityText, type QuantityLine } from '@/domain/quantities';
import { QuantityEditor } from '@/components/publication/QuantityEditor';
import { WarrantyEditor } from '@/components/publication/WarrantyEditor';
import { warrantyLabel } from '@/domain/warranty';
import { RichTextView } from '@/components/ui/rich-text-view';
import { KnowledgeParts } from '@/components/products/KnowledgeParts';
import { loadKnowledge } from '@/lib/queries/research';
import { QaPanel } from '@/components/pipeline/qa/QaPanel';
import { loadQaStep } from '@/lib/publication-qa';
import { titleOrUntitled } from '@/domain/publication-title';
import { fieldLabel } from '@/domain/sync-log';
import { accountForTitle, requireAccount } from '@/lib/auth/account';
import { PublicationTasksCard } from '@/components/tasks/PublicationTasksCard';
import { NotesCard } from '@/components/pipeline/NotesCard';
import { listNotes } from '@/lib/publication-notes';
import { assignablePeople, tasksOfPublication } from '@/lib/tasks';
import { followsStockOf, managedNote, plannedText, plansFor } from '@/lib/stock-plan';
import { FollowStockSwitch } from '@/components/publication/FollowStockSwitch';
import { UnitsPerSaleBlock } from '@/components/publication/UnitsPerSaleBlock';
import { SharedPhotosNote } from '@/components/publication/SharedPhotosNote';
import { PublicationFactsRow } from '@/components/publication/PublicationFactsRow';
import { MeasurePickerCard } from '@/components/publication/MeasurePickerCard';
import { measurePickerNeeded } from '@/domain/measure-picker';
import { loadMeasureChoice } from '@/lib/publication-measure';
import { loadPublicationFacts } from '@/lib/publication-facts';
import { can } from '@/domain/access';
import { formatDateTime, plural } from '@/lib/format';
import { loadPublicationFaces, type PublicationFaces } from '@/lib/queries/publication-faces';
import { FamilyMembersRow } from '@/components/families/FamilyMembersRow';
import { familyOf } from '@/lib/families';
import { loadSaleOptions } from '@/lib/sale-options';
import { SaleOptionsCard } from '@/components/sale-options/SaleOptionsCard';
import { OptionTableCard } from '@/components/pipeline/price/OptionTableCard';
import { PublicationPromotions } from '@/components/publication/PublicationPromotions';
import { PublicationPromoBlock } from '@/components/promo/PublicationPromoBlock';
import { loadPromoPanelOf } from '@/lib/promo/panel';
import { campaignMarginFor, loadPriceStep } from '@/lib/pricing';

export const dynamic = 'force-dynamic';
// Subir al canal hace varios pedidos y vuelve a leer la publicación, y generar
// una propuesta con IA puede tardar más de un minuto.
export const maxDuration = 300;

export async function generateMetadata({ params }: { params: Promise<{ cuenta: string }> }) {
  const { cuenta } = await params;
  const account = await accountForTitle(cuenta);
  return { title: account ? `Publicación · ${account.name}` : 'Publicación' };
}

type State = PublicationFaces['states'][FaceField];

// El ícono de cada dato de la publicación.
const FIELD_ICON: Record<FaceField, ReactNode> = {
  title: <Type />,
  description: <AlignLeft />,
  attributes: <ListChecks />,
  photos: <Camera />,
  price: <Tag />,
  installments: <CreditCard />,
  discount: <Percent />,
  quantity: <Boxes />,
  warranty: <ShieldCheck />,
};

// Los datos cortos: en la vista del canal van como filas que llevan a cambiarlos.
const SHORT_FIELDS: FaceField[] = ['price', 'installments', 'discount', 'quantity', 'warranty'];

const STATE: Record<State, { label: string; variant: 'secondary' | 'destructive' | 'outline' }> = {
  same: { label: 'Igual en los dos lados', variant: 'outline' },
  draft: { label: 'Cambio sin subir', variant: 'secondary' },
  choose: { label: 'Para elegir', variant: 'destructive' },
  incoming: { label: 'Llegó un cambio', variant: 'outline' },
  unread: { label: 'Sin leer del canal', variant: 'outline' },
};

/** Si la cantidad se puede cambiar acá, o por qué no. */
function quantityReason(externalId: string | null, stockInChannel: boolean, lines: QuantityLine[] | null, channelName: string): true | string {
  if (!externalId) return `La cantidad se carga al crear la publicación en ${channelName}.`;
  if (stockInChannel) return `El stock lo maneja ${channelName}, por ejemplo porque está en Full: no se cambia desde la app.`;
  if (!lines) return `Todavía no se leyó la cantidad de ${channelName}.`;
  return true;
}

/** Un dato como texto: los datos de catálogo, uno por línea. */
function asText(values: FaceValues, field: FaceField): string {
  if (field === 'attributes') return values.attributes.map((a) => `${a.name}: ${a.value}`).join('\n');
  if (field === 'photos') return '';
  if (field === 'price' || field === 'installments' || field === 'discount') return priceFaceText(field, values[field]);
  if (field === 'quantity') return quantityText(values.quantity);
  if (field === 'warranty') return values.warranty ? warrantyLabel(values.warranty) : '';
  return values[field] ?? '';
}

/** El usuario de quien preguntó, que lleva a todas sus preguntas. */
function BuyerName({ b, accountSlug }: { b: BuyerFacts | undefined; accountSlug: string }) {
  if (!b) return null;
  return (
    <Link href={`/a/${accountSlug}/preguntas?comprador=${encodeURIComponent(b.buyerId)}`} className="text-xs text-muted-foreground underline-offset-4 hover:underline">
      {b.nickname ?? `Comprador ${b.buyerId}`}
      {b.purchases > 0 ? ` · ${b.purchases === 1 ? 'compró una vez' : `compró ${b.purchases} veces`}` : ''}
    </Link>
  );
}

// Lo que tarda como mucho en pedir las visitas al abrir la publicación.
const VISITS_NOW_MS = 6000;

/** Pide al canal las visitas por día si todavía no se leyeron. Devuelve el motivo si el canal las rechazó. */
async function visitsNow(accountId: string, publicationId: string): Promise<string | null> {
  const p = await prisma.publication.findFirst({ where: { id: publicationId, product: { accountId } }, select: { externalId: true, visitsReadAt: true } });
  if (!p?.externalId || p.visitsReadAt) return null;
  try {
    const r = await readAllVisits(prisma, { budgetMs: VISITS_NOW_MS, accountId, publicationIds: [publicationId] });
    return r.failed[0]?.message ?? null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

export default async function PublicationPage({
  params,
  searchParams,
}: {
  params: Promise<{ cuenta: string; id: string }>;
  searchParams: Promise<{ cara?: string }>;
}) {
  const [{ cuenta, id }, { cara }] = await Promise.all([params, searchParams]);
  const { user, account } = await requireAccount(cuenta, 'publicaciones');
  const [data, media, { v: visits, error: visitsError }, sales] = await Promise.all([
    loadPublicationFaces(account.id, id),
    // Antes, las imágenes subidas a mano a la carpeta Imágenes con texto del Drive.
    syncDriveTextImagesFor(prisma, { accountId: account.id, publicationId: id })
      .then(() => loadMediaSources(prisma, account.id, id))
      .catch(() => null),
    // Si todavía no tiene las visitas por día, se piden ahora al canal.
    visitsNow(account.id, id).then((error) => loadVisits(prisma, id).then((v) => ({ v, error })).catch(() => ({ v: null, error }))),
    // El historial de ventas, solo para quien ve Ventas.
    can(user.access, 'ventas', 'read') ? salesHistory(prisma, account.id, [id]).catch(() => null) : null,
  ]);
  // Sin publicar: lo que hace falta para crearla en el canal.
  const create = data && !data.publication.externalId ? await createChecks(prisma, { accountId: account.id, publicationId: id }) : null;
  // Finalizada: lo que hace falta para republicarla.
  const relist = data?.publication.channelStatus === 'CLOSED' ? await relistInfo(prisma, { accountId: account.id, publicationId: id }) : null;
  if (!data) notFound();

  const { publication: p, channelName, app, channel, states, summary, copy } = data;
  const tz = account.timezone;
  const base = `/a/${account.slug}/publicaciones/${p.id}`;
  const pending = summary.draft.length + summary.choose.length;
  const face = cara === 'canal' || cara === 'borrador' || cara === 'historial' ? cara : pending > 0 || !p.externalId ? 'borrador' : 'canal';
  const title = titleOrUntitled(p.title);
  const channelOf = channelInfo(p.store.channel.kind, p.store.channel.name);
  const productHref = `/a/${account.slug}/productos/${p.product.id}`;
  // Las otras publicaciones del mismo producto, para pasar de una a otra.
  const canTask = can(user.access, 'tareas', 'write');
  // El simulador de precio usa el permiso del Pipeline.
  const canSimulate = can(user.access, 'pipeline', 'read');
  // Para Promociones, abajo del precio en las dos caras: el margen de las campañas sale del paso Precio.
  const priceStep = face !== 'historial' && p.externalId && copy ? await loadPriceStep(prisma, account.id, p.id).catch(() => null) : null;
  const { margin: campaignMargin } = campaignMarginFor(priceStep, p.id);
  const promotions =
    p.externalId && copy ? (
      <PublicationPromotions
        accountSlug={account.slug}
        // Las medidas que comparten su precio: sumarse a una campaña va para todas, y se ven las demás de la familia.
        publicationIds={priceStep?.groups.find((g) => g.publicationIds.includes(p.id))?.publicationIds ?? [p.id]}
        mode="now"
        channelName={channelName}
        channelListPrice={copy.price === null ? null : Number(copy.price)}
        range={priceStep?.discountRange ?? null}
        margin={campaignMargin}
        timeZone={tz}
      />
    ) : null;
  // El bloque Promociones: las etiquetas del producto y el almanaque de esta forma de cobro.
  const promoPanel = face !== 'historial' && can(user.access, 'promociones', 'read') ? await loadPromoPanelOf(prisma, account.id, p.id).catch(() => null) : null;
  const compat = face !== 'historial' ? await loadCompatibilityView(prisma, account.id, p.id) : null;
  const [others, history, knowledge, qa, tasks, people, stockPlans, factsOf, family, covers, notes, measureChoice] = await Promise.all([
    prisma.publication.findMany({
      where: { productId: p.product.id, id: { not: p.id } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, title: true, externalId: true, store: { select: { name: true } } },
    }),
    // El puntaje y el historial: solo en su pestaña.
    face === 'historial'
      ? Promise.all([getProduct(account.id, p.product.id), loadRulesByChannel(account.id)]).then(([product, rules]) => {
          const pub = product?.publications.find((x) => x.id === p.id);
          return product && pub ? { product, pub, rules: rules.get(pub.store.channelId) ?? [] } : null;
        })
      : Promise.resolve(null),
    // Lo que sabe la tienda: es del producto y la publicación lo hereda.
    loadKnowledge(prisma, p.product.id),
    // Preguntas y respuestas: es de la publicación.
    face !== 'historial' ? loadQaStep(prisma, { accountId: account.id, publicationId: p.id }) : Promise.resolve(null),
    face !== 'historial' ? tasksOfPublication(prisma, { publicationId: p.id, viewer: user, timeZone: account.timezone }) : Promise.resolve([]),
    face !== 'historial' ? assignablePeople(prisma, account.id) : Promise.resolve([]),
    // Si la cantidad sale del stock del producto.
    plansFor(prisma, [p.id]),
    // El código, las medidas y la respuesta automática, para el encabezado.
    loadPublicationFacts(prisma, [p.id]),
    // Las demás medidas de su familia, que se trabajan juntas.
    familyOf(prisma, p.id),
    // La portada del producto, si la publicación no tiene fotos leídas del canal.
    productCovers([p.product.id]),
    // Las notas del equipo, de la familia.
    face !== 'historial' ? listNotes(prisma, { accountId: account.id, publicationId: p.id }) : Promise.resolve([]),
    // La medida que vende, si su SKU en el canal no la dice.
    face !== 'historial' && p.externalId ? loadMeasureChoice(prisma, { accountId: account.id, publicationId: p.id }) : Promise.resolve(null),
  ]);
  const facts = factsOf.get(p.id) ?? null;
  const stockPlan = stockPlans.get(p.id) ?? null;
  // La misma medida en otras publicaciones del canal, con otra forma de cobro.
  const saleOptions = await loadSaleOptions(prisma, p.id);
  const pushable = summary.draft.filter((f) => data.publishable.includes(f));

  return (
    <>
      <PageHeader staticOnMobile>
        <div className="space-y-3">
          <Breadcrumb
            items={[
              { label: account.name, href: `/a/${account.slug}/pipeline` },
              { label: 'Productos', href: `/a/${account.slug}/productos` },
              { label: p.product.name, href: productHref },
              { label: title },
            ]}
          />
          <EntityHero
            photo={{ src: firstPhoto(copy?.photos) ?? covers.get(p.product.id) ?? null, alt: title }}
            label={<EntityLabel kind="publication" channelName={channelName} accent={channelOf.accent} />}
            title={title}
            meta={`${p.store.name} · ${codeOrUnpublished(p.externalId)}`}
            // Las etiquetas van en la misma línea que la seña, así el encabezado ocupa menos.
            badges={
              <>
                {facts ? <PublicationFactsRow facts={facts} hideMeasures className="contents" /> : null}
                <PipelineBadge state={p} />
                {copy && !data.missing && pending === 0 ? <Badge variant="outline">Al día con {channelName}</Badge> : null}
                {summary.draft.length > 0 ? <Badge variant="secondary">Borrador</Badge> : null}
                {summary.choose.length > 0 ? <Badge variant="destructive">Para elegir</Badge> : null}
                {summary.rejected.length > 0 ? <Badge variant="destructive">Rechazada</Badge> : null}
              </>
            }
            actions={
              <>
                <Button size="sm" variant="outline" asChild className="max-w-full">
                  <Link href={productHref} title={`Abrir el producto: ${p.product.name}`}>
                    <Package />
                    <span className="truncate">{p.product.name}</span>
                  </Link>
                </Button>
                {p.url ? (
                  <Button size="sm" variant="outline" asChild>
                    <a href={p.url} target="_blank" rel="noreferrer">
                      <ExternalLink />
                      Ver en {channelName}
                    </a>
                  </Button>
                ) : null}
                {p.pipelineStatus === 'IN_PIPELINE' ? (
                  <Button size="sm" variant="outline" asChild>
                    <Link href={`/a/${account.slug}/pipeline/${p.id}`}>
                      <KanbanSquare />
                      Abrir su paso
                    </Link>
                  </Button>
                ) : null}
                {data.canRead ? <ReadOneButton accountSlug={account.slug} publicationId={p.id} channelName={channelName} /> : null}
              </>
            }
          />
        </div>
      </PageHeader>

      <PageBody>
        {/* Fuera del encabezado fijo: la medida que vende, su familia y las otras publicaciones del producto. */}
        {facts && facts.measures.kind !== 'none' ? <InfoStrip icon={<Ruler />}>{measuresText(facts.measures)}</InfoStrip> : null}
        {family ? <FamilyMembersRow members={family.members} accountSlug={account.slug} channelName={data.channelName} currentId={p.id} /> : null}
        {saleOptions ? <SaleOptionsCard accountSlug={account.slug} publicationId={p.id} channelName={data.channelName} data={saleOptions} /> : null}
        {p.externalId ? <OptionTableCard accountSlug={account.slug} publicationId={p.id} /> : null}
        {others.length > 0 ? (
          <nav aria-label="Las otras publicaciones del producto" className="divide-y overflow-hidden rounded-2xl border bg-card shadow-card">
            {others.slice(0, 3).map((o) => (
              <NavRow
                key={o.id}
                href={`/a/${account.slug}/publicaciones/${o.id}`}
                icon={<Tag />}
                label={`Otra publicación · ${o.store.name} · ${codeOrUnpublished(o.externalId)}`}
                value={titleOrUntitled(o.title)}
              />
            ))}
            {others.length > 3 ? (
              <NavRow href={`${productHref}?seccion=publicaciones`} icon={<Info />} label="Del mismo producto" value={`${others.length - 3} publicaciones más`} />
            ) : null}
          </nav>
        ) : null}
        {p.externalId ? (
          <ChannelStatusCard accountSlug={account.slug} publicationId={p.id} status={p.channelStatus} needsFix={copy?.statusNeedsFix ?? false} reason={copy?.statusReason ?? null} channelName={channelName} relist={relist} />
        ) : null}
        {p.externalId && getChannelFlex(p.store.channel.kind) ? (
          <FlexCard accountSlug={account.slug} publicationId={p.id} channelName={channelName} flex={copy?.flex ?? null} familySize={family?.members.length ?? 0} />
        ) : null}

        {/* Las dos caras de la publicación, y su puntaje e historial. */}
        <TabLinks
          label="Cara de la publicación"
          items={(
            [
              ['canal', channelName, null],
              ['borrador', 'Borrador', pending],
              ['historial', 'Puntaje e historial', null],
            ] as const
          ).map(([key, label, count]) => ({ key, href: `${base}?cara=${key}`, label, active: face === key, count }))}
        />

        {face === 'historial' ? (
          history ? (
            <PublicationHistoryPanel
              accountSlug={account.slug}
              timeZone={tz}
              product={history.product}
              pub={history.pub}
              rules={history.rules}
              aiReady={isAiConfigured()}
              connected={p.store.connection?.status === 'ACTIVE'}
            />
          ) : null
        ) : face === 'borrador' ? (
          <>
            {create ? <CreateInChannelCard accountSlug={account.slug} publicationId={p.id} info={create} /> : null}
            {p.externalId ? (
              <div className="rounded-2xl border bg-card shadow-card px-4 py-3 text-sm">
                {data.missing ? (
                  <p>
                    {channelName} no la devuelve: puede estar borrada o ser de otra cuenta. Los cambios quedan en la app.
                  </p>
                ) : !copy ? (
                  <p>
                    Todavía no se leyó de {channelName}, así que no se sabe qué cambió. Leela para comparar.
                  </p>
                ) : pending === 0 ? (
                  <p>No hay cambios sin subir: lo que ves es lo mismo que está en {channelName}. Si cambiás algo acá, queda en el borrador hasta que lo subas.</p>
                ) : (
                  <div className="space-y-3">
                    <p>
                      {summary.draft.length > 0 ? `${plural(summary.draft.length, 'dato cambió', 'datos cambiaron')} en la app y todavía no está en ${channelName}. ` : ''}
                      {summary.choose.length > 0 ? `${plural(summary.choose.length, 'dato cambió', 'datos cambiaron')} en los dos lados: elegí cuál queda.` : ''}
                    </p>
                    {/* También con solo datos para elegir: así no se pierde lo que dijo la última subida. */}
                    <DraftBar
                      accountSlug={account.slug}
                      publicationId={p.id}
                      channelName={channelName}
                      canPush={!data.pushBlocked && pushable.length > 0}
                      canDiscard={summary.draft.length > 0}
                    />
                  </div>
                )}
              </div>
            ) : null}

            {FACE_FIELDS.map((field) => {
              const state = states[field];
              // La cantidad y la garantía que no se cambiaron en la app son las del canal.
              const quantities = app.quantity ?? channel?.quantity ?? null;
              const warranty = app.warranty ?? channel?.warranty ?? null;
              const editable =
                field === 'attributes' && !data.catalog
                  ? `${channelName} todavía no tiene datos de catálogo en la app.`
                  : field === 'title' && data.titleLock.locked && p.title?.trim()
                    ? 'El título está bloqueado porque la publicación tiene ventas: se decide en el paso Título.'
                    : field === 'price'
                      ? 'El precio se decide en el paso Precio.'
                      : field === 'installments'
                        ? 'Las cuotas se deciden en el paso Precio.'
                        : field === 'discount'
                          ? 'El descuento se decide en el paso Precio.'
                          : field === 'quantity'
                            ? stockPlan?.managed
                              ? managedNote(stockPlan, channelName)
                              : quantityReason(p.externalId, copy?.stockInChannel ?? false, quantities, channelName)
                            : (true as const);
              const card = (
                <SectionCard
                  key={field}
                  id={`campo-${field}`}
                  title={FACE_FIELD_LABEL[field]}
                  icon={FIELD_ICON[field]}
                  action={state === 'unread' && !p.externalId ? null : <Badge variant={STATE[state].variant}>{STATE[state].label}</Badge>}
                >
                  <SectionBody>
                    {field === 'quantity' && p.externalId ? (
                      <FollowStockSwitch accountSlug={account.slug} publicationId={p.id} on={followsStockOf(stockPlan)} />
                    ) : null}
                    {field === 'quantity' ? <UnitsPerSaleBlock accountSlug={account.slug} publicationId={p.id} /> : null}
                    {field === 'photos' && media ? <SharedPhotosNote sources={media} /> : null}
                    {field === 'price' && canSimulate ? (
                      <Button size="sm" variant="outline" asChild>
                        <a href={`/a/${account.slug}/simulador-precio?publicacion=${p.id}`} target="_blank" rel="noreferrer">
                          <Calculator />
                          Abrir en el simulador
                        </a>
                      </Button>
                    ) : null}
                    {field === 'attributes' && data.categoryMismatch ? (
                      <p className="text-sm text-muted-foreground">
                        En la app la categoría es {data.categoryMismatch.app} y en {channelName} es {data.categoryMismatch.channel}. Los datos se
                        suben a los campos de la categoría de {channelName}.
                      </p>
                    ) : null}
                    <DraftField
                      accountSlug={account.slug}
                      publicationId={p.id}
                      field={field}
                      state={state}
                      value={
                        field === 'quantity'
                          ? stockPlan?.managed
                            ? plannedText(stockPlan)
                            : quantityText(quantities)
                          : field === 'warranty'
                            ? warranty
                              ? warrantyLabel(warranty)
                              : ''
                            : asText(app, field)
                      }
                      channelValue={channel ? asText(channel, field) : null}
                      channelName={channelName}
                      editable={editable}
                      pushBlocked={data.pushBlocked}
                      rejection={summary.rejected.find((r) => r.field === field)?.message ?? null}
                      editor={
                        field === 'attributes' && data.catalog ? (
                          <CatalogCard accountSlug={account.slug} publicationId={p.id} data={data.catalog} bare />
                        ) : field === 'photos' && media ? (
                          <MediaOrganizer accountSlug={account.slug} publicationId={p.id} sources={media} />
                        ) : field === 'warranty' ? (
                          <WarrantyEditor
                            accountSlug={account.slug}
                            target={{ kind: 'publication', publicationId: p.id }}
                            initial={warranty}
                            channelName={channelName}
                            canClear={app.warranty !== null}
                          />
                        ) : field === 'quantity' && quantities ? (
                          <QuantityEditor
                            accountSlug={account.slug}
                            publicationId={p.id}
                            lines={quantities}
                            channelLines={channel?.quantity ?? null}
                            channelName={channelName}
                          />
                        ) : undefined
                      }
                      diff={field === 'attributes' ? data.attributeDiff : null}
                      display={field === 'photos' && media ? <PhotoStrip items={media.current} /> : undefined}
                      channelDisplay={field === 'photos' && media ? <PhotoStrip items={media.available.channel} /> : undefined}
                    />
                  </SectionBody>
                </SectionCard>
              );
              // Promociones, junto al precio.
              return field === 'price' ? (
                <Fragment key={field}>
                  {card}
                  {promotions}
                </Fragment>
              ) : (
                card
              );
            })}
          </>
        ) : !copy ? (
          <SectionCard title={`En ${channelName}`}>
            <SectionBody>
              <p className="text-sm text-muted-foreground">
                {p.externalId
                  ? `Todavía no se leyó de ${channelName}. Se lee sola cada hora, o ahora con el botón Leer de ${channelName}.`
                  : `Todavía no está publicada en ${channelName}.`}
              </p>
            </SectionBody>
          </SectionCard>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              Así está en {channelName}, según la lectura del {formatDateTime(copy.readAt, tz)}.
              {data.missing ? ` En la última lectura ${channelName} no la devolvió.` : ''}
            </p>
            <SectionCard title={FACE_FIELD_LABEL.title} icon={FIELD_ICON.title}>
              <SectionBody>
                <FaceValue field="title" value={channel ? asText(channel, 'title') : ''} />
              </SectionBody>
            </SectionCard>
            <SectionCard title={FACE_FIELD_LABEL.photos} icon={FIELD_ICON.photos}>
              <SectionBody>
                <PhotoStrip items={media?.available.channel ?? []} />
              </SectionBody>
            </SectionCard>
            {/* Los datos cortos, en filas que llevan a cambiarlos en el borrador. */}
            <div className="divide-y overflow-hidden rounded-2xl border bg-card shadow-card">
              {SHORT_FIELDS.map((field) => (
                <NavRow
                  key={field}
                  href={`${base}?cara=borrador#campo-${field}`}
                  icon={FIELD_ICON[field]}
                  label={FACE_FIELD_LABEL[field]}
                  value={(channel ? asText(channel, field) : '').split('\n').join(' · ') || 'Sin dato'}
                />
              ))}
            </div>
            {promotions}
            {(['description', 'attributes'] as const).map((field) => (
              <CollapsibleCard key={field} title={FACE_FIELD_LABEL[field]} icon={FIELD_ICON[field]}>
                <SectionBody>
                  <FaceValue field={field} value={channel ? asText(channel, field) : ''} />
                </SectionBody>
              </CollapsibleCard>
            ))}
            <SectionCard title="Lo demás" icon={<Info />}>
              <SectionBody>
                <dl className="grid gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[10rem_1fr]">
                  <dt className="text-muted-foreground">Estado</dt>
                  <dd>
                    <ChannelStatusBadge status={copy.status} />
                  </dd>
                  <dt className="text-muted-foreground">Video</dt>
                  <dd>{copy.hasVideo ? 'Sí' : 'No'}</dd>
                </dl>
              </SectionBody>
            </SectionCard>
          </>
        )}

        {face !== 'historial' ? (
          <>
        {compat && (compat.fichaLines > 0 || compat.loaded > 0) ? (
          <SectionCard
            title={`Compatibles en ${compat.channelName}`}
            description={`Los vehículos que tiene cargados en ${compat.channelName}, comparados con la ficha. Para subir cambios, andá al paso Compatibilidades del pipeline.`}
            action={
              <div className="flex flex-col items-end gap-2">
                {compat.published ? <AuditCompatibilitiesButton accountSlug={account.slug} publicationId={p.id} channelName={compat.channelName} /> : null}
                <Link href={`/a/${account.slug}/pipeline/${p.id}?paso=compatibilidades`} className="text-xs font-medium underline-offset-4 hover:underline">
                  Ir al paso Compatibilidades
                </Link>
              </div>
            }
            collapsible
          >
            <SectionBody>
              <LoadedCompatibilities data={loadedCompatibilitiesData(compat, tz)} fichaHref={`${productHref}?seccion=compatibilidades`} />
            </SectionBody>
          </SectionCard>
        ) : null}
        {measureChoice && measurePickerNeeded(measureChoice) ? <MeasurePickerCard accountSlug={account.slug} publicationId={p.id} choice={measureChoice} /> : null}
        <NotesCard
          accountSlug={account.slug}
          publicationId={p.id}
          notes={notes}
          people={people}
          timeZone={tz}
          family={(family?.members.length ?? 0) > 1}
          task={{ meId: user.id, canCreate: canTask, publication: { id: p.id, title, externalId: p.externalId } }}
        />
        <PublicationTasksCard
          accountSlug={account.slug}
          publication={{ id: p.id, title, externalId: p.externalId }}
          tasks={tasks}
          people={people}
          meId={user.id}
          canCreate={canTask}
          timeZone={tz}
        />

        <SectionCard
          title="Lo que sabe la tienda"
          description={`Es del producto${others.length > 0 ? ` y lo comparten sus ${others.length + 1} publicaciones` : ''}. Lo usan las respuestas a los compradores y la descripción.`}
          action={
            <Link href={`${productHref}?seccion=investigacion`} className="text-xs font-medium underline-offset-4 hover:underline">
              Editar en Investigación
            </Link>
          }
        >
          <SectionBody>
            <RichTextView html={knowledge.own} empty="Todavía no se cargó nada." />
            <KnowledgeParts accountSlug={account.slug} parts={knowledge.parts} />
          </SectionBody>
        </SectionCard>

        {qa ? (
          <QaPanel
            variant="publication"
            accountSlug={account.slug}
            publicationId={p.id}
            data={qa}
            aiReady={isAiConfigured()}
            timeZone={tz}
            knowledgeHref={`${productHref}?seccion=investigacion`}
            stepHref={`/a/${account.slug}/pipeline/${p.id}?paso=preguntas`}
          />
        ) : null}

        {p.externalId ? <VisitsCard visits={visits} error={visitsError} channelName={channelName} timeZone={tz} /> : null}
        {promoPanel ? <PublicationPromoBlock accountSlug={account.slug} timeZone={tz} publicationId={p.id} data={promoPanel} /> : null}
        {sales ? <SalesHistoryCard accountSlug={account.slug} history={sales} timeZone={tz} of="esta publicación" search={p.externalId} /> : null}

        <SectionCard
          title="Preguntas de los compradores"
          count={p._count.buyerQuestions}
          description={`Las que llegaron de ${channelName}, lo más nuevo primero.`}
          action={
            p._count.buyerQuestions > 0 ? (
              <Link href={`/a/${account.slug}/preguntas?publicacion=${p.id}`} className="text-xs font-medium underline-offset-4 hover:underline">
                Ver todas
              </Link>
            ) : null
          }
        >
          {p.buyerQuestions.length > 0 ? (
            <ul className="divide-y text-sm">
              {p.buyerQuestions.map((q) => (
                <li key={q.id} className="space-y-1 px-4 py-2.5">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="tabular-nums text-xs text-muted-foreground">{formatDateTime(q.askedAt, tz)}</span>
                    {q.status === 'UNANSWERED' ? <Badge variant="alert">Sin responder</Badge> : null}
                    {q.buyerId ? <BuyerName b={data.buyers.get(buyerKey(q.storeId, q.buyerId))} accountSlug={account.slug} /> : null}
                  </div>
                  <p className="whitespace-pre-line break-words font-medium">{q.text || 'El canal ocultó el texto de esta pregunta.'}</p>
                  {q.answer ? <p className="whitespace-pre-line break-words text-muted-foreground">{q.answer}</p> : null}
                </li>
              ))}
            </ul>
          ) : (
            <SectionBody>
              <p className="text-sm text-muted-foreground">Todavía no llegó ninguna pregunta.</p>
            </SectionBody>
          )}
        </SectionCard>

          </>
        ) : null}

        {face === 'historial' ? (
          <>
        <SectionCard
          title="Historial con el canal"
          description="Lo que llegó del canal, lo que se subió y lo que se eligió, lo más nuevo primero."
          action={
            p.syncChanges.length > 0 ? (
              <Link href={`/a/${account.slug}/registro?publicacion=${p.id}`} className="text-xs font-medium underline-offset-4 hover:underline">
                Ver con el antes y el después
              </Link>
            ) : null
          }
        >
          {p.syncChanges.length > 0 ? (
            <ul className="divide-y text-sm">
              {p.syncChanges.map((c) => (
                <li key={c.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-4 py-2.5">
                  <span className="tabular-nums text-xs text-muted-foreground">{formatDateTime(c.createdAt, tz)}</span>
                  <span className="font-medium">{fieldLabel(c.field)}</span>
                  <span className="text-muted-foreground">
                    {SYNC_CHANGE_LABEL[c.kind]}
                    {c.user ? `, ${c.user.name}` : ''}
                  </span>
                  {c.message ? <span className="basis-full text-xs text-muted-foreground">{c.message}</span> : null}
                </li>
              ))}
            </ul>
          ) : (
            <SectionBody>
              <p className="text-sm text-muted-foreground">Todavía no hay nada.</p>
            </SectionBody>
          )}
        </SectionCard>
          </>
        ) : null}
      </PageBody>
    </>
  );
}
