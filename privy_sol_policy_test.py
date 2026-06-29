#!/usr/bin/env python3
"""
privy_sol_policy_test.py — Privy Solana 钱包 USDC 转账白名单 (recipient allowlist) 验证

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
测试结论摘要

  调用方式                              有无 Policy  行为
  ──────────────────────────────────────────────────────────
  signAndSendTransaction (非白名单 ATA)  有 policy    🚫 拦截 — policy_violation
  signAndSendTransaction (白名单 ATA)    有 policy    ✅ 通过 policy 层（广播失败因余额不足）
  signAndSendTransaction (白名单 ATA)    无 policy    ✅ 通过 policy 层

Policy 正确配置：
  method      : signAndSendTransaction
  field_source: solana_token_program_instruction
  field       : TransferChecked.destination
  value       : USDC ATA 地址（不是钱包地址）

注意：TransferChecked.destination 是 SPL token 指令里的目标 token account (ATA)，
      不是接收方的钱包地址。白名单值必须填 USDC ATA 地址。
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

用法:
    python3 privy_sol_policy_test.py [--helius-key <KEY>]
"""

import argparse
import base64
import json
import os
import re
import struct
import sys
import requests
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.serialization import load_der_private_key

# ── 配置 ──────────────────────────────────────────────────────────────────
PRIVY_APP_ID     = "cmbzwhjss024vl80oyqt6ege9"
PRIVY_APP_SECRET = "privy_app_secret_4zezZGiqS2rjAEZaBUgyAqFLypemWrXkgNovhqDGGPFExVXPiWUei4mgcndJvPz3EnjSF8TpskPNFTek2HpDEps2"
PRIVY_BASE_URL   = "https://api.privy.io"
AUTH_KEY_B64     = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg0Lyn0jjFDKCukMSrpLtA4ph3yknVZ3piLBkQQPiN1tKhRANCAARl0kOgsVK5aFx2dUSyxl709pLobAoJtheimCkvufYtakgScWhhkkuHIK0QIOJM+3MWbm7rXQu96FDLnmr6eg/8"

# 测试用钱包（owner_id: gs9ozd6yembocb9av1h4d3kt）
WALLET_ID  = "ah9kd2hk2xusrzzofh6a1op4"
WALLET_B58 = "DM977qMFSyrpTXFjA7kkBTBK9BRzFdULaVxuDLXDVBga"

# 白名单钱包地址及其 USDC ATA
ALLOW_WALLET = "FtH8Zw5Jzpg9inMrMoff9GAeP58TVUPDMe2S3HoD9NPh"
ALLOW_ATA    = "9eEeTkuwoGi4aCiFW8mZL9FDyj3DPSrHNdD6H8nd2rk6"   # USDC ATA of ALLOW_WALLET

# 非白名单钱包及其 USDC ATA
NON_WALLET   = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"
NON_ATA      = "3hNzYSQs2ziFhnXYzxNqQ1HGnW8pQs9Gf4KfoRErfw9i"   # USDC ATA of NON_WALLET

# Policy：sol-recipient-allowlist-v2
# method: signAndSendTransaction | field_source: solana_token_program_instruction
# field: TransferChecked.destination | value: ALLOW_ATA
POLICY_ID    = "nqhm94mvwchbmtbg5tvlfwzi"

USDC_MINT    = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
# ─────────────────────────────────────────────────────────────────────────

_alpha = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def b58decode(s: str) -> bytes:
    n = 0
    for c in s.encode():
        n = n * 58 + _alpha.index(c)
    raw = []
    while n:
        raw.append(n & 0xFF)
        n >>= 8
    raw += [0] * (len(s) - len(s.lstrip("1")))
    return bytes(reversed(raw))


