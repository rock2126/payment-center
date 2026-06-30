#!/usr/bin/env python3
"""
privy_tron_policy_test.py — Privy TRON 钱包转账白名单 (recipient allowlist) 行为验证

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
测试结论摘要

  调用方式                         有无 Policy  行为
  ─────────────────────────────────────────────────────────
  raw_sign                         有 policy    🚫 全拦截（无匹配 ALLOW 规则 → 默认 DENY）
  tron_sendTransaction + raw_data  无 policy    ✅  200 正常签名广播

  raw_sign 端点：签的是裸 hash，不含收款方信息，policy 无法按地址区分 → 全拦截。
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

用法:
    python3 privy_tron_policy_test.py
"""

import base64
import json
import requests
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.serialization import load_der_private_key

# ── 配置 ──────────────────────────────────────────────────────────────────
PRIVY_APP_ID     = "cmbzwhjss024vl80oyqt6ege9"
PRIVY_APP_SECRET = "privy_app_secret_4zezZGiqS2rjAEZaBUgyAqFLypemWrXkgNovhqDGGPFExVXPiWUei4mgcndJvPz3EnjSF8TpskPNFTek2HpDEps2"
PRIVY_BASE_URL   = "https://api.privy.io"
AUTH_KEY_B64     = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg0Lyn0jjFDKCukMSrpLtA4ph3yknVZ3piLBkQQPiN1tKhRANCAARl0kOgsVK5aFx2dUSyxl709pLobAoJtheimCkvufYtakgScWhhkkuHIK0QIOJM+3MWbm7rXQu96FDLnmr6eg/8"

# 测试用钱包（有链上 TRX 余额，owner_id: gs9ozd6yemsbocb9av1h4d3kt）
WALLET_ID  = "iz4ft8uq5x9plkz3qnrpjbmw"
WALLET_B58 = "TYErpBMqjygSHKTsA55FPuVRsqaUKn2fgF"

# 白名单 & 非白名单地址
ALLOW_B58   = "TUUtxxse8DBHCyffor9X5cDZTQurH3AwPg"
NONLIST_B58 = "TKNMeyHh8viGE1t3D8xjbQ3Hde23bry9HL"

# Policy：tron-recipient-allowlist（白名单：TUUtxxse8DBHCyffor9X5cDZTQurH3AwPg）
POLICY_ID   = "knfj0apwqysjtqwhrjpuoptj"

# Ankr TRON RPC
ANKR_KEY    = "a8014bfeff7b3e631ad8f683830a986d7ff84d6e098e1357fd375fc8a4efe321"
ANKR_TRON   = f"https://rpc.ankr.com/premium-http/tron/{ANKR_KEY}"
ANKR_H      = {"Content-Type": "application/json", "Origin": "https://api.mulletfinance.xyz"}
# ─────────────────────────────────────────────────────────────────────────

_alpha = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def b58_to_hex41(s: str) -> str:
    """TRON base58check → 42-char hex（含 0x41 前缀，无 0x，Privy 接受格式）"""
    n = 0
    for c in s.encode():
        n = n * 58 + _alpha.index(c)
    raw = []
    while n:
        raw.append(n & 0xFF)
        n >>= 8
    return bytes(reversed(raw))[:-4].hex()  # drop 4-byte checksum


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


def create_tron_raw(to_b58: str, amount: int = 1_000_000) -> dict:
    """创建 TRON TransferContract raw_data（hex41 地址格式）"""
    d = requests.post(f"{ANKR_TRON}/wallet/createtransaction",
                      json={"owner_address": WALLET_B58, "to_address": to_b58,
                            "amount": amount, "visible": True},
                      headers=ANKR_H, timeout=15).json()
    if "txID" not in d:
        raise Exception(f"createtransaction failed: {d}")
    t = d["raw_data"]
    return {
        "contract": [{"type": "TransferContract",
                      "owner_address": b58_to_hex41(WALLET_B58),
                      "to_address": b58_to_hex41(to_b58),
                      "amount": amount}],
        "ref_block_bytes": t["ref_block_bytes"],
        "ref_block_hash": t["ref_block_hash"],
        "expiration": t["expiration"],
        "timestamp": t["timestamp"],
    }


