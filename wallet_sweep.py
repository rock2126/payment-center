#!/usr/bin/env python3
"""
wallet_sweep.py — Privy 钱包批量归集统一工具

将 Privy 用户钱包的资产批量转出到指定地址，支持 Solana / EVM(ETH,BSC) / TRON 三条链。

用法:
    # Solana USDC 归集（通过后端 admin 接口签名转账）
    python wallet_sweep.py solana --to <SOL_ADDR> [--dry-run] [--min-balance 0.01]

    # EVM 原生币归集（ETH / BSC）
    python wallet_sweep.py evm --to 0x... [--chains eth,bsc] [--dry-run]

    # TRON TRX 归集
    python wallet_sweep.py tron --to T... [--dry-run] [--min-trx 2.0]

公共配置（Privy / Ankr / 后端）见下方 CONFIG 区域。
"""

import argparse
import base64
import json
import os
import re
import sys
import time
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Optional

import requests

# 仅 EVM / TRON 需要 cryptography（Solana 子命令不依赖，延迟导入）
try:
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.hashes import SHA256
    from cryptography.hazmat.primitives.serialization import load_der_private_key
    _HAS_CRYPTO = True
except ImportError:
    _HAS_CRYPTO = False


# ════════════════════════════════════════════════════════════════════════════
#  CONFIG
# ════════════════════════════════════════════════════════════════════════════
PRIVY_APP_ID     = "cmbzwhjss024vl80oyqt6ege9"
PRIVY_APP_SECRET = "privy_app_secret_4zezZGiqS2rjAEZaBUgyAqFLypemWrXkgNovhqDGGPFExVXPiWUei4mgcndJvPz3EnjSF8TpskPNFTek2HpDEps2"
PRIVY_BASE_URL   = "https://api.privy.io"

ANKR_API_KEY     = "a8014bfeff7b3e631ad8f683830a986d7ff84d6e098e1357fd375fc8a4efe321"

# 后端 admin 接口（Solana 归集用）
BACKEND_URL      = "https://api.mulletfinance.xyz"
ADMIN_API_KEY    = "c376f1dc58c9eda30156dd2ffc8ea7929704623a8997907d23a25724c786cce0"
USDC_MINT        = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
MUSD_MINT        = "MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd"
MUSD_WARM_VAULT  = "9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y"
HELIUS_API_KEY   = ""   # 为空时从 ../backend/wrangler.toml 自动读取

# Privy authorization keys（EVM / TRON raw_sign 用）
AUTHORIZATION_KEYS = [
    "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgZaK3ETrYuGxFRHIQUm5Ts4ZFnUpt1jHiK0VYLUx67p6hRANCAAQLUfA8+s91K6Fqc5FogSNyGQSKCcorfX1Lyji5x5qXrObjaZ2qxRVlScHdUh1YCJIbSL2yaz5nnpfkNfVOeZH4",
    "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg0Lyn0jjFDKCukMSrpLtA4ph3yknVZ3piLBkQQPiN1tKhRANCAARl0kOgsVK5aFx2dUSyxl709pLobAoJtheimCkvufYtakgScWhhkkuHIK0QIOJM+3MWbm7rXQu96FDLnmr6eg/8",
]
# Solana drain 重试用的 mullet_tron quorum key（serverSign 失败后兜底）
MULLET_TRON_PRIVATE_KEY = "wallet-auth:MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgZaK3ETrYuGxFRHIQUm5Ts4ZFnUpt1jHiK0VYLUx67p6hRANCAAQLUfA8+s91K6Fqc5FogSNyGQSKCcorfX1Lyji5x5qXrObjaZ2qxRVlScHdUh1YCJIbSL2yaz5nnpfkNfVOeZH4"

# owner_id → AUTHORIZATION_KEYS 索引映射（EVM 用）
OWNER_KEY_MAP: dict[str, int] = {
    "fdfl30hvw9b8uybjukk3nawh": 0,   # 开发环境 session signer
    "gs9ozd6yembocb9av1h4d3kt": 1,   # 默认 session signer
}
_DEFAULT_KEY_IDX = 1

# EVM 链配置
CHAIN_CONFIGS = {
    "eth": {
        "chain_id": 1,
        "rpc": f"https://rpc.ankr.com/eth/{ANKR_API_KEY}",
        "name": "Ethereum", "symbol": "ETH",
        "min_wei": int(0.0003 * 1e18), "gas_headroom": 1.3,
    },
    "bsc": {
        "chain_id": 56,
        "rpc": f"https://rpc.ankr.com/bsc/{ANKR_API_KEY}",
        "name": "BSC", "symbol": "BNB",
        "min_wei": int(0.0005 * 1e18), "gas_headroom": 1.3,
    },
}
GAS_LIMIT = 21_000

