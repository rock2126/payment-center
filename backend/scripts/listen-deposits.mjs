/**
 * 监听用户 137619966 的入金 WebSocket 频道（test 环境）
 * 用法: node listen-deposits.mjs [--auth-token <PRIVY_TOKEN>]
 * 带自动重连：3 秒后重连，最多连续重试 10 次。
 */
const WS_URL = 'wss://api-test.mulletfinance.xyz/ws/connect';
const TRADE_ACCOUNT_ID = '137619966';
const CHANNEL = `deposits:${TRADE_ACCOUNT_ID}`;

const authToken = process.argv.includes('--auth-token')
  ? process.argv[process.argv.indexOf('--auth-token') + 1]
  : undefined;

import('ws').then(({ default: WebSocket }) => {
  let retries = 0;
  const MAX_RETRIES = 10;

  const connect = () => {
    const socket = new WebSocket(WS_URL);

    let heartbeat = null;
    let lastMessageAt = Date.now();

    const sendPing = () => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'ping' }));
      }
    };

    socket.addEventListener('open', () => {
      retries = 0;
      console.log(`[ws] connected to ${WS_URL} at ${new Date().toISOString()}`);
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
      console.log(`[ws] ${new Date().toISOString()} < ${JSON.stringify(msg)}`);
    });

    socket.addEventListener('close', (e) => {
      if (heartbeat) clearInterval(heartbeat);
      console.log(`[ws] closed code=${e.code} reason=${e.reason} at ${new Date().toISOString()}`);
      if (retries < MAX_RETRIES) {
        retries += 1;
        console.log(`[ws] reconnecting in 3s (attempt ${retries}/${MAX_RETRIES})...`);
        setTimeout(connect, 3_000);
      } else {
        console.log(`[ws] max retries reached, giving up`);
      }
    });

    socket.addEventListener('error', (e) => {
      console.log('[ws] error', e.message || e);
    });

    // 60 秒无消息则打印心跳状态（防止终端误以为挂死）
    setInterval(() => {
      const idle = Date.now() - lastMessageAt;
      if (idle > 55_000) {
        console.log(`[ws] idle ${Math.round(idle / 1000)}s (no messages; heartbeat active=${!!heartbeat} ${new Date().toISOString()})`);
        lastMessageAt = Date.now();
      }
    }, 30_000);
  };

  connect();
});
