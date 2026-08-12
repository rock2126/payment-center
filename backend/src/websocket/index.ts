/**
 * WebSocket 服务模块
 * 基于 Cloudflare Workers Durable Objects 实现 WebSocket 连接
 * 
 * 功能：
 * - 实时价格推送
 * - 订单状态更新
 * - 用户钱包活动通知
 * - 交易确认推送
 */

import { Hono } from 'hono';
import type { Env } from '../index';
import { timingSafeEqualStr, logAdminAudit } from '../utils/admin-auth';
import { resolveOwnedTradeAccountId } from '../utils/wallet-ownership';
import { D1StateStore } from '../services/d1-state-store';

// WebSocket 消息类型
export interface WSMessage {
  type: 'ping' | 'pong' | 'authenticate' | 'subscribe' | 'unsubscribe' | 'price' | 'order' | 'wallet' | 'transaction' | 'deposit' | 'error';
  channel?: string;
  event?: string;
  token?: string;
  /** authenticate 时可选：显式声明要绑定的交易账户 ID（monitor 逃生阀下，无 privy-user 映射的存量用户用它） */
  tradeAccountId?: string;
  data?: any;
  timestamp?: number;
}

interface WebSocketAttachment {
  channels: string[];
  tradeAccountId?: string;
}

export type DepositWebSocketStatus = 'detected' | 'confirming' | 'completed';

export interface DepositStatusPayload {
  depositId: string;
  status: DepositWebSocketStatus;
  chain: string;
  token: string;
  amount: string;
  txHash?: string;
  confirmations?: number;
  requiredConfirmations?: number;
  timestamp: number;
}

function isDepositAuthOptional(env: Env): boolean {
  return env.WEBSOCKET_DEPOSIT_AUTH_OPTIONAL === 'true';
}

// 订阅频道类型
export type ChannelType = 
  | 'prices'           // 价格更新
  | 'orders'           // 订单状态
  | 'wallet'           // 钱包活动
  | 'transactions'     // 交易确认
  | 'debridge';        // DeBridge 跨链状态

/**
 * WebSocket Durable Object
 * 管理 WebSocket 连接和消息广播
 */
