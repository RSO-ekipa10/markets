import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import { DEFAULT_SHARING, LINK_TYPES, WHO_MAY_SHARE, parseSharing, sharingRefusal } from "../../src/domain/sharing.js";
import type { SharingInput } from "../../src/domain/sharing.js";

describe("parseSharing", () => {
  it("lets members share with members when nothing is chosen, field by field", () => {
    expect(parseSharing()).toEqual({ whoMayShare: "members", linkTypes: ["members"] });
    expect(parseSharing({})).toEqual(DEFAULT_SHARING);
    expect(parseSharing({ whoMayShare: "admins" })).toEqual({ whoMayShare: "admins", linkTypes: ["members"] });
    expect(parseSharing({ linkTypes: ["everyone"] })).toEqual({ whoMayShare: "members", linkTypes: ["everyone"] });
  });

  it("keeps each type once and in one order, and an empty list as it is", () => {
    expect(parseSharing({ linkTypes: ["everyone", "members", "everyone", "profiles"] }).linkTypes).toEqual(["members", "profiles", "everyone"]);
    expect(parseSharing({ linkTypes: [] }).linkTypes).toEqual([]);
  });

  it.each<[string, SharingInput, string]>([
    ["an unknown group", { whoMayShare: "everyone" }, "sharing.whoMayShare"],
    ["a group in capitals", { whoMayShare: "Members" }, "sharing.whoMayShare"],
    ["an unknown type among known ones", { linkTypes: ["members", "friends"] }, "sharing.linkTypes"],
  ])("refuses %s and names the field", (_what, input, field) => {
    expect(() => parseSharing(input)).toThrow(DomainError);
    expect(() => parseSharing(input)).toThrow(expect.objectContaining({ code: "invalid_sharing", field }));
  });
});

describe("sharingRefusal", () => {
  const admin = { isAdmin: true };
  const trader = { isAdmin: false };

  it("asks who shares: nobody, admins or every member", () => {
    const refusals = WHO_MAY_SHARE.map((whoMayShare) => {
      const policy = { whoMayShare, linkTypes: LINK_TYPES };
      return [whoMayShare, sharingRefusal(policy, admin, "members"), sharingRefusal(policy, trader, "members")];
    });
    expect(refusals).toEqual([
      ["none", "caller", "caller"],
      ["admins", null, "caller"],
      ["members", null, null],
    ]);
  });

  it("asks for the type too, also of an admin", () => {
    const policy = parseSharing({ whoMayShare: "members", linkTypes: ["members", "profiles"] });
    expect(LINK_TYPES.map((type) => sharingRefusal(policy, admin, type))).toEqual([null, null, "link_type"]);
    expect(sharingRefusal(parseSharing({ linkTypes: [] }), admin, "members")).toBe("link_type");
  });
});
