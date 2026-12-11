import { readTenantEvent } from "../../domain/tenant.js";
import type { Logger } from "../../usecases/ports.js";
import type { ChangeTenantStatusUseCase, ProvisionTenantUseCase } from "../../usecases/use-cases.js";

/** What the consumer does with a message: "ack" it, or have the broker "redeliver" it after a pause. */
export type Verdict = "ack" | "redeliver";

/** Decodes the message body; undefined when it is not JSON. */
function parseBody(data: Uint8Array): { json: unknown } | undefined {
  try {
    return { json: JSON.parse(new TextDecoder().decode(data)) };
  } catch {
    return undefined;
  }
}

/** The use cases a message of the TENANTS stream can reach. */
export type TenantEventUseCases = { provision: ProvisionTenantUseCase; changeStatus: ChangeTenantStatusUseCase };

/**
 * Decides what to do with one message of the TENANTS stream. It knows no NATS types, so the rules can be tested alone.
 * A message that cannot be used (no JSON, no CloudEvent 1.0, another type, wrong fields) is logged and acknowledged:
 * delivering it again would change nothing, and it must not block the messages behind it. A usable event goes to its
 * use case, which commits its inbox entry and its effect together; the verdict is "ack" once that has returned, so
 * the broker only forgets the event after the commit. When the use case fails, nothing was written, and the verdict
 * is "redeliver".
 */
export async function handleTenantMessage(data: Uint8Array, useCases: TenantEventUseCases, logger: Logger): Promise<Verdict> {
  const body = parseBody(data);
  if (body === undefined) {
    logger.warn({ bytes: data.byteLength }, "A message of the TENANTS stream is not JSON; skipping it");
    return "ack";
  }

  const event = readTenantEvent(body.json);
  if (event.kind === "ignored") {
    logger.warn({ eventId: event.eventId, reason: event.reason }, "A message of the TENANTS stream is not a usable tenant event; skipping it");
    return "ack";
  }

  const { notice } = event;
  try {
    if (event.kind === "tenant_created") await useCases.provision.execute(event.notice);
    else await useCases.changeStatus.execute(event.notice);
    return "ack";
  } catch (error) {
    const { tenantId, eventId, correlationId, eventType } = notice;
    logger.error({ tenantId, eventId, eventType, correlationId, err: error }, "A tenant event could not be processed; it will be delivered again");
    return "redeliver";
  }
}