# TRON 配置
ANKR_TRON_BASE   = f"https://rpc.ankr.com/premium-http/tron/{ANKR_API_KEY}"
TRON_FEE_RESERVE_SUN = 1_000_000   # 1 TRX 预留手续费

# 并发参数
BALANCE_WORKERS = 32
SIGN_WORKERS    = 5
PAGE_WORKERS    = 6


# ════════════════════════════════════════════════════════════════════════════
#  公共工具
# ════════════════════════════════════════════════════════════════════════════
_print_lock = threading.Lock()

def log(msg: str) -> None:
    with _print_lock:
        print(msg, flush=True)


_session = requests.Session()
_session.headers.update({"Content-Type": "application/json"})


def _privy_basic_headers() -> dict:
    token = base64.b64encode(f"{PRIVY_APP_ID}:{PRIVY_APP_SECRET}".encode()).decode()
    return {
        "Authorization": f"Basic {token}",
        "privy-app-id": PRIVY_APP_ID,
        "Content-Type": "application/json",
    }


def _load_p256_key(b64_pkcs8: str):
    if not _HAS_CRYPTO:
        raise RuntimeError("需要 cryptography 库：pip install cryptography")
    key = b64_pkcs8
    for prefix in ("wallet-auth:", "wallet-api:"):
        if key.startswith(prefix):
            key = key[len(prefix):]
    return load_der_private_key(base64.b64decode(key), password=None)


def _canonical_json(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":")).encode("utf-8")


def _fetch_wallet_page(chain_type: str, cursor: Optional[str]) -> tuple[list[dict], Optional[str]]:
    params: dict = {"limit": 100, "chain_type": chain_type}
    if cursor:
        params["cursor"] = cursor
    resp = _session.get(f"{PRIVY_BASE_URL}/v1/wallets",
                        headers=_privy_basic_headers(), params=params, timeout=30)
    resp.raise_for_status()
    data = resp.json()
    return data.get("data") or [], data.get("next_cursor")


def list_privy_wallets(chain_type: str) -> list[dict]:
    """两阶段并发分页拉取指定链类型的 Privy 钱包（按 address 去重）。

    Phase 1: 顺序探路收集所有分页 cursor。
    Phase 2: PAGE_WORKERS 线程并发拉取所有页。
    chain_type: 'solana' | 'ethereum' | 'tron'
    """
    log(f"拉取所有 Privy 钱包 (chain_type={chain_type})...")
    log("  Phase 1: 顺序探路收集分页 cursor...")
    cursors: list[Optional[str]] = [None]
    cursor: Optional[str] = None
    while True:
        try:
            batch, next_cursor = _fetch_wallet_page(chain_type, cursor)
        except Exception as e:
            log(f"    探路错误: {e}")
            break
        if not batch or not next_cursor:
            break
        cursors.append(next_cursor)
        cursor = next_cursor
        time.sleep(0.08)
    log(f"    共 {len(cursors)} 页")

    log(f"  Phase 2: {PAGE_WORKERS} 线程并发拉取所有页...")
    page_results: dict[int, list[dict]] = {}
    lock = threading.Lock()

    def fetch_idx(idx: int, cur: Optional[str]) -> None:
        try:
            batch, _ = _fetch_wallet_page(chain_type, cur)
            with lock:
                page_results[idx] = batch
        except Exception as e:
            log(f"    第{idx+1}页错误: {e}")
            with lock:
                page_results[idx] = []

    with ThreadPoolExecutor(max_workers=PAGE_WORKERS) as ex:
        list(ex.map(lambda ic: fetch_idx(ic[0], ic[1]), enumerate(cursors)))

    seen: set[str] = set()
    wallets: list[dict] = []
    for i in range(len(cursors)):
        for w in page_results.get(i, []):
            addr = w.get("address", "")
            if addr and addr not in seen:
                seen.add(addr)
                wallets.append(w)
    log(f"  去重后共 {len(wallets)} 个唯一钱包\n")
    return wallets