def test_raw_sign(label: str, to_b58: str) -> dict:
    """raw_sign 端点：签裸 hash（0xdeadbeef...），不含收款方信息"""
    dummy_hash = "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
    body = {"params": {"hash": dummy_hash}}
    sig = sign_request("POST", f"/v1/wallets/{WALLET_ID}/raw_sign", body)
    r = requests.post(f"{PRIVY_BASE_URL}/v1/wallets/{WALLET_ID}/raw_sign",
                      headers={**privy_headers(), "privy-authorization-signature": sig},
                      json=body, timeout=15)
    blocked = "policy_violation" in r.text
    verdict = "🚫 BLOCKED — policy_violation" if blocked else \
              ("✅ SIGNED (no policy check)" if r.ok else f"⚠️  HTTP {r.status_code}")
    return {"label": label, "endpoint": "raw_sign", "to": to_b58,
            "status": r.status_code, "verdict": verdict, "resp": r.text[:200]}


def test_send_tx(label: str, to_b58: str, with_policy: bool) -> dict:
    """tron_sendTransaction 端点：传结构化 raw_data"""
    raw = create_tron_raw(to_b58)
    body = {"method": "tron_sendTransaction", "caip2": "tron:mainnet",
            "params": {"raw_data": raw}}
    sig = sign_request("POST", f"/v1/wallets/{WALLET_ID}/rpc", body)
    r = requests.post(f"{PRIVY_BASE_URL}/v1/wallets/{WALLET_ID}/rpc",
                      headers={**privy_headers(), "privy-authorization-signature": sig},
                      json=body, timeout=20)
    blocked = "policy_violation" in r.text
    if blocked:
        verdict = "🚫 BLOCKED — policy_violation"
    elif r.ok:
        tx_hash = (r.json().get("data") or {}).get("hash", "?")
        verdict = f"✅ SIGNED & BROADCAST  txHash={tx_hash[:20]}..."
    else:
        verdict = f"⚠️  HTTP {r.status_code}: {r.text[:80]}"
    return {"label": label, "endpoint": "tron_sendTransaction",
            "policy": with_policy, "to": to_b58,
            "status": r.status_code, "verdict": verdict, "resp": r.text[:200]}


def print_result(r: dict) -> None:
    print(f"\n  [{r['label']}]")
    print(f"    endpoint : {r['endpoint']}")
    print(f"    to       : {r['to']}")
    print(f"    HTTP     : {r['status']}")
    print(f"    VERDICT  : {r['verdict']}")
    print(f"    RESPONSE : {r['resp']}")


def main() -> None:
    print("=" * 68)
    print("Privy TRON Recipient Allowlist — 行为验证")
    print(f"  钱包    : {WALLET_B58}")
    print(f"  Policy  : tron-recipient-allowlist ({POLICY_ID})")
    print(f"  白名单  : {ALLOW_B58}")
    print(f"  非白名单: {NONLIST_B58}")
    print("=" * 68)

    results = []

    # ── 阶段 1：raw_sign（有 policy）──────────────────────────────────────
    print("\n\n【阶段 1】raw_sign + 有 Policy")
    print("  签名裸 hash，policy 无法知道收款方 → 所有请求默认 DENY")
    set_policy([POLICY_ID])

    r1 = test_raw_sign("raw_sign / 非白名单地址（有policy）", NONLIST_B58)
    print_result(r1); results.append(r1)

    r2 = test_raw_sign("raw_sign / 白名单地址（有policy）", ALLOW_B58)
    print_result(r2); results.append(r2)

    set_policy([])

    # ── 阶段 2：tron_sendTransaction 无 policy ────────────────────────────
    print("\n\n【阶段 2】tron_sendTransaction + raw_data + 无 Policy")
    print("  无 policy 约束，正常签名并广播")

    r5 = test_send_tx("sendTx / 白名单（无policy）", ALLOW_B58, False)
    print_result(r5); results.append(r5)

    # ── 汇总 ──────────────────────────────────────────────────────────────
    print("\n\n" + "=" * 68)
    print("测试汇总")
    print("=" * 68)
    header = f"  {'端点':30s}  {'有Policy':8s}  {'HTTP':6s}  结论"
    print(header)
    print("  " + "-" * 64)
    for r in results:
        policy_tag = "✅" if r.get("policy", True) else "—"
        print(f"  {r['endpoint']:30s}  {policy_tag:8s}  {r['status']:<6d}  {r['verdict']}")

    print("""
结论
──────────────────────────────────────────────────────────────
  raw_sign + policy：全拦截，无法实现白名单放行

  tron_sendTransaction 无 policy：正常工作
    · CAIP-2 必须用 "tron:mainnet"
    · 地址格式必须用 hex41（42字符无0x，如 41xxxx...）
──────────────────────────────────────────────────────────────
""")


if __name__ == "__main__":
    main()
