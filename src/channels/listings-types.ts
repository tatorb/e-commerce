import type { ChannelStatus } from '@/generated/prisma/enums';
import type { ChannelFamily } from '@/domain/families';
import type { ChannelVariation } from '@/domain/media';
import type { Warranty } from '@/domain/warranty';

export type { ChannelFamily };

// Leer las publicaciones de una tienda desde su canal, con la cuenta
// conectada. Cada canal lo resuelve en src/channels/<canal>/; el importador
// convierte lo leído en filas, como las de una planilla. Solo corre en el
// servidor.

export type ListingStatus = 'active' | 'paused' | 'closed';
export const LISTING_STATUSES: ListingStatus[] = ['active', 'paused', 'closed'];

// De a cuántas se leen por pedido desde la pantalla.
export const LISTINGS_BATCH = 20;

/** Una publicación tal como la informa el canal, sin el formato del canal. */
export type ChannelListing = {
  externalId: string;
  url: string | null;
  title: string | null;
  description: string | null;
  // Precio público, sin el descuento.
  price: number | null;
  // Las cuotas: 0 sin cuotas, 1 la cuota promocionada, o la cantidad sin interés. Null si el canal no lo informa.
  installments: number | null;
  // El descuento sobre el precio público, en %. 0 sin descuento; null si no se sabe.
  discount: number | null;
  status: ChannelStatus;
  // Por qué está en ese estado, en palabras. Null: sin motivo informado.
  statusReason?: string | null;
  // El canal pide corregirla para volver a activarla.
  statusNeedsFix?: boolean;
  // El canal la frenó por sus políticas.
  statusBlocked?: boolean;
  // La finalizó el canal por sus políticas, no la tienda.
  closedByChannel?: boolean;
  // El motivo de la moderación en palabras del canal. Sin el campo, no se consultó: queda el que había.
  moderationReason?: string | null;
  // Vendidos desde que se publicó.
  sold: number | null;
  // La cantidad disponible, en total; la de cada medida va en variations.
  quantity: number | null;
  // El canal maneja el stock, como en Full: la cantidad no se puede cambiar desde la app.
  stockInChannel: boolean;
  // Si ofrece Envíos Flex. Null: el canal no lo dice. Sin el campo, no se leyó.
  flex?: boolean | null;
  visits90d: number | null;
  photos: string[];
  // El código de cada foto en el canal, en el mismo orden, si lo informa.
  photoIds?: string[];
  hasVideo: boolean;
  // Calidad según el canal, de 0 a 100.
  quality: number | null;
  categoryId: string | null;
  categoryName: string | null;
  brand: string | null;
  partNumber: string | null;
  origin: string | null;
  skus: string[];
  // La medida de cada variante, cuando el canal las tiene.
  measures: { sku: string; measure: string }[];
  // Cada variante con el código de sus fotos, aunque no tenga SKU o medida.
  variations: ChannelVariation[];
  // Los demás datos de la ficha del canal. multiple: vino con varios valores.
  attributes: { id: string; name: string; value: string; multiple?: boolean }[];
  // Cuántos datos de la ficha del canal tiene cargados, contando marca y SKU.
  attributeCount: number;
  // Cuándo cambió por última vez en el canal, si lo informa.
  updatedAt: string | null;
  // El producto del canal al que pertenece, cuando el canal agrupa varias
  // publicaciones en un producto que es dueño de las fotos y los datos.
  channelProductId?: string | null;
  // El nombre de la familia, cuando el canal agrupa las medidas en una
  // familia: es el título que comparten todas.
  channelFamilyName?: string | null;
  // El empaque que calcula el canal para el producto (en Mercado Libre, "Empaque de fábrica"), en cm y g. Null si no lo informa.
  factoryPackage?: ChannelPackage | null;
  // La garantía: sin garantía, type none. Sin el dato, el canal no la informa.
  warranty?: Warranty | null;
};

export interface ChannelListings {
  /** Cuántas hay de cada estado. */
  countByStatus(accessToken: string, userId: string): Promise<Record<ListingStatus, number>>;
  /** Los códigos de las publicaciones con esos estados. */
  listIds(accessToken: string, userId: string, statuses: ListingStatus[]): Promise<string[]>;
  /**
   * Hasta LISTINGS_BATCH publicaciones propias; las que no vinieron o son de
   * otra cuenta, en missing. Con description, la descripción se pide solo para
   * las que dice que sí.
   */
  readListings(
    accessToken: string,
    userId: string,
    ids: string[],
    opts?: { description?: (listing: ChannelListing) => boolean },
  ): Promise<{ listings: ChannelListing[]; missing: string[] }>;
  /**
   * La familia de cada producto del canal (channelProductId), solo en los
   * canales que guardan cada medida aparte. Un producto sin familia queda en
   * null; uno que no se pudo leer no está, para probar de nuevo otro día.
   */
  readFamilies?(accessToken: string, userId: string, channelProductIds: string[]): Promise<Map<string, ChannelFamily | null>>;
  /**
   * Las publicaciones vivas (activas o pausadas) de cada producto del canal
   * (channelProductId): las opciones de venta de esa medida. Un producto que no
   * se pudo leer no está.
   */
  listOptions?(accessToken: string, userId: string, channelProductIds: string[]): Promise<Map<string, string[]>>;
  /**
   * Las visitas de cada uno de los últimos días de una publicación, del más
   * viejo al de hoy, con la fecha como AAAA-MM-DD. Null si el canal no la tiene.
   */
  readDailyVisits?(accessToken: string, listingId: string, days: number): Promise<{ day: string; visits: number }[] | null>;
}

/** Las medidas de un paquete: alto, ancho y largo en cm, peso en g. */
export type ChannelPackage = { height: number; width: number; length: number; weight: number };
