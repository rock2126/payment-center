/**
 * 金额解析 / 格式化的唯一入口（严格、精确、fail-closed）
 *
 * ## 为什么有这个模块
 * 同一个 `amount` 字段以前会被两套代码用两种方式读：**校验闸门**用 `parseFloat`，
 * **真正动钱的主路径**用 `BigInt`。两者对下面这些输入的理解完全不同：
 *
 * | 输入            | parseFloat        | BigInt            |
 * |-----------------|-------------------|-------------------|
 * | `"0x2540BE400"` | 0（闸门当 0 放过） | 10000000000（付款）|
 * | `"1e3"`         | 1000（闸门放行）   | 抛异常 / 原样透传  |
 * | `"20000000abc"` | 20000000（放行）   | 抛异常 / 原样透传  |
 * | `"NaN"` / `""`  | NaN（比较恒 false）| 抛异常 / 0n        |
 * | `"10.5"`        | 10.5              | 抛异常             |
 *
 * 结果就是「闸门放行、链上金额错 1e6 倍」「校验过了、第三方收到字面量 `"1e6"`」这类
 * 真金白银的事故。**所有金额解析必须走本模块**：本文件内禁止出现
 * `parseFloat` / `parseInt` / `Number(...)` 转换（`Number.isFinite` 这类纯判定除外），
 * 全部走「正则先卡格式 → BigInt 精确算」的路子（与 privy-webhooks.ts 的
 * `/^\d{1,30}$/.test(raw) && BigInt(raw) > 0n` 同一套判定）。
 *
 * ## 本仓库只有两套单位约定，函数名里必须带单位（别再发明第三套）
 *
 * 1. **base units / 微单位（micro）** —— 链上口径的整数最小单位。
 *    USDC / USDT / MUSD 都是 6 位精度，`"10000000"` = 10 MUSD。
 *    出现在：Solana 指令里的 u64、`user_balances.balance/frozen_balance`、
 *    `chain_task_log.amount`（结算侧）、deBridge 的 `srcChainTokenInAmount`、
 *    Jupiter `/quote` 的 `amount`、`/api/musd/*` 管理接口的 `amount`。
 *    → 用 {@link parseMicroAmount}。
 *
 * 2. **human decimal / 人类可读小数** —— `"10.5"` = 10.5 个币。
 *    出现在：Safeheron `createTransaction/withdraw` 的 amount、Cobo
 *    `/transactions/transfer` 的 amount、`deposit_withdraw_config.min_deposit_amount`、
 *    Jupiter service 的 `humanAmount`、`musd_deposits.amount`。
 *    → 用 {@link parseDecimalAmount}（必须显式传 decimals）。
 *
 * 反向（bigint → 字符串）一律用 {@link formatBaseUnits}（去尾零）或
 * {@link formatBaseUnitsFixed}（定长小数位，等价旧代码的 `.toFixed(6)`）。
 * **绝不**用 `Number(bigint) / 1e6`：>9e15 静默丢精度，≥1e21 会被序列化成
 * `"1e+21"` 直接毒死下游第三方 API。
 *
 * ## 统一语义（三个解析函数共有）
 *   - 拒绝：`null` / `undefined` / 布尔 / 对象 / 空串 / 纯空白 / 前导 `+` /
 *     `0x`·`0o`·`0b` 字面量 / 科学计数法 / `NaN` / `Infinity` / 千分位逗号 /
 *     超过 30 位数字；
 *   - 默认拒绝 0 与负数（`allowZero` 显式放开零；需要带符号的走
 *     {@link parseSignedDecimalAmount}）；
 *   - 小数位多于 decimals 一律**拒绝**，不做静默截断/四舍五入
 *     （旧代码 `.slice(0, 6)` 和 `Math.round(x * 1e6)` 都会悄悄改金额）；
 *   - 解析失败抛 {@link AmountError}，HTTP 调用方据此回 400（而不是 500）。
 */