# ════════════════════════════════════════════════════════════════════════════
#  SOLANA 子命令
# ════════════════════════════════════════════════════════════════════════════
def _resolve_helius_url(cli_key: str) -> str:
    helius_key = cli_key or HELIUS_API_KEY
    if not helius_key:
        try:
            wrangler_path = os.path.join(os.path.dirname(__file__), "../backend/wrangler.toml")
            content = open(wrangler_path).read()
            m = re.search(r'HELIUS_API_KEY\s*=\s*"([^"]+)"', content)
            if m:
                helius_key = m.group(1)
                log(f"从 wrangler.toml 读取 Helius Key: {helius_key[:8]}...")
        except Exception:
            pass
    if not helius_key:
        print("错误：需要 --helius-key 或在脚本顶部设置 HELIUS_API_KEY", file=sys.stderr)
        sys.exit(1)
    return f"https://mainnet.helius-rpc.com/?api-key={helius_key}"


def sol_get_usdc_balance(wallet_address: str, helius_url: str) -> float:
    payload = {
        "jsonrpc": "2.0", "id": 1,
        "method": "getTokenAccountsByOwner",
        "params": [wallet_address, {"mint": USDC_MINT}, {"encoding": "jsonParsed"}],
    }
    try:
        resp = _session.post(helius_url, json=payload, timeout=10)
        accounts = resp.json().get("result", {}).get("value", [])
        if not accounts:
            return 0.0
        amount_raw = int(accounts[0]["account"]["data"]["parsed"]["info"]["tokenAmount"]["amount"])
        return amount_raw / 1_000_000
    except Exception as e:
        log(f"    [余额查询失败] {wallet_address}: {e}")
        return 0.0


def sol_drain_wallet(wallet_id: str, wallet_address: str, to_address: str, dry_run: bool) -> Optional[str]:
    """调用后端 drain-wallet-by-id；serverSign 失败后用 mullet_tron key 重试。"""
    if dry_run:
        log(f"    [DRY RUN] 跳过 walletId={wallet_id}")
        return "DRY_RUN"

    def _call(auth_private_key=None):
        body = {"walletId": wallet_id, "walletAddress": wallet_address, "toAddress": to_address}
        if auth_private_key:
            body["authPrivateKey"] = auth_private_key
        resp = _session.post(
            f"{BACKEND_URL}/api/v1/admin/drain-wallet-by-id",
            headers={"X-Admin-Key": ADMIN_API_KEY, "Content-Type": "application/json"},
            json=body, timeout=60,
        )
        return resp.json()

    result = _call()
    if result.get("success"):
        return result["data"]["txHash"]

    first_error = result.get("error", "unknown error")
    log(f"    [重试] serverSign 失败 ({first_error})，改用 mullet_tron key...")
    result2 = _call(auth_private_key=MULLET_TRON_PRIVATE_KEY)
    if result2.get("success"):
        return result2["data"]["txHash"]
    raise Exception(f"serverSign: {first_error} | mullet_tron: {result2.get('error', 'unknown error')}")


def cmd_solana(args) -> None:
    helius_url = _resolve_helius_url(args.helius_key)
    print(f"\n[Solana] 目标地址: {args.to}")
    print(f"最小阈值: {args.min_balance} USDC  |  DRY_RUN: {args.dry_run}\n")

    wallets = list_privy_wallets("solana")
    if not wallets:
        print("未找到钱包，退出。")
        return

    print("正在检查 USDC 余额（可能需要几分钟）...")
    funded = []
    for i, w in enumerate(wallets):
        wallet_id = w.get("id") or w.get("wallet_id")
        address = w.get("address") or ""
        if not wallet_id or not address:
            continue
        bal = sol_get_usdc_balance(address, helius_url)
        if bal >= args.min_balance:
            funded.append({"id": wallet_id, "address": address, "balance": bal})
            log(f"  [{i+1}/{len(wallets)}] ✅ {address[:16]}... = {bal:.4f} USDC")
        elif i % 200 == 0:
            log(f"  [{i+1}/{len(wallets)}] 检查中...")
        time.sleep(0.05)

    print(f"\n发现 {len(funded)} 个有余额钱包，总 USDC ≈ {sum(w['balance'] for w in funded):.4f}")
    if not funded:
        print("没有需要转账的钱包，退出。")
        return

    print("\n开始转账...\n")
    success, failed = 0, 0
    for w in funded:
        log(f"  转账 {w['address'][:20]}... ({w['balance']:.4f} USDC) → {args.to[:20]}...")
        try:
            tx = sol_drain_wallet(w["id"], w["address"], args.to, args.dry_run)
            log(f"    ✅ txHash: {tx}")
            success += 1
        except Exception as e:
            log(f"    ❌ 失败: {e}")
            failed += 1
        time.sleep(1.5)
    print(f"\n完成！成功 {success} 笔，失败 {failed} 笔。")


