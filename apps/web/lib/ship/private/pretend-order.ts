// A pretend private order for the tests: the sample's three trips, and each of its four stops signs with an address that
// was made for it. The addresses, their statements and their locked keys are real ones, made by makeStop.
import { orderHash, shipmentId } from "@steed/sdk/shipment";
import type { Company } from "@steed/sdk/shipment-wire";
import type { Chain, Signer } from "@steed/sdk/waybill-types";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import { Account, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { type FakeApi, fakeSigner, fakeWorld, playWorld, type World } from "../fake";
import { DRAFT, SEATS, START, STOPS } from "../sample";
import type { Seat } from "../types";
import { START_WITH, short } from "./fund";
import { type deviceCompany, memoryShelf } from "./pretend-device";
import type { Looks } from "./ready";
import { makeStop, type StopGround, seatIn } from "./stop";
import { vouch } from "./vouch";

const seedOf = (n: number) => (0x60 + n).toString(16).repeat(32);
/** device: the company of this stop, by its key in the sample, has a passkey on this device. */
export async function hiddenOrder(
  device?: Awaited<ReturnType<typeof deviceCompany>> & { at: string },
  start = START,
) {
  let now = start;
  const seats = SEATS.map(({ n, name, short: said, what, key }): Seat => {
    const seat = { n, name, short: said, what, signer: fakeSigner(seedOf(n)) };
    return device?.at === key ? { ...seat, signer: device.seat.signer } : seat;
  });
  const own = await fakeWorld(() => now, {}, seats);
  const seat = (key: string) => seats[SEATS.findIndex((s) => s.key === key)] as Seat;
  const ref = `p${"5e".repeat(16)}`;
  const ground: StopGround = device?.ground ?? {
    origin: () => "http://localhost:4310",
    passkeyFor: () => undefined,
  };
  const { shelf, take } = memoryShelf(
    Object.fromEntries(seats.map((s) => [s.signer.address, seedOf(s.n)])),
  );
  const { rows, names } = own.api.dump();
  const row = rows.find(({ id }) => id === own.id);
  if (!row) throw Error("The sample has no order.");
  row.id = ref;
  /** What the pages know of each address that was made here, and which one a company signs with. */
  const companies = new Map<string, Company>();
  const signs = new Map<string, string>();
  for (const { position, company } of STOPS) {
    const [stop, holder] = [row.stops[position], seat(company)];
    if (!stop) throw Error("The sample has no such stop.");
    const [slot, secret, usual] = [`stop:${position}`, "5a".repeat(32), holder.signer.address];
    const { address, kept, statement } = await makeStop(
      { seat: holder, ref, slot, round: 1, name: holder.name, secret, had: null, shelf },
      ground,
    );
    take(ref, { company: usual, slot, round: 1, seat: secret, address, kept });
    stop.company = address;
    names.set(address, holder.name);
    own.chain.fund(address, START_WITH);
    signs.set(usual, address);
    companies.set(address, { address, name: holder.name, usual, statement });
  }
  const shipper = seat("shipper").signer.address;
  row.shipmentId = shipmentId({
    key: own.key,
    sponsor: shipper,
    origin: row.stops[0]?.company ?? "",
    destination: row.stops.at(-1)?.company ?? "",
    orderHash: orderHash(new TextEncoder().encode(DRAFT.orderFile)),
  });
  own.kept.saveShipment(ref, { key: own.key, box: own.box, order: DRAFT.orderFile });

  /** An answer as a private order's page gives it: each made address with its company and what both signed. */
  const dressed = <T>(value: T): T =>
    JSON.parse(JSON.stringify(value), (_, part) => companies.get(part?.address) ?? part);
  const api: FakeApi = {
    ...own.api,
    as: (address, by) =>
      new Proxy(own.api.as(signs.get(address) ?? address, by), {
        get: (real, name) => {
          const call = Reflect.get(real, name);
          return typeof call === "function"
            ? async (...given: unknown[]) => {
                const answer = await call(...given);
                return answer === undefined ? answer : dressed(answer);
              }
            : call;
        },
      }),
  };
  /** The pretend ledger has no envelope to sign. Each payer signs a real one here, as its own address. */
  const signing = (payer: Signer): Signer => ({
    ...payer,
    transaction: async () => {
      const [fee, networkPassphrase] = ["100", WAYBILL_PIN.passphrase];
      const envelope = new TransactionBuilder(new Account(payer.address, "0"), {
        fee,
        networkPassphrase,
      })
        .addOperation(Operation.bumpSequence({ bumpTo: "0" }))
        .setTimeout(0)
        .build();
      const signed = await payer.transaction(envelope.toXDR());
      const [by] = TransactionBuilder.fromXDR(signed, networkPassphrase).signatures;
      const mine = Keypair.fromPublicKey(payer.address);
      // The sample's other companies sign nothing here.
      if (companies.has(payer.address) && !(by && mine.verify(envelope.hash(), by.signature)))
        throw Error("The made address did not sign.");
      return signed;
    },
  });
  /** Whose keys each call to the ledger was given, in order. */
  const used: { kind: string; by: string[] }[] = [];
  const { send, half, createAccounts } = own.chain;
  const chain = {
    ...own.chain,
    send: ((act, by) => {
      used.push({ kind: act.kind, by: [by.payer, ...by.signers].map((s) => s.address) });
      return send(act, { ...by, payer: signing(by.payer) });
    }) as Chain["send"],
    half: ((act, signer) => {
      used.push({ kind: "half", by: [signer.address] });
      return half(act, signer);
    }) as Chain["half"],
    createAccounts: ((payer, addresses, each) => {
      used.push({ kind: "create", by: [payer.address] });
      return createAccounts(payer, addresses, each);
    }) as Chain["createAccounts"],
  };
  const world: World = { ...own, chain, api, id: ref };
  /** The looks before a lock and a pickup, on this ledger. owns: what Stellar says about a passkey. */
  const looks: Looks = {
    vouch: (at, places) => vouch(at, places, async () => "yes"),
    short: (addresses, payer) =>
      short(addresses, payer, {
        balanceOf: async (address) => own.chain.balance(address) || null,
        askFaucet: () => Promise.reject(Error("There is no faucet here.")),
        wait: async () => {},
      }),
  };
  const inOrder = (by: Seat, id: string) => seatIn(by, id, shelf, ground);
  return {
    world,
    ref,
    seat,
    signs,
    companies,
    shelf,
    ground,
    looks,
    used,
    inOrder,
    /** The world as the play takes it, on a browser that holds these companies only. */
    playing: (keys: readonly string[] = SEATS.map(({ key }) => key)) =>
      Object.assign(playWorld({ ...world, seats: keys.map(seat) }), { seatIn: inOrder, looks }),
    wait: (secs: number) => (now += secs),
    now: () => now,
  };
}
