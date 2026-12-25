#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { Keypair } from "@stellar/stellar-sdk";
import { Client as EscrowClient } from "./clients/escrow/src/index.js";
import { Client as TokenClient } from "./clients/token/src/index.js";

// The contracts in this demo were compiled from TypeScript by tsoroban:
//   examples/token/token.ts  -> token  (deployed by scripts/deploy-examples.sh)
//   examples/escrow/escrow.ts -> escrow (funded, left open for the demo; alias tso-escrow)
// The clients under ./clients were generated with:
//   npx @stellar/stellar-sdk generate --contract-id <id> --network testnet

const RPC_URL = process.env["RPC_URL"] ?? "https://soroban-testnet.stellar.org";
const NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";

const TOKEN_ID =
  process.env["TOKEN_ID"] ?? "CB6T7R5HPAFFLCHLOP7NRNVZUCAB5JMI4AQHI5YH4O25N7LX3QGBQJUK";
const ESCROW_ID =
  process.env["ESCROW_ID"] ?? "CC3A6CT6QDUAMMZKJDKXTYONMIQXF7D4SG4YSKLXYNJ42GPSPON2IMLT";

const SOURCE = process.env["DEMO_SOURCE"] ?? "dev";
const SELLER =
  process.env["DEMO_SELLER"] ?? "GBMA4MFKNKBY2BRCX2VIEXTSNOXOH52DYJNAEDGI7LP5BVMZDVXOP52Y";
const READ_ONLY = process.argv.includes("--read-only");

interface LoadedSigner {
  signer?: Keypair;
  problem?: string;
}

function line(label: string, value: string): void {
  console.log(`  ${label.padEnd(8)} ${value}`);
}

/**
 * Local demo only: sign with a key from the Stellar CLI keystore (or DEMO_SECRET).
 * The secret never leaves this process and is never printed. Without a key the demo
 * still runs in read-only mode, so a fresh clone can show live state.
 */
function loadSigner(): LoadedSigner {
  const fromEnv = process.env["DEMO_SECRET"];
  if (fromEnv) {
    try {
      return { signer: Keypair.fromSecret(fromEnv.trim()) };
    } catch {
      return { problem: "DEMO_SECRET is not a valid Stellar secret key" };
    }
  }
  try {
    const secret = execFileSync("stellar", ["keys", "secret", SOURCE], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return { signer: Keypair.fromSecret(secret) };
  } catch {
    return {
      problem: `no signing key found: set DEMO_SECRET, or create a Stellar CLI identity named '${SOURCE}' (stellar keys generate ${SOURCE} --network testnet --fund)`,
    };
  }
}

async function main(): Promise<void> {
  const { signer, problem } = loadSigner();
  const buyer = signer?.publicKey();
  const signerOptions = signer
    ? { publicKey: buyer, signTransaction: signer }
    : {};

  const token = new TokenClient({
    contractId: TOKEN_ID,
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcUrl: RPC_URL,
    ...signerOptions,
  });
  const escrow = new EscrowClient({
    contractId: ESCROW_ID,
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcUrl: RPC_URL,
    ...signerOptions,
  });

  const balanceOf = async (owner: string): Promise<bigint> =>
    (await token.balance({ owner })).result;

  console.log("tsoroban demo — TypeScript source, Rust contract, Stellar testnet");
  line("network", "testnet");
  line("token", TOKEN_ID);
  line("escrow", ESCROW_ID);
  if (buyer) line("buyer", buyer);
  if (problem && !READ_ONLY) console.log(`note: ${problem}`);

  const sellerBefore = SELLER ? await balanceOf(SELLER) : undefined;
  const buyerBefore = buyer ? await balanceOf(buyer) : undefined;
  const before = {
    escrow: await balanceOf(ESCROW_ID),
  };

  console.log("");
  console.log("balances before:");
  line("escrow", before.escrow.toString());
  if (buyerBefore !== undefined) line("buyer", buyerBefore.toString());
  if (sellerBefore !== undefined) line("seller", sellerBefore.toString());

  if (READ_ONLY || !signer) {
    console.log("");
    console.log(
      READ_ONLY
        ? "--read-only: nothing was sent"
        : "no signing key: showing balances only (nothing was sent)",
    );
    return;
  }

  console.log("");
  console.log("calling escrow.release() through the generated TypeScript client…");
  const tx = await escrow.release();
  const sent = await tx.signAndSend();
  const hash = sent.sendTransactionResponse?.hash;
  if (hash) line("tx", hash);

  const result = sent.result;
  if (result.isErr()) {
    console.error(`release failed: ${JSON.stringify(result.unwrapErr())}`);
    process.exitCode = 1;
    return;
  }

  const after = {
    escrow: await balanceOf(ESCROW_ID),
  };
  const buyerAfter = buyer ? await balanceOf(buyer) : undefined;
  const sellerAfter = SELLER ? await balanceOf(SELLER) : undefined;

  console.log("");
  console.log("balances after:");
  line("escrow", `${before.escrow} -> ${after.escrow}`);
  if (buyerBefore !== undefined && buyerAfter !== undefined) {
    line("buyer", `${buyerBefore} -> ${buyerAfter}`);
  }
  if (sellerBefore !== undefined && sellerAfter !== undefined) {
    line("seller", `${sellerBefore} -> ${sellerAfter}`);
  }
  console.log("");
  console.log("done: the escrow released its balance to the seller");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
