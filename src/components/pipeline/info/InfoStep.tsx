import { SectionBody, SectionCard } from '@/components/ui/section-card';
import type { ProductOptions } from '@/lib/product-options';
import type { CatalogData } from '@/lib/catalog-data';
import type { ComboData } from '@/lib/queries/combos';
import { ComboItemsCard } from '@/components/products/ComboItemsCard';
import { InCombosCard } from '@/components/products/InCombosCard';
import type { ResearchData } from '@/lib/queries/research';
import type { TitleContext } from '@/lib/queries/title-step';
import { BuyerPainsCard } from './BuyerPainsCard';
import { CapturedMaterial } from './CapturedMaterial';
import { CatalogCard } from './CatalogCard';
import { InsurDataCard } from '@/components/insur/InsurDataCard';
import type { InsurProductRow } from '@/lib/insur';
import { ClarificationsCard } from './ClarificationsCard';
import { CompetitorsCard } from './CompetitorsCard';
import type { CompetitorRow } from './CompetitorsForm';
import { KnowledgeCard } from './KnowledgeCard';
import { KnowledgeParts } from '@/components/products/KnowledgeParts';
import { ManufacturerCard } from './ManufacturerCard';
import { ProductInfoForm } from './ProductInfoForm';
import { withSharedNote } from './SharedNote';
import { todayIn } from '@/domain/applications';
import { sharedText, storedCompetitor } from '@/domain/competitors';

// Una publicación de la competencia como la edita el formulario: punto de miles y coma decimal.
function competitorRow(c: TitleContext['competitors'][number]): CompetitorRow {
  const r = storedCompetitor(c);
  const decimal = (n: number | null) => (n === null ? '' : new Intl.NumberFormat('es-AR', { maximumFractionDigits: 2 }).format(n));
  return {
    url: r.url ?? '',
    title: r.title,
    soldQuantity: r.soldQuantity?.toString() ?? '',
    sellerName: r.sellerName ?? '',
    brand: r.brand ?? '',
    listPrice: decimal(r.listPrice),
    discountPct: r.discountPct === 0 ? '' : decimal(r.discountPct),
    installments: String(r.installments),
    freeShipping: r.freeShipping,
    pieces: r.pieces?.toString() ?? '',
    surveyedAt: r.surveyedAt ?? '',
    notes: r.notes ?? '',
  };
}

