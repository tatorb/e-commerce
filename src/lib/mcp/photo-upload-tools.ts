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

const MAX_PHOTOS = 50;
const flag = z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() === 'true' : v), z.boolean().optional());
// Una lista puede llegar escrita como texto.
const asList = (v: unknown) => {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

/** El estado de una subida en un renglón corto, para ver varias juntas. */
const stateRow = (s: Awaited<ReturnType<typeof photoUploadState>>) => ({
  subida: s.id,
  nombre: s.fileName,
  estado: s.state,
  llego: s.state === 'llegó',
  ...(s.state === 'llegó' ? { clave: `corregida:${s.photoEditId}`, tamano_bytes: s.size } : {}),
  ...(s.lastError && s.state !== 'llegó' ? { ultimo_error: s.lastError } : {}),
});

/** Lo que se pega en la consola del navegador: manda el archivo elegido, entero o en partes. */
const snippet = (url: string) =>
  `const url = '${url}'; const input = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/jpeg,image/png' }); input.onchange = async () => { const f = input.files[0]; const part = ${UPLOAD_PART_BYTES}; let r; if (f.size <= part) r = await fetch(url, { method: 'PUT', headers: { 'Content-Type': f.type }, body: f }); else for (let a = 0; a < f.size; a += part) { const b = Math.min(a + part, f.size); r = await fetch(url, { method: 'PUT', headers: { 'Content-Type': f.type, 'Content-Range': \`bytes \${a}-\${b - 1}/\${f.size}\` }, body: f.slice(a, b) }); if (!r.ok) break; } console.log(r.status, await r.json()); }; input.click();`;

const createPhotoUploadTool = defineTool({
  name: 'create_photo_upload',
  section: ['pipeline', 'productos'],
  title: 'Subir una foto a un producto desde el navegador',
  description: `Da links para subir fotos a un producto desde el navegador, sin pasar por la Mac. Para una foto: publicacion y nombre (el nombre del archivo, por ejemplo "Portada catálogo.jpg", terminado en .jpg, .jpeg o .png). Para varias en una sola llamada, hasta ${MAX_PHOTOS}: publicacion y fotos, la lista con el nombre y, si va, el paso de cada una; devuelve fotos, con nombre, subida y url_de_subida de cada una. Si un nombre o un paso está mal, no pide ninguno. Cada url_de_subida es de un solo uso, vence en 30 minutos y acepta un PUT con la imagen en el cuerpo y el encabezado Content-Type image/jpeg o image/png, desde cualquier página (con fetch desde la consola del navegador, por ejemplo). Hasta ${UPLOAD_MAX_BYTES / 1024 / 1024} MB: una imagen de hasta ${UPLOAD_PART_BYTES / 1024 / 1024} MB va en un solo PUT; una más grande va en partes de ${UPLOAD_PART_BYTES / 1024 / 1024} MB, cada una con Content-Range «bytes desde-hasta/total», al mismo link. La respuesta es corta: con con_script true suma para_pegar_en_la_consola, que abre el selector de archivos y manda la imagen, entera o en partes. La respuesta del PUT trae llego, tamano_bytes y clave. La imagen queda como foto del producto, en su carpeta Originales del Drive, lista para usar tal cual como las corregidas, y aparece en get_publication_media, en para_elegir, con su clave (corregida:<id>) para set_publication_media. No la pone sola en ninguna publicación ni sube nada al canal. Con paso (el nombre o el id de un paso del protocolo de fotos), queda marcada con ese paso; sin paso, queda sin paso. Para confirmar que llegaron: con subida (un id) dice el estado, el tamaño y la clave; con subidas (la lista de ids) devuelve el estado de todas en una llamada, un renglón corto por cada una. Con subida o subidas y descartar: saca esas fotos del producto y manda sus archivos a la papelera del Drive; es para las de prueba, y pide confirmar. Cada link es la llave: no los pegues donde los vea otra gente.`,
  input: z.object({
    cuenta: accountArg,
    publicacion: publicationArg.optional().describe('Una publicación del producto. Para pedir links.'),
    nombre: z.string().min(1).max(200).optional().describe('Para una sola foto: el nombre del archivo, por ejemplo "Portada catálogo.jpg".'),
    paso: z.string().optional().describe('Para una sola foto: el paso del protocolo de fotos que se le marca, su nombre o su id. Sin esto, queda sin paso.'),
    fotos: z
      .preprocess(asList, z.array(z.object({ nombre: z.string().min(1).max(200), paso: z.string().optional() })).min(1).max(MAX_PHOTOS).optional())
      .describe(`Para varias fotos en una llamada, hasta ${MAX_PHOTOS}: el nombre del archivo de cada una y, si va, su paso. Devuelve un link por foto.`),
    con_script: flag.describe('true = suma para_pegar_en_la_consola, el texto que abre el selector de archivos y manda la imagen. Sin esto la respuesta es corta.'),
    subida: z.string().optional().describe('El id de una subida ya pedida: no crea nada, dice si llegó, con el tamaño y la clave.'),
    subidas: z.preprocess(asList, z.array(z.string().min(1)).min(1).max(MAX_PHOTOS).optional()).describe('Varios ids de subidas: el estado de todas en una llamada.'),
    descartar: flag.describe('Con subida o subidas: saca del producto las fotos que entraron por esas subidas. Para las de prueba.'),
    confirmar: flag.describe('Con descartar: true después de que la persona lo confirme.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx: McpContext, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    try {
      const ids = [...new Set([...(args.subida ? [args.subida] : []), ...(args.subidas ?? [])].map((x) => x.trim()).filter(Boolean))];
      if (ids.length > 0) {
        // Una que no existe no corta las demás: va con su motivo.
        const states = [];
        for (const id of ids) {
          try {
            states.push({ id, state: await photoUploadState(ctx.db, { accountId: account.id, uploadId: id }) });
          } catch (e) {
            if (!(e instanceof PhotoUploadError)) throw e;
            states.push({ id, error: e.message });
          }
        }
        const single = ids.length === 1 && !args.subidas;
        if (!args.descartar) {
          if (single) {
            const only = states[0];
            if (!only.state) throw new McpToolError(only.error!);
            return stateOut(only.state, account.timezone);
          }
          const rows = states.map((x) => (x.state ? stateRow(x.state) : { subida: x.id, estado: 'no existe', llego: false, error: x.error }));
          return { subidas: rows, llegaron: rows.filter((r) => r.llego).length, de: rows.length };
        }
        const arrived = states.filter((x) => x.state?.state === 'llegó');
        if (arrived.length === 0) throw new McpToolError(single ? 'Por esa subida no entró ninguna foto: no hay nada para sacar.' : 'Por esas subidas no entró ninguna foto: no hay nada para sacar.');
        if (!args.confirmar) {
          const preview = arrived.map((x) => ({ subida: x.id, se_saca: `corregida:${x.state!.photoEditId}`, archivo: x.state!.fileName }));
          const next = 'Salen de las fotos del producto y sus archivos van a la papelera del Drive. Con la confirmación de la persona, volvé a llamar con confirmar: true.';
          return single ? { vista_previa: true, se_saca: preview[0].se_saca, archivo: preview[0].archivo, como_sigue: next } : { vista_previa: true, se_sacan: preview, sin_foto_para_sacar: ids.length - arrived.length, como_sigue: next };
        }
        const done = [];
        for (const x of arrived) {
          const r = await discardUploadedPhoto(ctx.db, { accountId: account.id, uploadId: x.id });
          done.push({ subida: x.id, listo: r.removed, clave: r.key, ...(r.removed ? {} : { aviso: 'Esa foto ya no estaba en el producto.' }) });
        }
        return single ? { listo: done[0].listo, clave: done[0].clave, ...(done[0].aviso ? { aviso: done[0].aviso } : {}) } : { descartadas: done.filter((d) => d.listo).length, de: ids.length, detalle: done };
      }
      const wanted = args.fotos ?? (args.nombre ? [{ nombre: args.nombre, paso: args.paso }] : null);
      if (!args.publicacion || !wanted) throw new McpToolError('Para pedir links pasá publicacion y nombre, o publicacion y fotos. Para ver si llegaron, pasá subida o subidas.');
      if (args.fotos && args.nombre) throw new McpToolError('Mandá nombre o fotos, no los dos.');
      const publicationId = await resolvePublication(ctx, account.id, args.publicacion);
      // Si un nombre o un paso está mal, no se pide ninguno: se revisan todos antes.
      const made = [];
      for (const f of wanted) made.push(await createPhotoUpload(ctx.db, { accountId: account.id, publicationId, fileName: f.nombre, step: f.paso ?? null, userId: ctx.userId, dryRun: true }));
      made.length = 0;
      for (const f of wanted) made.push(await createPhotoUpload(ctx.db, { accountId: account.id, publicationId, fileName: f.nombre, step: f.paso ?? null, userId: ctx.userId }));
      const url = (token: string) => `${ctx.baseUrl}/api/fotos/subida/${token}`;
      const common = {
        metodo: 'PUT',
        encabezado: 'Content-Type: image/jpeg o image/png',
        vence: when(made[0].expiresAt, account.timezone),
        un_solo_uso: true,
        tamano_maximo_mb: UPLOAD_MAX_BYTES / 1024 / 1024,
        en_un_solo_pedido_hasta_mb: UPLOAD_PART_BYTES / 1024 / 1024,
      };
      if (!args.fotos) {
        const one = made[0];
        return {
          subida: one.id,
          url_de_subida: url(one.token),
          archivo: one.fileName,
          paso: one.step,
          ...common,
          ...(args.con_script ? { para_pegar_en_la_consola: snippet(url(one.token)) } : {}),
          como_sigue: 'Mandá la imagen con un PUT a url_de_subida. Después llamá de nuevo con subida para confirmar que llegó y ver su clave.',
          link_app: appLink(ctx, account, publicationId),
        };
      }
      return {
        fotos: made.map((m) => ({ nombre: m.fileName, subida: m.id, url_de_subida: url(m.token), ...(m.step ? { paso: m.step } : {}), ...(args.con_script ? { para_pegar_en_la_consola: snippet(url(m.token)) } : {}) })),
        ...common,
        como_sigue: 'Mandá cada imagen con un PUT a su url_de_subida. Después llamá de nuevo con subidas, la lista de ids, para ver cuáles llegaron y sus claves.',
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
