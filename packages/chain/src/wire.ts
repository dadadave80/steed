import { Buffer } from "buffer";
/** Canonical 32-byte encoding at the snarkjs / Soroban boundary. */
export const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const COORDINATE = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
export function word(value: string | bigint, ceiling = 1n << 256n): Buffer {
  if (typeof value === "string" && !/^(0|[1-9]\d{0,77})$/.test(value))
    throw Error("Invalid unsigned integer");
  const n = BigInt(value);
  if (n < 0n || n >= ceiling) throw Error("Integer outside its encoding range");
  return Buffer.from(n.toString(16).padStart(64, "0"), "hex");
}
function g1(point: string[]) {
  if (point.length !== 3 || point[2] !== "1") throw Error("Expected affine G1");
  return Buffer.concat([word(point[0]!, COORDINATE), word(point[1]!, COORDINATE)]);
}
function g2(point: string[][]) {
  if (
    point.length !== 3 ||
    point.some((p) => p.length !== 2) ||
    point[2]![0] !== "1" ||
    point[2]![1] !== "0"
  )
    throw Error("Expected affine G2");
  // snarkjs stores c0 before c1. The Stellar host uses c1 || c0 per coordinate.
  return Buffer.concat(
    point.slice(0, 2).flatMap((p) => [word(p[1]!, COORDINATE), word(p[0]!, COORDINATE)]),
  );
}
type Groth16 = { protocol: string; curve: string };
function check(t: Groth16) {
  if (t.protocol !== "groth16" || t.curve !== "bn128") throw Error("Unsupported proving system");
}
export function encodeKey(
  key: Groth16 & {
    nPublic: number;
    vk_alpha_1: string[];
    vk_beta_2: string[][];
    vk_gamma_2: string[][];
    vk_delta_2: string[][];
    IC: string[][];
  },
) {
  check(key);
  if (key.nPublic !== 6 || key.IC.length !== 7) throw Error("Wrong verification key shape");
  return {
    alpha: g1(key.vk_alpha_1),
    beta: g2(key.vk_beta_2),
    gamma: g2(key.vk_gamma_2),
    delta: g2(key.vk_delta_2),
    ic: key.IC.map(g1),
  };
}
export function encodeProof(proof: Groth16 & { pi_a: string[]; pi_b: string[][]; pi_c: string[] }) {
  check(proof);
  return { a: g1(proof.pi_a), b: g2(proof.pi_b), c: g1(proof.pi_c) };
}
export function encodeSignals(signals: string[]) {
  if (signals.length !== 6) throw Error("Expected six public signals");
  return signals.map((s) => word(s, FIELD));
}
export function vectorBytes(
  key: Parameters<typeof encodeKey>[0],
  bundle: { proof: Parameters<typeof encodeProof>[0]; publicSignals: string[] },
) {
  const { alpha, beta, gamma, delta, ic } = encodeKey(key);
  const { a, b, c } = encodeProof(bundle.proof);
  return Buffer.concat([
    alpha,
    beta,
    gamma,
    delta,
    ...ic,
    a,
    b,
    c,
    ...encodeSignals(bundle.publicSignals),
  ]);
}
