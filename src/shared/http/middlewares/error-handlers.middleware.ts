import type { Request, Response, NextFunction } from 'express';
import { AppError, BadRequestError, PayloadTooLargeError, ResourcesAlreadyPaidError, ResourcesInUseError, ResourcesNotFoundError, UpstreamAuthError } from '../../errors/app-error';
import { errorFields, logger } from '../../logging/logger';

// Errors raised by the JSON body parser (express.json()) carry a `type`; any other type stays unexpected
function fromBodyParserError(err: unknown): unknown {
  const type = (err as { type?: unknown } | null)?.type;

  if (type === 'entity.parse.failed') {
    return new BadRequestError('Malformed JSON body');
  }

  if (type === 'entity.too.large') {
    return new PayloadTooLargeError();
  }

  return err;
}

// The request id is read from `req`, not from the request context: a body parser error happens before the
// context starts
export function errorHandler(
  originalError: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
) {
  const err = fromBodyParserError(originalError);
  const { requestId, method, path } = req;

  if (err instanceof AppError) {
    logger.warn('app_error', { requestId, status: err.statusCode, code: err.code, message: err.message, method, path });

    if (err instanceof UpstreamAuthError && err.retryAfter !== undefined) {
      res.set('Retry-After', String(err.retryAfter));
    }

    return res.status(err.statusCode).json({
      message : err.message,
      code    : err.code,
      // The 404 and the 409 of a request for several records say which ones do not exist, are in use or are already paid
      ...((err instanceof ResourcesNotFoundError || err instanceof ResourcesInUseError || err instanceof ResourcesAlreadyPaidError) && { ids: err.ids }),
    });
  }

  logger.error('unhandled_error', { requestId, method, path, ...errorFields(err) });

  return res.status(500).json({
    message: 'Internal server error',
  });
}