/**
 * Mars Liquid Routes
 * 统一的 Mars API 端点处理
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { Env } from '../index';

import { MarsDataCache } from './cache';
import { createJupiterLendClient } from './jupiter/client';
import { createMarsTransactionManager } from './transactions/manager';
import { createMarsWithdrawManager } from './transactions/withdraw';
import { createWalletConnectionManager } from './wallet/manager';
import { handleLiFiRoutes } from './lifi/routes';
import positionsRoutes from './positions/routes';

import type { 
  ApiResponse, 
  MarsOpportunity, 
  AllocationStrategy,
  UserPosition,
  WithdrawPreview,
  MarsHealthStatus,
  SupportedAsset,
  RiskProfile
} from './types';

// 请求验证 schemas
const assetSchema = z.enum(['USDC', 'USDT', 'SOL', 'BONK']);
const riskProfileSchema = z.enum(['conservative', 'moderate', 'aggressive']);

const depositRequestSchema = z.object({
  userAddress: z.string().min(1),
  asset: assetSchema,
  amount: z.number().positive(),
  riskProfile: riskProfileSchema
});

const withdrawRequestSchema = z.object({
  userAddress: z.string().min(1),
  asset: assetSchema,
  amount: z.number().positive()
});

const walletConnectionSchema = z.object({
  walletAddress: z.string().min(1),
  walletType: z.enum(['privy', 'metamask', 'phantom', 'solflare', 'backpack', 'trust', 'coinbase', 'rainbow', 'other']),
  chainType: z.enum(['ethereum', 'solana', 'multi-chain']),
  networkId: z.string().optional(),
  userAgent: z.string().optional(),
  sessionId: z.string().optional(),
  privyUserId: z.string().optional(),
  privyEmail: z.string().optional(),
  privyAuthMethod: z.string().optional(),
});

const walletDisconnectionSchema = z.object({
  walletAddress: z.string().min(1),
  sessionId: z.string().optional(),
});

/**
 * 创建 Mars API 路由
 */
