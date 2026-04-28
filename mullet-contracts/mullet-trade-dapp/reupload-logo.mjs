import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import {
  mplTokenMetadata,
  updateV1,
  fetchMetadataFromSeeds,
} from "@metaplex-foundation/mpl-token-metadata";
import { keypairIdentity, publicKey } from "@metaplex-foundation/umi";
import fs from "fs";

const PINATA_JWT = process.env.PINATA_JWT;
if (!PINATA_JWT) { console.error("Set PINATA_JWT env var"); process.exit(1); }

const MINT = "MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd";
const LOGO_PATH = "/Users/jong-un/mullet-projects/mullet-frontend/dist/platform/icons/icon-512x512.png";
const RPC = "https://mainnet.helius-rpc.com/?api-key=3e4462af-f2b9-4a36-9387-a649c63273d3";
const WALLET_PATH = `${process.env.HOME}/.config/solana/id.json`;

// 1. 上传 logo
console.log("Uploading logo:", LOGO_PATH);
const logoForm = new FormData();
logoForm.append("file", new Blob([fs.readFileSync(LOGO_PATH)], { type: "image/png" }), "mullet-logo.png");
logoForm.append("pinataMetadata", JSON.stringify({ name: "Mullet Logo" }));

const logoRes = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
  method: "POST",
  headers: { Authorization: `Bearer ${PINATA_JWT}` },
  body: logoForm,
});
if (!logoRes.ok) { console.error("Logo upload failed:", await logoRes.text()); process.exit(1); }
const { IpfsHash: logoCID } = await logoRes.json();
console.log("Logo CID:", logoCID);

// 2. 上传 metadata JSON
const metadata = {
  name: "Mullet USD",
  symbol: "MUSD",
  description: "Mullet platform stablecoin, 1:1 pegged to USDC on Solana mainnet.",
  image: `https://gateway.pinata.cloud/ipfs/${logoCID}`,
  external_url: "https://mulletfinance.xyz",
  attributes: [
    { trait_type: "Type", value: "Stablecoin" },
    { trait_type: "Peg", value: "USDC 1:1" },
    { trait_type: "Decimals", value: "6" },
    { trait_type: "Chain", value: "Solana" },
  ],
};

const metaForm = new FormData();
metaForm.append("file", new Blob([JSON.stringify(metadata)], { type: "application/json" }), "musd-metadata.json");
metaForm.append("pinataMetadata", JSON.stringify({ name: "MUSD Token Metadata v4" }));

const metaRes = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
  method: "POST",
  headers: { Authorization: `Bearer ${PINATA_JWT}` },
  body: metaForm,
});
if (!metaRes.ok) { console.error("Metadata upload failed:", await metaRes.text()); process.exit(1); }
const { IpfsHash: metaCID } = await metaRes.json();
const metaURI = `https://gateway.pinata.cloud/ipfs/${metaCID}`;
console.log("Metadata CID:", metaCID);
console.log("Metadata URI:", metaURI);

// 3. 更新链上 URI
const umi = createUmi(RPC).use(mplTokenMetadata());
const keypair = umi.eddsa.createKeypairFromSecretKey(
  new Uint8Array(JSON.parse(fs.readFileSync(WALLET_PATH, "utf8")))
);
umi.use(keypairIdentity(keypair));

const mintKey = publicKey(MINT);
const current = await fetchMetadataFromSeeds(umi, { mint: mintKey });

console.log("Updating on-chain metadata URI...");
const { signature } = await updateV1(umi, {
  mint: mintKey,
  authority: keypair,
  data: { ...current, uri: metaURI },
}).sendAndConfirm(umi);

console.log("\n✅ Done!");
console.log("Logo:", `https://gateway.pinata.cloud/ipfs/${logoCID}`);
console.log("Metadata URI:", metaURI);
console.log("Signature:", Buffer.from(signature).toString("base64"));

fs.writeFileSync("musd-metadata-result.json", JSON.stringify({
  logo: { cid: logoCID, ipfsUri: `ipfs://${logoCID}`, url: `https://gateway.pinata.cloud/ipfs/${logoCID}` },
  metadata: { cid: metaCID, url: metaURI },
  mintAddress: MINT,
}, null, 2));
