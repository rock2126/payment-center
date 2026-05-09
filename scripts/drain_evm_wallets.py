#!/usr/bin/env python3
"""
drain_evm_wallets.py
将 Privy ETH / BSC 钱包的原生币全部转到指定地址。

用法:
    python scripts/drain_evm_wallets.py --to 0x1871eaaa7c53194bde15d2948867e86143c8c820
    python scripts/drain_evm_wallets.py --to 0x... --dry-run
    python scripts/drain_evm_wallets.py --to 0x... --chains bsc
    python scripts/drain_evm_wallets.py --to 0x... --chains eth,bsc
"""

import argparse
import base64
import json
import sys
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed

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

PRIVY_BASE_URL = "https://api.privy.io"

CHAIN_CONFIGS = {
    "eth": {
        "chain_id":     1,
        "rpc":          f"https://rpc.ankr.com/eth/{ANKR_API_KEY}",
        "name":         "Ethereum",
        "symbol":       "ETH",
        "min_wei":      int(0.0003 * 1e18),   # 至少 0.0003 ETH 才处理
        "gas_headroom": 1.3,                   # gas price 倍率（防止低估）
    },
    "bsc": {
        "chain_id":     56,
        "rpc":          f"https://rpc.ankr.com/bsc/{ANKR_API_KEY}",
        "name":         "BSC",
        "symbol":       "BNB",
        "min_wei":      int(0.0005 * 1e18),   # 至少 0.0005 BNB 才处理
        "gas_headroom": 1.3,
    },
}

GAS_LIMIT    = 21_000   # 原生币转账固定 gas
SIGN_WORKERS = 5

_print_lock = threading.Lock()

def log(msg: str) -> None:
    with _print_lock:
        print(msg, flush=True)

# ──────────────── HTTP Session ───────────────────────────────────────────────
_session = requests.Session()
_session.headers.update({"Content-Type": "application/json"})



# ──────────────── Privy 授权签名（复用 drain_tron_wallets.py 逻辑）────────────
def _load_p256_key(b64_pkcs8: str):
    key = b64_pkcs8
    for prefix in ("wallet-auth:", "wallet-api:"):
        if key.startswith(prefix):
            key = key[len(prefix):]
    return load_der_private_key(base64.b64decode(key), password=None)

def _canonical_json(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":")).encode("utf-8")

# owner_id → authorization key 的映射
# key[0] (index 0) 对应 fdfl30hvw9b8uybjukk3nawh（开发环境 session signer）
# key[1] (index 1) 对应 gs9ozd6yembocb9av1h4d3kt（默认 session signer）
OWNER_KEY_MAP: dict[str, int] = {
    "fdfl30hvw9b8uybjukk3nawh": 0,
    "gs9ozd6yembocb9av1h4d3kt": 1,
}
_DEFAULT_KEY_IDX = 1   # fallback

def _privy_auth_sig_for_url(pkcs8_b64: str, wallet_id: str, endpoint: str, body: dict) -> str:
    url = f"{PRIVY_BASE_URL}/v1/wallets/{wallet_id}/{endpoint}"
    payload = {
        "version": 1, "method": "POST",
        "url": url,
        "body": body,
        "headers": {"privy-app-id": PRIVY_APP_ID},
    }
    sig_der = _load_p256_key(pkcs8_b64).sign(_canonical_json(payload), ec.ECDSA(SHA256()))
    return base64.b64encode(sig_der).decode()

def _privy_basic_headers() -> dict:
    token = base64.b64encode(f"{PRIVY_APP_ID}:{PRIVY_APP_SECRET}".encode()).decode()
    return {
        "Authorization": f"Basic {token}",
        "privy-app-id": PRIVY_APP_ID,
        "Content-Type": "application/json",
    }

