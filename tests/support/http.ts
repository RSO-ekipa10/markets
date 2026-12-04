/** The URL of the first argument of a fetch call. */
export const requestUrl = (input: string | URL | Request): string => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

/** The body of a fetch call that sent text. */
export const requestBody = (init?: RequestInit): string => (typeof init?.body === "string" ? init.body : "");

/** A fetch that never answers and fails as fetch does when its signal aborts. */
export function neverAnswers(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError")));
  });
}
