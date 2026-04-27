import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { createV1, TokenStandard, mplTokenMetadata } from "@metaplex-foundation/mpl-token-metadata";
import { keypairIdentity, percentAmount, createSignerFromKeypair } from "@metaplex-foundation/umi";
import fs from "fs";

const RPC = "https://mainnet.helius-rpc.com/?api-key=3e4462af-f2b9-4a36-9387-a649c63273d3";
const MUSD_MINT = "MU4ZTV1VpxmX3NS7qFcPbBAfLF5kfWDbCw9CYHhoA5H";
const METADATA_URI = "https://gateway.pinata.cloud/ipfs/QmY89CMHosVst2otqwXgtkddGp9zVkBXk7gR5x9z1cTuSa";
const PAYER_WALLET_PATH = process.env.HOME + "/.config/solana/id.json";
const MINT_KEYPAIR_PATH = "./MU4ZTV1VpxmX3NS7qFcPbBAfLF5kfWDbCw9CYHhoA5H.json";

const payerSecret = new Uint8Array(JSON.parse(fs.readFileSync(PAYER_WALLET_PATH, "utf8")));
const mintSecret = new Uint8Array(JSON.parse(fs.readFileSync(MINT_KEYPAIR_PATH, "utf8")));

const umi = createUmi(RPC).use(mplTokenMetadata());
const umiPayerKeypair = umi.eddsa.createKeypairFromSecretKey(payerSecret);
umi.use(keypairIdentity(umiPayerKeypair));

const umiMintKeypair = umi.eddsa.createKeypairFromSecretKey(mintSecret);
const mintSigner = createSignerFromKeypair(umi, umiMintKeypair);

console.log("Registering metadata for mint:", MUSD_MINT);
const { signature } = await createV1(umi, {
  mint: mintSigner,
  name: "Mullet USD",
  symbol: "MUSD",
  uri: METADATA_URI,
  sellerFeeBasisPoints: percentAmount(0),
  tokenStandard: TokenStandard.Fungible,
}).sendAndConfirm(umi);

console.log("✅ Metadata registered! Signature:", Buffer.from(signature).toString("base64"));
