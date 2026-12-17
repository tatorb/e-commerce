import { z } from 'zod';
import { checkAnswer } from '@/domain/answers';
import { AWAITING, ON_HOLD } from '@/domain/question-hold';
import type { Prisma } from '@/generated/prisma/client';
import { ReplyError, sendAnswer } from '@/lib/answers';
import { measuresOf } from '@/lib/media';
import { McpToolError, accountArg, defineTool, resolveAccount, resolvePublication, when } from './tool';

// Las preguntas de los compradores desde Claude, como la pantalla Preguntas: verlas por
// vista y responder una. Responder manda al canal, así que primero se muestra y se manda
// cuando la persona confirma.

const VIEWS = ['sin_responder', 'en_pausa', 'respondidas'] as const;
const PAGE = 50;

// Hay clientes que mandan texto donde va un sí o no.
const asBoolean = (v: unknown) => (v === 'true' ? true : v === 'false' ? false : v);

const SELECT = {
  id: true,
  externalId: true,
  text: true,
  status: true,
  askedAt: true,
  answer: true,
  answeredAt: true,
  answeredFrom: true,
  answeredBy: { select: { name: true } },
  storeId: true,
  listingId: true,
  buyerId: true,
  buyerAnswered: true,
  draft: { select: { text: true, kind: true, missing: true, needsPerson: true, reason: true, outcome: true } },
  publication: { select: { id: true, title: true, externalId: true, channelStatus: true, variantKey: true, product: { select: { variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } } } },
  store: { select: { channel: { select: { name: true } } } },
} satisfies Prisma.BuyerQuestionSelect;

type Row = Prisma.BuyerQuestionGetPayload<{ select: typeof SELECT }>;

/** La medida que vende la publicación donde se preguntó, o null si el producto no tiene medidas o no se sabe. */
function measureOf(p: Row['publication']): string | null {
  if (!p) return null;
  const measures = measuresOf(p.product.variants);
  if (p.variantKey) return measures.find((m) => m.key === p.variantKey)?.label ?? null;
  return measures.length === 1 ? measures[0].measure : null;
}

