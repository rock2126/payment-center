#!/bin/bash

# Privy Wallets Setup Script
# This script helps you set up the LB/LD and GOV Privy wallet secrets in Cloudflare

echo "🔐 Setting up Privy Wallet Secrets for Cloudflare Workers"
echo "=========================================================="
echo ""

# LB/LD Wallet Private Key
echo "📝 Setting LB/LD Wallet Private Key..."
echo "***REDACTED-LB_LD_PRIVATE_KEY-ROTATED***" | npx wrangler secret put LB_LD_PRIVATE_KEY

echo ""
echo "✅ LB/LD Private Key set successfully"
echo ""

# GOV Wallet Private Key
echo "📝 Setting GOV Wallet Private Key..."
echo "***REDACTED-GOV_PRIVATE_KEY-ROTATED***" | npx wrangler secret put GOV_PRIVATE_KEY

echo ""
echo "✅ GOV Private Key set successfully"
echo ""

echo "=========================================================="
echo "✅ All Privy Wallet Secrets have been configured!"
echo ""
echo "📋 Summary:"
echo "   LB/LD Wallet Address: 5dti98oKZLLh5wc7huYbvFqkB44tLKxPBauj8VqxUiyS"
echo "   LB/LD Auth ID: w22gdaade8paon81w3xa1vib"
echo ""
echo "   GOV Wallet Address: Esz5CToY5X3AVHKUHd3BuMyNgnJDrB1c9KtX44zeVXEf"
echo "   GOV Auth ID: jystbmfhivzcr2cxwxapkipl"
echo ""
echo "🚀 You can now deploy the backend:"
echo "   npm run deploy"
echo ""
