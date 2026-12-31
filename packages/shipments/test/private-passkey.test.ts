// Companies with a passkey have a C address and sign in with their device. A stop of theirs signs waybills with an
// ordinary address made for the order. The shipper, the first carrier and the hub are such companies here.
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { pageKey, resultSecret, sealBox, seatSecret, tokenDigest, tokenOf } from "@steed/sdk/private";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { simulatedRpc } from "../../auth-service/test/simulated-rpc.ts";
import {
  accept,
  EVERYBODY,
  facts,
  fault,
  invite,
  keptKey,
  lock,
  locked,
  REFUSED,
  report,
  served,
  started,
  taking,
  termsFor,
  waybillOf,
} from "./private-world.ts";
import { START, type World, world } from "./world.ts";

let stellar: ReturnType<typeof simulatedRpc>;
beforeAll(() => {
  // The sign-in runs in this process, so its clock is the world's.
  setSystemTime(new Date(START * 1000));
  stellar = simulatedRpc();
});
afterAll(() => {
  stellar.stop();
  setSystemTime();
});

test("companies with a passkey do everything a company does, on every private route there is", async () => {
  await using w = await world({ sponsor: stellar.sponsor });
  const shipper = await w.enterPasskey("shipper");
  const carrier1 = await w.enterPasskey("carrier1");
  const hub = await w.enterPasskey("hub");
  for (const { address } of [shipper, carrier1, hub]) expect(StrKey.isValidContract(address)).toBe(true);
  const used = new Set<string>();
  const note = (method: string, path: string) =>
    used.add(`${method} ${path.replace(/p[0-9a-f]{32}/, ":ref").replace(/\?.*/, "")}`);
  const noted: World = {
    ...w,
    get: (who, path, headers) => {
      note("GET", path);
      return w.get(who, path, headers);
    },
    post: (who, path, data, headers) => {
      note("POST", path);
      return w.post(who, path, data, headers);
    },
  };
  const side = served(noted);
  const o = await started(side);
  const s = side.wire("shipper");
  await invite(side, o, [...EVERYBODY.map(([slot]) => slot), "carrier:5"]);
  await s.uninvite(o.ref, "carrier:5", 1);
  const made = Keypair.random();
  // The key of the made address is locked under the hub's own passkey, so the box names it.
  const kept = (await keptKey(o)).replace('"credentialId":null', `"credentialId":"${hub.credentialId}"`);
  const answer = { ...(await taking(o, "stop:1", { signs: made, by: hub.address })), kept };
  // The usual address of a company with a passkey is a contract, and never a made address for somebody else.
  expect(await fault(side.wire("hub").accept({ ...answer, signs: hub.address }))).toBe(REFUSED.bad);
  expect((await side.wire("hub").accept(answer)).seat).toMatchObject({ signs: made.publicKey(), kept });
  o.places.set("stop:1", { slot: "stop:1", who: "hub", round: 1, signs: made });
  for (const [slot, who] of EVERYBODY) if (slot !== "stop:1") await accept(side, o, slot, who);
  expect((await side.wire("hub").open(answer.token)).seat).toMatchObject({
    signs: made.publicKey(),
    kept,
  });

  const S = seatSecret(o.root, "carrier:1", 1);
  const box = await sealBox(pageKey(S), `seat|${o.ref}|carrier:1|1`, { v: 1 });
  await s.pages(o.ref, { seats: [{ slot: "carrier:1", round: 1, revision: 2, box }] });
  const at = { position: 1, attempt: 0 };
  const terms = termsFor(side, o, at, { sponsor: shipper.address, carrier: carrier1.address });
  const waybill = waybillOf(side, at, terms);
  await s.waybill(o.ref, waybill);
  await s.forgetWaybill(o.ref, { ...at, was: waybill.waybillId });
  const id = await lock(side, o, at, { terms, state: "moving", picked: w.now() });
  w.wait(3);
  const mine = await facts(side, o, "carrier1");
  expect(mine.me).toBe(carrier1.address);
  expect(mine.mine).toMatchObject([{ slot: "carrier:1", page: box, pageRevision: 2 }]);
  expect(mine.trips).toMatchObject([
    { state: "moving", carrier: carrier1.address, receiver: made.publicKey(), waybillId: id },
  ]);
  // The hub files with its made address, and nobody but the shipper reads whose that is.
  const filed = await side.wire("hub").report(o.ref, await report(o, at, id));
  expect(filed.signer).toBe(made.publicKey());
  expect(JSON.stringify(await facts(side, o, "carrier1"))).not.toContain(hub.address);
  expect(JSON.stringify(await facts(side, o))).toContain(hub.address);
  const Q = resultSecret(o.root);
  await s.result(o.ref, { digest: tokenDigest(Q), box: await locked("result"), trips: 3 });
  expect((await side.reader.result(tokenOf(Q))).outcome).toBe("open");
  for (const who of ["shipper", "carrier1", "hub"] as const)
    expect((await side.wire(who).list()).orders.map(({ ref }) => ref)).toEqual([o.ref]);
  // Another device of the same company is the same company. Another passkey is another one.
  await w.enterPasskey("hub", hub.device);
  expect((await facts(side, o, "hub")).me).toBe(hub.address);
  await w.enterPasskey("hub");
  expect(await fault(facts(side, o, "hub"))).toBe(REFUSED.none);
  await side.wire("carrier1").forgetName();
  const draft = await started(side);
  await s.remove(draft.ref);

  const all = w.app.routes
    .filter((r) => /^(GET|POST)$/.test(r.method) && /^\/api\/v1\/private\/[^*]+$/.test(r.path))
    .map((r) => `${r.method} ${r.path.replace("/api/v1", "")}`);
  expect([...used].sort()).toEqual([...new Set(all)].sort());
});
