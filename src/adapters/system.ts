import { randomBytes } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import type { Clock, IdGenerator, ShareTokenGenerator } from "../usecases/ports.js";

export const systemClock: Clock = { now: () => new Date() };

/** Ids are UUIDv7 made here, not by the store. */
export const randomIds: IdGenerator = {
  newId: () => uuidv7(),
};

export const randomShareTokens: ShareTokenGenerator = {
  newToken: () => randomBytes(32).toString("base64url"),
};
