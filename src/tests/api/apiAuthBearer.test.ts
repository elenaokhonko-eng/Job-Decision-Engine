import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiAuthMiddleware } from "../../api/v2/auth.js";

function run(authorization: string | undefined) {
  const result = { status: 0, next: false };
  const req: any = { header: (name: string) => (name.toLowerCase() === "authorization" ? authorization : undefined) };
  const res: any = {
    setHeader() {},
    status(code: number) {
      result.status = code;
      return this;
    },
    json() {},
  };
  apiAuthMiddleware()(req, res, () => {
    result.next = true;
  });
  return result;
}

describe("apiAuthMiddleware bearer parsing", () => {
  const saved = { token: process.env.JDEC_API_TOKEN, legacy: process.env.API_TOKEN };
  beforeEach(() => {
    process.env.JDEC_API_TOKEN = "s3cret-token";
    delete process.env.API_TOKEN;
  });
  afterEach(() => {
    if (saved.token === undefined) delete process.env.JDEC_API_TOKEN;
    else process.env.JDEC_API_TOKEN = saved.token;
    if (saved.legacy === undefined) delete process.env.API_TOKEN;
    else process.env.API_TOKEN = saved.legacy;
  });

  it("accepts the right token, any scheme case and extra spaces", () => {
    expect(run("Bearer s3cret-token").next).toBe(true);
    expect(run("bearer s3cret-token").next).toBe(true);
    expect(run("BEARER    s3cret-token  ").next).toBe(true);
    expect(run("Bearer\ts3cret-token").next).toBe(true);
  });

  it("rejects wrong, missing or malformed credentials", () => {
    for (const header of [undefined, "", "Bearer", "Bearer ", "Bearer wrong", "Basic s3cret-token", "Bearers3cret-token", "Bearers3cret-token x", "s3cret-token"]) {
      const out = run(header);
      expect(out.next, String(header)).toBe(false);
      expect(out.status, String(header)).toBe(401);
    }
  });

  it("handles a long whitespace run quickly", () => {
    const started = Date.now();
    const out = run(`Bearer${" ".repeat(8000)}x${" ".repeat(8000)}`);
    expect(out.status).toBe(401);
    expect(Date.now() - started).toBeLessThan(250);
  });
});
