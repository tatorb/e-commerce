import { mlGet, mlSend, MercadoLibreRequestError } from './http';

// Unir en Mercado Libre medidas que quedaron sueltas. En el modelo de producto
// de usuario, las medidas de una familia tienen el mismo nombre de familia y
// la misma característica de variante, con distinto valor. Si una se creó con
// la característica "Medida" y la otra con "Medidas", Mercado Libre las deja
// como dos familias de una sola variante. Acá se lee cómo está cada una y se
// prueba cambiarle el nombre a la característica.

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);

export type VariantAttribute = { id: string | null; name: string; value: string | null };

export type VariantInfo = {
  itemId: string;
  status: string | null;
  familyName: string | null;
  userProductId: string | null;
  familyId: string | null;
  // Las características que parecen la de variante: las que no son del formulario de la categoría, o se llaman como una medida.
  variant: VariantAttribute[];
  // Todas, para buscar la de la medida por su valor.
  attributes: VariantAttribute[];
};

/** Cómo está una publicación en Mercado Libre: su producto, su familia y su característica de variante. */
export async function readVariantInfo(accessToken: string, itemId: string): Promise<VariantInfo> {
  const item = await mlGet(`/items/${encodeURIComponent(itemId)}?include_attributes=all`, accessToken);
  const o = isObj(item) ? item : {};
  const userProductId = text(o.user_product_id);
  let familyId: string | null = null;
  if (userProductId) {
    try {
      const up = await mlGet(`/user-products/${encodeURIComponent(userProductId)}`, accessToken);
      familyId = isObj(up) ? text(up.family_id) : null;
    } catch {
      // Sin el producto no se sabe la familia: sigue sin ella.
    }
  }
  const attributes = Array.isArray(o.attributes) ? o.attributes.filter(isObj) : [];
  const all = attributes.map((a) => ({ id: text(a.id), name: text(a.name) ?? '', value: text(a.value_name) })).filter((a) => a.name);
  const variant = all
    .filter((a) => a.name && (!a.id || /^medidas?$/i.test(a.name) || /^(MEDIDA|MEDIDAS|SIZE)$/i.test(a.id ?? '')));
  return { itemId, status: text(o.status), familyName: text(o.family_name), userProductId, familyId, variant, attributes: all };
}

/** Lo que respondió Mercado Libre, tal cual, para entender un rechazo. */
function exact(e: unknown): string {
  if (e instanceof MercadoLibreRequestError) return `código ${e.status}: ${JSON.stringify(e.body ?? e.message).slice(0, 900)}`;
  return e instanceof Error ? e.message : String(e);
}

/**
 * Prueba cambiarle el nombre a la característica de variante: saca la vieja y
 * pone la nueva con el mismo valor. Devuelve lo que se mandó y, si Mercado
 * Libre no lo aceptó, su respuesta exacta.
 */
export async function renameVariant(
  accessToken: string,
  itemId: string,
  from: VariantAttribute,
  toName: string,
  value: string,
): Promise<{ ok: boolean; sent: unknown; error: string | null }> {
  const sent = {
    attributes: [
      { name: toName, value_name: value },
      // Para borrar una característica, Mercado Libre la pide con el valor vacío.
      from.id ? { id: from.id, value_id: null, value_name: null } : { name: from.name, value_id: null, value_name: null },
    ],
  };
  try {
    await mlSend('PUT', `/items/${encodeURIComponent(itemId)}`, accessToken, sent);
    return { ok: true, sent, error: null };
  } catch (e) {
    if (e instanceof MercadoLibreRequestError && (e.status === 401 || e.status === 429)) throw e;
    return { ok: false, sent, error: exact(e) };
  }
}
