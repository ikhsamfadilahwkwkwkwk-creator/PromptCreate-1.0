/** Error carrying an HTTP status and a stable machine-readable code. */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message: string, code = 'bad_request', details?: unknown): AppError =>
  new AppError(400, code, message, details);

export const notFound = (what: string): AppError =>
  new AppError(404, 'not_found', `${what} not found`);

export const conflict = (message: string, code = 'conflict'): AppError =>
  new AppError(409, code, message);

export const tooLarge = (message: string): AppError => new AppError(413, 'too_large', message);

export function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string';
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