/** AmountError.code —— 便于调用方区分「用户传错」与「程序用错」 */
export type AmountErrorCode =
  | 'INVALID_TYPE'        // null/undefined/布尔/对象 等根本不是金额的类型
  | 'INVALID_FORMAT'      // 十进制格式不合法（含 0x/1e3/NaN/空串/尾随垃圾字符）
  | 'TOO_MANY_DECIMALS'   // 小数位超过该币种精度（拒绝而非截断）
  | 'NOT_POSITIVE'        // <= 0（默认不允许）
  | 'OUT_OF_RANGE';       // 超过调用方给的 max

/** 金额非法的专用错误：HTTP 路由捕获它回 400，其它异常仍按 500 处理 */
export class AmountError extends Error {
  readonly code: AmountErrorCode;
  readonly field: string;
  constructor(code: AmountErrorCode, field: string, detail: string) {
    super(`${field} 金额非法(${code}): ${detail}`);
    this.name = 'AmountError';
    this.code = code;
    this.field = field;
  }
}

export function isAmountError(e: unknown): e is AmountError {
  return e instanceof AmountError;
}

/** 常用币种精度（USDC / USDT / MUSD 全是 6 位） */
export const MUSD_DECIMALS = 6;
export const USDC_DECIMALS = 6;
export const SOL_DECIMALS = 9;

/** 纯十进制整数（微单位），最多 30 位 —— 与 privy-webhooks.ts 的判定一致 */
const INTEGER_RE = /^\d{1,30}$/;
/** 无符号十进制小数：整数部分必填，小数部分可选，两侧都最多 30 位 */
const DECIMAL_RE = /^(\d{1,30})(?:\.(\d{1,30}))?$/;
/** 带符号十进制小数（仅 parseSignedDecimalAmount 用） */
const SIGNED_DECIMAL_RE = /^(-?)(\d{1,30})(?:\.(\d{1,30}))?$/;

export interface ParseAmountOptions {
  /** 报错信息里的字段名，便于定位是哪个入参出的问题（默认 'amount'） */
  field?: string;
  /** 允许 0（默认不允许；负数一律不允许，需要符号请用 parseSignedDecimalAmount） */
  allowZero?: boolean;
  /** 上限（含）；超过抛 OUT_OF_RANGE。用于给可疑大额加硬闸门 */
  max?: bigint;
  /**
   * 允许的最大位数（默认 30）。只有 ERC-20 approve 这类需要 uint256 上限
   * （`2^256-1` 是 78 位）的场景才需要放大；金额路径请保持默认。
   */
  maxDigits?: number;
}

/** 截断到 32 字符再进报错信息，避免把超长垃圾输入整段写进日志 */
function preview(raw: unknown): string {
  if (typeof raw === 'string') return raw.length > 32 ? `${raw.slice(0, 32)}…` : raw;
  if (raw === null) return 'null';
  if (raw === undefined) return 'undefined';
  if (typeof raw === 'bigint') return `${raw.toString()}n`;
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  return `[${typeof raw}]`;
}

/**
 * 把入参收敛成「待正则校验的十进制字符串」，不做任何数值转换。
 *
 * - string：只 trim 首尾空白（`BigInt(" 10 ")` 本来就等于 10n，保持行为一致）；
 * - bigint：直接 toString（已经是精确值）；
 * - number：只接受有限值，且整数必须在安全整数范围内（`9007199254740993`
 *   在进入本函数前就已经被 JS 丢过精度了，此时接受等于默许错账）——
 *   通过后走 `String(raw)`，`1e21` / `1e-7` 之类会在正则那一关被拒；
 * - 其它类型（null/undefined/布尔/对象/数组）：直接拒绝。
 */
function toDecimalString(raw: unknown, field: string): string {
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'bigint') return raw.toString();
  if (typeof raw === 'number') {
    // 纯判定，不做转换：Number.isFinite / Number.isSafeInteger 不会改变数值
    if (!Number.isFinite(raw)) {
      throw new AmountError('INVALID_FORMAT', field, `不是有限数值: ${preview(raw)}`);
    }
    if (Number.isInteger(raw) && !Number.isSafeInteger(raw)) {
      throw new AmountError('OUT_OF_RANGE', field, `JSON number 已超出安全整数范围（精度已丢失），请改用字符串传金额: ${preview(raw)}`);
    }
    return String(raw);
  }
  throw new AmountError('INVALID_TYPE', field, `期望十进制字符串/bigint，实际收到 ${preview(raw)}`);
}

