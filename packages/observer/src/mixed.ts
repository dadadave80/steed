import { NATIVE } from "@steed/chain";
import { type Deployment, hashParts, rawDigest, TERMS, unsigned } from "@steed/schema";
import { StrKey } from "@stellar/stellar-sdk";
import { type ObserverPlan, valid } from "./plan.ts";

// The additional provider record is outside the four funded obligations. Its
// index belongs only to the private observer log, never to a funded ticket.
export const UNRELATED_INDEX = TERMS.count;
export const UNRELATED_STROOPS = 1_000_000n;
export type MixedProgram = Readonly<{ reportBuyer: string }>;

export function mixedProgram(d: Deployment, input?: MixedProgram): MixedProgram | undefined {
  if (!input) return;
  const { reportBuyer } = input;
  valid(
    StrKey.isValidEd25519PublicKey(reportBuyer) &&
      ![d.sponsor, d.worker, d.payee].includes(reportBuyer) &&
      ![d.observer, d.sensor, d.dock].some(
        (key) => StrKey.encodeEd25519PublicKey(rawDigest(key)) === reportBuyer,
      ),
  );
  return Object.freeze({ reportBuyer });
}

/** Bind this separate ordinary transfer to one run and the fixed amount. */
export function unrelatedTicket(id: string, worker: string, policySalt: string, program: MixedProgram) {
  return hashParts(
    "steed/observer-unrelated/1",
    rawDigest(id),
    StrKey.decodeEd25519PublicKey(worker),
    StrKey.decodeEd25519PublicKey(program.reportBuyer),
    StrKey.decodeContract(NATIVE),
    unsigned(UNRELATED_STROOPS),
    rawDigest(policySalt),
  );
}

export function paymentTerms(plan: ObserverPlan, index: number, mixed?: MixedProgram) {
  const { tickets, worker } = plan.funding.plan;
  valid(Number.isInteger(index) && index >= 0 && index <= UNRELATED_INDEX);
  if (index === UNRELATED_INDEX) {
    valid(mixed && !plan.recipients.includes(mixed.reportBuyer));
    const ticket = unrelatedTicket(plan.id, worker, plan.policySalt, mixed);
    valid(!tickets.includes(ticket));
    return { ticket, amount: UNRELATED_STROOPS, destination: mixed.reportBuyer };
  }
  return { ticket: tickets[index]!, amount: TERMS.beneficiary, destination: plan.recipients[index]! };
}
