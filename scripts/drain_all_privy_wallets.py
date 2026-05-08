#!/usr/bin/env python3
"""
drain_all_privy_wallets.py
将所有有余额的 Privy 用户钱包（USDC）批量转出到指定地址。

用法:
    python drain_all_privy_wallets.py --to 9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y [--dry-run]

步骤:
    1. 从 Privy API 分页拉取所有钱包（2,763 个）
    2. 对每个钱包，通过 Helius 查询 USDC 余额
    3. 余额 > 0 的钱包，调用后端 /api/v1/admin/drain-wallet-by-id 转出
"""

import argparse
import json
import sys
import time
import base64
import requests
from typing import Optional

# ─── 配置（直接修改或通过环境变量传入）────────────────────────────
PRIVY_APP_ID     = "cmbzwhjss024vl80oyqt6ege9"
PRIVY_APP_SECRET = "privy_app_secret_4zezZGiqS2rjAEZaBUgyAqFLypemWrXkgNovhqDGGPFExVXPiWUei4mgcndJvPz3EnjSF8TpskPNFTek2HpDEps2"
HELIUS_API_KEY   = ""   # 若为空，脚本会从后端 wrangler.toml 自动读取（如有）
BACKEND_URL      = "https://mullet-backend-serverless.jongun2038.workers.dev"
ADMIN_API_KEY    = "c376f1dc58c9eda30156dd2ffc8ea7929704623a8997907d23a25724c786cce0"
USDC_MINT        = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
# mullet_tron quorum key (临时硬编码，对应 quorum fdfl30hvw9b8uybjukk3nawh)
MULLET_TRON_PRIVATE_KEY = "wallet-auth:MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgZaK3ETrYuGxFRHIQUm5Ts4ZFnUpt1jHiK0VYLUx67p6hRANCAAQLUfA8+s91K6Fqc5FogSNyGQSKCcorfX1Lyji5x5qXrObjaZ2qxRVlScHdUh1YCJIbSL2yaz5nnpfkNfVOeZH4"
# ──────────────────────────────────────────────────────────────────


def privy_auth_header() -> dict:
    token = base64.b64encode(f"{PRIVY_APP_ID}:{PRIVY_APP_SECRET}".encode()).decode()
    return {
        "Authorization": f"Basic {token}",
        "privy-app-id": PRIVY_APP_ID,
        "Content-Type": "application/json",
    }


def list_all_privy_wallets() -> list[dict]:
    """分页拉取 Privy 所有 SVM 钱包，返回 {id, address} 列表"""
    wallets = []
    cursor = None
    page = 0
    print("正在从 Privy API 拉取所有钱包...")
    while True:
        params = {"limit": 100, "chain_type": "solana"}
        if cursor:
            params["cursor"] = cursor
        resp = requests.get(
            "https://api.privy.io/v1/wallets",
            headers=privy_auth_header(),
            params=params,
            timeout=30,
        )
        if resp.status_code != 200:
            print(f"  [错误] Privy API 返回 {resp.status_code}: {resp.text[:300]}")
            break
        data = resp.json()
        batch = data.get("data") or []
        wallets.extend(batch)
        page += 1
        print(f"  第 {page} 页: 获取 {len(batch)} 个，累计 {len(wallets)} 个")
        next_cursor = data.get("next_cursor")
        if not next_cursor or len(batch) == 0:
            break
        cursor = next_cursor
        time.sleep(0.3)  # 避免限速
    return wallets


def get_usdc_balance(wallet_address: str, helius_url: str) -> float:
    """查询钱包 USDC 余额（单位：USDC，非 lamports）"""
    # 计算 ATA 地址 - 直接调 Helius getTokenAccountsByOwner
    payload = {
        "jsonrpc": "2.0", "id": 1,
        "method": "getTokenAccountsByOwner",
        "params": [
            wallet_address,
            {"mint": USDC_MINT},
            {"encoding": "jsonParsed"},
        ],
    }
    try:
        resp = requests.post(helius_url, json=payload, timeout=10)
        data = resp.json()
        accounts = data.get("result", {}).get("value", [])
        if not accounts:
            return 0.0
        amount_raw = int(accounts[0]["account"]["data"]["parsed"]["info"]["tokenAmount"]["amount"])
        return amount_raw / 1_000_000
    except Exception as e:
        print(f"    [余额查询失败] {wallet_address}: {e}")
        return 0.0