# ════════════════════════════════════════════════════════════════════════════
#  MUSD 子命令（Solana MUSD 归集到温钱包）
# ════════════════════════════════════════════════════════════════════════════
def sol_get_musd_balance(wallet_address: str, helius_url: str) -> float:
    payload = {
        "jsonrpc": "2.0", "id": 1,
        "method": "getTokenAccountsByOwner",
        "params": [wallet_address, {"mint": MUSD_MINT}, {"encoding": "jsonParsed"}],
    }
    try:
        resp = _session.post(helius_url, json=payload, timeout=10)
        accounts = resp.json().get("result", {}).get("value", [])
        if not accounts:
            return 0.0
        amount_raw = int(accounts[0]["account"]["data"]["parsed"]["info"]["tokenAmount"]["amount"])
        return amount_raw / 1_000_000
    except Exception as e:
        log(f"    [MUSD余额查询失败] {wallet_address}: {e}")
        return 0.0


def sol_drain_musd_wallet(wallet_id: str, wallet_address: str, to_address: str, dry_run: bool) -> Optional[str]:
    """调用后端 drain-musd-by-id 接口将 MUSD 归集到温钱包。"""
    if dry_run:
        log(f"    [DRY RUN] 跳过 walletId={wallet_id}")
        return "DRY_RUN"

    def _call(auth_private_key=None):
        body = {"walletId": wallet_id, "walletAddress": wallet_address, "toAddress": to_address}
        if auth_private_key:
            body["authPrivateKey"] = auth_private_key
        resp = _session.post(
            f"{BACKEND_URL}/api/v1/admin/drain-musd-by-id",
            headers={"X-Admin-Key": ADMIN_API_KEY, "Content-Type": "application/json"},
            json=body, timeout=60,
        )
        return resp.json()

    result = _call()
    if result.get("success"):
        return result["data"]["txHash"]

    first_error = result.get("error", "unknown error")
    log(f"    [重试] serverSign 失败 ({first_error})，改用 mullet_tron key...")
    result2 = _call(auth_private_key=MULLET_TRON_PRIVATE_KEY)
    if result2.get("success"):
        return result2["data"]["txHash"]
    raise Exception(f"serverSign: {first_error} | mullet_tron: {result2.get('error', 'unknown error')}")


def cmd_musd(args) -> None:
    helius_url = _resolve_helius_url(args.helius_key)
    to_address = args.to or MUSD_WARM_VAULT
    print(f"\n[MUSD归集] 目标温钱包: {to_address}")
    print(f"最小阈值: {args.min_balance} MUSD  |  DRY_RUN: {args.dry_run}\n")

    wallets = list_privy_wallets("solana")
    if not wallets:
        print("未找到钱包，退出。")
        return

    print(f"正在检查 MUSD 余额（共 {len(wallets)} 个钱包，可能需要几分钟）...")
    funded = []
    with ThreadPoolExecutor(max_workers=BALANCE_WORKERS) as ex:
        def check_one(item):
            i, w = item
            wallet_id = w.get("id") or w.get("wallet_id")
            address = w.get("address") or ""
            if not wallet_id or not address:
                return None
            bal = sol_get_musd_balance(address, helius_url)
            if bal >= args.min_balance:
                log(f"  [{i+1}/{len(wallets)}] ✅ {address[:20]}... = {bal:.6f} MUSD")
                return {"id": wallet_id, "address": address, "balance": bal}
            return None

        results = list(ex.map(check_one, enumerate(wallets)))
    funded = [r for r in results if r]

    total_musd = sum(w["balance"] for w in funded)
    print(f"\n发现 {len(funded)} 个有 MUSD 余额的钱包，合计约 {total_musd:.6f} MUSD")
    if not funded:
        print("没有需要归集的钱包，退出。")
        return

    print("\n开始归集...\n")
    success, failed = 0, 0
    for w in funded:
        log(f"  归集 {w['address'][:20]}... ({w['balance']:.6f} MUSD) → {to_address[:20]}...")
        try:
            tx = sol_drain_musd_wallet(w["id"], w["address"], to_address, args.dry_run)
            log(f"    ✅ txHash: {tx}")
            success += 1
        except Exception as e:
            log(f"    ❌ 失败: {e}")
            failed += 1
        time.sleep(1.5)
    print(f"\n完成！成功 {success} 笔，失败 {failed} 笔。合计归集约 {total_musd:.6f} MUSD")


