import { z } from 'zod';
import { createPhotoUpload, discardUploadedPhoto, PhotoUploadError, photoUploadState, UPLOAD_MAX_BYTES, UPLOAD_PART_BYTES } from '@/lib/photo-upload';
import { McpToolError, accountArg, appLink, defineTool, publicationArg, resolveAccount, resolvePublication, type McpContext } from './tool';

// Subir una foto a un producto desde el navegador: la herramienta da un link de un solo uso y la imagen se manda
// con un PUT desde cualquier página. La misma herramienta dice después si llegó, y saca una de prueba.

const when = (d: Date, timeZone: string) => new Intl.DateTimeFormat('es-AR', { timeZone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);

const stateOut = (s: Awaited<ReturnType<typeof photoUploadState>>, timeZone: string) => ({
  subida: s.id,
  archivo: s.fileName,
  estado: s.state,
  llego: s.state === 'llegó',
  ...(s.state === 'llegó'
    ? { tamano_bytes: s.size, clave: `corregida:${s.photoEditId}`, ancho: s.width, alto: s.height, llego_el: when(s.usedAt!, timeZone), como_sigue: 'Aparece en get_publication_media, en para_elegir. Para ponerla en la publicación, set_publication_media con esa clave.' }
    : { vence: when(s.expiresAt, timeZone), ...(s.state === 'en_partes' ? { recibido_bytes: s.received, total_bytes: s.total } : {}) }),
  ...(s.lastError && s.state !== 'llegó' ? { ultimo_error: s.lastError } : {}),
});

/** Lo que se pega en la consola del navegador: manda el archivo elegido, entero o en partes. */
const snippet = (url: string) =>
  `const url = '${url}'; const input = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/jpeg,image/png' }); input.onchange = async () => { const f = input.files[0]; const part = ${UPLOAD_PART_BYTES}; let r; if (f.size <= part) r = await fetch(url, { method: 'PUT', headers: { 'Content-Type': f.type }, body: f }); else for (let a = 0; a < f.size; a += part) { const b = Math.min(a + part, f.size); r = await fetch(url, { method: 'PUT', headers: { 'Content-Type': f.type, 'Content-Range': \`bytes \${a}-\${b - 1}/\${f.size}\` }, body: f.slice(a, b) }); if (!r.ok) break; } console.log(r.status, await r.json()); }; input.click();`;

const createPhotoUploadTool = defineTool({
  name: 'create_photo_upload',
  section: ['pipeline', 'productos'],
  title: 'Subir una foto a un producto desde el navegador',
  description: `Da un link para subir una foto a un producto desde el navegador, sin pasar por la Mac. Con publicacion y nombre (el nombre del archivo, por ejemplo "Portada catálogo.jpg", terminado en .jpg, .jpeg o .png): devuelve url_de_subida, de un solo uso, que vence en 30 minutos y acepta un PUT con la imagen en el cuerpo y el encabezado Content-Type image/jpeg o image/png, desde cualquier página (con fetch desde la consola del navegador, por ejemplo). Hasta ${UPLOAD_MAX_BYTES / 1024 / 1024} MB: una imagen de hasta ${UPLOAD_PART_BYTES / 1024 / 1024} MB va en un solo PUT; una más grande va en partes de ${UPLOAD_PART_BYTES / 1024 / 1024} MB, cada una con Content-Range «bytes desde-hasta/total», al mismo link (para_pegar_en_la_consola ya lo hace solo: abre el selector de archivos y la manda). La respuesta del PUT trae llego, tamano_bytes y clave. La imagen queda como foto del producto, en su carpeta Originales del Drive, lista para usar tal cual como las corregidas, y aparece en get_publication_media, en para_elegir, con su clave (corregida:<id>) para set_publication_media. No la pone sola en ninguna publicación ni sube nada al canal. Con paso (el nombre o el id de un paso del protocolo de fotos), queda marcada con ese paso; sin paso, queda sin paso. Para confirmar que llegó: llamala con subida (el id que devolvió) y dice el estado, el tamaño y la clave. Con subida y descartar: saca esa foto del producto y manda su archivo a la papelera del Drive; es para una de prueba, y pide confirmar. El link es la llave: no lo pegues donde lo vea otra gente.`,
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg.optional().describe('Una publicación del producto. Para pedir un link.'),
    nombre: z.string().min(1).max(200).optional().describe('El nombre del archivo, por ejemplo "Portada catálogo.jpg".'),
    paso: z.string().optional().describe('El paso del protocolo de fotos que se le marca: su nombre o su id. Sin esto, queda sin paso.'),
    subida: z.string().optional().describe('El id de una subida ya pedida: no crea nada, dice si llegó, con el tamaño y la clave.'),
    descartar: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() === 'true' : v), z.boolean().optional()).describe('Con subida: saca del producto la foto que entró por esa subida. Para una de prueba.'),
    confirmar: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() === 'true' : v), z.boolean().optional()).describe('Con descartar: true después de que la persona lo confirme.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx: McpContext, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    try {
      if (args.subida) {
        const state = await photoUploadState(ctx.db, { accountId: account.id, uploadId: args.subida.trim() });
        if (!args.descartar) return stateOut(state, account.timezone);
        if (state.state !== 'llegó') throw new McpToolError('Por esa subida no entró ninguna foto: no hay nada para sacar.');
        if (!args.confirmar) return { vista_previa: true, se_saca: `corregida:${state.photoEditId}`, archivo: state.fileName, como_sigue: 'Sale de las fotos del producto y su archivo va a la papelera del Drive. Con la confirmación de la persona, volvé a llamar con confirmar: true.' };
        const r = await discardUploadedPhoto(ctx.db, { accountId: account.id, uploadId: state.id });
        return { listo: r.removed, clave: r.key, ...(r.removed ? {} : { aviso: 'Esa foto ya no estaba en el producto.' }) };
      }
      if (!args.publicacion || !args.nombre) throw new McpToolError('Para pedir un link pasá publicacion y nombre. Para ver si llegó una subida, pasá subida.');
      const publicationId = await resolvePublication(ctx, account.id, args.publicacion);
      const made = await createPhotoUpload(ctx.db, { accountId: account.id, publicationId, fileName: args.nombre, step: args.paso ?? null, userId: ctx.userId });
      const url = `${ctx.baseUrl}/api/fotos/subida/${made.token}`;
      return {
        subida: made.id,
        url_de_subida: url,
        metodo: 'PUT',
        encabezados: { 'Content-Type': 'image/jpeg o image/png' },
        vence: when(made.expiresAt, account.timezone),
        vence_en_minutos: 30,
        un_solo_uso: true,
        archivo: made.fileName,
        paso: made.step,
        tamano_maximo_mb: UPLOAD_MAX_BYTES / 1024 / 1024,
        en_un_solo_pedido_hasta_mb: UPLOAD_PART_BYTES / 1024 / 1024,
        para_pegar_en_la_consola: snippet(url),
        como_sigue: 'Mandá la imagen con un PUT a url_de_subida. Después llamá de nuevo con subida para confirmar que llegó y ver su clave.',
        link_app: appLink(ctx, account, publicationId),
      };
    } catch (e) {
      if (e instanceof PhotoUploadError) throw new McpToolError(e.message);
      throw e;
    }
  },
});

