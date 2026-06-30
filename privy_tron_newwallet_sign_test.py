#!/usr/bin/env python3
"""
privy_tron_newwallet_sign_test.py — 验证 B 模式新钱包（Owner=Mullet-Owner + 额外签名者 server-sign）能否签名

核心问题：server-sign 从 Owner 降为 additional_signer 后，
          用 server-sign 的授权私钥（AUTH_KEY_B64 = gs9ozd6 的 key）能否授权该钱包签名？

  ✅ SIGNED            → 额外签名者可用该私钥授权，B 模式签名链路通
  🚫 policy_violation  → 被策略拦（与授权无关）
  ⚠️ 401/authorization → 额外签名者不能用该私钥授权 → 需改走 App-Secret 授权
"""
import base64, json, requests
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.serialization import load_der_private_key

PRIVY_APP_ID     = "cmbzwhjss024vl80oyqt6ege9"
PRIVY_APP_SECRET = "privy_app_secret_4zezZGiqS2rjAEZaBUgyAqFLypemWrXkgNovhqDGGPFExVXPiWUei4mgcndJvPz3EnjSF8TpskPNFTek2HpDEps2"
PRIVY_BASE_URL   = "https://api.privy.io"
AUTH_KEY_B64     = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg0Lyn0jjFDKCukMSrpLtA4ph3yknVZ3piLBkQQPiN1tKhRANCAARl0kOgsVK5aFx2dUSyxl709pLobAoJtheimCkvufYtakgScWhhkkuHIK0QIOJM+3MWbm7rXQu96FDLnmr6eg/8"

# ── B 模式新钱包（Owner=Mullet-Owner，额外签名者=server-sign-20260319）──
WALLET_ID  = "yvxe7io6zixiv5zk7wrs9muw"
WALLET_B58 = "TFZFf4ab9UKzFpYTPZPwnNXBt78MLJb7j4"
TO_B58     = "TUUtxxse8DBHCyffor9X5cDZTQurH3AwPg"  # 任意收款方（仅测签名授权）

POLICY_ID  = "knfj0apwqysjtqwhrjpuoptj"  # tron-recipient-allowlist（用于验证 policy 在 B 模式钱包上也生效）
ANKR_KEY   = "a8014bfeff7b3e631ad8f683830a986d7ff84d6e098e1357fd375fc8a4efe321"
ANKR_TRON  = f"https://rpc.ankr.com/premium-http/tron/{ANKR_KEY}"
ANKR_H     = {"Content-Type": "application/json", "Origin": "https://api.mulletfinance.xyz"}

_alpha = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

def b58_to_hex41(s: str) -> str:
    n = 0
    for c in s.encode():
        n = n * 58 + _alpha.index(c)
    raw = []
    while n:
        raw.append(n & 0xFF); n >>= 8
    return bytes(reversed(raw))[:-4].hex()

def privy_headers() -> dict:
    token = base64.b64encode(f"{PRIVY_APP_ID}:{PRIVY_APP_SECRET}".encode()).decode()
    return {"Authorization": f"Basic {token}", "privy-app-id": PRIVY_APP_ID, "Content-Type": "application/json"}

def sign_request(method: str, path: str, body: dict) -> str:
    payload = {"version": 1, "method": method, "url": f"{PRIVY_BASE_URL}{path}",
               "body": body, "headers": {"privy-app-id": PRIVY_APP_ID}}
    key = load_der_private_key(base64.b64decode(AUTH_KEY_B64), password=None)
    sig = key.sign(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode(), ec.ECDSA(SHA256()))
    return base64.b64encode(sig).decode()

def create_tron_raw(to_b58: str, amount: int = 1_000_000) -> dict:
    d = requests.post(f"{ANKR_TRON}/wallet/createtransaction",
                      json={"owner_address": WALLET_B58, "to_address": to_b58, "amount": amount, "visible": True},
                      headers=ANKR_H, timeout=15).json()
    if "txID" not in d:
        raise Exception(f"createtransaction failed: {d}")
    t = d["raw_data"]
    return {"contract": [{"type": "TransferContract", "owner_address": b58_to_hex41(WALLET_B58),
                          "to_address": b58_to_hex41(to_b58), "amount": amount}],
            "ref_block_bytes": t["ref_block_bytes"], "ref_block_hash": t["ref_block_hash"],
            "expiration": t["expiration"], "timestamp": t["timestamp"]}

def set_policy(policy_ids: list) -> requests.Response:
    body = {"policy_ids": policy_ids}
    sig = sign_request("PATCH", f"/v1/wallets/{WALLET_ID}", body)
    return requests.patch(f"{PRIVY_BASE_URL}/v1/wallets/{WALLET_ID}",
                          headers={**privy_headers(), "privy-authorization-signature": sig},
                          json=body, timeout=15)

def raw_sign() -> requests.Response:
    body = {"params": {"hash": "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"}}
    sig = sign_request("POST", f"/v1/wallets/{WALLET_ID}/raw_sign", body)
    return requests.post(f"{PRIVY_BASE_URL}/v1/wallets/{WALLET_ID}/raw_sign",
                         headers={**privy_headers(), "privy-authorization-signature": sig},
                         json=body, timeout=20)

def main() -> None:
    print("=" * 68)
    print("B 模式新钱包签名验证")
    print(f"  钱包    : {WALLET_B58}  (id={WALLET_ID})")
    print(f"  Owner   : Mullet-Owner   额外签名者: server-sign-20260319")
    print(f"  授权私钥: AUTH_KEY_B64 (= server-sign / gs9ozd6 的 key)")
    print("=" * 68)

    # ── 阶段1：无 policy raw_sign → 验证额外签名者能授权签名（与余额/链无关）──
    print("\n【阶段1】无 policy raw_sign（测授权）")
    r = raw_sign()
    txt = r.text
    if "policy_violation" in txt:
        v1 = "🚫 policy_violation（此时应无 policy，异常）"
    elif r.ok:
        v1 = "✅ SIGNED — 额外签名者可用该私钥授权，B 模式签名链路通过"
    elif r.status_code in (401, 403) or "authorization" in txt.lower() or "signer" in txt.lower():
        v1 = "⚠️ 授权被拒 — 额外签名者不能用该私钥授权，需改走 App-Secret"
    else:
        v1 = f"❓ HTTP {r.status_code}"
    print(f"  HTTP {r.status_code} | {v1}\n  RESP: {txt[:200]}")

    # ── 阶段2：尝试用 server-sign 的私钥改 policy → 应被拒（owner 级操作）──
    print("\n【阶段2】用 server-sign 私钥尝试改 policy（应被拒，证明权限边界）")
    rp = set_policy([POLICY_ID])
    if rp.status_code in (401, 403):
        print(f"  HTTP {rp.status_code} | ✅ 符合预期 — 额外签名者无权改 policy/归属，"
              f"只有 Owner(Mullet-Owner) 能。这正是 B 模式的安全收益（服务端能签、不能夺权）")
    elif rp.ok:
        print(f"  HTTP {rp.status_code} | ⚠️ 意外放行 — 额外签名者竟能改 policy，权限隔离未生效！")
        set_policy([])  # 还原
    else:
        print(f"  HTTP {rp.status_code} | ❓ {rp.text[:160]}")
    print(f"  RESP: {rp.text[:160]}")

if __name__ == "__main__":
    main()
