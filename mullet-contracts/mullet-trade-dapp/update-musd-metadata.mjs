import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import {
  mplTokenMetadata,
  updateV1,
  fetchMetadataFromSeeds,
} from "@metaplex-foundation/mpl-token-metadata";
import { keypairIdentity, publicKey } from "@metaplex-foundation/umi";
import fs from "fs";

const PINATA_JWT = process.env.PINATA_JWT;
if (!PINATA_JWT) {
  console.error("Set PINATA_JWT env var");
  process.exit(1);
}

const MINT = "MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd";
const LOGO_CID = "QmbGepxGb9QmECpURWuhAdr9zcFXHRpK6g55FqiSDBD7Zb";
// RPC key 从环境变量读取，绝不硬编码
const ANKR_API_KEY = process.env.ANKR_API_KEY;
if (!ANKR_API_KEY) {
  throw new Error("缺少 ANKR_API_KEY 环境变量（export ANKR_API_KEY=... 后再跑）");
}
const RPC = `https://rpc.ankr.com/solana/${ANKR_API_KEY}`;
const WALLET_PATH = process.env.WALLET_PATH || `${process.env.HOME}/.config/solana/id.json`;

// 更新后的 metadata JSON，image 使用 Pinata gateway（稳定，已 pin）
const metadata = {
  name: "Mullet USD",
  symbol: "MUSD",
  description: "Mullet platform stablecoin, 1:1 pegged to USDC on Solana mainnet.",
  image: `https://gateway.pinata.cloud/ipfs/${LOGO_CID}`,
  external_url: "https://mulletfinance.xyz",
  attributes: [
    { trait_type: "Type", value: "Stablecoin" },
    { trait_type: "Peg", value: "USDC 1:1" },
    { trait_type: "Decimals", value: "6" },
    { trait_type: "Chain", value: "Solana" },
  ],
};

console.log("Uploading updated metadata JSON with ipfs:// image URI...");

// 上传到 Pinata
const formData = new FormData();
formData.append(
  "file",
  new Blob([JSON.stringify(metadata)], { type: "application/json" }),
  "musd-metadata.json"
);
formData.append("pinataMetadata", JSON.stringify({ name: "MUSD Token Metadata v2" }));

const pinRes = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
  method: "POST",
  headers: { Authorization: `Bearer ${PINATA_JWT}` },
  body: formData,
});

if (!pinRes.ok) {
  console.error("Pinata upload failed:", await pinRes.text());
  process.exit(1);
}

const { IpfsHash: newCID } = await pinRes.json();
const newURI = `https://gateway.pinata.cloud/ipfs/${newCID}`;
console.log("New metadata CID:", newCID);
console.log("New URI:", newURI);

// 更新链上 metadata URI
const umi = createUmi(RPC).use(mplTokenMetadata());
const secretKey = new Uint8Array(JSON.parse(fs.readFileSync(WALLET_PATH, "utf8")));
const keypair = umi.eddsa.createKeypairFromSecretKey(secretKey);
umi.use(keypairIdentity(keypair));

const mintPublicKey = publicKey(MINT);
const currentMetadata = await fetchMetadataFromSeeds(umi, { mint: mintPublicKey });

console.log("Sending updateV1 transaction...");
const { signature } = await updateV1(umi, {
  mint: mintPublicKey,
  authority: keypair,
  data: {
    ...currentMetadata,
    uri: newURI,
  },
}).sendAndConfirm(umi);

console.log("\n✅ Metadata URI updated on-chain!");
console.log("Signature:", Buffer.from(signature).toString("base64"));
console.log("New URI:", newURI);

// 保存结果
const result = {
  logo: {
    cid: LOGO_CID,
    url: `https://gateway.pinata.cloud/ipfs/${LOGO_CID}`,
  },
  metadata: {
    cid: newCID,
    url: newURI,
  },
  mintAddress: MINT,
};
fs.writeFileSync("musd-metadata-result.json", JSON.stringify(result, null, 2));
console.log("Result saved to musd-metadata-result.json");
