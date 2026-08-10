/**
 * 监听用户 137619966 的入金 WebSocket 频道（test 环境）
 * 用法: node listen-deposits.mjs [--auth-token <PRIVY_TOKEN>]
 */
const WS_URL = 'wss://api-test.mulletfinance.xyz/ws/connect';
const TRADE_ACCOUNT_ID = '137619966';
const CHANNEL = `deposits:${TRADE_ACCOUNT_ID}`;

const authToken = process.argv.includes('--auth-token')
  ? process.argv[process.argv.indexOf('--auth-token') + 1]
  : undefined;

import('ws').then(({ default: WebSocket }) => {
  const socket = new WebSocket(WS_URL);

  let heartbeat = null;
  let lastMessageAt = Date.now();

  const sendPing = () => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'ping' }));
    }
  };

  socket.addEventListener('open', () => {
    console.log(`[ws] connected to ${WS_URL}`);
    if (authToken) {
      console.log('[ws] sending authenticate...');
      socket.send(JSON.stringify({ type: 'authenticate', token: authToken }));
    } else {
      console.log(`[ws] no token; direct subscribe to ${CHANNEL} (test WEBSOCKET_DEPOSIT_AUTH_OPTIONAL=true)`);
      socket.send(JSON.stringify({ type: 'subscribe', channel: CHANNEL }));
    }
    heartbeat = setInterval(sendPing, 30_000);
  });

  socket.addEventListener('message', (event) => {
    const raw = typeof event.data === 'string' ? event.data : event.data.toString();
    lastMessageAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      console.log(`[ws] <RAW> ${raw}`);
      return;
    }
    console.log(`[ws] < ${JSON.stringify(msg)}`);
  });

  socket.addEventListener('close', (e) => {
    if (heartbeat) clearInterval(heartbeat);
    console.log(`[ws] closed code=${e.code} reason=${e.reason}`);
  });

  socket.addEventListener('error', (e) => {
    console.log('[ws] error', e.message || e);
  });

  // 60 秒无消息则打印心跳状态（防止终端误以为挂死）
  setInterval(() => {
    const idle = Date.now() - lastMessageAt;
    if (idle > 55_000) {
      console.log(`[ws] idle ${Math.round(idle / 1000)}s (no messages; heartbeat active=${!!heartbeat})`);
      lastMessageAt = Date.now();
    }
  }, 30_000);
});
