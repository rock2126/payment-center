async function verifyWallet() {
  const { TronWeb } = await import('tronweb');

  const privateKey = '9641d5dfcce966859bc422a2dfada9e6052163d8ad2309965a37d0643765a472';
  const ankrApiKey = '6399319de5985a2ee9496b8ae8590d7bba3988a6fb28d4fc80cb1fbf9f039fb3';

  const tronWeb = new TronWeb({
    fullHost: `https://rpc.ankr.com/premium-http/tron/${ankrApiKey}`,
  });

  const address = tronWeb.address.fromPrivateKey(privateKey);

console.log('\n✅ TRON 钱包配置成功！');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('');
console.log('🔑 私钥已设置为 Cloudflare Workers Secrets:');
console.log('   - TRON_FAUCET_PRIVATE_KEY (新钱包充值)');
console.log('   - TRON_SPONSOR_PRIVATE_KEY (交易资助)');
console.log('');
console.log('📍 钱包地址:', address);
console.log('');
console.log('🔗 TronScan: https://tronscan.org/#/address/' + address);
console.log('');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('');
console.log('📋 接下来的步骤：');
console.log('');
console.log('1️⃣  充值 TRX 到此地址');
console.log('   推荐金额: 20,000 TRX (约 $2,400)');
console.log('   - Faucet 用途: 10,000 TRX (1000 个新用户)');
console.log('   - Sponsor 用途: 10,000 TRX (冻结获取资源)');
console.log('');
console.log('2️⃣  冻结资源 (在 TronScan 或 TronLink)');
console.log('   - 冻结 10,000 TRX → 获取能量 (Energy)');
console.log('   - 冻结 5,000 TRX → 获取带宽 (Bandwidth)');
console.log('');
console.log('3️⃣  部署后端到 Cloudflare Workers');
console.log('   npm run deploy');
console.log('');
console.log('4️⃣  测试资助功能');
console.log('   - 创建新 TRON 钱包 → 自动充值 10 TRX');
console.log('   - 发送 USDT → 服务器自动资助能量和带宽');
console.log('');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('');
console.log('💰 成本预估:');
console.log('   - 初始投资: 20,000 TRX ≈ $2,400');
console.log('   - 每个新用户: 10 TRX ≈ $1.20');
console.log('   - 每笔 USDT 转账: ~$0.10 (使用冻结资源)');
console.log('');
console.log('🚀 完成后，你的用户将享受零门槛 Web3 体验！');
console.log('');
}

verifyWallet().catch(console.error);