export class WebSocketDO {
  private state: DurableObjectState;
  private env: Env;
  private sessions: Map<WebSocket, Set<string>> = new Map(); // WebSocket -> 订阅的频道集合
  private channels: Map<string, Set<WebSocket>> = new Map(); // 频道 -> WebSocket 集合

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    
    // 恢复 WebSocket 连接（Hibernation API）
    this.state.getWebSockets().forEach((ws) => {
      const meta = ws.deserializeAttachment() as WebSocketAttachment | null;
      if (meta?.channels) {
        this.sessions.set(ws, new Set(meta.channels));
        meta.channels.forEach(channel => {
          if (!this.channels.has(channel)) {
            this.channels.set(channel, new Set());
          }
          this.channels.get(channel)!.add(ws);
        });
      }
    });
  }

  /**
   * 处理 HTTP 请求（包括 WebSocket 升级）
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // WebSocket 升级请求
    if (request.headers.get('Upgrade') === 'websocket') {
      return this.handleWebSocketUpgrade(request);
    }

    // 广播消息 API（内部调用）
    if (url.pathname === '/broadcast' && request.method === 'POST') {
      const body = await request.json() as { channel: string; message: WSMessage };
      this.broadcast(body.channel, body.message);
      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // 获取连接状态
    if (url.pathname === '/status') {
      return new Response(JSON.stringify({
        connections: this.sessions.size,
        channels: Object.fromEntries(
          Array.from(this.channels.entries()).map(([k, v]) => [k, v.size])
        )
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    return new Response('Not Found', { status: 404 });
  }

  /**
   * 处理 WebSocket 升级
   */
  private handleWebSocketUpgrade(_request: Request): Response {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    // 使用 Hibernation API 接受 WebSocket
    this.state.acceptWebSocket(server);
    
    // 初始化连接元数据
    this.sessions.set(server, new Set());
    server.serializeAttachment({ channels: [] } satisfies WebSocketAttachment);

    // 发送欢迎消息
    server.send(JSON.stringify({
      type: 'connected',
      message: 'WebSocket connected to Mullet Backend',
      timestamp: Date.now()
    }));

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  /**
   * WebSocket 消息处理（Hibernation API 回调）
   */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    try {
      const data = JSON.parse(message as string) as WSMessage;
      
      switch (data.type) {
        case 'ping':
          ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
          break;

        case 'authenticate':
          await this.authenticate(ws, data.token, data.tradeAccountId);
          break;
          
        case 'subscribe':
          if (data.channel) {
            if (data.channel.startsWith('deposits:')) {
              const tradeAccountId = data.channel.slice('deposits:'.length).trim();
              if (!isDepositAuthOptional(this.env) || !tradeAccountId) {
                ws.send(JSON.stringify({
                  type: 'error',
                  message: 'Deposit channels are assigned after authentication',
                  timestamp: Date.now()
                }));
                break;
              }
            }
            const alreadySubscribed = this.sessions.get(ws)?.has(data.channel) ?? false;
            if (!alreadySubscribed) {
              this.subscribe(ws, data.channel);
            }
            ws.send(JSON.stringify({
              type: 'subscribed',
              channel: data.channel,
              timestamp: Date.now()
            }));
          }
          break;
          
        case 'unsubscribe':
          if (data.channel) {
            this.unsubscribe(ws, data.channel);
            ws.send(JSON.stringify({
              type: 'unsubscribed',
              channel: data.channel,
              timestamp: Date.now()
            }));
          }
          break;
          
        default:
          ws.send(JSON.stringify({
            type: 'error',
            message: `Unknown message type: ${data.type}`,
            timestamp: Date.now()
          }));
      }
    } catch (error) {
      ws.send(JSON.stringify({
        type: 'error',
        message: 'Invalid message format',
        timestamp: Date.now()
      }));
    }
  }

  private async authenticate(ws: WebSocket, token?: string, claimedTradeAccountId?: string) {
    if (!token) {
      ws.send(JSON.stringify({ type: 'error', message: 'Authentication token required', timestamp: Date.now() }));
      return;
    }

    try {
      const { PrivyClient } = await import('@privy-io/server-auth');
      const privy = new PrivyClient(this.env.PRIVY_APP_ID || '', this.env.PRIVY_APP_SECRET || '');
      const claims = await privy.verifyAuthToken(token);
      if (!this.env.D1_SAFEHERON_DATABASE) {
        ws.send(JSON.stringify({ type: 'error', message: 'Authentication service unavailable', timestamp: Date.now() }));
        return;
      }
      const authEnv = { ...this.env, stateStore: new D1StateStore(this.env.D1_SAFEHERON_DATABASE) };

      // 归属解析：优先从 privy-user 映射推导；推导不到时，若调用方显式传了 tradeAccountId
      // 且当前为 monitor 逃生阀（存量数据缺口），则采用显式值并打日志。
      // 注意：monitor 只放宽「查不到映射」；若该 DID 明确绑着另一个账户（真攻击），
      // 显式传参也不能覆盖（resolveOwnedTradeAccountId 返回的是已绑定的账户，二者不一致即拒绝）。
      let tradeAccountId = await resolveOwnedTradeAccountId(authEnv, claims.userId, 'solana');
      if (!tradeAccountId && claimedTradeAccountId) {
        const mode = String(this.env.WALLET_OWNERSHIP_ENFORCE ?? 'enforce').trim().toLowerCase();
        if (mode === 'monitor') {
          console.warn(
            `[ws] MONITOR 放行（未登记归属）: authenticate privyUser=${claims.userId} ` +
            `claimed=${claimedTradeAccountId} —— 此模式下 WS 归属防护对该请求不生效，务必尽快回填映射并切回 enforce`,
          );
          tradeAccountId = String(claimedTradeAccountId).trim();
        }
      }
      if (!tradeAccountId) {
        ws.send(JSON.stringify({ type: 'error', message: 'No trade account is bound to this user', timestamp: Date.now() }));
        return;
      }

      const channel = depositChannel(tradeAccountId);
      if (!this.sessions.get(ws)?.has(channel)) this.subscribe(ws, channel);
      this.saveAttachment(ws, { tradeAccountId });
      ws.send(JSON.stringify({ type: 'authenticated', channel, timestamp: Date.now() }));
    } catch {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid or expired authentication token', timestamp: Date.now() }));
    }
  }

  /**
   * WebSocket 关闭处理（Hibernation API 回调）
   */
  async webSocketClose(ws: WebSocket, _code: number, _reason: string) {
    this.cleanup(ws);
  }

  /**
   * WebSocket 错误处理（Hibernation API 回调）
   */
  async webSocketError(ws: WebSocket, error: unknown) {
    console.error('WebSocket error:', error);
    this.cleanup(ws);
  }

  /**
   * 订阅频道
   */
  private subscribe(ws: WebSocket, channel: string) {
    // 添加到 session
    const channels = this.sessions.get(ws) || new Set();
    channels.add(channel);
    this.sessions.set(ws, channels);
    
    // 添加到频道
    if (!this.channels.has(channel)) {
      this.channels.set(channel, new Set());
    }
    this.channels.get(channel)!.add(ws);
    
    // 更新序列化元数据
    this.saveAttachment(ws);
  }

  /**
   * 取消订阅
   */
  private unsubscribe(ws: WebSocket, channel: string) {
    // 从 session 移除
    const channels = this.sessions.get(ws);
    if (channels) {
      channels.delete(channel);
      this.saveAttachment(ws);
    }
    
    // 从频道移除
    const sockets = this.channels.get(channel);
    if (sockets) {
      sockets.delete(ws);
      if (sockets.size === 0) {
        this.channels.delete(channel);
      }
    }
  }

  private saveAttachment(ws: WebSocket, extra: Partial<WebSocketAttachment> = {}) {
    const current = ws.deserializeAttachment() as WebSocketAttachment | null;
    ws.serializeAttachment({
      ...current,
      ...extra,
      channels: Array.from(this.sessions.get(ws) ?? []),
    } satisfies WebSocketAttachment);
  }

  /**
   * 清理断开的连接
   */
  private cleanup(ws: WebSocket) {
    const channels = this.sessions.get(ws);
    if (channels) {
      channels.forEach(channel => {
        const sockets = this.channels.get(channel);
        if (sockets) {
          sockets.delete(ws);
          if (sockets.size === 0) {
            this.channels.delete(channel);
          }
        }
      });
    }
    this.sessions.delete(ws);
  }

  /**
   * 广播消息到指定频道
   */
  broadcast(channel: string, message: WSMessage) {
    const sockets = this.channels.get(channel);
    if (!sockets) return;
    
    const payload = JSON.stringify({
      ...message,
      channel,
      timestamp: Date.now()
    });
    
    sockets.forEach(ws => {
      try {
        ws.send(payload);
      } catch (error) {
        console.error('Failed to send message:', error);
        this.cleanup(ws);
      }
    });
  }

  /**
   * 广播到所有连接
   */
  broadcastAll(message: WSMessage) {
    const payload = JSON.stringify({
      ...message,
      timestamp: Date.now()
    });
    
    this.sessions.forEach((_, ws) => {
      try {
        ws.send(payload);
      } catch (error) {
        console.error('Failed to send message:', error);
        this.cleanup(ws);
      }
    });
  }
}

