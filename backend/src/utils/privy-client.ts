import { PrivyClient as PrivyServerAuthClient } from '@privy-io/server-auth';
import { PrivyClient as PrivyNodeClient } from '@privy-io/node';
import type { Env } from '../index';

/**
 * PRIVY_API_URL/PRIVY_WALLET_API_URL 指向 test/prod 机 nginx 反代（固定公网IP出网），
 * 不设置时回退 Privy 官方域名——Privy 的 IP allowlist 只认固定IP，Workers fetch() 出口IP
 * 是 Cloudflare 共享池，锁不住，所以两个上游都要经这层反代才能启用 allowlist。
 */
export function getPrivyServerAuthClient(env: Env, authorizationPrivateKey?: string) {
  const walletApi = {
    ...(env.PRIVY_WALLET_API_URL ? { apiURL: env.PRIVY_WALLET_API_URL } : {}),
    ...(authorizationPrivateKey ? { authorizationPrivateKey } : {}),
  };
  return new PrivyServerAuthClient(env.PRIVY_APP_ID || '', env.PRIVY_APP_SECRET || '', {
    ...(env.PRIVY_API_URL ? { apiURL: env.PRIVY_API_URL } : {}),
    ...(Object.keys(walletApi).length ? { walletApi } : {}),
  });
}

export function getPrivyNodeClient(env: Env) {
  return new PrivyNodeClient({
    // SDK 字段是 appID（大写 ID），仓库内此前所有调用点都误写成 appId——TS 没报错是因为
    // wrangler 部署走 esbuild 直接转译、不做类型检查，object literal 的多余属性检查从未生效，
    // appID 实际一直吃的是 SDK 内部 `readEnv('PRIVY_APP_ID')` 兜底（Workers 里没有真正的
    // process.env，等于空字符串）。这里顺手改正。
    appID: env.PRIVY_APP_ID || '',
    appSecret: env.PRIVY_APP_SECRET || '',
    ...(env.PRIVY_WALLET_API_URL ? { baseURL: env.PRIVY_WALLET_API_URL } : {}),
  });
}
