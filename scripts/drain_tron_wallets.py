#!/usr/bin/env python3
"""
drain_tron_wallets.py
将 Privy TRON 钱包的 TRX 全部转到指定地址。

用法:
    python scripts/drain_tron_wallets.py --to TSwg6oaee7r9AK8fE5L7zvNSf8nzZVuBJj [--dry-run] [--limit 20]

步骤:
    1. 从 Privy API 拉取 TRON 钱包（默认最多 20 个）
    2. 用 ANKR TRON RPC 查询 TRX 余额
    3. 构建未签名 TRX 转账交易
    4. 调用 Privy rawSign（附 P-256 授权签名）签署交易哈希
    5. 自动测试 recovery byte（1b/1c），通过 ANKR 广播
"""

import argparse
import base64
import json
import sys
import time
from typing import Optional

import requests
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.serialization import load_der_private_key

# ─── 配置 ────────────────────────────────────────────────────────────────────
PRIVY_APP_ID     = "cmbzwhjss024vl80oyqt6ege9"
PRIVY_APP_SECRET = "privy_app_secret_4zezZGiqS2rjAEZaBUgyAqFLypemWrXkgNovhqDGGPFExVXPiWUei4mgcndJvPz3EnjSF8TpskPNFTek2HpDEps2"
ANKR_API_KEY     = "ece132bd344dac954ec81ce2050e2373eb0787516137fae7b7b0e43539370714"

# 两个候选授权密钥，按顺序尝试:
#   Key A — mullet_tron quorum (fdfl30hvw9b8uybjukk3nawh) / .env SESSION_SIGNER_PRIVATE_KEY
#   Key B — SESSION_SIGNER_PRIVATE_KEY 在 Cloudflare Workers 上的实际值 (set_secrets.sh)
AUTHORIZATION_KEYS = [
    "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgZaK3ETrYuGxFRHIQUm5Ts4ZFnUpt1jHiK0VYLUx67p6hRANCAAQLUfA8+s91K6Fqc5FogSNyGQSKCcorfX1Lyji5x5qXrObjaZ2qxRVlScHdUh1YCJIbSL2yaz5nnpfkNfVOeZH4",
    "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg0Lyn0jjFDKCukMSrpLtA4ph3yknVZ3piLBkQQPiN1tKhRANCAARl0kOgsVK5aFx2dUSyxl709pLobAoJtheimCkvufYtakgScWhhkkuHIK0QIOJM+3MWbm7rXQu96FDLnmr6eg/8",
]

ANKR_TRON_BASE   = f"https://rpc.ankr.com/premium-http/tron/{ANKR_API_KEY}"
PRIVY_BASE_URL   = "https://api.privy.io"

# 最小处理余额：2 TRX（1 TRX = 1,000,000 SUN）
MIN_BALANCE_SUN  = 2_000_000
# 预留手续费：1 TRX（标准转账 ~267,000 SUN，多预留）
FEE_RESERVE_SUN  = 1_000_000
# ─────────────────────────────────────────────────────────────────────────────


# ──────────────── Privy 授权签名 (复制 @privy-io/node SDK 逻辑) ───────────────

def _load_p256_key(b64_pkcs8: str):
    """从 PKCS8 base64 加载 P-256 私钥（自动去除 wallet-auth: 前缀）"""
    key = b64_pkcs8
    for prefix in ("wallet-auth:", "wallet-api:"):
        if key.startswith(prefix):
            key = key[len(prefix):]
    der = base64.b64decode(key)
    return load_der_private_key(der, password=None)


def _canonical_json(obj) -> bytes:
    """RFC 8785 canonical JSON（递归排序键，无空格）"""
    return json.dumps(obj, sort_keys=True, separators=(',', ':')).encode("utf-8")


def _privy_auth_sig(pkcs8_b64: str, wallet_id: str, body: dict) -> str:
    """
    生成 Privy rawSign 所需的 privy-authorization-signature。
    算法：P-256 ECDSA(SHA-256(canonical_json(payload))) → DER → base64
    """
    payload = {
        "version": 1,
        "method": "POST",
        "url": f"{PRIVY_BASE_URL}/v1/wallets/{wallet_id}/raw_sign",
        "body": body,
        "headers": {"privy-app-id": PRIVY_APP_ID},
    }
    payload_bytes = _canonical_json(payload)
    private_key = _load_p256_key(pkcs8_b64)
    sig_der = private_key.sign(payload_bytes, ec.ECDSA(SHA256()))
    return base64.b64encode(sig_der).decode()


def _privy_basic_headers() -> dict:
    token = base64.b64encode(f"{PRIVY_APP_ID}:{PRIVY_APP_SECRET}".encode()).decode()
    return {
        "Authorization": f"Basic {token}",
        "privy-app-id": PRIVY_APP_ID,
        "Content-Type": "application/json",
    }


