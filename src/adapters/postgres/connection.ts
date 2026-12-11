import type pg from "pg";

/**
 * Runs `work` on a checked-out connection. While the connection is out, nobody else listens to its "error" event, and
 * an unhandled one ends the process; here it is noted instead. A connection that failed, or that `discard` was
 * called for, is destroyed on release, so the pool never hands out a dead one again.
 */
export async function withClient<T>(
  pool: Pick<pg.Pool, "connect">,
  work: (client: pg.PoolClient, discard: (reason: Error) => void) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const note = (error: Error): void => {
    broken ??= error;
  };
  client.on("error", note);
  try {
    return await work(client, note);
  } finally {
    // Before the release: afterwards the pool's own listener takes over.
    client.removeListener("error", note);
    client.release(broken);
  }
}
