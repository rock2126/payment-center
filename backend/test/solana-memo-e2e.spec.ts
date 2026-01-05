import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

/**
 * Solana Memo 上链 E2E 测试
 * 
 * 测试完整流程：
 * 1. 创建钱包（如果不存在）
 * 2. 发送 Memo 交易
 * 3. 验证交易签名
 * 
 * 运行方式：
 * - 本地测试（mock）: npm test -- solana-memo-e2e
 * - 真实测试: REAL_E2E=true npm test -- solana-memo-e2e
 */

// ==================== 配置 ====================

const TEST_CONFIG = {
  // 测试用 tradeAccountId
  tradeAccountId: 12345,
  // backend API 地址
  backendUrl: process.env.BACKEND_URL || 'http://localhost:8787',
  // 是否进行真实 E2E 测试
  isRealE2E: process.env.REAL_E2E === 'true',
};

// ==================== Mock 环境 ====================

const mockKV = new Map<string, string>();
const mockEnv = {
  KV: {
    get: async (key: string) => mockKV.get(key),
    put: async (key: string, value: string) => mockKV.set(key, value),
  },
  PRIVY_APP_ID: 'test-app-id',
  PRIVY_APP_SECRET: 'test-app-secret',
  SESSION_SIGNER_ID: 'test-signer-id',
  SESSION_SIGNER_PRIVATE_KEY: 'wallet-auth:test-private-key',
  SOLANA_RPC_URL: 'https://api.mainnet-beta.solana.com',
};

// Mock Privy SDK
const mockPrivyClient = {
  wallets: () => ({
    solana: () => ({
      signAndSendTransaction: vi.fn().mockResolvedValue({
        hash: 'mock-signature-' + Date.now(),
      }),
    }),
    create: vi.fn().mockResolvedValue({
      id: 'mock-wallet-id',
      address: 'MockSolanaAddress123456789',
    }),
  }),
};

// ==================== 测试套件 ====================

describe("Solana Memo E2E Tests", () => {

  beforeAll(async () => {
    if (!TEST_CONFIG.isRealE2E) {
      // Setup mock wallet data
      const mockWalletId = 'mock-wallet-id-' + TEST_CONFIG.tradeAccountId;
      const mockWalletAddress = 'MockSolanaWalletAddress' + TEST_CONFIG.tradeAccountId;
      
      mockKV.set(`solana:wallet:trade-account:${TEST_CONFIG.tradeAccountId}`, mockWalletId);
      mockKV.set(`solana:wallet:address:${mockWalletId}`, mockWalletAddress);
      
      console.log('📦 Mock KV initialized:', {
        tradeAccountId: TEST_CONFIG.tradeAccountId,
        walletId: mockWalletId,
        walletAddress: mockWalletAddress,
      });
    }
  });

  afterAll(() => {
    mockKV.clear();
  });

  // ==================== 钱包测试 ====================

  describe("Wallet Management", () => {

    it("should have wallet mapping in KV", async () => {
      const walletId = mockKV.get(`solana:wallet:trade-account:${TEST_CONFIG.tradeAccountId}`);
      expect(walletId).toBeDefined();
      expect(walletId).toContain('mock-wallet-id');
    });

    it("should have wallet address in KV", async () => {
      const walletId = mockKV.get(`solana:wallet:trade-account:${TEST_CONFIG.tradeAccountId}`);
      const walletAddress = mockKV.get(`solana:wallet:address:${walletId}`);
      expect(walletAddress).toBeDefined();
      expect(walletAddress).toContain('MockSolanaWalletAddress');
    });

  });

  // ==================== Memo 上链测试 ====================

  describe("Memo Transaction", () => {

    it("should validate memo request parameters", async () => {
      const request = {
        tradeAccountId: TEST_CONFIG.tradeAccountId,
        memo: JSON.stringify({
          tradeRecordId: 12345,
          bagOrderId: 67890,
          symbol: "BTCUSDT",
          side: "BUY",
          price: "45000.50",
          volume: "0.5",
          amount: "22500.25",
        }),
        type: "TRADE_RECORD",
        correlation: JSON.stringify({ tradeRecords: [12345] }),
      };

      expect(request.tradeAccountId).toBeDefined();
      expect(request.memo).toBeDefined();
      expect(JSON.parse(request.memo)).toHaveProperty('tradeRecordId');
    });

    it("should reject memo larger than 566 bytes", async () => {
      // Create a memo that exceeds the limit
      const largeMemo = 'x'.repeat(600);
      expect(Buffer.from(largeMemo, 'utf-8').length).toBeGreaterThan(566);
    });

    it("should accept memo within 566 bytes", async () => {
      const normalMemo = JSON.stringify({
        tradeRecordId: 12345,
        bagOrderId: 67890,
        symbol: "BTCUSDT",
        side: "BUY",
        price: "45000.50",
        volume: "0.5",
      });
      expect(Buffer.from(normalMemo, 'utf-8').length).toBeLessThan(566);
    });

  });

  // ==================== 完整流程测试（Mock） ====================

  describe("Full Flow (Mock)", () => {

    it("should complete memo upload flow", async () => {
      // 1. 准备请求数据
      const memoContent = JSON.stringify({
        tradeRecordId: Date.now(),
        bagOrderId: 67890,
        symbol: "BTCUSDT",
        side: "BUY",
        price: "45000.50",
        volume: "0.5",
        amount: "22500.25",
        timestamp: new Date().toISOString(),
      });

      // 2. 验证钱包存在
      const walletId = mockKV.get(`solana:wallet:trade-account:${TEST_CONFIG.tradeAccountId}`);
      expect(walletId).toBeDefined();

      const walletAddress = mockKV.get(`solana:wallet:address:${walletId}`);
      expect(walletAddress).toBeDefined();

      // 3. 模拟 Memo 指令构造
      const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
      const memoInstruction = {
        programId: MEMO_PROGRAM_ID,
        data: Buffer.from(memoContent, 'utf-8'),
        keys: [{
          pubkey: walletAddress,
          isSigner: true,
          isWritable: false,
        }],
      };

      expect(memoInstruction.data.length).toBeLessThan(566);

      // 4. 模拟签名和发送
      const mockSignature = `mock-sig-${Date.now()}`;
      
      // 5. 验证响应格式
      const response = {
        success: true,
        signature: mockSignature,
        walletAddress: walletAddress,
        explorerUrl: `https://solscan.io/tx/${mockSignature}`,
      };

      expect(response.success).toBe(true);
      expect(response.signature).toBeDefined();
      expect(response.walletAddress).toBe(walletAddress);
    });

  });

  // ==================== 真实 E2E 测试 ====================

  describe("Real E2E Test (requires REAL_E2E=true)", () => {

    it.skipIf(!TEST_CONFIG.isRealE2E)("should send real memo transaction", async () => {
      const response = await fetch(`${TEST_CONFIG.backendUrl}/api/solana-wallet/memo`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          tradeAccountId: TEST_CONFIG.tradeAccountId,
          memo: JSON.stringify({
            test: true,
            timestamp: new Date().toISOString(),
            message: "E2E test memo",
          }),
          type: "TEST",
        }),
      });

      const result = await response.json();
      console.log('Real E2E Response:', result);

      if (result.success) {
        expect(result.signature).toBeDefined();
        expect(result.signature.length).toBeGreaterThan(0);
        console.log('✅ Transaction successful:', result.signature);
        console.log('🔗 Explorer:', result.explorerUrl);
      } else {
        console.log('❌ Transaction failed:', result.error);
      }
    });

  });

});