const listTool = defineTool({
  name: 'list_buyer_questions',
  section: 'preguntas',
  title: 'Ver las preguntas de los compradores',
  description:
    'Lista las preguntas de los compradores de la cuenta, como la pantalla Preguntas, por vista: sin_responder (las que esperan respuesta, la que más espera primero), en_pausa (las de publicaciones pausadas, en revisión o inactivas: el canal no deja responderlas hasta que la publicación vuelva a estar activa) y respondidas (la última primero). De cada una: su id (pregunta), la fecha, el comprador (su nombre de usuario y de dónde es, si se sabe, y cuántas preguntas suyas ya respondió la tienda), la publicación con su código y su título, la medida que vende, el texto, la propuesta de Claude si tiene una sin usar, y para_una_persona con el motivo cuando Claude la dejó para que responda una persona. En las respondidas, la respuesta, cuándo y desde dónde se respondió. Se puede filtrar por publicación o buscar un texto. Trae de a 50: para seguir, desde. Para responder una, answer_buyer_question.',
  input: z.object({
    cuenta: accountArg,
    vista: z.enum(VIEWS).default('sin_responder'),
    publicacion: z.string().min(1).optional().describe('Solo las de una publicación: su id en la app, su código en el canal o su link.'),
    texto: z.string().max(100).optional().describe('Busca en la pregunta, la respuesta y el título de la publicación.'),
    desde: z.coerce.number().int().min(0).default(0).describe('Cuántas saltear, para ver las siguientes.'),
  }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const publicationId = args.publicacion ? await resolvePublication(ctx, account.id, args.publicacion) : null;
    const text = args.texto?.trim();
    const base: Prisma.BuyerQuestionWhereInput = {
      store: { accountId: account.id },
      ...(publicationId ? { publicationId } : {}),
      ...(text ? { OR: [{ text: { contains: text, mode: 'insensitive' } }, { answer: { contains: text, mode: 'insensitive' } }, { publication: { title: { contains: text, mode: 'insensitive' } } }] } : {}),
    };
    const awaiting = { AND: [base, AWAITING] };
    const onHold = { AND: [base, ON_HOLD] };
    const answered = { ...base, status: 'ANSWERED' as const };
    const where = args.vista === 'respondidas' ? answered : args.vista === 'en_pausa' ? onHold : awaiting;
    const [rows, unanswered, held, done] = await Promise.all([
      ctx.db.buyerQuestion.findMany({
        where,
        orderBy: args.vista === 'respondidas' ? [{ answeredAt: { sort: 'desc', nulls: 'last' } }, { askedAt: 'desc' }] : [{ askedAt: 'asc' }],
        skip: args.desde,
        take: PAGE,
        select: SELECT,
      }),
      ctx.db.buyerQuestion.count({ where: awaiting }),
      ctx.db.buyerQuestion.count({ where: onHold }),
      ctx.db.buyerQuestion.count({ where: answered }),
    ]);
    const buyerIds = [...new Set(rows.flatMap((r) => (r.buyerId ? [r.buyerId] : [])))];
    const buyers = new Map(
      (buyerIds.length > 0 ? await ctx.db.channelBuyer.findMany({ where: { store: { accountId: account.id }, buyerId: { in: buyerIds } }, select: { storeId: true, buyerId: true, nickname: true, city: true, state: true } }) : []).map((b) => [`${b.storeId}|${b.buyerId}`, b]),
    );
    const total = args.vista === 'respondidas' ? done : args.vista === 'en_pausa' ? held : unanswered;
    return {
      cuenta: account.slug,
      vista: args.vista,
      cuantas_hay: { sin_responder: unanswered, en_pausa: held, respondidas: done },
      mostrando: rows.length === 0 ? 'ninguna' : `${args.desde + 1} a ${args.desde + rows.length} de ${total}`,
      preguntas: rows.map((r) => {
        const buyer = r.buyerId ? buyers.get(`${r.storeId}|${r.buyerId}`) : undefined;
        const open = r.draft && r.draft.outcome === null ? r.draft : null;
        return {
          pregunta: r.id,
          fecha: when(r.askedAt, account),
          comprador: {
            usuario: buyer?.nickname ?? null,
            de_donde: [buyer?.city, buyer?.state].filter(Boolean).join(', ') || null,
            ...(r.buyerAnswered !== null ? { preguntas_suyas_ya_respondidas: r.buyerAnswered } : {}),
          },
          publicacion: r.publication ? { codigo: r.publication.externalId ?? r.listingId, titulo: r.publication.title, id: r.publication.id } : { codigo: r.listingId, titulo: null, aviso: 'Esa publicación no está en la app.' },
          medida: measureOf(r.publication),
          texto: r.text,
          ...(r.status === 'ANSWERED'
            ? { respuesta: r.answer, respondida: r.answeredAt ? when(r.answeredAt, account) : null, respondida_desde: r.answeredFrom === 'APP' ? `la app${r.answeredBy ? `, por ${r.answeredBy.name}` : ''}` : r.store.channel.name }
            : {
                propuesta_de_claude: open?.text ?? null,
                ...(open?.needsPerson ? { para_una_persona: true, motivo: open.reason ?? 'Claude no dio el motivo.' } : {}),
                ...(open && Array.isArray(open.missing) && open.missing.length > 0 ? { le_falto_saber: open.missing } : {}),
              }),
        };
      }),
      ...(args.desde + rows.length < total ? { seguir_desde: args.desde + rows.length } : {}),
      link_app: `${ctx.baseUrl}/a/${account.slug}/preguntas`,
    };
  },
});

