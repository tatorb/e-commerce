import type { ChannelStatus, Prisma } from '@/generated/prisma/client';

// Una pregunta de una publicación pausada: el canal no deja responderla hasta
// que la publicación vuelva a estar activa. Pasa, por ejemplo, cuando alguien
// pregunta y enseguida otro compra la última unidad. Mientras tanto no espera
// respuesta: no cuenta en el globo ni avisa, y va aparte. Cuando la
// publicación se reactiva, vuelve sola a las que esperan respuesta.

/** Los estados de la publicación en que el canal no deja responder sus preguntas. */
export const HOLD_STATUSES: ChannelStatus[] = ['PAUSED', 'UNDER_REVIEW', 'INACTIVE'];

const held = { publication: { is: { channelStatus: { in: HOLD_STATUSES } } } } satisfies Prisma.BuyerQuestionWhereInput;

/** Las que esperan respuesta y se pueden responder. */
export const AWAITING: Prisma.BuyerQuestionWhereInput = { status: 'UNANSWERED', NOT: held };

/** Las que no se pueden responder hasta que su publicación se reactive. */
export const ON_HOLD: Prisma.BuyerQuestionWhereInput = { status: 'UNANSWERED', ...held };

/** Si la pregunta está en espera porque su publicación no está activa. */
export const isOnHold = (q: { status: string; publication?: { channelStatus: ChannelStatus } | null }) => q.status === 'UNANSWERED' && !!q.publication && HOLD_STATUSES.includes(q.publication.channelStatus);
