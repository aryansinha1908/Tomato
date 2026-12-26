// Postgres or Redis can't be reached, is overloaded, or took too long. Trying again later helps then, so the
// caller gets a 503. Two transactions that waited for each other (40P01) are the same: the second try works.
const CODES = /^(08...|53...|40001|40P01|57014|57P0.|55P03|25P03|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE)$/;
const MESSAGES =
  /timeout exceeded when trying to connect|connection terminated|query read timeout|command timed out|connection is closed|max retries per request|stream isn't writeable/i;

export function isOutage(err: unknown): boolean {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  return CODES.test(String(code)) || MESSAGES.test(String(message));
}
