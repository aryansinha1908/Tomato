type Check = () => Promise<unknown>;

async function isUp(check: Check, timeoutMs: number): Promise<'up' | 'down'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
  });
  try {
    await Promise.race([check(), timeout]);
    return 'up';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

export async function checkHealth(checks: { postgres: Check; redis: Check }, timeoutMs = 3_000) {
  const [postgres, redis] = await Promise.all([
    isUp(checks.postgres, timeoutMs),
    isUp(checks.redis, timeoutMs),
  ]);
  const ok = postgres === 'up' && redis === 'up';
  return { status: ok ? 'ok' : 'unavailable', postgres, redis };
}