function assertRange(v: bigint, opts: ParseAmountOptions, field: string, raw: unknown): void {
  if (v < 0n) throw new AmountError('NOT_POSITIVE', field, `不允许负数: ${preview(raw)}`);
  if (v === 0n && !opts.allowZero) throw new AmountError('NOT_POSITIVE', field, `必须 > 0: ${preview(raw)}`);
  if (opts.max !== undefined && v > opts.max) {
    throw new AmountError('OUT_OF_RANGE', field, `超过上限 ${opts.max.toString()}: ${preview(raw)}`);
  }
}

function assertDecimals(decimals: number): void {
  // 调用方写错精度属于程序 bug，不是用户输入问题 → 抛 RangeError 而不是 AmountError
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new RangeError(`decimals 必须是 0..18 的整数，收到 ${String(decimals)}`);
  }
}

/**
 * 解析【微单位整数】（base units，链上最小单位）。
 *
 * `"10000000"` → `10000000n`（= 10 MUSD）。
 * `"10.0"` / `"0x2540BE400"` / `"1e3"` / `"20000000abc"` / `""` / `"NaN"` 全部抛
 * {@link AmountError} —— 这正是各种「闸门放行、链上付错」事故的入口。
 */
export function parseMicroAmount(raw: unknown, opts: ParseAmountOptions = {}): bigint {
  const field = opts.field ?? 'amount';
  const maxDigits = opts.maxDigits ?? 30;
  if (!Number.isInteger(maxDigits) || maxDigits < 1 || maxDigits > 78) {
    throw new RangeError(`maxDigits 必须是 1..78 的整数，收到 ${String(maxDigits)}`);
  }
  const s = toDecimalString(raw, field);
  const formatOk = maxDigits === 30 ? INTEGER_RE.test(s) : /^\d+$/.test(s) && s.length <= maxDigits;
  if (!formatOk) {
    throw new AmountError('INVALID_FORMAT', field, `只接受最多 ${maxDigits} 位的十进制整数最小单位（如 10 MUSD = "10000000"），收到: ${preview(raw)}`);
  }
  const v = BigInt(s);
  assertRange(v, opts, field, raw);
  return v;
}

/**
 * 解析【人类可读小数】→ 微单位 bigint，全程精确字符串数学，不碰浮点。
 *
 * `parseDecimalAmount("10.5", 6)` → `10500000n`。
 * 小数位多于 `decimals` 一律拒绝（旧代码 `Math.round(x * 1e6)` / `.slice(0,6)` 会
 * 悄悄改金额，而链上/第三方那一侧往往拿的是原始字符串 → 两边金额不一致）。
 */
export function parseDecimalAmount(raw: unknown, decimals: number, opts: ParseAmountOptions = {}): bigint {
  assertDecimals(decimals);
  const field = opts.field ?? 'amount';
  const s = toDecimalString(raw, field);
  const m = DECIMAL_RE.exec(s);
  if (!m) {
    throw new AmountError('INVALID_FORMAT', field, `只接受十进制数字（整数或最多 ${decimals} 位小数，不接受 0x/科学计数法/负号/千分位），收到: ${preview(raw)}`);
  }
  const intPart = m[1]!;
  const fracPart = m[2] ?? '';
  if (fracPart.length > decimals) {
    throw new AmountError('TOO_MANY_DECIMALS', field, `小数位 ${fracPart.length} 超过该币种精度 ${decimals}（不做截断，请自行取整后再传）: ${preview(raw)}`);
  }
  const scale = 10n ** BigInt(decimals);
  const fracScaled = fracPart === '' ? 0n : BigInt(fracPart.padEnd(decimals, '0'));
  const v = BigInt(intPart) * scale + fracScaled;
  assertRange(v, opts, field, raw);
  return v;
}