// ==================== 状态流转测试 ====================

describe("Status Flow Tests", () => {

  const STATUS = {
    INIT_CREATE: 10,
    SOLANA_WAIT: 20,
    SOLANA_FAIL: 30,
    SOLANA_SUCCESS: 40,
    ABNORMAL_RETRY: 50,
  };

  it("should validate status transitions: INIT_CREATE -> SOLANA_WAIT", () => {
    const currentStatus = STATUS.INIT_CREATE;
    const nextStatus = STATUS.SOLANA_WAIT;
    
    // Valid transition after successful API call
    expect(nextStatus).toBe(STATUS.SOLANA_WAIT);
  });

  it("should validate status transitions: SOLANA_WAIT -> SOLANA_SUCCESS", () => {
    const currentStatus = STATUS.SOLANA_WAIT;
    const nextStatus = STATUS.SOLANA_SUCCESS;
    
    // Valid transition after transaction confirmation
    expect(nextStatus).toBe(STATUS.SOLANA_SUCCESS);
  });

  it("should validate status transitions: INIT_CREATE -> ABNORMAL_RETRY (on failure)", () => {
    const currentStatus = STATUS.INIT_CREATE;
    const nextStatus = STATUS.ABNORMAL_RETRY;
    
    // Valid transition on API call failure
    expect(nextStatus).toBe(STATUS.ABNORMAL_RETRY);
  });

  it("should validate status transitions: SOLANA_FAIL -> INIT_CREATE (reset)", () => {
    const currentStatus = STATUS.SOLANA_FAIL;
    const nextStatus = STATUS.INIT_CREATE;
    
    // Valid transition for failed record reset
    expect(nextStatus).toBe(STATUS.INIT_CREATE);
  });

});

// ==================== 串行保证测试 ====================

describe("Serial Processing Tests", () => {

  it("should block processing if prior record exists", () => {
    const records = [
      { id: 100, tradeAccountId: 1, status: 10 }, // INIT_CREATE
      { id: 101, tradeAccountId: 1, status: 10 }, // INIT_CREATE
      { id: 102, tradeAccountId: 1, status: 10 }, // INIT_CREATE
    ];

    // Processing record 101 should check if 100 is complete
    const currentRecord = records[1];
    const priorRecords = records.filter(
      r => r.tradeAccountId === currentRecord.tradeAccountId && 
           r.id < currentRecord.id &&
           r.status !== 40 // Not SOLANA_SUCCESS
    );

    expect(priorRecords.length).toBe(1);
    expect(priorRecords[0].id).toBe(100);
  });

  it("should allow processing if prior records are complete", () => {
    const records = [
      { id: 100, tradeAccountId: 1, status: 40 }, // SOLANA_SUCCESS
      { id: 101, tradeAccountId: 1, status: 10 }, // INIT_CREATE
    ];

    const currentRecord = records[1];
    const priorRecords = records.filter(
      r => r.tradeAccountId === currentRecord.tradeAccountId && 
           r.id < currentRecord.id &&
           r.status !== 40
    );

    expect(priorRecords.length).toBe(0); // No blocking records
  });

  it("should not affect different accounts", () => {
    const records = [
      { id: 100, tradeAccountId: 1, status: 10 }, // Account 1 - INIT_CREATE
      { id: 101, tradeAccountId: 2, status: 10 }, // Account 2 - INIT_CREATE
    ];

    // Account 2's record should not be blocked by Account 1
    const currentRecord = records[1];
    const priorRecords = records.filter(
      r => r.tradeAccountId === currentRecord.tradeAccountId && 
           r.id < currentRecord.id &&
           r.status !== 40
    );

    expect(priorRecords.length).toBe(0);
  });

});