def privy_send_eth_tx(wallet_id: str, chain_id: int,
                      to: str, value_wei: int, nonce: int,
                      gas_limit: int, gas_price: int,
                      owner_id: str = "") -> str:
    """
    通过 Privy /rpc + eth_sendTransaction 广播 EVM 交易。
    owner_id 用于选择正确的 authorization key。
    返回 tx hash。
    """
    body = {
        "method": "eth_sendTransaction",
        "caip2":  f"eip155:{chain_id}",
        "params": {
            "transaction": {
                "to":        to,
                "value":     hex(value_wei),
                "chain_id":  chain_id,
                "nonce":     hex(nonce),
                "gas_limit": hex(gas_limit),
                "gas_price": hex(gas_price),
            }
        },
    }
    key_idx  = OWNER_KEY_MAP.get(owner_id, _DEFAULT_KEY_IDX)
    key_b64  = AUTHORIZATION_KEYS[key_idx]
    auth_sig = _privy_auth_sig_for_url(key_b64, wallet_id, "rpc", body)
    resp = _session.post(
        f"{PRIVY_BASE_URL}/v1/wallets/{wallet_id}/rpc",
        headers={**_privy_basic_headers(), "privy-authorization-signature": auth_sig},
        json=body, timeout=60,
    )
    resp.raise_for_status()
    data = resp.json()
    tx_hash = (data.get("data") or {}).get("hash", "")
    if not tx_hash:
        raise Exception(f"eth_sendTransaction 响应异常: {data}")
    return tx_hash

# ──────────────── EVM RPC 工具 ───────────────────────────────────────────────
def _rpc(rpc_url: str, method: str, params: list):
    r = _session.post(rpc_url, json={"jsonrpc": "2.0", "method": method, "params": params, "id": 1}, timeout=15)
    r.raise_for_status()
    result = r.json()
    if "error" in result:
        raise Exception(f"RPC error {method}: {result['error']}")
    return result["result"]

def get_balance_wei(rpc_url: str, addr: str) -> int:
    return int(_rpc(rpc_url, "eth_getBalance", [addr, "latest"]), 16)

def get_nonce(rpc_url: str, addr: str) -> int:
    return int(_rpc(rpc_url, "eth_getTransactionCount", [addr, "pending"]), 16)

def get_gas_price(rpc_url: str, headroom: float) -> int:
    base = int(_rpc(rpc_url, "eth_gasPrice", []), 16)
    return int(base * headroom)

def broadcast_raw(rpc_url: str, raw_bytes: bytes) -> str:
    return _rpc(rpc_url, "eth_sendRawTransaction", ["0x" + raw_bytes.hex()])

# ──────────────── 拉取 Privy 以太坊钱包 ─────────────────────────────────────
def list_eth_wallets() -> list[dict]:
    print("拉取所有 Privy 以太坊钱包（chain_type=ethereum）...")
    wallets, seen = [], set()
    cursor = None
    while True:
        params: dict = {"limit": 100}
        if cursor:
            params["cursor"] = cursor
        resp = _session.get(f"{PRIVY_BASE_URL}/v1/wallets",
                            headers=_privy_basic_headers(), params=params, timeout=30)
        resp.raise_for_status()
        data = resp.json()
        for w in data.get("data", []):
            addr = w.get("address", "")
            if w.get("chain_type") == "ethereum" and addr and addr not in seen:
                seen.add(addr)
                wallets.append(w)
        cursor = data.get("next_cursor")
        if not cursor:
            break
    log(f"  共 {len(wallets)} 个唯一以太坊钱包")
    return wallets

# ──────────────── 并发查余额 ────────────────────────────────────────────────
def scan_balances(wallets: list[dict], cfg: dict) -> list[tuple[dict, int]]:
    rpc     = cfg["rpc"]
    min_wei = cfg["min_wei"]
    symbol  = cfg["symbol"]
    funded  = []
    lock    = threading.Lock()
    total   = len(wallets)
    done    = [0]

    def check(w: dict) -> None:
        addr = w["address"]
        try:
            bal = get_balance_wei(rpc, addr)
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

    with ThreadPoolExecutor(max_workers=32) as ex:
        list(ex.map(check, wallets))
    return funded