def drain_wallet(wallet_id: str, wallet_address: str, to_address: str, dry_run: bool) -> Optional[str]:
    """调用后端 drain-wallet-by-id 接口，返回 txHash 或 None。
    先用 serverSign 模式，失败后自动用 mullet_tron key 重试。
    """
    if dry_run:
        print(f"    [DRY RUN] 跳过转账 walletId={wallet_id}")
        return "DRY_RUN"

    def _call(auth_private_key=None):
        body = {"walletId": wallet_id, "walletAddress": wallet_address, "toAddress": to_address}
        if auth_private_key:
            body["authPrivateKey"] = auth_private_key
        resp = requests.post(
            f"{BACKEND_URL}/api/v1/admin/drain-wallet-by-id",
            headers={"X-Admin-Key": ADMIN_API_KEY, "Content-Type": "application/json"},
            json=body,
            timeout=60,
        )
        return resp.json()

    # 第一次：serverSign 模式（server-sign-20260319 quorum 的钱包）
    result = _call()
    if result.get("success"):
        return result["data"]["txHash"]

    first_error = result.get("error", "unknown error")
    print(f"    [重试] serverSign 失败 ({first_error})，改用 mullet_tron key...")

    # 第二次：mullet_tron quorum key（fdfl30hvw9b8uybjukk3nawh 的钱包）
    result2 = _call(auth_private_key=MULLET_TRON_PRIVATE_KEY)
    if result2.get("success"):
        return result2["data"]["txHash"]

    raise Exception(f"serverSign: {first_error} | mullet_tron: {result2.get('error', 'unknown error')}")


def main():
    parser = argparse.ArgumentParser(description="批量清仓所有 Privy 钱包 USDC")
    parser.add_argument("--to", required=True, help="目标 Solana 地址")
    parser.add_argument("--dry-run", action="store_true", help="仅打印不执行转账")
    parser.add_argument("--helius-key", default=HELIUS_API_KEY, help="Helius API Key")
    parser.add_argument("--min-balance", type=float, default=0.01, help="最小 USDC 余额阈值（默认 0.01 USDC）")
    args = parser.parse_args()

    helius_key = args.helius_key
    if not helius_key:
        # 尝试从 wrangler.toml 读取
        try:
            import re, os
            wrangler_path = os.path.join(os.path.dirname(__file__), "../backend/wrangler.toml")
            content = open(wrangler_path).read()
            m = re.search(r'HELIUS_API_KEY\s*=\s*"([^"]+)"', content)
            if m:
                helius_key = m.group(1)
                print(f"从 wrangler.toml 读取 Helius Key: {helius_key[:8]}...")
        except Exception:
            pass
    if not helius_key:
        print("错误：需要 --helius-key 或在脚本顶部设置 HELIUS_API_KEY")
        sys.exit(1)

    helius_url = f"https://mainnet.helius-rpc.com/?api-key={helius_key}"

    print(f"\n目标地址: {args.to}")
    print(f"最小阈值: {args.min_balance} USDC")
    print(f"DRY RUN: {args.dry_run}\n")

    # 1. 拉取所有钱包
    wallets = list_all_privy_wallets()
    print(f"\n共获取 {len(wallets)} 个钱包\n")

    # 2. 检查余额（去重，按 walletId）
    seen_wallet_ids = set()
    funded = []
    print("正在检查 USDC 余额（可能需要几分钟）...")
    for i, w in enumerate(wallets):
        wallet_id = w.get("id") or w.get("wallet_id")
        address = w.get("address") or ""
        if not wallet_id or not address:
            continue
        # 去重：同一 walletId 只处理一次
        if wallet_id in seen_wallet_ids:
            continue
        seen_wallet_ids.add(wallet_id)
        bal = get_usdc_balance(address, helius_url)
        if bal >= args.min_balance:
            funded.append({"id": wallet_id, "address": address, "balance": bal})
            print(f"  [{i+1}/{len(wallets)}] ✅ {address[:16]}... = {bal:.4f} USDC")
        elif i % 200 == 0:
            print(f"  [{i+1}/{len(wallets)}] 检查中...")
        time.sleep(0.05)  # 避免 Helius 限速

    print(f"\n发现 {len(funded)} 个有余额钱包，总 USDC ≈ {sum(w['balance'] for w in funded):.4f}")

    if not funded:
        print("没有需要转账的钱包，退出。")
        return

    # 3. 逐个转账
    print("\n开始转账...\n")
    success, failed = 0, 0
    for w in funded:
        print(f"  转账 {w['address'][:20]}... ({w['balance']:.4f} USDC) → {args.to[:20]}...")
        try:
            tx = drain_wallet(w["id"], w["address"], args.to, args.dry_run)
            print(f"    ✅ txHash: {tx}")
            success += 1
        except Exception as e:
            print(f"    ❌ 失败: {e}")
            failed += 1
        time.sleep(1.5)  # 每笔间隔，避免 RPC 限速

    print(f"\n完成！成功 {success} 笔，失败 {failed} 笔。")


if __name__ == "__main__":
    main()