# ════════════════════════════════════════════════════════════════════════════
#  EVM 子命令（ETH / BSC）
# ════════════════════════════════════════════════════════════════════════════
def _evm_auth_sig_for_url(pkcs8_b64: str, wallet_id: str, endpoint: str, body: dict) -> str:
    payload = {
        "version": 1, "method": "POST",
        "url": f"{PRIVY_BASE_URL}/v1/wallets/{wallet_id}/{endpoint}",
        "body": body,
        "headers": {"privy-app-id": PRIVY_APP_ID},
    }
    sig_der = _load_p256_key(pkcs8_b64).sign(_canonical_json(payload), ec.ECDSA(SHA256()))
    return base64.b64encode(sig_der).decode()


def evm_send_tx(wallet_id: str, chain_id: int, to: str, value_wei: int,
                nonce: int, gas_limit: int, gas_price: int, owner_id: str = "") -> str:
    body = {
        "method": "eth_sendTransaction",
        "caip2": f"eip155:{chain_id}",
        "params": {"transaction": {
            "to": to, "value": hex(value_wei), "chain_id": chain_id,
            "nonce": hex(nonce), "gas_limit": hex(gas_limit), "gas_price": hex(gas_price),
        }},
    }
    key_idx = OWNER_KEY_MAP.get(owner_id, _DEFAULT_KEY_IDX)
    auth_sig = _evm_auth_sig_for_url(AUTHORIZATION_KEYS[key_idx], wallet_id, "rpc", body)
    resp = _session.post(
        f"{PRIVY_BASE_URL}/v1/wallets/{wallet_id}/rpc",
        headers={**_privy_basic_headers(), "privy-authorization-signature": auth_sig},
        json=body, timeout=60,
    )
    resp.raise_for_status()
    tx_hash = (resp.json().get("data") or {}).get("hash", "")
    if not tx_hash:
        raise Exception(f"eth_sendTransaction 响应异常: {resp.json()}")
    return tx_hash


def _evm_rpc(rpc_url: str, method: str, params: list):
    r = _session.post(rpc_url, json={"jsonrpc": "2.0", "method": method, "params": params, "id": 1},
                     headers={"Content-Type": "application/json", "Origin": "https://api.mulletfinance.xyz"},
                     timeout=15)
    r.raise_for_status()
    result = r.json()
    if "error" in result:
        raise Exception(f"RPC error {method}: {result['error']}")
    return result["result"]


def evm_get_balance_wei(rpc_url: str, addr: str) -> int:
    return int(_evm_rpc(rpc_url, "eth_getBalance", [addr, "latest"]), 16)

def evm_get_nonce(rpc_url: str, addr: str) -> int:
    return int(_evm_rpc(rpc_url, "eth_getTransactionCount", [addr, "pending"]), 16)

def evm_get_gas_price(rpc_url: str, headroom: float) -> int:
    base = int(_evm_rpc(rpc_url, "eth_gasPrice", []), 16)
    return int(base * headroom)


def evm_scan_balances(wallets: list[dict], cfg: dict) -> list[tuple[dict, int]]:
    rpc, min_wei, symbol = cfg["rpc"], cfg["min_wei"], cfg["symbol"]
    funded: list[tuple[dict, int]] = []
    lock = threading.Lock()
    total = len(wallets)
    done = [0]

    def check(w: dict) -> None:
        addr = w["address"]
        try:
            bal = evm_get_balance_wei(rpc, addr)
        except Exception as e:
            log(f"  查询失败 {addr}: {e}")
            bal = 0
        with lock:
            done[0] += 1
            cnt = done[0]
            if bal >= min_wei:
                funded.append((w, bal))
                log(f"  ✅ [{cnt:4d}/{total}] {addr}  {bal/1e18:.6f} {symbol}")
            elif cnt % 100 == 0:
                log(f"  [{cnt:4d}/{total}] 检查中...")

    with ThreadPoolExecutor(max_workers=BALANCE_WORKERS) as ex:
        list(ex.map(check, wallets))
    return funded


def evm_drain_one(w: dict, bal_wei: int, to_addr: str, cfg: dict, dry_run: bool) -> dict:
    wallet_id, from_addr = w["id"], w["address"]
    owner_id = w.get("owner_id", "")
    rpc, chain_id, symbol = cfg["rpc"], cfg["chain_id"], cfg["symbol"]
    min_gas_price = 3_000_000_000 if chain_id == 56 else 2_000_000_000
    try:
        gas_price = max(evm_get_gas_price(rpc, cfg["gas_headroom"]), min_gas_price)
        fee = GAS_LIMIT * gas_price
        send_wei = bal_wei - fee
        if send_wei <= 0:
            log(f"  ⏭️  {from_addr}  余额 {bal_wei/1e18:.6f} {symbol} < fee {fee/1e18:.6f}，跳过")
            return {"address": from_addr, "status": "skipped", "reason": "balance < fee"}
        if dry_run:
            log(f"  [DRY] {from_addr}  发送 {send_wei/1e18:.6f} {symbol}  gasPrice={gas_price/1e9:.2f} gwei  owner={owner_id}")
            return {"address": from_addr, "status": "dry_run", "send_wei": send_wei}
        nonce = evm_get_nonce(rpc, from_addr)
        tx_hash = evm_send_tx(wallet_id, chain_id, to_addr, send_wei, nonce, GAS_LIMIT, gas_price, owner_id)
        log(f"  ✅ {from_addr}  {send_wei/1e18:.6f} {symbol}  tx: {tx_hash}")
        return {"address": from_addr, "status": "success", "tx_hash": tx_hash, "send_wei": send_wei}
    except Exception as e:
        log(f"  ❌ {from_addr}  {e}")
        return {"address": from_addr, "status": "failed", "error": str(e)}


