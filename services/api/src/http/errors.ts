export class ApiError extends Error {
  /** `field` names the input a form can show the message beside. */
  constructor(public readonly statusCode: number, public readonly code: string, message: string, public readonly field?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

export function toEnvelope(code: string, message: string, field?: string): { error: { code: string; message: string; field?: string } } {
  return { error: { code, message, ...(field === undefined ? {} : { field }) } };
}

// Not-found errors shared by handlers and the access resolvers: a stranger probing another
// tenant's id must get byte-for-byte what a random id gets, so both sides build them here.
export const entityNotFound = (id: string): ApiError => new ApiError(404, 'ENTITY_NOT_FOUND', `no entity ${id}`);
export const eventNotFound = (id: string): ApiError => new ApiError(404, 'EVENT_NOT_FOUND', `no event ${id}`);
export const exceptionNotFound = (eventId: string): ApiError => new ApiError(404, 'EXCEPTION_NOT_FOUND', `no event ${eventId}`);
export const proposalNotFound = (id: string): ApiError => new ApiError(404, 'PROPOSAL_NOT_FOUND', `no proposal ${id}`);
