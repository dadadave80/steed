import type { MissionSample, MissionWitness, PaymentsWitness } from "./signals";

// Public synthetic openings for cross-language tests. Never reuse in new agreements.
export const EXAMPLE_CONTEXT = "fa112233445566778899aabbccddeefffedcba98765432100123456789abcdef";

export function exampleMission(offset = 75): MissionWitness {
  const reference: MissionSample[] = Array.from({ length: 16 }, (_, i) => ({
    index: i + 1,
    t: 30 * i,
    x: 900 * i - 7000,
    y: 1500 - 160 * i,
  }));
  return {
    policy: "mission",
    policySalt: "ab".repeat(32),
    evidenceSalt: "ce".repeat(32),
    reference,
    samples: reference.map((p) => ({ ...p, y: p.y + (p.index === 11 ? offset : 0) })),
  };
}

export function examplePayments(repaired = false): PaymentsWitness {
  const tickets = ["01", "2a", "b7", "ff"].map((prefix) => prefix.repeat(32));
  return {
    policy: "payments",
    policySalt: "d5".repeat(32),
    tickets,
    records: tickets.slice(0, repaired ? 4 : 3),
  };
}
