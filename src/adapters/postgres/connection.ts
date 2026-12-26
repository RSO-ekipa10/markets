import type pg from "pg";
import { connectionSilent } from "./unavailable.js";

/**
 * Runs `work` on a checked-out connection. While the connection is out, nobody else listens to its "error" event, and
 * an unhandled one ends the process; here it is noted instead. A connection that failed, or that `discard` was
 * called for, is destroyed on release, so the pool never hands out a dead one again. So is one whose server went silent.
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
  } catch (error) {
    if (connectionSilent(error)) note(error);
    throw error;
  } finally {
    // Before the release: afterwards the pool's own listener takes over.
    client.removeListener("error", note);
    client.release(broken);
  }
}

/**
 * Runs `work` while the connection holds a session lock, and lets go of it afterwards. A silent server is not asked to:
 * the statement would only wait as long again, and closing the connection drops the lock as well. A connection that
 * cannot let go is handed to `discard`.
 */
export async function whileLocked<T>(work: () => Promise<T>, unlock: () => Promise<unknown>, discard: (reason: Error) => void): Promise<T> {
  let silent = false;
  try {
    return await work();
  } catch (error) {
    silent = connectionSilent(error);
    throw error;
  } finally {
    if (!silent) await unlock().catch(discard);
  }
}
