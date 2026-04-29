# Safeheron API — GitHub Copilot Instructions

Use this knowledge whenever the user is working with Safeheron API, SDKs, wallet accounts, transactions, MPC signing, Web3 operations, whitelists, webhooks, Gas Station, AML/compliance, or API Co-Signer.

---

## Quick Reference

- **API Base URL**: `https://api.safeheron.vip`
- **Auth**: RSA-4096 signature + AES-256-GCM payload encryption
- **API Docs**: https://docs.safeheron.com/api/zh.html

### SDK Install

| Language | Install |
|----------|---------|
| JS/TS | `npm install @safeheron/api-sdk` |
| Java | `com.safeheron:api-sdk-java:1.0.12` (Maven) |
| Go | `go get github.com/Safeheron/safeheron-api-sdk-go` |
| Python | `pip install safeheron-api-sdk-python` |

---

## Auth Flow (Request)

1. Serialize `bizContent` (business params) to JSON string
2. Generate random 32-byte AES Key + 16-byte IV
3. Encrypt `bizContent` with AES/GCM/NoPadding → base64 → `bizContent` field
4. Encrypt AES Key+IV with Safeheron's RSA public key (RSA/ECB/OAEPWithSHA-256AndMGF1Padding) → base64 → `key` field
5. Sort all params (except `rsaType`, `aesType`) by key alphabetically, serialize to `apiKey=...&bizContent=...&key=...&timestamp=...`
6. Sign with your RSA private key (SHA256WithRSA) → base64 → `sig` field

**Response decryption**: Verify `sig` → decrypt `key` with your RSA private key → decrypt `bizContent` with AES Key+IV.

---

## API Modules

| Module | Key Endpoints |
|--------|--------------|
| Account (Wallet) | `POST /v1/account/list`, `/v1/account/one`, `/v1/account/create` |
| Coin | `POST /v1/coin/list`, `/v1/coin/address/check`, `/v1/coin/address/list` |
| Transaction | `POST /v3/transactions/create`, `/v1/transactions/list`, `/v1/transactions/one` |
| Whitelist | `POST /v1/whitelist/create`, `/v1/whitelist/list`, `/v1/whitelist/delete` |
| Web3 | `POST /v1/web3/sign/create` (eth_sign, personal_sign, signTypedData, signTransaction) |
| MPC Sign | `POST /v1/sign/create` |
| Webhook | Event push — respond with `{"code":"200","message":"SUCCESS"}` |
| Gas Service | `POST /v1/gas/balance` |
| Tools/AML | `POST /v1/tools/aml-checker/creates`, `/v1/tools/aml-checker/retrieves` |
| Compliance | `POST /v1/compliance/kyt/transaction` |

---

## Key Transaction Fields

```typescript
// Create transaction (v3)
{
  customerRefId: string,      // Idempotency key — save to DB BEFORE calling API
  coinKey: string,            // e.g. "ETH_ETHEREUM_MAINNET"
  txAmount: string,           // Always string, never float
  txFeeLevel: "LOW" | "MIDDLE" | "HIGH",
  sourceAccountKey: string,
  sourceAccountType: "VAULT_ACCOUNT",
  destinationAccountKey?: string,    // For whitelist-based transfers
  destinationAccountType?: "WHITELISTING_ACCOUNT",
  destinationAddress?: string,       // For one-time address transfers
  failOnAml: true,            // Default true — only disable when explicitly confirmed
}
```

---

## Transaction Status Flow

```
SUBMITTED → SIGNING → BROADCASTING → CONFIRMING → COMPLETED
                                                 ↘ FAILED
                                                 ↘ CANCELLED
```

**Rule**: Only credit/process when status reaches `COMPLETED`. Never roll back status.

---

## Webhook Handler Pattern (TypeScript)

```typescript
// 1. Verify signature before ANY processing
// 2. Return HTTP 200 with {"code":"200","message":"SUCCESS"} immediately
// 3. Process async — Safeheron retries 7 times on non-200 or wrong body

app.post('/webhook', async (req, res) => {
  // Verify sig using Safeheron's RSA public key (SHA256WithRSA)
  const valid = verifySig(req.body, safeheronRsaPublicKey);
  if (!valid) return res.status(400).end();

  // Respond immediately
  res.json({ code: '200', message: 'SUCCESS' });

  // Process async
  const bizData = decryptBizContent(req.body);
  await handleEvent(bizData);
});
```

Safeheron egress IPs (allowlist): `18.162.105.64`, `18.167.22.59`, `18.167.21.182`

---

## Security Rules (Always Apply)

- **Never hardcode** API keys or RSA private keys in source code
- **`customerRefId` first** — persist to DB before calling Safeheron; error `9001` = duplicate, query instead
- **Amounts are strings** — never use `float`/`double` for money
- **Validate addresses** with `/v1/coin/address/check` before whitelist or transfer
- **AML check** before every outbound transfer via Tools API
- **`failOnAml: true`** by default
- **Whitelist** recurring addresses; only use `ONE_TIME_ADDRESS` for genuinely one-off payments
- **Webhook**: verify `sig` → idempotent handler → no status rollback

---

## Common Errors

| Code | Meaning | Fix |
|------|---------|-----|
| 1011 | IP not whitelisted | Add server IP in Safeheron Console |
| 1012 | Signature verification failed | Private key mismatch or wrong signing format |
| 1010 | Decryption failed | Platform public key mismatch |
| 1013 | Timestamp expired | Sync server clock (allow ±5 min) |
| 9001 | Duplicate customerRefId | Query existing transaction with same refId |
| 9017 | Insufficient fee balance | Top up gas/fee balance |
| 9028 | MPC Sign policy not configured | Contact Safeheron Support |

---

## API Pagination

- `/v1/account/list` returns `{ content: [...], pageNumber, totalElements, totalPages }`
- Not a flat array — always extract `.content`
- Default `pageSize: 10`, max `100`

---

## Notes

- **IP Whitelisting**: Register calling server IP in Console before any API call
- **Web3 API**: Requires a Web3 wallet account — Vault account key causes "account not found"
- **MPC Sign**: Requires special policy — contact Safeheron Support to enable