// Paso Información, en este orden: los datos de la ficha (y los del combo), lo
// del fabricante, lo que sabe la tienda, los datos de catálogo del canal, la competencia, los dolores
// del comprador, las aclaraciones para las imágenes y lo que se fue juntando
// en el paso Título. La ficha y la investigación son del producto: las
// comparten todas sus publicaciones, y las tarjetas lo avisan. Los datos de
// catálogo, la competencia y las preguntas propias son de la publicación.
export function InfoStep({
  accountSlug,
  timeZone,
  ctx,
  research,
  catalog,
  combo,
  driveReady,
  shippingCost,
  options,
  insur,
}: {
  accountSlug: string;
  timeZone: string;
  ctx: TitleContext;
  // Las listas fijas de la cuenta para el tipo y la marca.
  options: ProductOptions;
  research: ResearchData;
  catalog: CatalogData | null;
  combo: ComboData | null;
  driveReady: boolean;
  // El envío de los parámetros de precio, para el precio efectivo de la competencia.
  shippingCost: number;
  // Los datos del sistema de Insur del producto. Null si la cuenta no lo usa.
  insur: { rows: InsurProductRow[]; warnings: string[] } | null;
}) {
  const s = (v: string | null | undefined) => v ?? '';
  const p = ctx.product;
  const r = research.research;
  const publicationId = ctx.publication.id;
  return (
    <>
      <SectionCard
        title="Datos del producto"
        description={withSharedNote(
          `Vienen de la ficha maestra de «${p.name}». Revisalos y completá lo que falte: lo que guardes queda en la ficha.`,
          ctx.sharedWith,
        )}
      >
        <SectionBody>
          <ProductInfoForm
            accountSlug={accountSlug}
            publicationId={publicationId}
            options={options}
            initial={{
              productType: s(p.productType),
              brand: s(p.brand),
              partNumber: s(p.partNumber),
              line: s(p.line),
              origin: s(p.origin),
              variants: p.variants.map((v) => ({ id: v.id, measure: s(v.measure), sku: s(v.sku) })),
              compatibilities: p.compatibilities.map((c) => ({
                vehicleBrand: s(c.vehicleBrand),
                model: s(c.model),
                engine: s(c.engine),
                displacement: s(c.displacement),
                fuel: s(c.fuel),
                power: s(c.power),
                excludedVersions: s(c.excludedVersions),
                yearFrom: c.yearFrom?.toString() ?? '',
                yearTo: c.yearTo?.toString() ?? '',
                note: s(c.note),
              })),
            }}
          />
        </SectionBody>
      </SectionCard>
      {insur ? (
        <InsurDataCard
          data={insur}
          timeZone={timeZone}
          compatibilities={p.compatibilities.map((c) => [c.vehicleBrand, c.model, c.engine, c.displacement, c.fuel].filter(Boolean).join(' '))}
        />
      ) : null}
      {combo?.kind === 'COMBO' ? (
        <ComboItemsCard accountSlug={accountSlug} comboId={ctx.publication.productId} initial={combo.items} />
      ) : combo ? (
        <InCombosCard accountSlug={accountSlug} combos={combo.inCombos} />
      ) : null}
      <ManufacturerCard
        accountSlug={accountSlug}
        publicationId={publicationId}
        sharedWith={ctx.sharedWith}
        initial={{ site: s(r?.manufacturerSite), productUrl: s(r?.manufacturerProductUrl), text: s(r?.manufacturerText) }}
        files={research.files.map((f) => ({ id: f.id, kind: f.kind, name: f.name, size: f.size }))}
        driveReady={driveReady}
      />
      <KnowledgeCard
        accountSlug={accountSlug}
        target={{ publicationId }}
        sharedWith={ctx.sharedWith}
        initial={s(r?.storeKnowledge)}
        extra={<KnowledgeParts accountSlug={accountSlug} parts={research.knowledgeParts} />}
      />
      {catalog ? (
        <CatalogCard
          accountSlug={accountSlug}
          publicationId={publicationId}
          data={catalog}
        />
      ) : null}
      <CompetitorsCard
        accountSlug={accountSlug}
        publicationId={publicationId}
        initial={ctx.competitors.map(competitorRow)}
        today={todayIn(timeZone)}
        shippingCost={shippingCost}
        shared={sharedText(ctx.competitorsOwner)}
      />
      <BuyerPainsCard
        accountSlug={accountSlug}
        publicationId={publicationId}
        sharedWith={ctx.sharedWith}
        questions={{ own: s(ctx.publication.ownQuestions), competitors: s(r?.competitorQuestions) }}
        received={ctx.publication.receivedQuestions.map((q) => ({ id: q.id, text: q.text, answer: q.answer }))}
        channelName={ctx.channel.name}
        pains={research.pains.map((i) => ({ id: i.id, text: i.text }))}
        objections={research.objections.map((i) => ({ id: i.id, text: i.text }))}
      />
      <ClarificationsCard
        accountSlug={accountSlug}
        publicationId={publicationId}
        sharedWith={ctx.sharedWith}
        initial={s(r?.clarifications)}
      />
      <SectionCard title="Material capturado" description="Lo que se juntó en el paso Título, con su fecha." collapsible>
        <SectionBody>
          <CapturedMaterial captures={ctx.captures} positions={ctx.positions} timeZone={timeZone} />
        </SectionBody>
      </SectionCard>
    </>
  );
}
