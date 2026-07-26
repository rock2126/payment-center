/**
 * `cloudflare:workers` 的最小 stub —— 仅供 node 环境下的应用级测试使用。
 *
 * 为什么需要：test/workers/ 下的测试要 import 真实的 src/index.ts 来验证
 * 「挂载层默认拒绝的白名单和真实路由表对不对得上」。而依赖链里的 `agents` 包
 * import 了 `cloudflare:workers`，node 的 ESM loader 不认这个协议
 * （ERR_UNSUPPORTED_ESM_URL_SCHEME）。
 *
 * 官方做法是用 @cloudflare/vitest-pool-workers 在真实 workerd 里跑，但本仓库装的
 * 0.18.x 与 vitest 4 不兼容（缺 ./config 导出）。这个 stub 是折中：
 * 被测的中间件在任何 binding / DO 被用到之前就执行，所以这些符号只需要"存在"即可，
 * 不需要有真实行为。
 *
 * ⚠️ 因此 test/workers/ 只适合测请求进入路由之前的那一层（鉴权门禁、CORS、错误脱敏）。
 *    任何依赖真实 DO / KV / D1 行为的测试都不要放这里。
 */
export class RpcTarget {}
export class WorkflowEntrypoint {}
export class DurableObject {}
export class WorkerEntrypoint {}
export const env: Record<string, unknown> = {};
export default {};
