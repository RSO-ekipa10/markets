// Rule violations of the domain. Each carries a stable code; the use cases decide what it means for a caller.
export type DomainErrorCode =
  | "invalid_question"
  | "invalid_description"
  | "invalid_close_time"
  | "invalid_starting_price"
  | "invalid_funding_amount"
  | "invalid_outcome"
  | "invalid_tenant_id"
  | "invalid_transition";

export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = "DomainError";
  }
}
