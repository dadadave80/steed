// Whether each address made for this order really is the company's that the page names. The shipper asks before a lock,
// a carrier before its pickup, and a reader of the full link on the page.
import type { Company } from "@steed/sdk/shipment-wire";

export type Vouched =
  | { kind: "ok" }
  /** It does not check. */
  | { kind: "bad"; company: Company }
  /** The passkey that signed does not open the company any more. */
  | { kind: "again"; company: Company }
  /** Stellar did not answer. That is not a no. */
  | { kind: "silent"; company: Company };
type Owns = typeof import("@steed/accounts/owned").ownsNow;
const ownsNow: Owns = async (owner) => (await import("@steed/accounts/owned")).ownsNow(owner);

/** When Stellar last said yes, by the whole question: the company, the passkey and its rule. Nothing else is kept. */
const yes = new Map<string, number>();
const MINUTE = 60_000;
async function opens(owner: Parameters<Owns>[0], owns: Owns) {
  const { address, credentialId, publicKey, ruleId } = owner;
  const question = JSON.stringify([address, credentialId, publicKey, ruleId]);
  const now = Date.now();
  const age = now - (yes.get(question) ?? Number.NEGATIVE_INFINITY);
  if (age >= 0 && age < MINUTE) return "yes";
  const answer = await owns(owner).catch(() => "silent" as const);
  if (answer === "yes") yes.set(question, now);
  else yes.delete(question);
  return answer;
}

/** Asks for each place whose company has usual. The first that is not ok is the answer. */
export async function vouch(
  ref: string,
  places: readonly { slot: string; company: Company }[],
  owns = ownsNow,
): Promise<Vouched> {
  const made = places.filter(({ company }) => company.usual !== undefined);
  if (!made.length) return { kind: "ok" };
  const { checkStatement } = await import("@steed/sdk/stop-address");
  const answers = await Promise.all(
    made.map(async ({ slot, company }): Promise<Vouched> => {
      const { usual, address, name, statement } = company;
      const same =
        usual !== undefined &&
        statement?.company === usual &&
        statement.name === name &&
        statement.address === address;
      const proof = same ? await checkStatement({ ref, slot }, statement) : null;
      if (!same || !proof) return { kind: "bad", company };
      if (proof === "key") return { kind: "ok" };
      const answer = await opens({ ...proof, address: usual }, owns);
      if (answer === "yes") return { kind: "ok" };
      return { kind: answer === "no" ? "again" : "silent", company };
    }),
  );
  return answers.find(({ kind }) => kind !== "ok") ?? { kind: "ok" };
}