/**
 * 带符号版本（保留负号，允许 0）。
 *
 * 只给「真的需要有符号金额」的地方用：盈亏/价格影响百分比这类。
 * 注意历史坑：`musd.ts` 老的 `parseAmountToBigInt("-0.5")` 会返回 **+500000**
 * （`"-0"` → 0n，小数部分照常加上去），符号被静默丢掉。本函数按整体符号取反，
 * `"-0.5"` → `-500000n`，绝不把负数变成正数。
 */
export function parseSignedDecimalAmount(raw: unknown, decimals: number, opts: { field?: string } = {}): bigint {
  assertDecimals(decimals);
  const field = opts.field ?? 'amount';
  const s = toDecimalString(raw, field);
  const m = SIGNED_DECIMAL_RE.exec(s);
  if (!m) {
    throw new AmountError('INVALID_FORMAT', field, `只接受十进制数字（可带前导负号，最多 ${decimals} 位小数），收到: ${preview(raw)}`);
  }
  const neg = m[1] === '-';
  const intPart = m[2]!;
  const fracPart = m[3] ?? '';
  if (fracPart.length > decimals) {
    throw new AmountError('TOO_MANY_DECIMALS', field, `小数位 ${fracPart.length} 超过精度 ${decimals}: ${preview(raw)}`);
  }
  const scale = 10n ** BigInt(decimals);
  const fracScaled = fracPart === '' ? 0n : BigInt(fracPart.padEnd(decimals, '0'));
  const abs = BigInt(intPart) * scale + fracScaled;
  return neg ? -abs : abs;
}

function splitBaseUnits(v: bigint, decimals: number): { sign: string; int: string; frac: string } {
  const sign = v < 0n ? '-' : '';
  const abs = v < 0n ? -v : v;
  if (decimals === 0) return { sign, int: abs.toString(), frac: '' };
  const scale = 10n ** BigInt(decimals);
  return {
    sign,
    int: (abs / scale).toString(),
    frac: (abs % scale).toString().padStart(decimals, '0'),
  };
}

/**
 * 微单位 bigint → 人类可读小数字符串（**去掉尾部多余的 0**），精确无损。
 *
 * `formatBaseUnits(2500000n, 6)` → `"2.5"`；`formatBaseUnits(2000000n, 6)` → `"2"`。
 * 与旧代码 `(Number(v) / 1e6).toString()` 在安全整数范围内逐字符一致，
 * 但不会在 >9e15 时丢精度、也不会在 ≥1e21 时吐出 `"1e+21"`。
 */
export function formatBaseUnits(v: bigint, decimals: number): string {
  assertDecimals(decimals);
  const { sign, int, frac } = splitBaseUnits(v, decimals);
  const trimmed = frac.replace(/0+$/, '');
  return trimmed ? `${sign}${int}.${trimmed}` : `${sign}${int}`;
}

/**
 * 微单位 bigint → 定长小数位字符串（等价旧代码的 `.toFixed(decimals)`），精确无损。
 *
 * `formatBaseUnitsFixed(10000000n, 6)` → `"10.000000"`。
 * Safeheron / Cobo 这类要求「人类可读金额字符串」的第三方接口用这个。
 */
export function formatBaseUnitsFixed(v: bigint, decimals: number): string {
  assertDecimals(decimals);
  const { sign, int, frac } = splitBaseUnits(v, decimals);
  return decimals === 0 ? `${sign}${int}` : `${sign}${int}.${frac}`;
}

/**
 * 精度换算：`fromDecimals` 精度的 bigint → `toDecimals` 精度的 bigint。
 * 降精度时按四舍五入（半数向上，绝对值方向），不静默截断。
 */
export function rescaleBaseUnits(v: bigint, fromDecimals: number, toDecimals: number): bigint {
  assertDecimals(fromDecimals);
  assertDecimals(toDecimals);
  if (fromDecimals === toDecimals) return v;
  if (toDecimals > fromDecimals) return v * 10n ** BigInt(toDecimals - fromDecimals);
  const divisor = 10n ** BigInt(fromDecimals - toDecimals);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const rounded = (abs + divisor / 2n) / divisor;
  return neg ? -rounded : rounded;
}
