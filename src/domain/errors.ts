// What can be wrong with a market, as stable codes. The use cases decide what each one means for a caller.
export const DOMAIN_ERROR_CODES = [
  "invalid_question",
  "invalid_description",
  "invalid_close_time",
  "invalid_starting_price",
  "invalid_funding_amount",
  "invalid_outcome",
  "invalid_sharing",
  "invalid_share_link",
  "invalid_tenant_id",
  "invalid_transition",
] as const;

export type DomainErrorCode = (typeof DOMAIN_ERROR_CODES)[number];

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  /** The request field the problem belongs to, when it belongs to one. */
  readonly field: string | undefined;

  constructor(code: DomainErrorCode, message: string, field?: string) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.field = field;
  }
}
