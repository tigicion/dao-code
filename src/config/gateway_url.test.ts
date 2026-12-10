import { describe, expect, it } from "vitest";
import { normalizeGatewayUrl } from "./gateway_url.js";

describe("normalizeGatewayUrl", () => {
  it("preserves the gateway path or local port while removing trailing slashes", () => {
    expect(normalizeGatewayUrl(" https://gateway.test/api/v1/ ")).toBe("https://gateway.test/api/v1");
    expect(normalizeGatewayUrl("http://localhost:8080/")).toBe("http://localhost:8080");
  });
  it.each(["", "not-a-url", "ftp://host/v1", "https://name:password@host/v1", "https://host/?key=test", "https://host/#part"])(
    "rejects an invalid API base URL (%s)", (url) => { expect(normalizeGatewayUrl(url)).toBeNull(); },
  );
});
