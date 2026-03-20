import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import {
  createV1,
  TokenStandard,
  mplTokenMetadata,
} from "@metaplex-foundation/mpl-token-metadata";
import { keypairIdentity, publicKey, percentAmount } from "@metaplex-foundation/umi";
import fs from "fs";

const RPC = "https://mainnet.helius-rpc.com/?api-key=3e4462af-f2b9-4a36-9387-a649c63273d3";
const MUSD_MINT = "MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR";
const METADATA_URI =
  "https://gateway.pinata.cloud/ipfs/QmY89CMHosVst2otqwXgtkddGp9zVkBXk7gR5x9z1cTuSa";
const WALLET_PATH = process.env.WALLET_PATH || `${process.env.HOME}/.config/solana/id.json`;

const umi = createUmi(RPC).use(mplTokenMetadata());

const secretKey = new Uint8Array(JSON.parse(fs.readFileSync(WALLET_PATH, "utf8")));
const keypair = umi.eddsa.createKeypairFromSecretKey(secretKey);
umi.use(keypairIdentity(keypair));

console.log("Signer:", keypair.publicKey);
console.log("Mint:", MUSD_MINT);
console.log("URI:", METADATA_URI);
console.log("Sending createV1 transaction...");

try {
  const { signature } = await createV1(umi, {
    mint: publicKey(MUSD_MINT),
    name: "Mullet USD",
    symbol: "MUSD",
    uri: METADATA_URI,
    sellerFeeBasisPoints: percentAmount(0),
    tokenStandard: TokenStandard.Fungible,
  }).sendAndConfirm(umi);

  console.log("\n✅ Metadata registered on-chain!");
  console.log("Signature:", Buffer.from(signature).toString("base64"));
} catch (err) {
  console.error("❌ Error:", err.message ?? err);
  process.exit(1);
}
