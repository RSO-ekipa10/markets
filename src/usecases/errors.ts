// Field names on a rejected body. The HTTP mapping of use-case errors arrives with the routes.

export interface FieldError {
  field: string;
  message: string;
}
