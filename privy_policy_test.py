#!/usr/bin/env python3
"""
privy_policy_test.py — Privy EVM 钱包转账白名单 (recipient allowlist) 拦截验证

测试结论：
  - 向白名单外地址发起交易 → Privy 返回 400 policy_violation，交易被拒绝
  - 向白名单内地址发起交易 → Privy 通过授权层（不会因 policy 报错）

使用前提：
  - 目标钱包已绑定 evm-recipient-allowlist policy
  - 运行方需持有该钱包的 authorization key
"""

import base64
import json
import requests
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.serialization import load_der_private_key

# ── 配置 ──────────────────────────────────────────────────────────────────
PRIVY_APP_ID    = "cmbzwhjss024vl80oyqt6ege9"
PRIVY_APP_SECRET = "privy_app_secret_4zezZGiqS2rjAEZaBUgyAqFLypemWrXkgNovhqDGGPFExVXPiWUei4mgcndJvPz3EnjSF8TpskPNFTek2HpDEps2"
PRIVY_BASE_URL  = "https://api.privy.io"

# 已绑定 evm-recipient-allowlist (policy ID: qfv03hpp8mduz48grigyp99o) 的测试钱包
WALLET_ID       = "n5de6a0k7wn5w5nbiizrfqv3"
WALLET_ADDRESS  = "0x3c20FFd87319b988A8605fEF8201a4f2e4F7119d"

# 该钱包对应的服务端 authorization key (P-256 PKCS#8 DER base64)
AUTH_KEY_B64    = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg0Lyn0jjFDKCukMSrpLtA4ph3yknVZ3piLBkQQPiN1tKhRANCAARl0kOgsVK5aFx2dUSyxl709pLobAoJtheimCkvufYtakgScWhhkkuHIK0QIOJM+3MWbm7rXQu96FDLnmr6eg/8"

# 白名单地址 (evm-recipient-allowlist 中配置的唯一允许接收方)
ALLOWLISTED_ADDRESS     = "0xCB0fAfEA45532865dbeb8F5C74289D019C093126"
# 非白名单地址（用于测试拦截）
NON_ALLOWLISTED_ADDRESS = "0x0000000000000000000000000000000000000001"

POLICY_ID       = "qfv03hpp8mduz48grigyp99o"   # evm-recipient-allowlist
# ─────────────────────────────────────────────────────────────────────────


def privy_headers() -> dict:
    token = base64.b64encode(f"{PRIVY_APP_ID}:{PRIVY_APP_SECRET}".encode()).decode()
    return {
        "Authorization": f"Basic {token}",
        "privy-app-id": PRIVY_APP_ID,
        "Content-Type": "application/json",
    }


def sign_request(method: str, path: str, body: dict) -> str:
    payload = {
        "version": 1, "method": method,
        "url": f"{PRIVY_BASE_URL}{path}",
        "body": body,
        "headers": {"privy-app-id": PRIVY_APP_ID},
    }
    key = load_der_private_key(base64.b64decode(AUTH_KEY_B64), password=None)
    sig = key.sign(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode(),
        ec.ECDSA(SHA256()),
    )
    return base64.b64encode(sig).decode()


def try_send(to_address: str, label: str) -> dict:
    body = {
        "method": "eth_sendTransaction",
        "caip2": "eip155:1",
        "params": {"transaction": {
            "to": to_address, "value": hex(1), "chain_id": 1,
            "nonce": hex(99), "gas_limit": hex(21000), "gas_price": hex(2000000000),
        }},
    }
    sig = sign_request("POST", f"/v1/wallets/{WALLET_ID}/rpc", body)
    r = requests.post(
        f"{PRIVY_BASE_URL}/v1/wallets/{WALLET_ID}/rpc",
        headers={**privy_headers(), "privy-authorization-signature": sig},
        json=body, timeout=15,
    )
    result = {"label": label, "to": to_address, "status_code": r.status_code, "body": r.json()}
    verdict = "✅ ALLOWED (passed policy)" if r.ok else f"🚫 BLOCKED — {r.json().get('code','?')}"
    print(f"\n[{label}]")
    print(f"  TO      : {to_address}")
    print(f"  HTTP    : {r.status_code}")
    print(f"  VERDICT : {verdict}")
    print(f"  RESPONSE: {json.dumps(r.json(), ensure_ascii=False)[:200]}")
    return result


def main():
    print("=" * 64)
    print("Privy EVM Recipient Allowlist — 拦截验证")
    print(f"  钱包   : {WALLET_ADDRESS}")
    print(f"  Policy : evm-recipient-allowlist ({POLICY_ID})")
    print(f"  白名单 : {ALLOWLISTED_ADDRESS}")
    print("=" * 64)

    results = []
    results.append(try_send(NON_ALLOWLISTED_ADDRESS, "非白名单地址"))
    results.append(try_send(ALLOWLISTED_ADDRESS,     "白名单地址"))

    print("\n" + "=" * 64)
    print("测试汇总")
    print("=" * 64)
    for r in results:
        ok = r["status_code"] < 400
        tag = "PASS" if (r["label"] == "非白名单地址" and not ok) or \
                        (r["label"] == "白名单地址" and ok) else "FAIL"
        print(f"  [{tag}] {r['label']:12s} → HTTP {r['status_code']}")
    print()


if __name__ == "__main__":
    main()