def privy_raw_sign(wallet_id: str, tx_id_hex: str) -> str:
    """
    调用 Privy rawSign API，尝试所有候选授权密钥。
    返回 64 字节十六进制签名（不含 0x 前缀）。
    """
    hash_val = tx_id_hex if tx_id_hex.startswith("0x") else f"0x{tx_id_hex}"
    body = {"params": {"hash": hash_val}}

    last_err = None
    for idx, key_b64 in enumerate(AUTHORIZATION_KEYS):
        try:
            auth_sig = _privy_auth_sig(key_b64, wallet_id, body)
            resp = requests.post(
                f"{PRIVY_BASE_URL}/v1/wallets/{wallet_id}/raw_sign",
                headers={**_privy_basic_headers(), "privy-authorization-signature": auth_sig},
                json=body,
                timeout=30,
            )
            if resp.status_code in (401, 403):
                last_err = f"Key {idx} 未授权 ({resp.status_code})"
                continue
            if resp.status_code != 200:
                raise Exception(f"Privy rawSign {resp.status_code}: {resp.text[:300]}")

            data = resp.json()
            sig = data.get("data", {}).get("signature") or data.get("signature", "")
            if not sig:
                raise Exception(f"Privy rawSign 无 signature 字段: {data}")
            return sig.removeprefix("0x")
        except Exception as e:
            if "未授权" in str(e):
                last_err = str(e)
                continue
            raise

    raise Exception(f"所有授权密钥均失败: {last_err}")


# ──────────────── ANKR TRON RPC ──────────────────────────────────────────────

def _ankr_get(path: str) -> dict:
    resp = requests.get(f"{ANKR_TRON_BASE}/{path.lstrip('/')}", timeout=20)
    resp.raise_for_status()
    return resp.json()


def _ankr_post(endpoint: str, body: dict) -> dict:
    resp = requests.post(
        f"{ANKR_TRON_BASE}/{endpoint.lstrip('/')}",
        json=body,
        timeout=30,
    )
    resp.raise_for_status()
    return resp.json()


def get_trx_balance_sun(address: str) -> int:
    """返回 TRX 余额（SUN），账户不存在则返回 0。"""
    try:
        data = _ankr_get(f"v1/accounts/{address}")
        accounts = data.get("data", [])
        if not accounts:
            return 0
        return int(accounts[0].get("balance", 0))
    except Exception:
        return 0


def create_trx_transfer(from_addr: str, to_addr: str, amount_sun: int) -> dict:
    """构建未签名 TRX 转账交易，返回含 txID 的交易对象。"""
    data = _ankr_post("wallet/createtransaction", {
        "owner_address": from_addr,
        "to_address": to_addr,
        "amount": amount_sun,
        "visible": True,
    })
    if "txID" not in data:
        raise Exception(f"createtransaction 失败: {json.dumps(data)}")
    return data


def broadcast_tx(signed_tx: dict) -> dict:
    """广播已签名交易，返回原始响应 {result, txid, code, message}。"""
    return _ankr_post("wallet/broadcasttransaction", signed_tx)


# ──────────────── Privy 钱包列表 ─────────────────────────────────────────────

def list_tron_wallets(limit: int = 20) -> list[dict]:
    """从 Privy API 拉取 TRON 钱包列表，返回 [{id, address, ...}]。"""
    wallets: list[dict] = []
    cursor = None
    page = 0
    print("正在从 Privy API 拉取 TRON 钱包...")
    while True:
        params: dict = {"limit": 100, "chain_type": "tron"}
        if cursor:
            params["cursor"] = cursor
        resp = requests.get(
            f"{PRIVY_BASE_URL}/v1/wallets",
            headers=_privy_basic_headers(),
            params=params,
            timeout=30,
        )
        if resp.status_code != 200:
            print(f"  [错误] Privy /v1/wallets 返回 {resp.status_code}: {resp.text[:300]}")
            break
        data = resp.json()
        batch: list[dict] = data.get("data") or []
        wallets.extend(batch)
        page += 1
        print(f"  第 {page} 页: {len(batch)} 个，累计 {len(wallets)} 个")

        if limit and len(wallets) >= limit:
            wallets = wallets[:limit]
            break

        next_cursor = data.get("next_cursor")
        if not next_cursor or not batch:
            break
        cursor = next_cursor
        time.sleep(0.2)
    return wallets


# ──────────────── 核心：清仓单个钱包 ─────────────────────────────────────────

