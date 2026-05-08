#!/usr/bin/env python3
"""
drain_tron_wallets.py
将 Privy TRON 钱包的 TRX 全部转到指定地址。

用法:
    python scripts/drain_tron_wallets.py --to TSwg6oaee7r9AK8fE5L7zvNSf8nzZVuBJj [--dry-run]

流程:
    1. 并发分页拉取所有 TRON 钱包（按地址去重）
    2. 并发批量查询 TRX 余额（32 线程）
    3. 对有余额钱包并发签名+广播（5 线程，Privy 限速友好）
"""

import argparse
import base64
import json
import sys
import time
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Optional

import requests
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.serialization import load_der_private_key

# ─── 配置 ────────────────────────────────────────────────────────────────────
PRIVY_APP_ID     = "cmbzwhjss024vl80oyqt6ege9"
PRIVY_APP_SECRET = "privy_app_secret_4zezZGiqS2rjAEZaBUgyAqFLypemWrXkgNovhqDGGPFExVXPiWUei4mgcndJvPz3EnjSF8TpskPNFTek2HpDEps2"
ANKR_API_KEY     = "ece132bd344dac954ec81ce2050e2373eb0787516137fae7b7b0e43539370714"

AUTHORIZATION_KEYS = [
    "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgZaK3ETrYuGxFRHIQUm5Ts4ZFnUpt1jHiK0VYLUx67p6hRANCAAQLUfA8+s91K6Fqc5FogSNyGQSKCcorfX1Lyji5x5qXrObjaZ2qxRVlScHdUh1YCJIbSL2yaz5nnpfkNfVOeZH4",
    "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg0Lyn0jjFDKCukMSrpLtA4ph3yknVZ3piLBkQQPiN1tKhRANCAARl0kOgsVK5aFx2dUSyxl709pLobAoJtheimCkvufYtakgScWhhkkuHIK0QIOJM+3MWbm7rXQu96FDLnmr6eg/8",
]

ANKR_TRON_BASE = f"https://rpc.ankr.com/premium-http/tron/{ANKR_API_KEY}"
PRIVY_BASE_URL = "https://api.privy.io"

MIN_BALANCE_SUN = 2_000_000   # 2 TRX
FEE_RESERVE_SUN = 1_000_000  # 1 TRX 手续费预留

BALANCE_WORKERS = 32
SIGN_WORKERS    = 5
PAGE_WORKERS    = 6

_print_lock = threading.Lock()

def log(msg: str) -> None:
    with _print_lock:
        print(msg, flush=True)

# ──────────────── HTTP Session（连接复用）────────────────────────────────────
_session = requests.Session()
_session.headers.update({"Content-Type": "application/json"})

# ──────────────── Privy 授权签名 ─────────────────────────────────────────────
def _load_p256_key(b64_pkcs8: str):
    key = b64_pkcs8
    for prefix in ("wallet-auth:", "wallet-api:"):
        if key.startswith(prefix):
            key = key[len(prefix):]
    return load_der_private_key(base64.b64decode(key), password=None)

def _canonical_json(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(',', ':')).encode("utf-8")

def _privy_auth_sig(pkcs8_b64: str, wallet_id: str, body: dict) -> str:
    payload = {
        "version": 1,
        "method": "POST",
        "url": f"{PRIVY_BASE_URL}/v1/wallets/{wallet_id}/raw_sign",
        "body": body,
        "headers": {"privy-app-id": PRIVY_APP_ID},
    }
    sig_der = _load_p256_key(pkcs8_b64).sign(_canonical_json(payload), ec.ECDSA(SHA256()))
    return base64.b64encode(sig_der).decode()

def _privy_basic_headers() -> dict:
    token = base64.b64encode(f"{PRIVY_APP_ID}:{PRIVY_APP_SECRET}".encode()).decode()
    return {"Authorization": f"Basic {token}", "privy-app-id": PRIVY_APP_ID, "Content-Type": "application/json"}