def cmd_evm(args) -> None:
    if not _HAS_CRYPTO:
        print("[错误] EVM 子命令需要 cryptography：pip install cryptography", file=sys.stderr)
        sys.exit(1)
    to_addr = args.to.strip()
    if not (to_addr.startswith("0x") and len(to_addr) == 42):
        print(f"[错误] 无效 EVM 地址: {to_addr}", file=sys.stderr)
        sys.exit(1)

    chains = [c.strip().lower() for c in args.chains.split(",")]
    for c in chains:
        if c not in CHAIN_CONFIGS:
            print(f"[错误] 未知链: {c}，可选: {list(CHAIN_CONFIGS.keys())}", file=sys.stderr)
            sys.exit(1)

    print(f"[EVM] 目标地址: {to_addr}  |  处理链: {chains}  |  DRY_RUN: {args.dry_run}\n")
    wallets = list_privy_wallets("ethereum")
    all_results = []

    for chain_name in chains:
        cfg = CHAIN_CONFIGS[chain_name]
        print(f"\n{'='*60}\n=== {cfg['name']} ({cfg['symbol']}) ===")
        print(f"扫描余额（最低 {cfg['min_wei']/1e18} {cfg['symbol']}）...")
        funded = evm_scan_balances(wallets, cfg)
        print(f"有余额钱包: {len(funded)}/{len(wallets)}")
        if not funded:
            print("  无需处理")
            continue
        print(f"\n开始转账（{args.sign_workers} 线程）...")
        with ThreadPoolExecutor(max_workers=args.sign_workers) as ex:
            futures = {ex.submit(evm_drain_one, w, bal, to_addr, cfg, args.dry_run): w for w, bal in funded}
            for fut in as_completed(futures):
                all_results.append(fut.result())

    success = sum(1 for r in all_results if r.get("status") == "success")
    failed  = sum(1 for r in all_results if r.get("status") == "failed")
    skipped = sum(1 for r in all_results if r.get("status") == "skipped")
    total_sent = sum(r.get("send_wei", 0) / 1e18 for r in all_results if r.get("status") == "success")
    print(f"\n{'='*60}\n=== 完成 ===")
    print(f"成功: {success}  失败: {failed}  跳过: {skipped}")
    if success > 0:
        print(f"累计发送: ~{total_sent:.6f} 枚（多链合计，单位因链而异）")


# ════════════════════════════════════════════════════════════════════════════
#  TRON 子命令
# ════════════════════════════════════════════════════════════════════════════
def _tron_auth_sig(pkcs8_b64: str, wallet_id: str, body: dict) -> str:
    payload = {
        "version": 1, "method": "POST",
        "url": f"{PRIVY_BASE_URL}/v1/wallets/{wallet_id}/raw_sign",
        "body": body,
        "headers": {"privy-app-id": PRIVY_APP_ID},
    }
    sig_der = _load_p256_key(pkcs8_b64).sign(_canonical_json(payload), ec.ECDSA(SHA256()))
    return base64.b64encode(sig_der).decode()


def tron_raw_sign(wallet_id: str, tx_id_hex: str) -> str:
    hash_val = tx_id_hex if tx_id_hex.startswith("0x") else f"0x{tx_id_hex}"
    body = {"params": {"hash": hash_val}}
    last_err = None
    for idx, key_b64 in enumerate(AUTHORIZATION_KEYS):
        try:
            auth_sig = _tron_auth_sig(key_b64, wallet_id, body)
            resp = _session.post(
                f"{PRIVY_BASE_URL}/v1/wallets/{wallet_id}/raw_sign",
                headers={**_privy_basic_headers(), "privy-authorization-signature": auth_sig},
                json=body, timeout=30,
            )
            if resp.status_code in (401, 403):
                last_err = f"key[{idx}] 未授权 ({resp.status_code})"
                continue
            resp.raise_for_status()
            data = resp.json()
            sig = data.get("data", {}).get("signature") or data.get("signature", "")
            if not sig:
                raise Exception(f"无 signature 字段: {data}")
            return sig.removeprefix("0x")
        except Exception as e:
            if "未授权" in str(e):
                last_err = str(e)
                continue
            raise
    raise Exception(f"所有授权密钥均失败: {last_err}")