def drain_wallet(
    wallet: dict,
    to_address: str,
    dry_run: bool,
) -> Optional[str]:
    """
    将单个 TRON 钱包的 TRX 转出。
    返回 txid 字符串，余额不足返回 None，失败则抛异常。
    """
    wallet_id = wallet.get("id") or wallet.get("wallet_id") or ""
    address   = wallet.get("address") or ""
    if not wallet_id or not address:
        raise ValueError(f"无效钱包数据: {wallet}")

    # 1. 查询余额
    balance_sun = get_trx_balance_sun(address)
    if balance_sun < MIN_BALANCE_SUN:
        print(f"    余额 {balance_sun / 1_000_000:.4f} TRX < 阈值，跳过")
        return None

    transfer_sun = balance_sun - FEE_RESERVE_SUN
    print(f"    余额 {balance_sun / 1_000_000:.6f} TRX → 转出 {transfer_sun / 1_000_000:.6f} TRX")

    if dry_run:
        print(f"    [DRY RUN] 跳过实际转账")
        return "DRY_RUN"

    # 2. 构建未签名交易
    unsigned_tx = create_trx_transfer(address, to_address, transfer_sun)
    tx_id = unsigned_tx["txID"]
    print(f"    txID: {tx_id}")

    # 3. Privy rawSign → 64 字节 hex 签名
    sig_hex = privy_raw_sign(wallet_id, tx_id)
    if len(sig_hex) != 128:
        raise Exception(f"签名长度异常：期望 128 hex chars，实际 {len(sig_hex)}")
    print(f"    sig:  {sig_hex[:16]}...{sig_hex[-8:]}")

    # 4. 尝试 recovery byte 1b/1c，广播第一个成功的
    for recovery in ("1b", "1c"):
        signed_tx = dict(unsigned_tx)
        signed_tx["signature"] = [sig_hex + recovery]
        result = broadcast_tx(signed_tx)
        if result.get("result"):
            txid = result.get("txid", tx_id)
            print(f"    ✅ 广播成功 (recovery={recovery}) txid: {txid}")
            return txid
        code = result.get("code", "")
        msg  = result.get("message", "")
        print(f"    [recovery={recovery}] 广播拒绝: code={code} msg={msg}")

    raise Exception("两种 recovery byte 均广播失败")


# ──────────────── 主程序 ─────────────────────────────────────────────────────

def main() -> None:
    parser = argparse.ArgumentParser(description="批量清仓 Privy TRON 钱包 TRX")
    parser.add_argument("--to", required=True, help="目标 TRON 地址（T 开头）")
    parser.add_argument("--dry-run", action="store_true", help="仅打印，不执行转账")
    parser.add_argument("--limit", type=int, default=20, help="最多处理钱包数（默认 20）")
    parser.add_argument("--min-trx", type=float, default=2.0,
                        help="最小余额阈值，单位 TRX（默认 2.0）")
    args = parser.parse_args()

    if not args.to.startswith("T") or len(args.to) != 34:
        print(f"[错误] 目标地址看起来不是有效的 TRON 地址: {args.to}", file=sys.stderr)
        sys.exit(1)

    global MIN_BALANCE_SUN
    MIN_BALANCE_SUN = int(args.min_trx * 1_000_000)

    print(f"\n目标地址 : {args.to}")
    print(f"最小阈值 : {args.min_trx} TRX")
    print(f"最多处理 : {args.limit} 个钱包")
    print(f"DRY RUN  : {args.dry_run}")
    print(f"ANKR RPC : {ANKR_TRON_BASE[:60]}...\n")

    # 1. 拉取钱包
    wallets = list_tron_wallets(limit=args.limit)
    print(f"\n共获取 {len(wallets)} 个 TRON 钱包\n")
    if not wallets:
        print("未找到 TRON 钱包，退出。")
        return

    # 2. 逐个处理
    results: list[dict] = []
    success = failed = skipped = 0

    for i, w in enumerate(wallets):
        addr = w.get("address", "?")
        wid  = w.get("id", "?")
        print(f"[{i+1:02d}/{len(wallets):02d}] 钱包: {addr}")
        try:
            txid = drain_wallet(w, args.to, args.dry_run)
            if txid is None:
                skipped += 1
                results.append({"address": addr, "walletId": wid, "status": "skipped"})
            else:
                success += 1
                results.append({"address": addr, "walletId": wid, "status": "success", "txid": txid})
        except Exception as e:
            print(f"    ❌ 失败: {e}")
            failed += 1
            results.append({"address": addr, "walletId": wid, "status": "failed", "error": str(e)})

        time.sleep(1.2)  # 避免 ANKR/Privy 限速

    # 3. 汇总
    print("\n" + "=" * 64)
    print(f"完成！  成功 {success} 笔  |  跳过 {skipped} 个  |  失败 {failed} 个")
    print()
    for r in results:
        icon = "✅" if r["status"] == "success" else ("⏭" if r["status"] == "skipped" else "❌")
        line = f"  {icon}  {r['address']}"
        if r["status"] == "success" and r.get("txid") != "DRY_RUN":
            line += f"\n         txid: https://tronscan.org/#/transaction/{r['txid']}"
        elif r["status"] == "failed":
            line += f"  →  {r['error']}"
        print(line)


if __name__ == "__main__":
    main()
