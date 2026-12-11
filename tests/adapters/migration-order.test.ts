import { describe, expect, it } from "vitest";
import { migrationOrder } from "../../src/adapters/postgres/migrate.js";

describe("migrationOrder", () => {
  it("orders by the number, not as text: 1000 runs after 999", () => {
    expect(migrationOrder(["1000_c.sql", "010_b.sql", "999_d.sql", "002_a.sql"])).toEqual(["002_a.sql", "010_b.sql", "999_d.sql", "1000_c.sql"]);
  });

  it("treats leading zeros as no difference and breaks a tie by the whole name", () => {
    expect(migrationOrder(["0010_b.sql", "010_a.sql", "009_z.sql"])).toEqual(["009_z.sql", "0010_b.sql", "010_a.sql"]);
  });

  it("orders numbers beyond the range of a double", () => {
    expect(migrationOrder(["99999999999999999999_b.sql", "99999999999999999998_a.sql"])).toEqual(["99999999999999999998_a.sql", "99999999999999999999_b.sql"]);
  });

  it("leaves its argument alone", () => {
    const names = ["002_b.sql", "001_a.sql"];
    migrationOrder(names);
    expect(names).toEqual(["002_b.sql", "001_a.sql"]);
  });
});
