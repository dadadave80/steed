import { ServiceError } from "@steed/db";
import type { Context } from "hono";
import { z } from "zod";

const decimal = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const point = z.tuple([decimal, decimal, z.literal("1")]);
const pair = z.tuple([decimal, decimal]);
const base64 = (max: number) => z.base64().min(4).max(max);
const ownerAuthorization = z.strictObject({
  func: base64(4096),
  auth: z.tuple([base64(12288)]),
});
const approval = ownerAuthorization.extend({
  nonce: z.string().regex(/^[0-9a-f]{64}$/),
  expires: z.int().positive(),
  owner: z.string().regex(/^[CG][A-Z2-7]{55}$/),
});

const startFields = {
  kind: z.enum(["mission", "payments"]),
  deviation: z.boolean().optional(),
  rail: z.enum(["x402", "mpp"]).optional(),
};
function validOption(input: z.infer<typeof draftObject>) {
  return input.kind === "mission" ? input.rail === undefined : input.deviation === undefined;
}

const draftObject = z.strictObject(startFields);
export const draft = draftObject.refine(validOption);
export const start = z
  .strictObject({ ...startFields, approval: approval.optional() })
  .refine(validOption);
export const empty = z.strictObject({});
export const revoke = z.union([ownerAuthorization, empty]);
export const claims = z.strictObject({
  revision: z.int().nonnegative(),
  proof: z.strictObject({
    pi_a: point,
    pi_b: z.tuple([pair, pair, z.tuple([z.literal("1"), z.literal("0")])]),
    pi_c: point,
    protocol: z.literal("groth16"),
    curve: z.literal("bn128"),
  }),
  publicSignals: z.array(decimal).length(6),
});

export function assertJson(c: Context) {
  if (!/^application\/json(?:\s*;|$)/i.test(c.req.header("content-type") ?? "")) {
    throw new ServiceError("BAD_REQUEST");
  }
}

export async function parseBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  assertJson(c);
  const input = await c.req.json().catch(() => {
    throw new ServiceError("BAD_REQUEST");
  });
  const result = schema.safeParse(input);
  if (!result.success) throw new ServiceError("BAD_REQUEST");
  return result.data;
}

export function revision(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const digits = header.replace(/^"([0-9]+)"$/, "$1");
  if (!/^(0|[1-9][0-9]{0,8})$/.test(digits)) throw new ServiceError("BAD_REQUEST");
  return Number(digits);
}
