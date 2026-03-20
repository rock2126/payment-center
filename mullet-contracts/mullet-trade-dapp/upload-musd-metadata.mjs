/**
 * 上传 MUSD Token Metadata 到 Pinata IPFS
 * 使用方法：
 *   PINATA_JWT=your_jwt node upload-musd-metadata.mjs
 */

import fs from "fs";
import path from "path";

const PINATA_JWT = process.env.PINATA_JWT;
if (!PINATA_JWT) {
  console.error("❌ 请设置 PINATA_JWT 环境变量");
  console.error("   用法: PINATA_JWT=your_jwt node upload-musd-metadata.mjs");
  process.exit(1);
}

const LOGO_PATH =
  "/Users/jong-un/mullet-projects/mullet-manager/public/platform/icons/icon-512x512.png";

async function pinataFetch(endpoint, options) {
  const res = await fetch(`https://api.pinata.cloud${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${PINATA_JWT}`,
      ...options.headers,
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Pinata API ${endpoint} failed: ${res.status} ${text}`);
  }
  return res.json();
}

// Step 1: 上传 Logo 图片
async function uploadLogo() {
  console.log("📤 上传 MUSD logo...");
  const logoBuffer = fs.readFileSync(LOGO_PATH);
  const formData = new FormData();
  formData.append(
    "file",
    new Blob([logoBuffer], { type: "image/png" }),
    "mullet-logo.png"
  );
  formData.append(
    "pinataMetadata",
    JSON.stringify({ name: "MUSD Token Logo" })
  );

  const result = await pinataFetch("/pinning/pinFileToIPFS", {
    method: "POST",
    body: formData,
  });

  const logoCid = result.IpfsHash;
  const logoUrl = `https://gateway.pinata.cloud/ipfs/${logoCid}`;
  console.log(`✅ Logo 上传成功`);
  console.log(`   CID: ${logoCid}`);
  console.log(`   URL: ${logoUrl}`);
  return { logoCid, logoUrl };
}

// Step 2: 上传 Metadata JSON
async function uploadMetadata(logoUrl) {
  console.log("\n📤 上传 MUSD metadata JSON...");

  const metadata = {
    name: "Mullet USD",
    symbol: "MUSD",
    description:
      "Mullet platform stablecoin, 1:1 pegged to USDC on Solana mainnet.",
    image: logoUrl,
    external_url: "https://mulletfinance.xyz",
    attributes: [
      { trait_type: "Type", value: "Stablecoin" },
      { trait_type: "Peg", value: "USDC 1:1" },
      { trait_type: "Decimals", value: "6" },
      { trait_type: "Chain", value: "Solana" },
    ],
  };

  const result = await pinataFetch("/pinning/pinJSONToIPFS", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      pinataContent: metadata,
      pinataMetadata: { name: "MUSD Token Metadata" },
    }),
  });

  const metaCid = result.IpfsHash;
  const metaUrl = `https://gateway.pinata.cloud/ipfs/${metaCid}`;
  console.log(`✅ Metadata 上传成功`);
  console.log(`   CID: ${metaCid}`);
  console.log(`   URL: ${metaUrl}`);
  return { metaCid, metaUrl };
}

async function main() {
  console.log("🚀 MUSD Token Metadata 上传流程\n");

  const { logoCid, logoUrl } = await uploadLogo();
  const { metaCid, metaUrl } = await uploadMetadata(logoUrl);

  const output = {
    logo: { cid: logoCid, url: logoUrl },
    metadata: { cid: metaCid, url: metaUrl },
    mintAddress: "MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR",
  };

  // 保存结果
  fs.writeFileSync(
    "musd-metadata-result.json",
    JSON.stringify(output, null, 2)
  );

  console.log("\n🎉 完成！结果已保存到 musd-metadata-result.json");
  console.log("\n📋 下一步：注册 Token Metadata 到链上");
  console.log(`   spl-token create-metadata \\`);
  console.log(
    `     MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR \\`
  );
  console.log(`     --name "Mullet USD" \\`);
  console.log(`     --symbol "MUSD" \\`);
  console.log(`     --uri "${metaUrl}"`);
}

main().catch((e) => {
  console.error("❌ 失败:", e.message);
  process.exit(1);
});
