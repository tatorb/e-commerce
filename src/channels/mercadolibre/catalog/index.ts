import { normalizeText, type CatalogCategory, type ChannelCatalog } from '@/domain/catalog-data';
import { familyBase } from '@/domain/titles';
import { ML_CATEGORIES } from './categories';
import { categoryFromApi, isMlaCategoryId } from './remote';
import { MercadoLibreRequestError, mlGet } from '../http';

// La categoría de Mercado Libre de cada familia de producto. La familia es el
// tipo de producto de la ficha. Las que no están acá, por ejemplo "Otros", se
// eligen a mano en la publicación.
const FAMILY_CATEGORY: Record<string, string> = {
  'Subconjunto (pistones + aros)': 'MLA373289',
  'Conjunto (con camisas)': 'MLA373289',
  'Kit de embrague': 'MLA373460',
  'Kit de distribución': 'MLA373298',
  'Juego de juntas / descarbonización': 'MLA458878',
  Camisas: 'MLA429225',
  Aros: 'MLA373288',
  Pistones: 'MLA47093',
  Cigüeñal: 'MLA61251',
  'Cojinetes de biela y bancada': 'MLA374967',
  Bielas: 'MLA47083',
  'Tapa de cilindros': 'MLA60937',
  'Válvulas, guías y botadores': 'MLA47123',
  'Bomba de aceite': 'MLA60626',
  'Bomba de agua': 'MLA60598',
  'Junta de tapa de cilindros': 'MLA458869',
  'Otras juntas': 'MLA373322',
};

const byFamily = new Map(Object.entries(FAMILY_CATEGORY).map(([family, id]) => [normalizeText(family), id]));
// Por si la familia está escrita sin la aclaración, por ejemplo "Subconjunto" o "Juego de juntas".
const byBase = new Map(
  Object.entries(FAMILY_CATEGORY).map(([family, id]) => [normalizeText(familyBase(family) ?? family), id]),
);
const byId = new Map(ML_CATEGORIES.map((c) => [c.id, c]));
// Las que se trajeron del canal y quedaron guardadas en la app: se suman con register.
const extra = new Map<string, CatalogCategory & { path?: string | null }>();
// Las de la lista fija con los campos de más que se leyeron del canal.
const merged = new Map<string, CatalogCategory>();
const familiesOf = new Map<string, string[]>();
for (const [family, id] of Object.entries(FAMILY_CATEGORY)) familiesOf.set(id, [...(familiesOf.get(id) ?? []), family]);

/** Para buscar palabras enteras: "subconjunto" no tiene que dar "conjunto". */
const words = (s: string) => ` ${normalizeText(s).replace(/[^a-z0-9]+/g, ' ').trim()} `;

/** Cuántas fotos acepta una publicación de la categoría, de lo que devuelve la API de categorías (settings.max_pictures_per_item). */
export function maxPicturesFromCategory(info: unknown): number | null {
  const settings = info && typeof info === 'object' ? (info as { settings?: unknown }).settings : null;
  const raw = settings && typeof settings === 'object' ? (settings as { max_pictures_per_item?: unknown }).max_pictures_per_item : null;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

export const mercadolibreCatalog: ChannelCatalog = {
  get categories() {
    return [...ML_CATEGORIES, ...[...extra.values()].filter((c) => !byId.has(c.id))].map((c) => ({ id: c.id, name: c.name }));
  },
  categoryForFamily(family) {
    if (!family?.trim()) return null;
    return byFamily.get(normalizeText(family)) ?? byBase.get(normalizeText(familyBase(family) ?? '')) ?? null;
  },
  familyForCategory(categoryId, title) {
    const families = familiesOf.get(categoryId) ?? [];
    if (families.length <= 1) return families[0] ?? null;
    const t = words(title ?? '');
    return families.find((f) => t.includes(words(familyBase(f) ?? f))) ?? families[0];
  },
  category: (id) => merged.get(id.toUpperCase()) ?? byId.get(id) ?? extra.get(id.toUpperCase()) ?? null,
  productFieldIds: { brand: 'BRAND', partNumber: 'PART_NUMBER', origin: 'ORIGIN' },
  register(category) {
    const fixed = byId.get(category.id.toUpperCase());
    if (!fixed) {
      extra.set(category.id.toUpperCase(), category);
      return;
    }
    // Una de la lista fija leída del canal: a sus campos se suman los que el canal acepta y la lista no tiene.
    const more = category.fields.filter((f) => !fixed.fields.some((x) => x.id === f.id)).map((f) => ({ ...f, extra: true }));
    if (more.length === 0) return;
    const tail = fixed.fields.filter((f) => f.sameInStore || /^SELLER_PACKAGE_/.test(f.id));
    merged.set(fixed.id, { ...fixed, fields: [...fixed.fields.filter((f) => !tail.includes(f)), ...more, ...tail] });
  },
  forget() {
    extra.clear();
    merged.clear();
  },
  async fetchCategory(id, accessToken) {
    if (!isMlaCategoryId(id)) return null;
    const code = id.trim().toUpperCase();
    let info: unknown;
    try {
      info = await mlGet(`/categories/${encodeURIComponent(code)}`, accessToken);
    } catch (e) {
      if (e instanceof MercadoLibreRequestError && (e.status === 404 || e.status === 400)) return null;
      throw e;
    }
    const attributes = await mlGet(`/categories/${encodeURIComponent(code)}/attributes`, accessToken);
    return categoryFromApi(code, info, attributes);
  },
  async fetchPictureLimit(id, accessToken) {
    if (!isMlaCategoryId(id)) return null;
    let info: unknown;
    try {
      info = await mlGet(`/categories/${encodeURIComponent(id.trim().toUpperCase())}`, accessToken);
    } catch (e) {
      if (e instanceof MercadoLibreRequestError && (e.status === 404 || e.status === 400)) return null;
      throw e;
    }
    return maxPicturesFromCategory(info);
  },
};
