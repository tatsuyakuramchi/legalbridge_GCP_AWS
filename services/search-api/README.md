# search-api（legalbridge-search-api）

GCP では Cloud Run の `legalbridge-search-api` として動いている読み取り API・法務ガイドのポータル・
「支払Excel発行」。V3 と一緒に AWS へ移す（2026-12-13 決定）。

- 取り込み元：`tatsuyakuramchi/LegalBridge_AI_GCP` の `release/api` ブランチ `5f47544`
  （2026-10-02。`main` の `4bc3cea` とも `services/api/` の中身は同じ）の `services/api/` をそのまま写した
- 履歴は持ってこない。取り込み元のリポジトリは V1 のもので、`release/api` は 10 月から止まっている
- 依存は独立（`npm ci` はこのフォルダで行う）。ルートの npm workspaces（`apps/*`）には入れていない
- 型チェック：`npm ci && npx tsc --noEmit`（取り込み時点で通過）

AWS で直すところは `docs/aws/README.md` の「search-api」を参照。