def _ankr_tron_post(endpoint: str, body: dict) -> dict:
    r = _session.post(f"{ANKR_TRON_BASE}/{endpoint.lstrip('/')}", json=body,
                      headers={"Content-Type": "application/json", "Origin": "https://api.mulletfinance.xyz"},
                      timeout=30)
    r.raise_for_status()
    return r.json()


def tron_get_balance_sun(address: str) -> int:
    try:
        data = _ankr_tron_post("wallet/getaccount", {"address": address, "visible": True})
        return int(data.get("balance", 0))
    except Exception:
        return 0


def tron_create_transfer(from_addr: str, to_addr: str, amount_sun: int) -> dict:
    data = _ankr_tron_post("wallet/createtransaction", {
        "owner_address": from_addr, "to_address": to_addr,
        "amount": amount_sun, "visible": True,
    })
    if "txID" not in data:
        raise Exception(f"createtransaction 失败: {json.dumps(data)}")
    return data


def tron_broadcast(signed_tx: dict) -> dict:
    return _ankr_tron_post("wallet/broadcasttransaction", signed_tx)


def tron_fetch_balances(wallets: list[dict], min_balance_sun: int) -> list[dict]:
    funded: list[dict] = []
    lock = threading.Lock()
    total = len(wallets)
    done = [0]

    def check_one(w: dict) -> None:
        addr = w.get("address", "")
        bal = tron_get_balance_sun(addr) if addr else 0
        with lock:
            done[0] += 1
            cnt = done[0]
            if bal >= min_balance_sun:
                w2 = dict(w)
                w2["balance_sun"] = bal
                funded.append(w2)
                log(f"  [{cnt:4d}/{total}] ✅ {addr}  {bal/1_000_000:.4f} TRX")
            elif cnt % 100 == 0:
                log(f"  [{cnt:4d}/{total}] 检查中...")

    with ThreadPoolExecutor(max_workers=BALANCE_WORKERS) as ex:
        list(ex.map(check_one, wallets))
    return funded


def tron_drain_one(w: dict, to_address: str, dry_run: bool) -> dict:
    wallet_id = w.get("id", "?")
    address = w.get("address", "?")
    balance_sun = w.get("balance_sun", 0)
    transfer_sun = balance_sun - TRON_FEE_RESERVE_SUN

    if dry_run:
        return {"address": address, "walletId": wallet_id, "status": "success",
                "txid": "DRY_RUN", "balance_sun": balance_sun}
    try:
        unsigned_tx = tron_create_transfer(address, to_address, transfer_sun)
        tx_id = unsigned_tx["txID"]
        sig_hex = tron_raw_sign(wallet_id, tx_id)
        if len(sig_hex) != 128:
            raise Exception(f"签名长度异常: {len(sig_hex)}")
        for recovery in ("1b", "1c"):
            signed_tx = dict(unsigned_tx)
            signed_tx["signature"] = [sig_hex + recovery]
            result = tron_broadcast(signed_tx)
            if result.get("result"):
                txid = result.get("txid", tx_id)
                log(f"  ✅ {address}  {transfer_sun/1_000_000:.4f} TRX  txid: {txid}")
                return {"address": address, "walletId": wallet_id, "status": "success",
                        "txid": txid, "balance_sun": balance_sun}
        raise Exception(f"1b/1c 均失败: {result}")
    except Exception as e:
        log(f"  ❌ {address}  {e}")
        return {"address": address, "walletId": wallet_id, "status": "failed",
                "error": str(e), "balance_sun": balance_sun}