export function createMarsRoutes() {
  const app = new Hono<{ Bindings: Env }>();

  // ==================== 收益机会端点 ====================

  /**
   * GET /opportunities - 获取收益机会
   */
  app.get('/opportunities',
    zValidator('query', z.object({
      asset: assetSchema.optional()
    })),
    async (c) => {
      try {
        const { asset } = c.req.valid('query');
        const cache = new MarsDataCache(c.env.KV);
        
        const jupiterClient = createJupiterLendClient(cache);

        // 获取所有收益机会
        const opportunities: MarsOpportunity[] = [];

        // Jupiter 收益数据
        if (!asset || asset === 'USDC' || asset === 'USDT') {
          const jupiterPositions = await jupiterClient.getEarnPositions();
          opportunities.push(...jupiterPositions.map(p => ({
            id: `jupiter-${p.id}`,
            protocol: 'jupiter' as const,
            asset: p.asset,
            apy: p.apy,
            tvl: p.tvl,
            available: p.available,
            riskLevel: 'low' as const,
            liquidityDepth: p.tvl * 0.1,
            withdrawalTime: 0.5,
            fees: {
              deposit: p.depositFee,
              withdraw: p.withdrawFee,
              management: 0
            }
          })));
        }

        const response: ApiResponse<MarsOpportunity[]> = {
          success: true,
          data: opportunities,
          timestamp: new Date().toISOString()
        };

        return c.json(response);

      } catch (error) {
        console.error('Failed to fetch opportunities:', error);
        const response: ApiResponse<never> = {
          success: false,
          error: {
            code: 'FETCH_OPPORTUNITIES_ERROR',
            message: error instanceof Error ? error.message : 'Unknown error'
          },
          timestamp: new Date().toISOString()
        };
        return c.json(response, 500);
      }
    }
  );

  /**
   * POST /optimize - 获取最优分配建议
   */
  app.post('/optimize',
    zValidator('json', z.object({
      amount: z.number().positive(),
      asset: assetSchema,
      riskProfile: riskProfileSchema
    })),
    async (c) => {
      try {
        const { amount, asset, riskProfile } = c.req.valid('json');
        const cache = new MarsDataCache(c.env.KV);
        
        const jupiterClient = createJupiterLendClient(cache);
        const transactionManager = createMarsTransactionManager(jupiterClient, cache, c.env);

        const mockTransaction = await transactionManager.createDepositTransaction({
          userAddress: 'mock-address', // 用于优化计算
          asset,
          amount,
          riskProfile
        });

        const response: ApiResponse<AllocationStrategy> = {
          success: true,
          data: mockTransaction.allocation,
          timestamp: new Date().toISOString()
        };

        return c.json(response);

      } catch (error) {
        console.error('Optimization failed:', error);
        const response: ApiResponse<never> = {
          success: false,
          error: {
            code: 'OPTIMIZATION_ERROR',
            message: error instanceof Error ? error.message : 'Unknown error'
          },
          timestamp: new Date().toISOString()
        };
        return c.json(response, 500);
      }
    }
  );

  // ==================== 用户仓位端点 ====================

  // ==================== 交易端点 ====================

  /**
   * POST /transactions/deposit - 创建存款交易
   */
  app.post('/transactions/deposit',
    zValidator('json', depositRequestSchema),
    async (c) => {
      try {
        const params = c.req.valid('json');
        const cache = new MarsDataCache(c.env.KV);
        
        const jupiterClient = createJupiterLendClient(cache);
        const transactionManager = createMarsTransactionManager(jupiterClient, cache, c.env);

        const result = await transactionManager.createDepositTransaction(params);

        const response: ApiResponse<typeof result> = {
          success: true,
          data: result,
          timestamp: new Date().toISOString()
        };

        return c.json(response);

      } catch (error) {
        console.error('Deposit transaction creation failed:', error);
        const response: ApiResponse<never> = {
          success: false,
          error: {
            code: 'DEPOSIT_TRANSACTION_ERROR',
            message: error instanceof Error ? error.message : 'Unknown error'
          },
          timestamp: new Date().toISOString()
        };
        return c.json(response, 500);
      }
    }
  );

  /**
   * POST /transactions/withdraw - 创建取款交易
   */
  app.post('/transactions/withdraw',
    zValidator('json', withdrawRequestSchema),
    async (c) => {
      try {
        const params = c.req.valid('json');
        const cache = new MarsDataCache(c.env.KV);
        
        const jupiterClient = createJupiterLendClient(cache);
        const transactionManager = createMarsTransactionManager(jupiterClient, cache, c.env);

        const result = await transactionManager.createWithdrawTransaction(params);

        const response: ApiResponse<typeof result> = {
          success: true,
          data: result,
          timestamp: new Date().toISOString()
        };

        return c.json(response);

      } catch (error) {
        console.error('Withdraw transaction creation failed:', error);
        const response: ApiResponse<never> = {
          success: false,
          error: {
            code: 'WITHDRAW_TRANSACTION_ERROR',
            message: error instanceof Error ? error.message : 'Unknown error'
          },
          timestamp: new Date().toISOString()
        };
        return c.json(response, 500);
      }
    }
  );

  /**
   * POST /withdraw/preview - 获取取款预览
   */
  app.post('/withdraw/preview',
    zValidator('json', withdrawRequestSchema),
    async (c) => {
      try {
        const { userAddress, asset, amount } = c.req.valid('json');
        const cache = new MarsDataCache(c.env.KV);
        
        const jupiterClient = createJupiterLendClient(cache);
        const withdrawManager = createMarsWithdrawManager(jupiterClient, cache);

        const preview = await withdrawManager.getWithdrawPreview(userAddress, asset, amount);

        const response: ApiResponse<WithdrawPreview> = {
          success: true,
          data: preview,
          timestamp: new Date().toISOString()
        };

        return c.json(response);

      } catch (error) {
        console.error('Withdraw preview failed:', error);
        const response: ApiResponse<never> = {
          success: false,
          error: {
            code: 'WITHDRAW_PREVIEW_ERROR',
            message: error instanceof Error ? error.message : 'Unknown error'
          },
          timestamp: new Date().toISOString()
        };
        return c.json(response, 500);
      }
    }
  );

  // ==================== 健康检查端点 ====================

  /**
   * GET /health - Mars 系统健康状态
   */
  app.get('/health', async (c) => {
    try {
      const cache = new MarsDataCache(c.env.KV);
      
      const jupiterClient = createJupiterLendClient(cache);

      const jupiterHealth = await jupiterClient.healthCheck().catch((): { status: string } => ({ status: 'down' }));

      const healthStatus: MarsHealthStatus = {
        status: 'healthy',
        services: {
          jupiter: jupiterHealth.status === 'healthy',
          cache: !!c.env.KV,
          database: !!c.env.D1_DATABASE
        },
        metrics: {
          totalTVL: 0,
          activeUsers: 0,
          avgAPY: 8.5,
          systemLoad: 0.3
        },
        timestamp: new Date().toISOString()
      };

      if (!healthStatus.services.jupiter) {
        healthStatus.status = 'degraded';
      }

      return c.json(healthStatus);

    } catch (error) {
      console.error('Health check failed:', error);
      const healthStatus: MarsHealthStatus = {
        status: 'down',
        services: {
          jupiter: false,
          cache: false,
          database: false
        },
        metrics: {
          totalTVL: 0,
          activeUsers: 0,
          avgAPY: 0,
          systemLoad: 1.0
        },
        timestamp: new Date().toISOString()
      };
      return c.json(healthStatus, 503);
    }
  });

  /**
   * POST /wallet/connect - 记录钱包连接
   */
  app.post('/wallet/connect',
    zValidator('json', walletConnectionSchema),
    async (c) => {
      try {
        const data = c.req.valid('json');
        const walletManager = createWalletConnectionManager(c.env);

        // 获取请求的附加信息
        const userAgent = c.req.header('user-agent') || data.userAgent;
        const sessionId = data.sessionId || `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

        await walletManager.recordConnection({
          ...data,
          userAgent,
          sessionId,
        });

        const response: ApiResponse<{ success: boolean; sessionId: string }> = {
          success: true,
          data: { success: true, sessionId },
          timestamp: new Date().toISOString()
        };

        return c.json(response);

      } catch (error) {
        console.error('Wallet connection recording failed:', error);
        const response: ApiResponse<never> = {
          success: false,
          error: {
            code: 'WALLET_CONNECTION_ERROR',
            message: error instanceof Error ? error.message : 'Unknown error'
          },
          timestamp: new Date().toISOString()
        };
        return c.json(response, 500);
      }
    }
  );

  /**
   * POST /wallet/disconnect - 记录钱包断开连接
   */
  app.post('/wallet/disconnect',
    zValidator('json', walletDisconnectionSchema),
    async (c) => {
      try {
        const data = c.req.valid('json');
        const walletManager = createWalletConnectionManager(c.env);

        await walletManager.recordDisconnection(data);

        const response: ApiResponse<{ success: boolean }> = {
          success: true,
          data: { success: true },
          timestamp: new Date().toISOString()
        };

        return c.json(response);

      } catch (error) {
        console.error('Wallet disconnection recording failed:', error);
        const response: ApiResponse<never> = {
          success: false,
          error: {
            code: 'WALLET_DISCONNECTION_ERROR',
            message: error instanceof Error ? error.message : 'Unknown error'
          },
          timestamp: new Date().toISOString()
        };
        return c.json(response, 500);
      }
    }
  );

  /**
   * GET /wallet/history/:address - 获取钱包连接历史
   */
  app.get('/wallet/history/:address', async (c) => {
    try {
      const address = c.req.param('address');
      const limit = parseInt(c.req.query('limit') || '10');
      const walletManager = createWalletConnectionManager(c.env);

      const history = await walletManager.getConnectionHistory(address, limit);

      const response: ApiResponse<any[]> = {
        success: true,
        data: history,
        timestamp: new Date().toISOString()
      };

      return c.json(response);

    } catch (error) {
      console.error('Wallet history retrieval failed:', error);
      const response: ApiResponse<never> = {
        success: false,
        error: {
          code: 'WALLET_HISTORY_ERROR',
          message: error instanceof Error ? error.message : 'Unknown error'
        },
        timestamp: new Date().toISOString()
      };
      return c.json(response, 500);
    }
  });

  // ==================== 数据API端点 ====================
  // User Positions API routes (cached position data)
  app.route('/positions', positionsRoutes);

  // ==================== LI.FI跨链桥接端点 ====================
  app.all('/lifi/*', async (c) => {
    const request = c.req.raw;
    return await handleLiFiRoutes(request, c.env);
  });

  return app;
}