export class AppError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function notFound(resource = 'Resource') {
  return new AppError(404, 'NOT_FOUND', `${resource} not found`);
}

export function asyncHandler(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

export function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  const isAppError = error instanceof AppError;
  const isZodError = error.name === 'ZodError';
  const status = error.status || (isZodError ? 400 : 500);
  const body = {
    error: {
      code: error.code || (isZodError ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR'),
      message: isZodError
        ? 'Request validation failed'
        : isAppError
          ? error.message
          : status >= 500
            ? 'Internal server error'
            : (error.message || 'Internal server error')
    }
  };
  if (isZodError) body.error.details = error.issues;
  else if (error.details !== undefined) body.error.details = error.details;
  if (status >= 500) console.error(error);
  res.status(status).json(body);
}
