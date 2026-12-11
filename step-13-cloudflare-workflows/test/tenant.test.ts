import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { databaseFor } from "../src/db";
import { envelope, tenantKey, tenantObjectName, type TenantContext } from "../src/tenant";

// Unit tests for the step 7 tenant helpers that every later step builds on.
const ctx: TenantContext = { orgId: "org_a", userId: "u1", role: "member", tier: "shared", dbBinding: null, requestId: "r1" };

describe("tenant helpers", () => {
  it("tenantKey always starts with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:org_a:settings");
    expect(tenantKey(ctx, "limits", "daily")).toBe("org:org_a:limits:daily");
  });

  it("tenantKey refuses parts that could escape the company's prefix", () => {
    expect(() => tenantKey(ctx, "x:org:org_b")).toThrow();
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "a:b" }, "settings")).toThrow();
  });

  it("tenantObjectName gives one Durable Object name per user per company (step 11)", () => {
    expect(tenantObjectName(ctx, "user", "u1")).toBe("org:org_a:user:u1");
    expect(tenantObjectName({ orgId: "org_b" }, "user", "u1")).not.toBe(tenantObjectName(ctx, "user", "u1"));
    expect(() => tenantObjectName(ctx, "user", "")).toThrow(); // no user, no object
    expect(() => tenantObjectName(ctx, "user", "u1:evil")).toThrow(); // can't escape into another name
  });

  it("an envelope carries only company, user and request", () => {
    expect(envelope(ctx)).toEqual({ orgId: "org_a", userId: "u1", requestId: "r1" });
  });
});

describe("the tenant router", () => {
  it("sends shared companies to the shared database", () => {
    expect(databaseFor(env, ctx)).toBe(env.HYPERDRIVE.connectionString);
  });

  it("sends a dedicated company to its own database", () => {
    expect(databaseFor(env, { tier: "dedicated", dbBinding: "HYPERDRIVE_ENTERPRISE" })).toBe(env.HYPERDRIVE_ENTERPRISE.connectionString);
    expect(env.HYPERDRIVE_ENTERPRISE.connectionString).not.toBe(env.HYPERDRIVE.connectionString);
  });

  it("fails closed: a dedicated company never falls back to the shared database", () => {
    expect(() => databaseFor(env, { tier: "dedicated", dbBinding: null })).toThrow();
    expect(() => databaseFor(env, { tier: "dedicated", dbBinding: "HYPERDRIVE_NOPE" })).toThrow();
    expect(() => databaseFor(env, { tier: "dedicated", dbBinding: "DB" })).toThrow(); // not a Hyperdrive binding name
  });
});
