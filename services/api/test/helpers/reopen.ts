/** Reopens a locked period the way the product does: the default session files a request, then approves it. */
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

export async function reopenPeriodViaRequest(
  app: FastifyInstance, entityId: string,
  body: { periodId: string; restatementReason: string; reasonCode: string; affectedAmountEstimate?: string },
): Promise<LightMyRequestResponse> {
  const url = `/entities/${entityId}/period/reopen-requests`;
  const filed = await app.inject({ method: 'POST', url, payload: body });
  if (filed.statusCode >= 300) return filed;
  const { request } = filed.json() as { request: { id: string } };
  return app.inject({ method: 'POST', url: `${url}/${request.id}/approve` });
}
