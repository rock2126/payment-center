// KMS 端点测试脚本 - 不依赖外部库验证

async function testKMS() {
  console.log('=== KMS 端点测试 ===\n');
  
  const baseUrl = 'http://localhost:3000/api/kms';
  const testHash = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
  
  // 1. 测试状态端点
  console.log('1. GET /api/kms/status');
  const statusRes = await fetch(`${baseUrl}/status`);
  const status = await statusRes.json();
  console.log('   KMS 配置:', status.status?.kms?.configured ? '✅' : '❌');
  console.log('   KMS 可用:', status.status?.kms?.available ? '✅' : '❌');
  console.log('   Privy 可用:', status.status?.privy?.available ? '✅' : '❌');
  console.log('   签名模式:', status.status?.multiSigner?.mode);
  console.log();

  // 2. 测试公钥端点
  console.log('2. GET /api/kms/public-key');
  const pubkeyRes = await fetch(`${baseUrl}/public-key`);
  const pubkeyData = await pubkeyRes.json();
  if (!pubkeyData.success) {
    console.log('   ❌ 获取公钥失败:', pubkeyData.error);
    return;
  }
  const publicKey = pubkeyData.publicKey.raw;
  console.log('   公钥:', publicKey.slice(0, 20) + '...' + publicKey.slice(-8));
  console.log('   以太坊地址:', pubkeyData.publicKey.ethAddress);
  console.log('   公钥长度:', publicKey.length / 2, '字节 (期望 65)');
  console.log('   格式:', publicKey.slice(0, 2) === '04' ? '✅ 未压缩 (04)' : '❌');
  console.log();

  // 3. 测试签名端点
  console.log('3. POST /api/kms/sign');
  const signRes = await fetch(`${baseUrl}/sign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageHash: testHash })
  });
  const signData = await signRes.json();
  if (!signData.success) {
    console.log('   ❌ 签名失败:', signData.error);
    return;
  }
  const signature = signData.signature.raw;
  console.log('   签名:', signature.slice(0, 20) + '...' + signature.slice(-8));
  console.log('   签名长度:', signature.length / 2, '字节 (期望 64)');
  console.log('   r:', signData.signature.r.slice(0, 16) + '...');
  console.log('   s:', signData.signature.s.slice(0, 16) + '...');
  
  // 验证 Low-S
  const n = BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141');
  const s = BigInt('0x' + signData.signature.s);
  console.log('   Low-S:', s < n / 2n ? '✅ 规范化' : '❌ 需要规范化');
  console.log();

  // 4. 测试 raw-sign 端点
  console.log('4. POST /api/kms/raw-sign');
  const rawSignRes = await fetch(`${baseUrl}/raw-sign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash: testHash })
  });
  const rawSignData = await rawSignRes.json();
  if (rawSignData.success) {
    console.log('   r:', rawSignData.signature.r);
    console.log('   s:', rawSignData.signature.s);
    console.log('   v:', rawSignData.signature.v);
    console.log('   full (65字节):', rawSignData.signature.full.slice(0, 30) + '...');
  } else {
    console.log('   ❌ 失败:', rawSignData.error);
  }
  console.log();
  
  // 5. 签名 + 验证完整性测试
  console.log('5. 签名完整性测试 (签名后立即验证)');
  const sig1 = await fetch(`${baseUrl}/sign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageHash: testHash })
  }).then(r => r.json());
  
  // 验证刚生成的签名
  const verifyRes1 = await fetch(`${baseUrl}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messageHash: testHash,
      signature: sig1.signature.raw,
      publicKey: publicKey
    })
  }).then(r => r.json());
  
  // AWS KMS 使用随机 k 值，每次签名不同但都有效
  console.log('   签名:', sig1.signature?.raw?.slice(0, 24) + '...');
  console.log('   验证:', verifyRes1.valid ? '✅ 签名有效' : '❌ 签名无效');
  console.log('   说明: AWS KMS 使用随机 k 值 (非 RFC 6979 确定性)');
  console.log('         每次签名不同，但都是有效的 ECDSA 签名');
  console.log();
  
  // 6. 测试签名验证端点
  console.log('6. POST /api/kms/verify');
  const verifyRes = await fetch(`${baseUrl}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messageHash: testHash,
      signature: sig1.signature.raw,
      publicKey: publicKey
    })
  });
  const verifyData = await verifyRes.json();
  if (verifyData.success) {
    console.log('   验证结果:', verifyData.valid ? '✅ 签名有效' : '❌ 签名无效');
    console.log('   公钥格式:', verifyData.details?.publicKeyFormat);
  } else {
    console.log('   ❌ 验证请求失败:', verifyData.error);
  }
  console.log();
  
  // 7. 测试无效签名
  console.log('7. 无效签名验证测试');
  const invalidSig = sig1.signature.raw.slice(0, -2) + '00'; // 修改最后一个字节
  const invalidVerifyRes = await fetch(`${baseUrl}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messageHash: testHash,
      signature: invalidSig,
      publicKey: publicKey
    })
  });
  const invalidVerifyData = await invalidVerifyRes.json();
  console.log('   篡改签名验证:', !invalidVerifyData.valid ? '✅ 正确拒绝' : '❌ 应该拒绝');
  
  console.log('\n=== 测试完成 ===');
}

testKMS().catch(console.error);