def cmd_tron(args) -> None:
    if not _HAS_CRYPTO:
        print("[错误] TRON 子命令需要 cryptography：pip install cryptography", file=sys.stderr)
        sys.exit(1)
    if not args.to.startswith("T") or len(args.to) != 34:
        print(f"[错误] 无效 TRON 地址: {args.to}", file=sys.stderr)
        sys.exit(1)

    min_balance_sun = int(args.min_trx * 1_000_000)
    print(f"\n[TRON] 目标地址: {args.to}")
    print(f"最小阈值: {args.min_trx} TRX  |  余额并发: {BALANCE_WORKERS}  |  签名并发: {args.sign_workers}  |  DRY_RUN: {args.dry_run}\n")

    t0 = time.time()
    wallets = list_privy_wallets("tron")
    if not wallets:
        print("未找到钱包，退出。")
        return

    print(f"并发查询 {len(wallets)} 个钱包余额...")
    funded = tron_fetch_balances(wallets, min_balance_sun)
    total_trx = sum(w["balance_sun"] for w in funded) / 1_000_000
    print(f"\n发现 {len(funded)} 个有余额钱包，合计约 {total_trx:.4f} TRX\n")
    if not funded:
        print("余额均为 0，退出。")
        return

    print(f"开始转账（{args.sign_workers} 线程）...\n")
    results: list[dict] = []
    rlock = threading.Lock()
    with ThreadPoolExecutor(max_workers=args.sign_workers) as ex:
        futs = {ex.submit(tron_drain_one, w, args.to, args.dry_run): w for w in funded}
        for f in as_completed(futs):
            with rlock:
                results.append(f.result())

    success = sum(1 for r in results if r["status"] == "success")
    failed  = sum(1 for r in results if r["status"] == "failed")
    elapsed = time.time() - t0
    print(f"\n{'='*64}\n完成！  成功 {success} 笔  |  失败 {failed} 笔  |  耗时 {elapsed:.0f}s\n")
    for r in sorted(results, key=lambda x: x["address"]):
        if r["status"] == "success" and r["txid"] != "DRY_RUN":
            print(f"  ✅ {r['address']}\n     https://tronscan.org/#/transaction/{r['txid']}")
        elif r["status"] == "failed":
            print(f"  ❌ {r['address']}  →  {r.get('error', '')}")


# ════════════════════════════════════════════════════════════════════════════
#  CLI
# ════════════════════════════════════════════════════════════════════════════
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Privy 钱包批量归集统一工具（Solana / EVM / TRON / MUSD）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest="command", required=True, metavar="{solana,musd,evm,tron}")

    # solana
    p_sol = sub.add_parser("solana", help="归集 Solana USDC（经后端 admin 接口）")
    p_sol.add_argument("--to", required=True, help="目标 Solana 地址")
    p_sol.add_argument("--dry-run", action="store_true", help="仅打印不执行")
    p_sol.add_argument("--helius-key", default="", help="Helius API Key（默认从 wrangler.toml 读取）")
    p_sol.add_argument("--min-balance", type=float, default=0.01, help="最小 USDC 阈值（默认 0.01）")
    p_sol.set_defaults(func=cmd_solana)

    # musd
    p_musd = sub.add_parser("musd", help=f"归集 Solana MUSD 到温钱包（默认 {MUSD_WARM_VAULT[:16]}...）")
    p_musd.add_argument("--to", default=MUSD_WARM_VAULT, help=f"目标温钱包地址（默认 {MUSD_WARM_VAULT}）")
    p_musd.add_argument("--dry-run", action="store_true", help="仅打印不执行")
    p_musd.add_argument("--helius-key", default="", help="Helius API Key（默认从 wrangler.toml 读取）")
    p_musd.add_argument("--min-balance", type=float, default=0.000001, help="最小 MUSD 阈值（默认 0.000001）")
    p_musd.set_defaults(func=cmd_musd)

    # evm
    p_evm = sub.add_parser("evm", help="归集 EVM 原生币（ETH / BSC）")
    p_evm.add_argument("--to", required=True, help="目标 EVM 地址 (0x...)")
    p_evm.add_argument("--dry-run", action="store_true", help="只扫不转")
    p_evm.add_argument("--chains", default="eth,bsc", help="逗号分隔链名（eth/bsc），默认 eth,bsc")
    p_evm.add_argument("--sign-workers", type=int, default=SIGN_WORKERS, help="并发签名线程数（默认 5）")
    p_evm.set_defaults(func=cmd_evm)

    # tron
    p_tron = sub.add_parser("tron", help="归集 TRON TRX")
    p_tron.add_argument("--to", required=True, help="目标 TRON 地址 (T...)")
    p_tron.add_argument("--dry-run", action="store_true", help="只扫不转")
    p_tron.add_argument("--min-trx", type=float, default=2.0, help="最小 TRX 阈值（默认 2.0）")
    p_tron.add_argument("--sign-workers", type=int, default=SIGN_WORKERS, help="并发签名线程数（默认 5）")
    p_tron.set_defaults(func=cmd_tron)

    return parser


def main() -> None:
    args = build_parser().parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