def resolve_helius_url(cli_key: str) -> str:
    key = cli_key
    if not key:
        try:
            path = os.path.join(os.path.dirname(__file__), "backend/wrangler.toml")
            content = open(path).read()
            m = re.search(r"HELIUS_API_KEY\s*=\s*['\"]?([a-f0-9]{32,})", content)
            if m:
                key = m.group(1)
        except Exception:
            pass
    if not key:
        print("错误：需要 --helius-key 或在 backend/wrangler.toml 中配置 HELIUS_API_KEY",
              file=sys.stderr)
        sys.exit(1)
    return f"https://mainnet.helius-rpc.com/?api-key={key}"


def get_latest_blockhash(helius_url: str) -> bytes:
    r = requests.post(helius_url,
                      json={"jsonrpc": "2.0", "id": 1, "method": "getLatestBlockhash",
                            "params": [{"commitment": "finalized"}]},
                      timeout=10)
    return b58decode(r.json()["result"]["value"]["blockhash"])


def make_transfer_checked_tx(dst_ata: str, helius_url: str) -> str:
    """构造 USDC TransferChecked 指令交易（policy 只检查 destination ATA）"""
    bh    = get_latest_blockhash(helius_url)
    src   = b58decode("11111111111111111111111111111112")  # dummy source ATA
    dst   = b58decode(dst_ata)
    owner = b58decode(WALLET_B58)
    mint  = b58decode(USDC_MINT)
    tok   = b58decode("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")
    # TransferChecked: discriminator=12, amount u64 LE, decimals u8
    instr_data = bytes([12]) + struct.pack("<Q", 1_000_000) + bytes([6])
    # accounts: [src_ata, mint, dst_ata, authority, token_program]
    accs = [src, mint, dst, owner, tok]
    msg = (
        bytes([1, 0, 1])
        + bytes([len(accs)])
        + b"".join(accs)
        + bh
        + bytes([1])             # 1 instruction
        + bytes([4])             # program_id_index = token_program (index 4)
        + bytes([4]) + bytes([0, 1, 2, 3])  # 4 accounts
        + bytes([len(instr_data)]) + instr_data
    )
    return base64.b64encode(bytes([1]) + bytes(64) + msg).decode()


def privy_headers() -> dict:
    token = base64.b64encode(f"{PRIVY_APP_ID}:{PRIVY_APP_SECRET}".encode()).decode()
    return {"Authorization": f"Basic {token}", "privy-app-id": PRIVY_APP_ID,
            "Content-Type": "application/json"}


def sign_request(method: str, path: str, body: dict) -> str:
    payload = {"version": 1, "method": method,
                "url": f"{PRIVY_BASE_URL}{path}", "body": body,
                "headers": {"privy-app-id": PRIVY_APP_ID}}
    key = load_der_private_key(base64.b64decode(AUTH_KEY_B64), password=None)
    sig = key.sign(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode(),
        ec.ECDSA(SHA256()),
    )
    return base64.b64encode(sig).decode()


def set_policy(policy_ids: list) -> None:
    body = {"policy_ids": policy_ids}
    sig = sign_request("PATCH", f"/v1/wallets/{WALLET_ID}", body)
    r = requests.patch(f"{PRIVY_BASE_URL}/v1/wallets/{WALLET_ID}",
                       headers={**privy_headers(), "privy-authorization-signature": sig},
                       json=body, timeout=15)
    r.raise_for_status()
    label = f"绑定 {policy_ids}" if policy_ids else "解绑"
    print(f"  [{label}] → policy_ids={r.json().get('policy_ids')}")


def test_send(label: str, dst_ata: str, helius_url: str) -> dict:
    tx = make_transfer_checked_tx(dst_ata, helius_url)
    body = {"method": "signAndSendTransaction",
            "caip2": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
            "params": {"transaction": tx, "encoding": "base64"}}
    sig = sign_request("POST", f"/v1/wallets/{WALLET_ID}/rpc", body)
    r = requests.post(f"{PRIVY_BASE_URL}/v1/wallets/{WALLET_ID}/rpc",
                      headers={**privy_headers(), "privy-authorization-signature": sig},
                      json=body, timeout=20)
    blocked = "policy_violation" in r.text
    if blocked:
        verdict = "🚫 BLOCKED — policy_violation"
    elif r.ok:
        sig_val = (r.json().get("data") or {}).get("signature", "?")
        verdict = f"✅ SIGNED & BROADCAST  sig={sig_val[:20]}..."
    else:
        verdict = f"✅ PASSED POLICY (broadcast err: {r.json().get('code', '?')})"
    return {"label": label, "ata": dst_ata, "status": r.status_code,
            "verdict": verdict, "resp": r.text[:200], "blocked": blocked}