def privy_raw_sign(wallet_id: str, tx_id_hex: str) -> str:
    hash_val = tx_id_hex if tx_id_hex.startswith("0x") else f"0x{tx_id_hex}"
    body = {"params": {"hash": hash_val}}
    last_err = None
    for idx, key_b64 in enumerate(AUTHORIZATION_KEYS):
        try:
            auth_sig = _privy_auth_sig(key_b64, wallet_id, body)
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
                last_err = str(e); continue
            raise
    raise Exception(f"所有授权密钥均失败: {last_err}")

# ──────────────── ANKR TRON RPC ──────────────────────────────────────────────
def _ankr_get(path: str) -> dict:
    r = _session.get(f"{ANKR_TRON_BASE}/{path.lstrip('/')}", timeout=20)
    r.raise_for_status(); return r.json()

def _ankr_post(endpoint: str, body: dict) -> dict:
    r = _session.post(f"{ANKR_TRON_BASE}/{endpoint.lstrip('/')}", json=body, timeout=30)
    r.raise_for_status(); return r.json()

def get_trx_balance_sun(address: str) -> int:
    try:
        data = _ankr_post("wallet/getaccount", {"address": address, "visible": True})
        return int(data.get("balance", 0))
    except Exception:
        return 0

def create_trx_transfer(from_addr: str, to_addr: str, amount_sun: int) -> dict:
    data = _ankr_post("wallet/createtransaction", {
        "owner_address": from_addr, "to_address": to_addr,
        "amount": amount_sun, "visible": True,
    })
    if "txID" not in data:
        raise Exception(f"createtransaction 失败: {json.dumps(data)}")
    return data

def broadcast_tx(signed_tx: dict) -> dict:
    return _ankr_post("wallet/broadcasttransaction", signed_tx)

# ──────────────── 并发分页拉取钱包 ───────────────────────────────────────────
def _fetch_page(cursor: Optional[str]) -> tuple[list[dict], Optional[str]]:
    params: dict = {"limit": 100, "chain_type": "tron"}
    if cursor:
        params["cursor"] = cursor
    resp = _session.get(f"{PRIVY_BASE_URL}/v1/wallets",
                        headers=_privy_basic_headers(), params=params, timeout=30)
    resp.raise_for_status()
    data = resp.json()
    return data.get("data") or [], data.get("next_cursor")

def list_tron_wallets() -> list[dict]:
    print("Phase 1: 顺序探路收集所有分页 cursor...")
    cursors: list[Optional[str]] = [None]
    cursor = None
    while True:
        try:
            batch, next_cursor = _fetch_page(cursor)
        except Exception as e:
            log(f"  探路错误: {e}"); break
        if not batch or not next_cursor:
            break
        cursors.append(next_cursor)
        cursor = next_cursor
        time.sleep(0.08)
    log(f"  共 {len(cursors)} 页")

    print(f"Phase 2: {PAGE_WORKERS} 线程并发拉取所有页...")
    page_results: dict[int, list[dict]] = {}
    lock = threading.Lock()

    def fetch_idx(idx: int, cur: Optional[str]) -> None:
        try:
            batch, _ = _fetch_page(cur)
            with lock:
                page_results[idx] = batch
        except Exception as e:
            log(f"  第{idx+1}页错误: {e}")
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
                seen.add(addr); wallets.append(w)

    log(f"  去重后共 {len(wallets)} 个唯一 TRON 钱包\n")
    return wallets

# ──────────────── 并发余额查询 ───────────────────────────────────────────────
def fetch_balances_concurrent(wallets: list[dict]) -> list[dict]:
    funded: list[dict] = []
    lock = threading.Lock()
    total = len(wallets)
    done = [0]

    def check_one(w: dict) -> None:
        addr = w.get("address", "")
        bal = get_trx_balance_sun(addr) if addr else 0
        with lock:
            done[0] += 1
            cnt = done[0]
            if bal >= MIN_BALANCE_SUN:
                w2 = dict(w); w2["balance_sun"] = bal
                funded.append(w2)
                log(f"  [{cnt:4d}/{total}] ✅ {addr}  {bal/1_000_000:.4f} TRX")
            elif cnt % 100 == 0:
                log(f"  [{cnt:4d}/{total}] 检查中...")

    with ThreadPoolExecutor(max_workers=BALANCE_WORKERS) as ex:
        list(ex.map(check_one, wallets))
    return funded

