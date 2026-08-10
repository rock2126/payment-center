/// <reference types="better-sqlite3" />

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { ledgerEvents } from '../src/database/privy-schema';
import { hasRequiredDepositConfirmations, normalizeDepositConfirmations, resolveDepositNotificationSource } from '../src/routes/deposit-monitor';
import { recordLedgerEventWithResult } from '../src/services/ledger';
import { depositChannel, publishDepositStatus, WebSocketDO } from '../src/websocket';

const TestWebSocketDO = WebSocketDO as any;
const publishDepositStatusForTest = publishDepositStatus as any;

describe('deposit WebSocket protocol', () => {
  it('rejects direct subscriptions to account-scoped deposit channels', async () => {
    const sent: string[] = [];
    const socket = {
      send: (message: string) => sent.push(message),
      deserializeAttachment: () => ({ channels: [] }),
      serializeAttachment: vi.fn(),
    } as unknown as WebSocket;
    const state = {
      getWebSockets: () => [],
    } as any;
    const durableObject = new TestWebSocketDO(state, {});

    await durableObject.webSocketMessage(socket, JSON.stringify({
      type: 'subscribe',
      channel: depositChannel('account-123'),
    }));

    expect(JSON.parse(sent[0]!)).toMatchObject({
      type: 'error',
      message: 'Deposit channels are assigned after authentication',
    });
  });

  it('allows direct deposit subscriptions with the explicit optional-auth flag', async () => {
    const sent: string[] = [];
    const serializeAttachment = vi.fn();
    const socket = {
      send: (message: string) => sent.push(message),
      deserializeAttachment: () => ({ channels: [] }),
      serializeAttachment,
    } as unknown as WebSocket;
    const state = {
      getWebSockets: () => [],
    } as any;
    const durableObject = new TestWebSocketDO(state, {
      NODE_ENV: 'test',
      WEBSOCKET_DEPOSIT_AUTH_OPTIONAL: 'true',
    } as any);

    await durableObject.webSocketMessage(socket, JSON.stringify({
      type: 'subscribe',
      channel: depositChannel('account-123'),
    }));

    expect(JSON.parse(sent[0]!)).toMatchObject({
      type: 'subscribed',
      channel: 'deposits:account-123',
    });
    expect(serializeAttachment).toHaveBeenCalledWith({ channels: ['deposits:account-123'] });
  });

  it('allows the optional-auth flag in any environment', async () => {
    const sent: string[] = [];
    const socket = {
      send: (message: string) => sent.push(message),
      deserializeAttachment: () => ({ channels: [] }),
      serializeAttachment: vi.fn(),
    } as unknown as WebSocket;
    const state = {
      getWebSockets: () => [],
    } as any;
    const durableObject = new TestWebSocketDO(state, {
      NODE_ENV: 'production',
      WEBSOCKET_DEPOSIT_AUTH_OPTIONAL: 'true',
    } as any);

    await durableObject.webSocketMessage(socket, JSON.stringify({
      type: 'subscribe',
      channel: depositChannel('account-123'),
    }));

    expect(JSON.parse(sent[0]!)).toMatchObject({
      type: 'subscribed',
      channel: 'deposits:account-123',
    });
  });

  it('fans a source-chain lifecycle payload out to every shard', async () => {
    const requests: Request[] = [];
    const fetch = vi.fn(async (request: Request) => {
      requests.push(request);
      return new Response(JSON.stringify({ success: true }));
    });
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({ fetch }),
    } as any;

    await publishDepositStatusForTest({ WEBSOCKET_DO: namespace }, 'account-123', {
      depositId: 'DEP-1',
      status: 'confirming',
      chain: 'ethereum',
      token: 'USDT',
      amount: '5000000',
      txHash: '0xabc',
      confirmations: 32,
      requiredConfirmations: 32,
      timestamp: 1234,
    });

    expect(fetch).toHaveBeenCalledTimes(10);
    const body = await requests[0]!.json() as any;
    expect(body).toEqual({
      channel: 'deposits:account-123',
      message: {
        type: 'deposit',
        event: 'deposit.status_changed',
        data: {
          depositId: 'DEP-1',
          status: 'confirming',
          chain: 'ethereum',
          token: 'USDT',
          amount: '5000000',
          txHash: '0xabc',
          confirmations: 32,
          requiredConfirmations: 32,
          timestamp: 1234,
        },
      },
    });
  });
});

describe('deposit lifecycle event claims', () => {
  it('preserves Ethereum source metadata after direct-mode SOL remapping', () => {
    expect(resolveDepositNotificationSource(
      'Ethereum',
      '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      'SOL',
      'SOL_USDC',
    )).toEqual({ chain: 'ethereum', token: 'USDT' });
  });

  it('does not treat a trusted webhook as fully confirmed', () => {
    // Privy webhook 只证明发现转账，不授予任何链上确认：缺省确认数按 0 处理（pending），
    // 绝不冒充链上最终性。RPC/Cron 扫描后续推进确认数。
    expect(normalizeDepositConfirmations(undefined, 32, 0)).toBe(0);
    expect(normalizeDepositConfirmations(undefined, 19, 0)).toBe(0);
    expect(normalizeDepositConfirmations(10, 32)).toBe(10);
    expect(normalizeDepositConfirmations(40, 32)).toBe(32);
    expect(hasRequiredDepositConfirmations(0, 32)).toBe(false);
    expect(hasRequiredDepositConfirmations(1, 32)).toBe(false);
    expect(hasRequiredDepositConfirmations(31, 32)).toBe(false);
    expect(hasRequiredDepositConfirmations(32, 32)).toBe(true);
    expect(hasRequiredDepositConfirmations(18, 19)).toBe(false);
    expect(hasRequiredDepositConfirmations(19, 19)).toBe(true);
  });

  it('claims a confirming transition only once', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE ledger_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        deposit_id TEXT,
        withdrawal_id TEXT,
        bridge_order_id TEXT,
        swap_order_id TEXT,
        chain TEXT,
        token TEXT,
        amount TEXT,
        balance_before TEXT,
        balance_after TEXT,
        tx_hash TEXT,
        metadata TEXT,
        created_at INTEGER NOT NULL
      )
    `);
    const db = drizzle(sqlite);
    const event = {
      userId: 'account-123',
      eventType: 'deposit_confirming' as const,
      idempotencyKey: 'deposit_confirming_DEP-1',
      depositId: 'DEP-1',
      chain: 'ethereum',
      token: 'USDT',
      amount: '5000000',
      db: db as any,
    };

    const first = await recordLedgerEventWithResult(event);
    const duplicate = await recordLedgerEventWithResult(event);

    expect(first.inserted).toBe(true);
    expect(duplicate.inserted).toBe(false);
    expect(db.select().from(ledgerEvents).all()).toHaveLength(1);
  });
});