# ──────────────── 单钱包转账 ─────────────────────────────────────────────────
def drain_one(w: dict, bal_wei: int, to_addr: str, cfg: dict, dry_run: bool) -> dict:
    wallet_id = w["id"]
    from_addr = w["address"]
    owner_id  = w.get("owner_id", "")
    rpc       = cfg["rpc"]
    chain_id  = cfg["chain_id"]
    symbol    = cfg["symbol"]

    # BSC 最低 3 gwei，ETH 最低 2 gwei，防止 Privy 内部升调导致资金不足
    min_gas_price = 3_000_000_000 if chain_id == 56 else 2_000_000_000

    try:
        gas_price = max(get_gas_price(rpc, cfg["gas_headroom"]), min_gas_price)
        fee       = GAS_LIMIT * gas_price
        send_wei  = bal_wei - fee

        if send_wei <= 0:
            log(f"  ⏭️  {from_addr}  余额 {bal_wei/1e18:.6f} {symbol} < fee {fee/1e18:.6f}，跳过")
            return {"address": from_addr, "status": "skipped", "reason": "balance < fee"}

        if dry_run:
            log(f"  [DRY] {from_addr}  发送 {send_wei/1e18:.6f} {symbol}  gasPrice={gas_price/1e9:.2f} gwei  owner={owner_id}")
            return {"address": from_addr, "status": "dry_run", "send_wei": send_wei}

        nonce = get_nonce(rpc, from_addr)

        # 由 Privy 签名并广播（根据 owner_id 选择正确的 key）
        tx_hash = privy_send_eth_tx(
            wallet_id=wallet_id, chain_id=chain_id,
            to=to_addr, value_wei=send_wei,
            nonce=nonce, gas_limit=GAS_LIMIT, gas_price=gas_price,
            owner_id=owner_id,
        )

        log(f"  ✅ {from_addr}  {send_wei/1e18:.6f} {symbol}  tx: {tx_hash}")
        return {"address": from_addr, "status": "success", "tx_hash": tx_hash, "send_wei": send_wei}

    except Exception as e:
        log(f"  ❌ {from_addr}  {e}")
        return {"address": from_addr, "status": "failed", "error": str(e)}

# ──────────────── 主程序 ─────────────────────────────────────────────────────
def main() -> None:
    parser = argparse.ArgumentParser(description="Drain ETH/BSC native coins from Privy wallets")
    parser.add_argument("--to",           required=True, help="目标地址 (0x...)")
    parser.add_argument("--dry-run",      action="store_true", help="只扫不转")
    parser.add_argument("--chains",       default="eth,bsc",
                        help="逗号分隔的链名称（eth/bsc），默认 eth,bsc")
    parser.add_argument("--sign-workers", type=int, default=SIGN_WORKERS,
                        help="并发签名线程数（默认 5）")
    args = parser.parse_args()

    to_addr = args.to.strip()
    if not (to_addr.startswith("0x") and len(to_addr) == 42):
        print(f"[错误] 无效 EVM 地址: {to_addr}", file=sys.stderr)
        sys.exit(1)

    chains = [c.strip().lower() for c in args.chains.split(",")]
    for c in chains:
        if c not in CHAIN_CONFIGS:
            print(f"[错误] 未知链: {c}，可选: {list(CHAIN_CONFIGS.keys())}", file=sys.stderr)
            sys.exit(1)

    print(f"目标地址: {to_addr}")
    print(f"处理链:   {chains}")
    if args.dry_run:
        print("[DRY RUN 模式 — 只查不转]")
    print()

    wallets = list_eth_wallets()
    all_results = []

    for chain_name in chains:
        cfg = CHAIN_CONFIGS[chain_name]
        print(f"\n{'='*60}")
        print(f"=== {cfg['name']} ({cfg['symbol']}) ===")
        print(f"扫描余额（最低 {cfg['min_wei']/1e18} {cfg['symbol']}）...")

        funded = scan_balances(wallets, cfg)
        print(f"有余额钱包: {len(funded)}/{len(wallets)}")

        if not funded:
            print("  无需处理")
            continue

        print(f"\n开始转账（{args.sign_workers} 线程）...")
        with ThreadPoolExecutor(max_workers=args.sign_workers) as ex:
            futures = {
                ex.submit(drain_one, w, bal, to_addr, cfg, args.dry_run): w
                for w, bal in funded
            }
            for fut in as_completed(futures):
                all_results.append(fut.result())

    success = sum(1 for r in all_results if r.get("status") == "success")
    failed  = sum(1 for r in all_results if r.get("status") == "failed")
    skipped = sum(1 for r in all_results if r.get("status") == "skipped")
    total_sent_eth = sum(
        r.get("send_wei", 0) / 1e18
        for r in all_results if r.get("status") == "success"
    )
    print(f"\n{'='*60}")
    print(f"=== 完成 ===")
    print(f"成功: {success}  失败: {failed}  跳过: {skipped}")
    if success > 0:
        print(f"累计发送: ~{total_sent_eth:.6f} 枚（多链合计，单位因链而异）")

if __name__ == "__main__":
    main()
