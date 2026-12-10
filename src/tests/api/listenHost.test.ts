import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveListenHost } from "../../api/listenHost.js";

describe("development server listen host", () => {
  it("binds to loopback outside production", () => {
    expect(resolveListenHost({})).toBe("127.0.0.1");
    expect(resolveListenHost({ NODE_ENV: "development" })).toBe("127.0.0.1");
  });

  it("keeps the all-interfaces default in production", () => {
    expect(resolveListenHost({ NODE_ENV: "production" })).toBe("0.0.0.0");
  });

  it("lets API_HOST, then HOST, override the default", () => {
    expect(resolveListenHost({ API_HOST: "10.0.0.5", HOST: "10.0.0.6" })).toBe("10.0.0.5");
    expect(resolveListenHost({ HOST: " ::1 ", NODE_ENV: "production" })).toBe("::1");
    expect(resolveListenHost({ API_HOST: "   " })).toBe("127.0.0.1");
  });

  it("server.ts no longer hard-codes 0.0.0.0", () => {
    const source = readFileSync(resolve("server.ts"), "utf8");
    expect(source).not.toContain('app.listen(PORT, "0.0.0.0"');
    expect(source).toContain("resolveListenHost(process.env)");
    expect(source).toContain("app.listen(PORT, host");
  });
});
