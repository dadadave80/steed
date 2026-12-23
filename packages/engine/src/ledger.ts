import type { Action, ChainJob, ChainRow, Invocation } from "@steed/chain";
import type { ExecutionContext } from "@steed/db";
import type { Confirmation, Deployment, Receipt } from "@steed/schema";
import type { Authorities, Keys } from "./releases";

export type { FundingRoute } from "@steed/db";
export type RequestAuth = { func: string; auth: [string] };
export type Call = { action: Action; auth?: RequestAuth };
export type History = (Invocation & { at: number })[];
export type ChainEffect = {
  method: Action["method"];
  confirmed: Confirmation | null;
  approval?: Omit<Confirmation, "eventIndex">;
  cpu?: number;
  memory?: number;
};
export type LedgerResult = {
  job: ChainJob;
  row?: ChainRow;
  history: History;
  effects: ChainEffect[];
};
export type Request = {
  id: string;
  history: History;
  calls: Call[];
  context: Pick<ExecutionContext, "now" | "effects" | "runId" | "operationId" | "fundingRoute">;
};
export interface Ledger {
  deployment: Deployment;
  authorities: Authorities;
  keys: Keys;
  perform(request: Request): Promise<LedgerResult>;
  simulateRepeat?(
    receipt: Receipt,
    history: History,
    now: number,
  ): Promise<{ error: 9; ledger: number | null }>;
}
