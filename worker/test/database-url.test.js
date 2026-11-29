import { describe, expect, it } from "vitest";
import { databaseUrlProblem, normalizeDatabaseUrl } from "../src/diag.js";

const url = (pw) => `postgresql://postgres.abc:${pw}@aws-0-ap-south-1.pooler.supabase.com:6543/postgres`;
const passwordOf = (u) => decodeURIComponent(new URL(u).password);

describe("DATABASE_URL clean-up", () => {
  it("keeps a good address and encodes symbols in the password", () => {
    for (const pw of ["abc123XYZ", "p@ss#w/rd?:1", "a%b", "x[1]y"]) {
      const out = normalizeDatabaseUrl(url(pw));
      expect(passwordOf(out)).toBe(pw);
      expect(new URL(out).hostname).toBe("aws-0-ap-south-1.pooler.supabase.com");
      expect(databaseUrlProblem(url(pw))).toBe("");
    }
    expect(passwordOf(normalizeDatabaseUrl(url("p%40ss")))).toBe("p@ss"); // already encoded stays correct
  });
  it("removes quotes, spaces around it and a DATABASE_URL= prefix", () => {
    for (const v of [`"${url("abc1")}"`, `  ${url("abc1")}\n`, `DATABASE_URL=${url("abc1")}`]) {
      expect(normalizeDatabaseUrl(v)).toBe(url("abc1"));
    }
  });
  it("explains what is wrong without showing the password", () => {
    const cases = [["", "empty"], ["hello", "does not start"], [url("[YOUR-PASSWORD]"), "square brackets"],
      [url("[secretpw]"), "square brackets"], ["postgresql://postgres.abc:secretpw", "incomplete"]];
    for (const [v, words] of cases) {
      const msg = databaseUrlProblem(v);
      expect(msg).toContain(words);
      expect(msg).not.toContain("secretpw");
    }
  });
});