const answerTool = defineTool({
  name: 'answer_buyer_question',
  section: 'preguntas',
  title: 'Responder la pregunta de un comprador',
  description:
    'Manda al canal la respuesta a la pregunta de un comprador. La respuesta la ve el comprador y no se puede cambiar después: con solo_mostrar (así viene) no manda nada, muestra la pregunta, la publicación y la respuesta tal como saldría, con lo que impediría mandarla. Mostrásela a la persona y, cuando confirma, llamá de nuevo con solo_mostrar: false. En pregunta va el id de list_buyer_questions. Sin respuesta, va la propuesta de Claude que tenga la pregunta. No se manda una respuesta vacía, con algo marcado [COMPLETAR] ni con datos de contacto. Antes de mandar se fija en el canal que la pregunta siga esperando: si ya fue respondida, en la app o en el canal, avisa con ya_respondida y la respuesta que tiene, y no manda nada. Tampoco manda si la publicación está pausada o el canal sacó la pregunta. Queda en el registro de la publicación.',
  input: z.object({
    cuenta: accountArg,
    pregunta: z.string().min(1).describe('El id de la pregunta, de list_buyer_questions.'),
    respuesta: z.string().max(2000).optional().describe('El texto de la respuesta. Sin mandar, la propuesta de Claude.'),
    solo_mostrar: z.preprocess(asBoolean, z.boolean().default(true)).describe('true: solo muestra lo que mandaría. false: lo manda.'),
  }),
  readOnly: false,
  destructive: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const q = await ctx.db.buyerQuestion.findFirst({ where: { id: args.pregunta.trim(), store: { accountId: account.id } }, select: SELECT });
    if (!q) throw new McpToolError('No hay una pregunta con ese id en la cuenta. Los ids salen de list_buyer_questions.');
    if (q.publication) ctx.touched = { accountId: account.id, publicationId: q.publication.id };
    const about = {
      pregunta: q.id,
      texto: q.text,
      publicacion: q.publication ? { codigo: q.publication.externalId ?? q.listingId, titulo: q.publication.title } : { codigo: q.listingId, titulo: null },
      medida: measureOf(q.publication),
    };
    if (q.status === 'ANSWERED') return { ...about, enviada: false, ya_respondida: true, respuesta_que_tiene: q.answer, aviso: 'Ya fue respondida: no se mandó nada.' };
    const open = q.draft && q.draft.outcome === null ? q.draft : null;
    const text = (args.respuesta ?? open?.text ?? '').replace(/\r\n?/g, '\n').trim();
    if (!text) throw new McpToolError('Falta la respuesta: la pregunta no tiene una propuesta de Claude para mandar.');
    const problems = [
      ...(q.status !== 'UNANSWERED' ? ['Esta pregunta ya no se puede responder: la publicación se cerró o el canal la sacó.'] : []),
      ...checkAnswer(text),
    ];
    const proposal = { respuesta: text, es_la_propuesta_de_claude: open !== null && text === open.text.trim(), ...(open?.needsPerson ? { claude_la_dejo_para_una_persona: open.reason ?? true } : {}) };
    if (args.solo_mostrar) {
      return {
        ...about,
        solo_mostrar: true,
        ...proposal,
        ...(problems.length > 0 ? { no_se_puede_mandar: problems } : { aviso: 'No se mandó nada. Si la persona confirma, llamá de nuevo con solo_mostrar: false.' }),
      };
    }
    if (problems.length > 0) throw new McpToolError(problems.join(' '));
    try {
      const r = await sendAnswer(ctx.db, { accountId: account.id, questionId: q.id, text, userId: ctx.userId });
      if (!r.sent) return { ...about, enviada: false, ya_respondida: true, respuesta_que_tiene: r.answer, aviso: `Ya la habían respondido en ${q.store.channel.name}: no se mandó nada.` };
      return { ...about, enviada: true, respuesta: text };
    } catch (e) {
      if (e instanceof ReplyError) throw new McpToolError(e.message);
      throw e;
    }
  },
});

export const QUESTION_TOOLS = [listTool, answerTool];
