import { digest } from "@steed/schema";

export type Wallet = { address: string; sign: (xdr: string) => Promise<string> };
export type TransactionRequest = Readonly<{
  signer: string;
  hash: string;
  summary: string;
  xdr: string;
  expiresAt: number;
  feeStroops: string;
}>;
export type Approval = {
  request: TransactionRequest;
  target: string;
  label: string;
  check: (xdr: string) => string;
  submit: (xdr: string) => Promise<string>;
  refresh?: (status: "confirmed" | "failed") => Promise<void>;
};

export class InputNotice extends Error {}
export function walletNotice(value: unknown) {
  if (value instanceof InputNotice) return value.message;
  // Use our own messages even for objects supplied by the wallet or an RPC.
  const code = typeof value === "object" && value !== null && "code" in value ? value.code : null;
  switch (code) {
    case "WALLET_UNAVAILABLE":
      return "Open Varial with a funded Stellar Testnet account and try connecting again.";
    case "WRONG_NETWORK":
      return "Switch Varial to Stellar Testnet before connecting.";
    case "CANCELLED":
      return "Wallet approval cancelled. Nothing was submitted.";
    case "ACCOUNT_CHANGED":
      return "Your wallet account changed. Reconnect and review the action again.";
    case "BUSY":
      return "Finish the current wallet prompt first.";
    case "INVALID_INPUT":
      return "Check the address, authority, available balance, job and deadline. Refresh the ledger before trying again.";
    case "TOO_EARLY":
      return "The filing window is still open. Wait for the deadline on Stellar.";
    case "ALREADY_CLOSED":
      return "This agreement has already closed. Check its receipt for the final transfer.";
    case "REJECTED":
      return "Stellar rejected the transaction. Refresh before starting a new review.";
    case "SCOPE":
    case "SIGNATURE":
      return "The wallet response doesn’t match this review. Nothing was submitted.";
    case "SIMULATION":
      return "Stellar couldn’t simulate this action. Refresh the ledger and check the wallet balance.";
    case "NOT_WORKER":
      return "Connect the worker wallet named in the funded agreement.";
    case "STALE_REVISION":
    case "ALREADY_APPLIED":
      return "A newer result may already be on Stellar. Refresh before continuing.";
    case "REVOKED":
      return "Spending is stopped. You can still claim eligible work before filing closes.";
    case "UNTRUSTED_EVIDENCE":
      return "The evidence does not match the ledger. Check the original plan file.";
    case "NOT_AUTHORIZED":
      return "Use the approved account for this action.";
    case "STALE":
    case "EXPIRED":
    case "USED":
      return "The review is no longer current. Refresh the ledger and review the action again.";
    case "FEE_LIMIT":
      return "The network fee exceeds the limit. Try again later.";
    case "ARTIFACT_MISMATCH":
      return "The deployment doesn’t match the reviewed Testnet release. Check the contract address.";
    case "HISTORY_UNAVAILABLE":
      return "This Stellar node no longer has the records needed for the check.";
    case "SETTLEMENT_MISMATCH":
    case "UNVERIFIED":
      return "The current ledger does not confirm the expected contract or operation. Review the identifiers before continuing.";
    default:
      return "Couldn’t complete this check. Verify the Testnet account, job and connection, then refresh.";
  }
}

export async function signReview(
  wallet: Wallet,
  approval: Approval,
  current: () => boolean,
  now = () => Math.floor(Date.now() / 1000),
) {
  const { request, check } = approval;
  if (
    !current() ||
    !digest.safeParse(request.hash).success ||
    request.signer !== wallet.address ||
    !Number.isSafeInteger(request.expiresAt) ||
    request.expiresAt <= now()
  )
    throw new InputNotice("The review has expired or the account has changed. Start a new review.");
  const signed = await wallet.sign(request.xdr);
  if (
    !current() ||
    request.expiresAt <= now() ||
    request.signer !== wallet.address ||
    check(signed) !== request.hash
  )
    throw new InputNotice(
      "The review changed or expired while the wallet was open. Nothing was submitted.",
    );
  return signed;
}
