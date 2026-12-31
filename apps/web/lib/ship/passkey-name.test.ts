import { expect, test } from "bun:test";
import { namedPasskeys } from "./passkey-name";

type Given = Parameters<typeof namedPasskeys>;
const device = (handle?: string) =>
  ({
    supported: () => true,
    register: async () => ({ id: "new" }),
    assert: async () => ({ id: "old", response: { userHandle: handle } }),
  }) as unknown as Given[0];

test("the device is told the company's name for a passkey that was made or used here, and for no other", async () => {
  const told: unknown[] = [];
  const signals = { signalCurrentUserDetails: async (details: object) => void told.push(details) };
  const named = namedPasskeys(device("user-old"), () => signals);
  named.call("steed.test", "new", "Alder Vale");
  expect(told).toEqual([]);
  await named.passkeys.register({ user: { id: "user-new" } } as never);
  await named.passkeys.assert({} as never);
  named.call("steed.test", "new", "Alder Vale");
  named.call("steed.test", "old", "Kestrel");
  named.call("steed.test", "another", "Nobody");
  expect(told).toEqual([
    { rpId: "steed.test", userId: "user-new", name: "Alder Vale", displayName: "Alder Vale" },
    { rpId: "steed.test", userId: "user-old", name: "Kestrel", displayName: "Kestrel" },
  ]);
});

test("a browser that cannot rename a passkey, and a device that refuses, stop nothing", async () => {
  const refuses = { signalCurrentUserDetails: () => Promise.reject(Error("no")) };
  for (const signals of [undefined, {}, refuses]) {
    const named = namedPasskeys(device("user"), () => signals);
    await named.passkeys.assert({} as never);
    named.call("steed.test", "old", "Kestrel");
    await Bun.sleep(0);
  }
  // A device that gives no handle cannot be told which passkey is meant.
  const told: unknown[] = [];
  const none = namedPasskeys(device(), () => ({
    signalCurrentUserDetails: async (details) => void told.push(details),
  }));
  await none.passkeys.assert({} as never);
  none.call("steed.test", "old", "Kestrel");
  expect(told).toEqual([]);
});
