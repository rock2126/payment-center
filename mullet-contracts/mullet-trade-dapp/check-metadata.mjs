import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import {
  mplTokenMetadata,
  fetchMetadataFromSeeds,
} from "@metaplex-foundation/mpl-token-metadata";
import { publicKey } from "@metaplex-foundation/umi";

const MINT = "MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR";
const RPC = "https://mainnet.helius-rpc.com/?api-key=3e4462af-f2b9-4a36-9387-a649c63273d3";

const umi = createUmi(RPC).use(mplTokenMetadata());

try {
  const metadata = await fetchMetadataFromSeeds(umi, { mint: publicKey(MINT) });
  console.log("✅ Metadata account found!");
  console.log("  name:", metadata.name);
  console.log("  symbol:", metadata.symbol);
  console.log("  uri:", metadata.uri);
  console.log("  updateAuthority:", metadata.updateAuthority);
  console.log("  isMutable:", metadata.isMutable);
} catch (e) {
  console.error("❌ No metadata account found:", e.message);
}