const addPhotoFromDriveTool = defineTool({
  name: 'add_photo_from_drive',
  section: ['pipeline', 'productos'],
  title: 'Sumar al paso Fotos una foto ya editada del Drive',
  description:
    'Suma a la línea del paso Fotos del producto una foto que ya viene editada y está en el Drive del estudio, por el id o el link del archivo (drive_file_id), y le marca el paso del protocolo (paso: su nombre o su id; sin paso, el que diga el nombre del archivo, o ninguno). Si el archivo no está en Fotos/Originales del producto, se copia ahí con el nombre del protocolo y el de origen no se toca. Con tal_cual true (así viene) se usa tal cual: no pasa por la Mac y al canal va ese mismo archivo, si el canal lo acepta así; si no, devuelve el motivo y no la suma. Con tal_cual false entra a la línea para corregirse en la Mac. Si ese paso ya tenía otra foto de la misma medida, la nueva pasa adelante: al ordenar como el protocolo (set_publication_media con ordenar_como_el_protocolo) va la nueva y la anterior queda sin elegir, no se borra; reemplaza_a las lista. Queda en get_publication_media, en linea_del_paso_imagenes y en para_elegir.corregidas_en_el_paso_imagenes, con su clave. No la pone sola en ninguna publicación ni sube nada al canal: después hay que ordenar y subir con push_media.',
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg.describe('Una publicación del producto.'),
    drive_file_id: z.string().min(1).describe('El id del archivo en el Drive, o su link.'),
    paso: z.string().optional().describe('El paso del protocolo de fotos: su nombre o su id.'),
    tal_cual: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() === 'true' : v), z.boolean().default(true)).describe('true = se usa tal cual, sin pasar por la Mac. false = entra a la línea para corregirse.'),
  }),
  readOnly: false,
  destructive: false,
  async run(ctx: McpContext, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const publicationId = await resolvePublication(ctx, account.id, args.publicacion);
    const { addPhotoFromDrive } = await import('@/lib/photo-drive');
    const { PhotoError } = await import('@/lib/photos');
    const { storageError } = await import('@/lib/stored-files');
    try {
      const r = await addPhotoFromDrive(ctx.db, { accountId: account.id, publicationId, fileRef: args.drive_file_id, step: args.paso ?? null, asIs: args.tal_cual, userId: ctx.userId });
      return {
        listo: true,
        foto: `corregida:${r.editId}`,
        archivo: r.name,
        paso: r.step,
        tal_cual: r.asIs,
        ...(r.already ? { ya_estaba_en_la_linea: true } : {}),
        ...(r.copied ? { se_copio_a_originales: true } : {}),
        ...(r.replaces.length > 0 ? { reemplaza_a: r.replaces.map((x) => ({ foto: `corregida:${x.editId}`, archivo: x.name })), aviso: 'Al ordenar como el protocolo va la nueva. Las anteriores quedan sin elegir, no se borran.' } : {}),
        como_sigue: r.asIs ? 'Ya se puede elegir: set_publication_media con su clave, o con ordenar_como_el_protocolo. Después push_media.' : 'Entró a la línea para corregirse en la Mac. Cuando esté aprobada se puede elegir.',
        link_app: appLink(ctx, account, publicationId),
      };
    } catch (e) {
      if (e instanceof PhotoError) throw new McpToolError(e.message);
      const storage = storageError(e);
      if (storage) throw new McpToolError(storage);
      throw e;
    }
  },
});

export const PHOTO_UPLOAD_TOOLS = [createPhotoUploadTool, addPhotoFromDriveTool];
