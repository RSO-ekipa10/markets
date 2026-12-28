import { DomainError } from "../domain/errors.js";
import type { DomainErrorCode } from "../domain/errors.js";

// What a use case can fail with. Nothing here knows about HTTP: src/web alone maps a kind to a status (validation 400,
// forbidden 403, not_found 404, conflict 409, too_many 429 with Retry-After, bad_gateway 502, unavailable 503 with
// Retry-After).
export type UseCaseErrorKind = "validation" | "forbidden" | "not_found" | "conflict" | "too_many" | "bad_gateway" | "unavailable";

/** One rejected request field and the reason. */
export interface FieldError {
  field: string;
  message: string;
}

/** What the base error needs to know besides its message. */
type Descriptor = { kind: UseCaseErrorKind; code: string; fields?: readonly FieldError[]; cause?: unknown };

export class UseCaseError extends Error {
  readonly kind: UseCaseErrorKind;
  /** Stable machine-readable code, e.g. "tenant_not_ready". */
  readonly code: string;
  readonly fields: readonly FieldError[];

  constructor(descriptor: Descriptor, message: string) {
    super(message, descriptor.cause === undefined ? undefined : { cause: descriptor.cause });
    this.name = new.target.name;
    this.kind = descriptor.kind;
    this.code = descriptor.code;
    this.fields = descriptor.fields ?? [];
  }

  /** Extra members for the problem details (RFC 9457 extensions); a plain error has none. */
  get extensions(): Readonly<Record<string, unknown>> {
    return {};
  }
}

/** The request body or query broke a rule; `fields` says which. */
export class ValidationFailed extends UseCaseError {
  constructor(fields: readonly FieldError[], message = "Some fields of the request are not acceptable") {
    super({ kind: "validation", code: "validation_failed", fields }, message);
  }
}

/** The role of the caller does not permit this. */
export class Forbidden extends UseCaseError {
  constructor(message: string) {
    super({ kind: "forbidden", code: "forbidden" }, message);
  }
}

/** The tenant's organization is suspended: it can read its markets but not change them. */
export class TenantSuspended extends UseCaseError {
  constructor() {
    super({ kind: "forbidden", code: "tenant_suspended" }, "This organization is suspended; its markets cannot be changed until it is reactivated");
  }
}

/** What a visitor of a share link can do next. The web app turns each into a button. */
export type NextAction = "sign_in" | "join" | "switch_organization" | "trade";

/**
 * The share link works, but not for this caller. Says what the caller can do about it and nothing of the link or its
 * market. The organization's name is there only when switching to it may help.
 */
export class ShareLinkNotPermitted extends UseCaseError {
  constructor(
    private readonly next: readonly NextAction[],
    private readonly organizationName: string | null = null,
  ) {
    super({ kind: "forbidden", code: "share_link_not_permitted" }, "This share link is not meant for you");
  }

  override get extensions(): Readonly<Record<string, unknown>> {
    return { organization: { name: this.organizationName }, next: [...this.next] };
  }
}

/** There is no such market for this tenant. A trader gets the same answer for a market that is not visible yet. */
export class NotFound extends UseCaseError {
  constructor(message = "There is no such market") {
    super({ kind: "not_found", code: "not_found" }, message);
  }
}

/** The request is well formed but clashes with the current state of the market. */
export class Conflict extends UseCaseError {
  constructor(code: string, message: string) {
    super({ kind: "conflict", code }, message);
  }
}

/** A conflict with the code invalid_state. */
export const invalidState = (message: string): Conflict => new Conflict("invalid_state", message);

/** As many as a day allows were made already. Nothing was stored, and there is room again after `retryAfterSeconds` (429). */
export class DailyLimitReached extends UseCaseError {
  readonly retryAfterSeconds: number;

  constructor(code: string, message: string, wait: { now: Date; roomAt: Date }) {
    super({ kind: "too_many", code }, message);
    this.retryAfterSeconds = Math.max(1, Math.ceil((wait.roomAt.getTime() - wait.now.getTime()) / 1000));
  }
}

/** The creator cannot pay the funding; the market went back to draft. */
export class InsufficientCredits extends UseCaseError {
  constructor(message = "The creator has too few credits to fund this market, so it went back to draft") {
    super({ kind: "conflict", code: "insufficient_credits" }, message);
  }
}

/** Trading turned the funding request down for a reason other than credits; nothing was taken and the market is a draft again. */
export class FundingRejected extends UseCaseError {
  readonly upstreamStatus: number;

  constructor(upstreamStatus: number, message = "Trading refused the funding request, so the market went back to draft") {
    super({ kind: "bad_gateway", code: "funding_rejected" }, message);
    this.upstreamStatus = upstreamStatus;
  }
}

/** A failure that is worth retrying after a while (503 with Retry-After). */
export class Unavailable extends UseCaseError {
  readonly retryAfterSeconds: number;

  constructor(code: string, message: string, retryAfterSeconds: number) {
    super({ kind: "unavailable", code }, message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Trading could not be reached and nothing was sent; the market is a draft again. */
export class TradingUnavailable extends Unavailable {
  constructor(retryAfterSeconds: number) {
    super("trading_unavailable", "Trading cannot be reached and the funding was not sent, so the market went back to draft", retryAfterSeconds);
  }
}

/** How long a client waits while the tenant's schema is still being created. */
export const TENANT_NOT_READY_RETRY_AFTER_SECONDS = 5;

/** The tenant has no schema in this service yet. */
export class TenantNotReady extends Unavailable {
  constructor(retryAfterSeconds = TENANT_NOT_READY_RETRY_AFTER_SECONDS) {
    super("tenant_not_ready", "This tenant is still being set up here; please try again in a moment", retryAfterSeconds);
  }
}

// Every domain code has an entry, so a new code cannot be added without deciding what callers see for it.
const validation = (error: DomainError): UseCaseError => new ValidationFailed([{ field: error.field ?? "request", message: error.message }]);

const TRANSLATIONS: Record<DomainErrorCode, (error: DomainError) => UseCaseError> = {
  invalid_question: validation,
  invalid_description: validation,
  invalid_close_time: validation,
  invalid_starting_price: validation,
  invalid_funding_amount: validation,
  invalid_outcome: validation,
  invalid_sharing: validation,
  invalid_share_link: validation,
  invalid_tenant_id: validation,
  invalid_transition: (error) => invalidState(error.message),
};

/** The error a caller can act on for a violated domain rule. */
export const fromDomainError = (error: DomainError): UseCaseError => TRANSLATIONS[error.code](error);

/** Runs domain code; a rule it breaks comes out as a use-case error, anything else passes through. */
export function guardDomain<T>(run: () => T): T {
  try {
    return run();
  } catch (caught) {
    throw caught instanceof DomainError ? fromDomainError(caught) : caught;
  }
}
