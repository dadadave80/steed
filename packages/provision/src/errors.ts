const reasons = {
  CONFIRM: "Testnet changes require the explicit --confirm-testnet-writes flag.",
  CONFIG: "Testnet configuration is incomplete or invalid.",
  PRIVATE_PATH: "Use a private project directory outside Git with owner-only permissions.",
  BUSY: "Another provisioner owns this directory. Check for a running process before recovery.",
  ARTIFACTS: "Build the pinned Steed Wasm and verify the proof release first.",
  PIN: "The public deployment pin does not match the approved release.",
  WRONG_NETWORK: "Expected Stellar Testnet at protocol 30 or later.",
  ROLLBACK: "The ledger is older than the saved checkpoint. Check for a Testnet reset or stale RPC.",
  MISSING:
    "A previously confirmed account or contract is missing. Check Testnet reset and TTL before issuing a fresh epoch.",
  MISMATCH: "The live code, owner, verification key or immutable settings differ from this release.",
  EARLY:
    "The gateway delay has not elapsed on the ledger. Check status for the earliest execution time.",
  PROPOSAL: "The policy hash or proposal number does not match the current gateway state.",
  DROPPED: "The transaction is absent for its full time window. Check gateway status before retrying.",
  NATIVE: "The native Testnet XLM asset contract is unavailable.",
  QUOTA: "This action exceeds the provisioning fee or reserve budget.",
  FRIEND_PENDING:
    "A faucet request was already attempted. Wait for confirmation before any explicit retry.",
  PENDING: "Submission status is uncertain. Rerun the same command in the same directory to reconcile.",
  FAILED:
    "The provisioning transaction failed on Testnet. Inspect its public hash and retry in the same directory.",
  UNAVAILABLE: "The Testnet service is unavailable. Retry from the existing journal.",
} as const;
export type ProvisionCode = keyof typeof reasons;

export class ProvisionError extends Error {
  constructor(
    readonly code: ProvisionCode,
    readonly transactionHash?: string,
  ) {
    super(reasons[code]);
    this.name = "ProvisionError";
  }
}

export function check(value: unknown, code: ProvisionCode): asserts value {
  if (!value) throw new ProvisionError(code);
}

export function safeError(error: unknown, fallback: ProvisionCode = "UNAVAILABLE") {
  return error instanceof ProvisionError ? error : new ProvisionError(fallback);
}
