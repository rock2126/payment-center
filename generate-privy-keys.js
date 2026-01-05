#!/usr/bin/env node
/**
 * Privy Authorization Keys Generator
 * 
 * 生成 P-256 (prime256v1) 密钥对，用于 Privy Key Quorum 多签名
 * 
 * 使用方法:
 *   node scripts/generate-privy-keys.js
 *   node scripts/generate-privy-keys.js --count 3
 *   node scripts/generate-privy-keys.js --output ./my-keys
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// 解析命令行参数
const args = process.argv.slice(2);
let keyCount = 3;
let outputDir = path.join(process.cwd(), '.privy-keys');

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--count' && args[i + 1]) {
    keyCount = parseInt(args[i + 1], 10);
    i++;
  } else if (args[i] === '--output' && args[i + 1]) {
    outputDir = path.resolve(args[i + 1]);
    i++;
  } else if (args[i] === '--help' || args[i] === '-h') {
    console.log(`
Privy Authorization Keys Generator

Usage:
  node generate-privy-keys.js [options]

Options:
  --count <n>      生成密钥对数量 (默认: 3)
  --output <dir>   输出目录 (默认: .privy-keys)
  --help, -h       显示帮助

Example:
  node generate-privy-keys.js --count 3 --output ./.privy-keys
`);
    process.exit(0);
  }
}

console.log('🔐 Privy Authorization Keys Generator');
console.log('=====================================\n');

// 创建输出目录
if (!fs.existsSync(outputDir)) {
  fs.mkdirSync(outputDir, { recursive: true });
}

// 生成密钥对
const keys = [];
const keyNames = ['主服务器', '备份服务器', '冷备份', '备用4', '备用5'];

for (let i = 0; i < keyCount; i++) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',  // P-256 曲线
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  
  const keyName = keyNames[i] || `备用${i + 1}`;
  keys.push({ publicKey, privateKey, name: keyName, index: i + 1 });
  
  // 保存单独的密钥文件
  fs.writeFileSync(path.join(outputDir, `key${i + 1}_public.pem`), publicKey);
  fs.writeFileSync(path.join(outputDir, `key${i + 1}_private.pem`), privateKey);
  
  console.log(`✅ Key ${i + 1} (${keyName}) 已生成`);
}

// 生成汇总文件
const timestamp = new Date().toISOString();
let summary = `# Privy Authorization Keys (P-256 / prime256v1)
# 生成时间: ${timestamp}
# 密钥数量: ${keyCount}
#
# ⚠️  警告: 私钥绝对不能泄露！
# ⚠️  警告: 请勿将此文件提交到 Git！
# ⚠️  警告: Privy 不会保存私钥，丢失后无法恢复！

`;

keys.forEach((key, i) => {
  summary += `
========== Key ${key.index} (${key.name}) ==========

Public Key ${key.index} (填到 Privy Dashboard):
${key.publicKey}
Private Key ${key.index} (保存到服务端环境变量):
${key.privateKey}
`;
});

// 添加使用说明
summary += `
========== 使用说明 ==========

1. 在 Privy Dashboard 创建 Key Quorum:
   - 进入 Wallets → Authorization keys → New key quorum
   - 名称: server-wallet
   - 添加上面的 Public Keys
   - 设置 Authorization threshold (如: 2-of-3)

2. 将 Private Keys 保存到服务端环境变量:
   - PRIVY_AUTH_KEY_1=<base64 编码的私钥>
   - PRIVY_AUTH_KEY_2=<base64 编码的私钥>
   - PRIVY_AUTH_KEY_3=<base64 编码的私钥>

3. 在后端代码中使用私钥签名 API 请求

========== Base64 编码的私钥 (用于环境变量) ==========

`;

keys.forEach((key) => {
  const base64Private = Buffer.from(key.privateKey).toString('base64');
  summary += `PRIVY_AUTH_KEY_${key.index}=${base64Private}\n\n`;
});

fs.writeFileSync(path.join(outputDir, 'all_keys.txt'), summary);

// 创建 .gitignore 防止泄露
fs.writeFileSync(path.join(outputDir, '.gitignore'), `# 绝对不要提交密钥文件！
*
!.gitignore
`);

// 创建 .env.example
let envExample = '# Privy Authorization Keys (P-256)\n';
envExample += '# 将 all_keys.txt 中的 Base64 私钥复制到这里\n\n';
keys.forEach((key) => {
  envExample += `PRIVY_AUTH_KEY_${key.index}=<paste-base64-private-key-here>\n`;
});
fs.writeFileSync(path.join(outputDir, '.env.example'), envExample);

console.log('\n=====================================');
console.log(`📁 密钥已保存到: ${outputDir}`);
console.log('\n文件列表:');
fs.readdirSync(outputDir).forEach(f => console.log(`  - ${f}`));

console.log('\n⚠️  重要提醒:');
console.log('  1. 私钥已写入 all_keys.txt，请妥善保管！');
console.log('  2. .gitignore 已创建，防止意外提交');
console.log('  3. 请将私钥保存到安全的地方（如 1Password）');
console.log('  4. Privy 不保存私钥，丢失后无法恢复！');
