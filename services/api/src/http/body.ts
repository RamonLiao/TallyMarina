import { ApiError } from './errors.js';

/** A body field that must be a string when given (absent or null = not given); anything else is 400 and never reaches a DB bind or a string method. */
export function optStr(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new ApiError(400, 'VALIDATION', `${name} must be a string`);
  return v;
}