def print_result(r: dict) -> None:
    print(f"\n  [{r['label']}]")
    print(f"    ATA      : {r['ata']}")
    print(f"    HTTP     : {r['status']}")
    print(f"    VERDICT  : {r['verdict']}")
    print(f"    RESPONSE : {r['resp']}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--helius-key", default="")
    args = parser.parse_args()
    helius_url = resolve_helius_url(args.helius_key)

    print("=" * 68)
    print("Privy Solana USDC Recipient Allowlist — Policy 验证")
    print(f"  钱包      : {WALLET_B58}")
    print(f"  Policy    : sol-recipient-allowlist-v2 ({POLICY_ID})")
    print(f"  白名单钱包: {ALLOW_WALLET}")
    print(f"  白名单 ATA: {ALLOW_ATA}")
    print(f"  非白名单钱包: {NON_WALLET}")
    print(f"  非白名单 ATA: {NON_ATA}")
    print("=" * 68)

    results = []

    # ── 场景 1：有 Policy ─────────────────────────────────────────────────
    print("\n\n【场景 1】signAndSendTransaction + 有 Policy")
    print("  TransferChecked.destination 与白名单 ATA 比对")
    set_policy([POLICY_ID])

    r1 = test_send("非白名单 ATA", NON_ATA, helius_url)
    print_result(r1); results.append(r1)

    r2 = test_send("白名单 ATA  ", ALLOW_ATA, helius_url)
    print_result(r2); results.append(r2)

    set_policy([])

    # ── 场景 2：无 Policy ─────────────────────────────────────────────────
    print("\n\n【场景 2】signAndSendTransaction + 无 Policy")
    r3 = test_send("白名单 ATA  ", ALLOW_ATA, helius_url)
    print_result(r3); results.append(r3)

    # ── 汇总 ──────────────────────────────────────────────────────────────
    print("\n\n" + "=" * 68)
    print("汇总")
    print("=" * 68)
    print(f"  {'目标 ATA':44s}  {'有Policy':8s}  {'HTTP':6s}  结论")
    print("  " + "-" * 64)
    policy_flags = [True, True, False]
    for r, has_p in zip(results, policy_flags):
        tag = "✅" if has_p else "—"
        print(f"  {r['ata']:44s}  {tag:8s}  {r['status']:<6d}  {r['verdict']}")

    non_ok = results[0]["blocked"]
    allow_ok = not results[1]["blocked"]
    print(f"\n[{'PASS' if non_ok else 'FAIL'}] 非白名单 ATA → {'🚫 拦截' if non_ok else '⚠️ 未拦截（policy 未生效）'}")
    print(f"[{'PASS' if allow_ok else 'FAIL'}] 白名单 ATA   → {'✅ 放行' if allow_ok else '🚫 拦截（需检查 ATA 值）'}")

    print("""
结论
──────────────────────────────────────────────────────────────
  Policy 配置（正确）：
    method      : signAndSendTransaction
    field_source: solana_token_program_instruction
    field       : TransferChecked.destination
    value       : USDC ATA 地址（非钱包地址）

  注意：白名单值必须填 USDC token account (ATA) 地址，不是钱包地址
    白名单钱包 FtH8Zw5Jzpg9inMrMoff9GAeP58TVUPDMe2S3HoD9NPh
    对应 USDC ATA: 9eEeTkuwoGi4aCiFW8mZL9FDyj3DPSrHNdD6H8nd2rk6
──────────────────────────────────────────────────────────────
""")


if __name__ == "__main__":
    main()