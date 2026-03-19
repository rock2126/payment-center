#!/bin/bash
cd /Users/jong-un/mullet-projects/backend

echo "privy_app_secret_4zezZGiqS2rjAEZaBUgyAqFLypemWrXkgNovhqDGGPFExVXPiWUei4mgcndJvPz3EnjSF8TpskPNFTek2HpDEps2" | npx wrangler secret put PRIVY_APP_SECRET 2>&1 | grep -E "Success|Error|secret"

echo "wallet-auth:MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg2QpV54D3SRklM7NoRfih7KoGQ3StR/Vmsl1pPF6vOPuhRANCAAQfyCbXo+RuYmCZlO2AiKFjZDd9LRzaGytoRueuV+sEz9qm9GktG5lfNRrrvPtSLPMGQwe1VJrrfFqoHdB4NBYw" | npx wrangler secret put SESSION_SIGNER_PRIVATE_KEY 2>&1 | grep -E "Success|Error|secret"
# SESSION_SIGNER_ID: d433gadsprgdpfkfm8x6m88z (update wrangler.toml SESSION_SIGNER_ID)
