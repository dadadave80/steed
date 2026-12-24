import { expect, test } from "bun:test";
import { Account, Contract, Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { AccountError, connectTransactionWallet, PROBLEMS, TESTNET } from "../src";
import { type TransactionExtension, transactionWallet } from "../src/wallet";

function unsigned(signer: string, method = "close") {
  return new TransactionBuilder(new Account(signer, "1"), {
    networkPassphrase: Networks.TESTNET,
    fee: "100",
  })
    .addOperation(new Contract(TESTNET.webauthnVerifierAddress).call(method))
    .setTimeout(120)
    .build()
    .toXdr();
}

function fixture() {
  const signer = Keypair.random();
  const address = signer.publicKey();
  const value = unsigned(address);
  const other = Keypair.random();
  const activity: string[] = [];
  const state = { network: String(Networks.TESTNET), address, connected: true };
  const sign = (body = value, key = signer, network: string = Networks.TESTNET) => {
    const tx = TransactionBuilder.fromXdr(body, network);
    tx.sign(key);
    return { signedTxXdr: tx.toXdr(), signerAddress: address };
  };
  const wallet: TransactionExtension = {
    isConnected: async () => {
      activity.push("connected");
      return { isConnected: state.connected };
    },
    getNetwork: async () => {
      activity.push("network");
      return { networkPassphrase: state.network };
    },
    requestAccess: async () => {
      activity.push("access");
      return { address };
    },
    getAddress: async () => {
      activity.push("address");
      return { address: state.address };
    },
    signTransaction: async (body, options) => {
      activity.push("signature");
      expect(body).toBe(value);
      expect(options).toEqual({ address, networkPassphrase: Networks.TESTNET });
      return sign();
    },
  };
  return {
    wallet,
    activity,
    other,
    address,
    state,
    value,
    sign,
    connect: () => transactionWallet(async () => wallet),
  };
}

test("standalone Varial checks Testnet before access, signs only on demand and checks identity around the prompt", async () => {
  const { activity, address, connect, value, sign } = fixture();
  const wallet = await connect();
  expect(wallet.address).toBe(address);
  expect(Object.keys(wallet)).toEqual(["address", "sign"]);
  expect(activity).toEqual(["connected", "network", "access", "connected", "address", "network"]);
  expect(await wallet.sign(value)).toBe(sign().signedTxXdr);
  expect(activity.slice(6)).toEqual([
    "connected",
    "address",
    "network",
    "signature",
    "connected",
    "address",
    "network",
  ]);
});

test("missing extension, unsupported signer or a non-Testnet connection never requests access", async () => {
  await expect(connectTransactionWallet()).rejects.toThrow(PROBLEMS.WALLET_UNAVAILABLE);
  for (const issue of ["missing", "unsupported", "wrong", "error"]) {
    const { state, connect, activity, wallet } = fixture();
    if (issue === "missing") state.connected = false;
    if (issue === "unsupported") Reflect.deleteProperty(wallet, "signTransaction");
    if (issue === "wrong") state.network = Networks.PUBLIC;
    if (issue === "error")
      wallet.getNetwork = async () => ({ error: true, networkPassphrase: Networks.TESTNET });
    await expect(connect()).rejects.toThrow(
      issue === "wrong" ? PROBLEMS.WRONG_NETWORK : PROBLEMS.WALLET_UNAVAILABLE,
    );
    expect(activity).not.toContain("access");
  }
});

test("identity and network changes before, during and after a prompt invalidate the result", async () => {
  for (const stage of ["access", "before", "after"]) {
    for (const issue of ["identity", "network", "disconnected"]) {
      const { state, connect, other, wallet, address, activity, sign, value } = fixture();
      const change = () => {
        if (issue === "identity") state.address = other.publicKey();
        if (issue === "network") state.network = Networks.PUBLIC;
        if (issue === "disconnected") state.connected = false;
      };
      const problem = issue === "network" ? PROBLEMS.WRONG_NETWORK : PROBLEMS.ACCOUNT_CHANGED;
      if (stage === "access") {
        wallet.requestAccess = async () => {
          change();
          return { address };
        };
        await expect(connect()).rejects.toThrow(problem);
      } else {
        const connection = await connect();
        if (stage === "before") change();
        else
          wallet.signTransaction = async () => {
            change();
            return sign();
          };
        await expect(connection.sign(value)).rejects.toThrow(problem);
      }
      expect(activity).not.toContain("signature");
    }
  }
});

test("reject other sources, multiple approvals, wrong signatures and changed transaction bodies", async () => {
  const { connect, value, other, address, activity, sign, wallet } = fixture();
  const connection = await connect();
  for (const input of ["invalid", "A".repeat(65537), unsigned(other.publicKey()), sign().signedTxXdr])
    await expect(connection.sign(input)).rejects.toThrow(PROBLEMS.SCOPE);
  expect(activity).not.toContain("signature");
  for (const response of [
    sign(value, other),
    sign(value, undefined, Networks.PUBLIC),
    sign(unsigned(address, "grant")),
    { signerAddress: address, signedTxXdr: value },
  ]) {
    wallet.signTransaction = async () => response;
    await expect(connection.sign(value)).rejects.toThrow(PROBLEMS.SCOPE);
  }
  wallet.signTransaction = async () => ({ ...sign(), signerAddress: other.publicKey() });
  await expect(connection.sign(value)).rejects.toThrow(PROBLEMS.ACCOUNT_CHANGED);
});

test("prompts never overlap and malformed or rejected responses produce safe messages only", async () => {
  const { connect, value, wallet, sign } = fixture();
  const connection = await connect();
  const pending = Promise.withResolvers<ReturnType<typeof sign>>();
  wallet.signTransaction = async () => pending.promise;
  const underway = connection.sign(value);
  await expect(connection.sign(value)).rejects.toThrow(PROBLEMS.BUSY);
  await expect(connect()).rejects.toThrow(PROBLEMS.BUSY);
  pending.resolve(sign());
  await underway;
  wallet.signTransaction = async () => ({ ...sign(), error: "private diagnostics" });
  await expect(connection.sign(value)).rejects.toThrow(PROBLEMS.CANCELLED);
  wallet.signTransaction = async () => {
    throw Error("private diagnostics");
  };
  await expect(connection.sign(value)).rejects.toEqual(new AccountError("WALLET_UNAVAILABLE"));
  wallet.requestAccess = async () => ({ address: "", error: "private diagnostics" });
  await expect(connect()).rejects.toThrow(PROBLEMS.CANCELLED);
});