// 扩展 Env 类型
interface WebSocketEnv extends Env {
  WEBSOCKET_DO: DurableObjectNamespace;
}

/**
 * Shard 数量：连接均匀分布到多个 DO 实例，降低单实例内存压力。
 * 广播时并发 fan-out 到所有 shard，确保全量覆盖。
 */
const SHARD_COUNT = 10;

export function depositChannel(tradeAccountId: string): string {
  return `deposits:${tradeAccountId}`;
}

/** 获取指定 shard 的 DO stub */
function getShardStub(env: WebSocketEnv, shard: number) {
  const id = env.WEBSOCKET_DO.idFromName(`shard-${shard}`);
  return env.WEBSOCKET_DO.get(id);
}

/** 并发向所有 shard 发送内部请求 */
async function fanOutToAllShards(
  env: WebSocketEnv,
  path: string,
  init?: RequestInit
): Promise<Response[]> {
  return Promise.all(
    Array.from({ length: SHARD_COUNT }, (_, i) =>
      getShardStub(env, i).fetch(new Request(`https://internal${path}`, init))
    )
  );
}

/**
 * WebSocket 路由
 */
export function createWebSocketRoutes() {
  const app = new Hono<{ Bindings: WebSocketEnv }>();

  // WebSocket 升级端点：随机分配到一个 shard
  app.get('/connect', async (c) => {
    const upgradeHeader = c.req.header('Upgrade');
    if (upgradeHeader !== 'websocket') {
      return c.json({ error: 'Expected WebSocket upgrade' }, 426);
    }

    const shard = Math.floor(Math.random() * SHARD_COUNT);
    const stub = getShardStub(c.env, shard);
    return stub.fetch(c.req.raw);
  });

  // 获取 WebSocket 状态：聚合所有 shard 数据
  app.get('/status', async (c) => {
    const responses = await fanOutToAllShards(c.env, '/status');
    let totalConnections = 0;
    const channels: Record<string, number> = {};
    for (const res of responses) {
      const data = await res.json() as { connections: number; channels: Record<string, number> };
      totalConnections += data.connections ?? 0;
      for (const [ch, cnt] of Object.entries(data.channels ?? {})) {
        channels[ch] = (channels[ch] ?? 0) + cnt;
      }
    }
    return c.json({ connections: totalConnections, channels, shards: SHARD_COUNT });
  });

  // 发送广播消息（内部 API，需要 ADMIN_API_KEY 认证）：fan-out 到所有 shard
  app.post('/broadcast', async (c) => {
    // 认证：只允许内部服务调用。Fail-closed —— 未配置 ADMIN_API_KEY 时一律拒绝，
    // 避免广播端点在缺少密钥时变成开放的消息注入面。
    const adminKey = (c.env as any).ADMIN_API_KEY as string | undefined;
    if (!adminKey) {
      console.error('[ws] /broadcast rejected: ADMIN_API_KEY is not configured');
      return c.json({ error: 'Service unavailable (ADMIN_API_KEY not configured)' }, 503);
    }
    {
      const provided = c.req.header('X-API-Key') || c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
      const authorized = timingSafeEqualStr(provided, adminKey);
      await logAdminAudit(
        { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: (c.env as any).D1_SAFEHERON_DATABASE },
        provided, authorized ? 'allow' : 'deny',
      );
      if (!authorized) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
    }

    const body = await c.req.json();
    const { channel, message } = body;

    if (!channel || !message) {
      return c.json({ error: 'channel and message required' }, 400);
    }

    await fanOutToAllShards(c.env, '/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, message })
    });

    return c.json({ success: true });
  });

  return app;
}

/**
 * 辅助函数：从其他服务发送 WebSocket 广播（fan-out 到所有 shard）
 */
export async function sendWebSocketBroadcast(
  env: WebSocketEnv,
  channel: string,
  message: Omit<WSMessage, 'timestamp'>
) {
  await fanOutToAllShards(env, '/broadcast', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel, message })
  });
}

export async function publishDepositStatus(
  env: Pick<WebSocketEnv, 'WEBSOCKET_DO'>,
  tradeAccountId: string,
  data: Omit<DepositStatusPayload, 'timestamp'> & { timestamp?: number },
): Promise<void> {
  if (!env.WEBSOCKET_DO) return;
  await sendWebSocketBroadcast(env as WebSocketEnv, depositChannel(tradeAccountId), {
    type: 'deposit',
    event: 'deposit.status_changed',
    data: { ...data, timestamp: data.timestamp ?? Date.now() },
  });
}