# ──────────────── 单钱包转账 ─────────────────────────────────────────────────
def drain_one(w: dict, to_address: str, dry_run: bool) -> dict:
    wallet_id    = w.get("id", "?")
    address      = w.get("address", "?")
    balance_sun  = w.get("balance_sun", 0)
    transfer_sun = balance_sun - FEE_RESERVE_SUN

    if dry_run:
        return {"address": address, "walletId": wallet_id, "status": "success",
                "txid": "DRY_RUN", "balance_sun": balance_sun}
    try:
        unsigned_tx = create_trx_transfer(address, to_address, transfer_sun)
        tx_id = unsigned_tx["txID"]
        sig_hex = privy_raw_sign(wallet_id, tx_id)
        if len(sig_hex) != 128:
            raise Exception(f"签名长度异常: {len(sig_hex)}")
        for recovery in ("1b", "1c"):
            signed_tx = dict(unsigned_tx)
            signed_tx["signature"] = [sig_hex + recovery]
            result = broadcast_tx(signed_tx)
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

# ──────────────── 主程序 ─────────────────────────────────────────────────────
def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--to", required=True)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--min-trx", type=float, default=2.0)
    parser.add_argument("--sign-workers", type=int, default=SIGN_WORKERS)
    args = parser.parse_args()

    if not args.to.startswith("T") or len(args.to) != 34:
        print(f"[错误] 无效 TRON 地址: {args.to}", file=sys.stderr); sys.exit(1)

    global MIN_BALANCE_SUN
    MIN_BALANCE_SUN = int(args.min_trx * 1_000_000)

    print(f"\n目标地址 : {args.to}")
    print(f"最小阈值 : {args.min_trx} TRX  |  余额并发: {BALANCE_WORKERS}  |  签名并发: {args.sign_workers}  |  DRY_RUN: {args.dry_run}\n")

    t0 = time.time()

    wallets = list_tron_wallets()
    if not wallets:
        print("未找到钱包，退出。"); return

    print(f"并发查询 {len(wallets)} 个钱包余额...")
    funded = fetch_balances_concurrent(wallets)
    total_trx = sum(w["balance_sun"] for w in funded) / 1_000_000
    print(f"\n发现 {len(funded)} 个有余额钱包，合计约 {total_trx:.4f} TRX\n")

    if not funded:
        print("余额均为 0，退出。"); return

    print(f"开始转账（{args.sign_workers} 线程）...\n")
    results: list[dict] = []
    rlock = threading.Lock()

    with ThreadPoolExecutor(max_workers=args.sign_workers) as ex:
        futs = {ex.submit(drain_one, w, args.to, args.dry_run): w for w in funded}
        for f in as_completed(futs):
            with rlock:
                results.append(f.result())

    success = sum(1 for r in results if r["status"] == "success")
    failed  = sum(1 for r in results if r["status"] == "failed")
    elapsed = time.time() - t0

    print(f"\n{'='*64}")
    print(f"完成！  成功 {success} 笔  |  失败 {failed} 笔  |  耗时 {elapsed:.0f}s\n")
    for r in sorted(results, key=lambda x: x["address"]):
        if r["status"] == "success" and r["txid"] != "DRY_RUN":
            print(f"  ✅ {r['address']}")
            print(f"     https://tronscan.org/#/transaction/{r['txid']}")
        elif r["status"] == "failed":
            print(f"  ❌ {r['address']}  →  {r.get('error','')}")

if __name__ == "__main__":
    main()
