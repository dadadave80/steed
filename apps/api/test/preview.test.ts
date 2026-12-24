import { expect, test } from "bun:test";
import { createServiceClient } from "../src/client";

test("only protected previews send the host's cookie on same-origin public reads", async () => {
  for (const protectedPreview of [undefined, false, true]) {
    const requests: [string, RequestCredentials | undefined][] = [];
    const api = createServiceClient({
      protectedPreview,
      fetch: async (url, init) => {
        requests.push([url, init?.credentials]);
        expect(init?.redirect).toBe("error");
        expect(init?.cache).toBe("no-store");
        const headers = new Headers(init?.headers);
        expect(headers.has("x-csrf-token")).toBeFalse();
        expect(headers.has("authorization")).toBeFalse();
        return Response.json(null);
      },
    });
    await api.restore();
    await api.latestReceipt("example");
    await api.receipt("example");
    const mode = protectedPreview ? "same-origin" : "omit";
    expect(requests).toEqual([
      ["/api/v1/session", "same-origin"],
      ["/api/v1/public/receipts/example/latest", mode],
      ["/api/v1/public/receipts/example/bundle", mode],
    ]);
  }
});
