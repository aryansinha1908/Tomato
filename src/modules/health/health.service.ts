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

type Checks = { postgres: Check; redis: Check; dispatchStalled?: () => Promise<boolean> };

/**
 * `dispatch` is `stalled` when work is left undone and nobody is doing it: the worker is down. The status stays
 * 200 then, because the API itself works, and restarting it wouldn't help. `unknown`: we couldn't find out.
 */
export async function checkHealth({ postgres: db, redis: cache, dispatchStalled = async () => false }: Checks, timeoutMs = 3_000) {
  let dispatch: 'ok' | 'stalled' | 'unknown' = 'unknown';
  const [postgres, redis] = await Promise.all([
    isUp(db, timeoutMs),
    isUp(cache, timeoutMs),
    isUp(async () => void (dispatch = (await dispatchStalled()) ? 'stalled' : 'ok'), timeoutMs),
  ]);
  const ok = postgres === 'up' && redis === 'up';
  return { status: ok ? 'ok' : 'unavailable', postgres, redis, dispatch };
}
