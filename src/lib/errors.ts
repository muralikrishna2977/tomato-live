import type { FastifyError, FastifyInstance } from 'fastify';

export class ApiError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const unauthorized = (m = 'Authentication required') => new ApiError(401, 'UNAUTHORIZED', m);
export const forbidden = (m = 'You do not have access to this resource') => new ApiError(403, 'FORBIDDEN', m);
export const notFound = (what: string) => new ApiError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, m: string, details?: unknown) => new ApiError(409, code, m, details);

const codeFor: Record<number, string> = {
  400: 'BAD_REQUEST', 404: 'NOT_FOUND', 413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE', 429: 'RATE_LIMITED',
};

export function registerErrorHandling(app: FastifyInstance) {
  app.setErrorHandler((err: FastifyError | ApiError, req, reply) => {
    let status = err.statusCode ?? 500;
    let code = codeFor[status] ?? 'ERROR';
    let message = err.message;
    let details: unknown;

    if (err instanceof ApiError) {
      code = err.code;
      details = err.details;
    } else if ('validation' in err && err.validation) {
      status = 400;
      code = 'VALIDATION_ERROR';
      message = 'Request validation failed';
      details = err.validation.map((v) => ({
        field: `${err.validationContext ?? 'body'}${v.instancePath}`,
        message: v.message,
      }));
    } else if (status >= 500) {
      req.log.error({ err }, 'unhandled error');
      status = 500;
      code = 'INTERNAL';
      message = 'Something went wrong';
    }
    reply.status(status).send({ error: { code, message, details: details ?? null, request_id: req.id } });
  });

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({
      error: { code: 'NOT_FOUND', message: 'Route not found', details: null, request_id: req.id },
    });
  });
}
