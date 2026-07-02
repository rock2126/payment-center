#!/bin/bash

# Privy Wallets Setup Script
# This script helps you set up the LB/LD Privy wallet secret in Cloudflare

echo "🔐 Setting up Privy Wallet Secrets for Cloudflare Workers"
echo "=========================================================="
echo ""

# LB/LD Wallet Private Key
echo "📝 Setting LB/LD Wallet Private Key..."
echo "Paste the wallet-auth:... private key when prompted (not stored in this script):"
npx wrangler secret put LB_LD_PRIVATE_KEY

echo ""
echo "✅ LB/LD Private Key set successfully"
echo ""

echo "=========================================================="
echo "✅ Privy Wallet Secret has been configured!"
echo ""
echo "📋 Summary:"
echo "   LB/LD Wallet Address: FtH8Zw5Jzpg9inMrMoff9GAeP58TVUPDMe2S3HoD9NPh"
echo "   LB/LD Auth ID: kgf15yfo8rh4le3le1gxc3q6"
echo ""
echo " You can now deploy the backend:"
echo "   npm run deploy"
echo ""
