import type { Market } from "../../domain/market.js";
import type { InboxEntry, Logger, MarketRepository, SharedRepositories, Store, TenantRepositories, TenantStore } from "../../usecases/ports.js";

/** Everything the store holds, laid out as the database tables would be: the tenant registry, the markets, the inbox. */
export interface MemorySnapshot {
  tenants: string[];
  markets: Market[];
  inbox: InboxEntry[];
}

type State = MemorySnapshot;

/** How a repository reaches the data and runs one operation: on the live data (queued) or on a transaction's draft. */
interface Access {
  state: () => State;
  run: <T>(operation: () => T) => Promise<T>;
}

const emptyState = (): State => ({ tenants: [], markets: [], inbox: [] });

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function sharedRepositories({ state, run }: Access): SharedRepositories {
  return {
    inbox: {
      // The primary key of the table is (consumer, event id); a second entry changes nothing.
      record: (entry) =>
        run(() => {
          const rows = state().inbox;
          if (rows.some((row) => row.consumer === entry.consumer && row.eventId === entry.eventId)) return false;
          rows.push({ ...entry });
          return true;
        }),
      purge: (olderThan) =>
        run(() => {
          const rows = state().inbox;
          const kept = rows.filter((row) => row.processedAt.getTime() >= olderThan.getTime());
          const purged = rows.length - kept.length;
          rows.splice(0, rows.length, ...kept);
          return purged;
        }),
    },
    tenants: {
      provision: (tenantId) =>
        run(() => {
          const registered = state().tenants;
          if (!registered.includes(tenantId)) registered.push(tenantId);
        }),
      isRegistered: (tenantId) => run(() => state().tenants.includes(tenantId)),
    },
  };
}

/** The markets of one tenant. Another tenant's rows are invisible, as they sit in another schema in PostgreSQL. */
function marketRepository(tenantId: string, { state, run }: Access): MarketRepository {
  const own = (): Market[] => state().markets.filter((market) => market.tenantId === tenantId);
  return {
    insert: (market) =>
      run(() => {
        if (market.tenantId !== tenantId) throw new Error(`The market belongs to tenant ${market.tenantId}, not to ${tenantId}`);
        if (state().markets.some((existing) => existing.id === market.id)) throw new Error(`The market ${market.id} exists already`);
        state().markets.push(structuredClone(market));
      }),
    // Transactions run one by one, so a lock needs no extra work.
    findById: (id) => run(() => structuredClone(own().find((market) => market.id === id) ?? null)),
    list: (query) =>
      run(() =>
        own()
          .filter((market) => query.statuses.includes(market.status) && (query.beforeId === null || market.id < query.beforeId))
          .sort((a, b) => compare(b.id, a.id))
          .slice(0, query.limit)
          .map((market) => structuredClone(market)),
      ),
  };
}

/**
 * In-memory store for unit tests and for local runs without a database. A transaction works on a copy of the data and
 * replaces it on success, so a failed transaction leaves nothing behind. Transactions run one by one, and a call outside
 * a transaction waits for the one in progress, so it never writes into data that is about to be replaced. Do not call
 * the store's own repositories from inside a transaction callback: use the callback's, or the call waits for the
 * transaction that waits for it.
 *
 * With `autoProvision` (APP_ENV=local only) a tenant is registered on its first use, so that local development needs no
 * TenantCreated event. Off by default: an unknown tenant answers null (HTTP 503).
 */
export class MemoryStore implements Store {
  private state: State = emptyState();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly autoProvision: boolean;
  private readonly logger: Logger | undefined;

  constructor(options: { autoProvision?: boolean; logger?: Logger } = {}) {
    this.autoProvision = options.autoProvision ?? false;
    this.logger = options.logger;
  }

  private readonly live: Access = {
    state: () => this.state,
    run: (operation) => this.exclusive(operation),
  };

  readonly repositories: SharedRepositories = sharedRepositories(this.live);

  transaction<T>(work: (repositories: SharedRepositories) => Promise<T>): Promise<T> {
    return this.inTransaction((access) => work(sharedRepositories(access)));
  }

  async forTenant(tenantId: string): Promise<TenantStore | null> {
    const registered = await this.exclusive(() => {
      if (this.state.tenants.includes(tenantId)) return true;
      if (!this.autoProvision) return false;
      this.state.tenants.push(tenantId);
      return "provisioned" as const;
    });
    if (registered === false) return null;
    if (registered === "provisioned") this.logger?.info({ tenantId }, "APP_ENV=local: tenant provisioned on first use");
    const tenantRepositories = (access: Access): TenantRepositories => ({ ...sharedRepositories(access), markets: marketRepository(tenantId, access) });
    return {
      tenantId,
      repositories: tenantRepositories(this.live),
      transaction: (work) => this.inTransaction((access) => work(tenantRepositories(access))),
    };
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  /** A deep copy of everything stored, for assertions in tests. */
  snapshot(): MemorySnapshot {
    return structuredClone(this.state);
  }

  private inTransaction<T>(work: (access: Access) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const draft = structuredClone(this.state);
      // Inside a transaction an operation runs at once (the queue is already ours); a throw becomes a rejection.
      const result = await work({ state: () => draft, run: <R>(operation: () => R) => new Promise<R>((resolve) => resolve(operation())) });
      this.state = draft;
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private exclusive<T>(operation: () => T): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
