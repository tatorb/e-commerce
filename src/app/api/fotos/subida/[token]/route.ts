import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { PhotoUploadError, receivePhotoUpload, UPLOAD_PART_BYTES } from '@/lib/photo-upload';

// Recibe una foto para un producto por un link de un solo uso (create_photo_upload
// en el MCP). No pide sesión: el link es la llave, vence a los 30 minutos y sirve
// para una sola imagen. Acepta pedidos de cualquier página, para poder mandarla
// con fetch desde el navegador.

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Content-Range',
  'Access-Control-Max-Age': '600',
  'Cache-Control': 'no-store',
};

const json = (status: number, body: Record<string, unknown>) => NextResponse.json(body, { status, headers: CORS });

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function PUT(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > UPLOAD_PART_BYTES) return json(413, { ok: false, error: 'Cada pedido puede traer hasta 4 MB. Una imagen más grande va en partes de 4 MB, con el encabezado Content-Range.' });
  let data: Uint8Array;
  try {
    data = new Uint8Array(await req.arrayBuffer());
  } catch {
    return json(400, { ok: false, error: 'No se pudo leer la imagen del pedido.' });
  }
  try {
    const r = await receivePhotoUpload(prisma, { token, type: req.headers.get('content-type') ?? '', range: req.headers.get('content-range'), data });
    if (!r.done) return json(202, { ok: true, llego: false, recibido: r.received, total: r.total, sigue_desde: r.received });
    return json(201, { ok: true, llego: true, tamano_bytes: r.photo!.size, clave: r.photo!.key, ancho: r.photo!.width, alto: r.photo!.height });
  } catch (e) {
    if (e instanceof PhotoUploadError) return json(e.status, { ok: false, error: e.message });
    console.error('[fotos/subida]', e);
    return json(500, { ok: false, error: 'Falló por un error de la app. Probá de nuevo.' });
  }
}
