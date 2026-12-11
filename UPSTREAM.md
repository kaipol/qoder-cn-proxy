# Upstream provenance

- Source: https://github.com/magpie-community/plugins/tree/cb286f04b78f37a9b80cd6e11d487328fad747dc/packages/qoder
- Package: `@magpie-community/opencode-qoder-auth` 0.2.92
- Commit: `cb286f04b78f37a9b80cd6e11d487328fad747dc`
- `vendor/qoder.mjs` is based on `packages/qoder/index.mjs`, with two local reliability patches described below.
- Original source SHA-256: `6276938ad0f3872e99aa46dbd6a9bf53ab992f94d9f4e92b619d87e8fcbdae90`
- Patched vendor SHA-256: `1ee033302426a3bf3396a0fbc46d9f7fd4089523f03c6c653ec51ac23180a046`

0.2.92 adds an upstream renewal lock (`client.auth.lock`) so concurrent magpie hosts do not spend one refresh token twice. This gateway does not supply a magpie host lock; the adapter's documented fallback runs renewals without it, while `runtime.mjs` serializes its own refresh with a single in-flight promise. A single gateway process is therefore covered by the wrapper's lock, not by magpie's cross-host lock.

Local patches:
1. `fetchListing(site, cred, { signal })` accepts caller cancellation in addition to its 15-second timeout.
2. `events()` rejects an empty/truncated stream without a valid completion reason or completion marker instead of synthesizing success, recognizes both wrapped and unwrapped `[DONE]`, and preserves `content_filter` and `length` finish reasons. These changes have offline regression tests, but have not been verified against a live Qoder CN account.
- Upstream package declares MIT; original protocol attribution and `LICENSE-CLIProxyAPI` are retained.

The community adapter implements Qoder's client protocol, not a documented official OpenAI endpoint. Its upstream identity/prompt normalization remains unchanged; local transport-hardening changes are listed above. The plugin itself handles one credential per invocation; this gateway supplies the separate account pool and round-robin/random dispatch layer. It does not bypass account authorization, enable unavailable models, claim campaigns, or remove quota and queue restrictions.

`runtime.mjs` uses the pinned adapter's `_internal.fetchListing`, `_internal.modelInfo` and `_internal.SITES` to read the live account catalog without the plugin host's static fallback. These are not stable public APIs: do not upgrade the vendor file without checking these three interfaces and the credential refresh/persistence contract.
