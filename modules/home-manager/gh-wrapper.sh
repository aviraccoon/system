# GitHub CLI wrapper: authenticates via `op read` (1Password, full token in
# memory only), falls back to sops-nix read-only token. Rendered by Nix;
# @...@ placeholders are replaced at build time.
# shellcheck shell=bash
secrets_dir="@SECRETS_DIR@"
if command -v op >/dev/null 2>&1 && [[ -r "$secrets_dir/github_op_reference" ]]; then
  ref="$(< "$secrets_dir/github_op_reference")"
  account=""
  if [[ -r "$secrets_dir/github_op_account" ]]; then
    account="$(< "$secrets_dir/github_op_account")"
  fi
  op_args=("$ref")
  if [[ -n "$account" ]]; then
    op_args+=(--account "$account")
  fi
  token="$(op read "${op_args[@]}" 2>/dev/null)" && export GH_TOKEN="$token"
fi
if [[ -z "$GH_TOKEN" ]] && [[ -r "$secrets_dir/github_access_token" ]]; then
  sops_token="$(< "$secrets_dir/github_access_token")"
  export GH_TOKEN="$sops_token"
fi
exec "@GH_BIN@" "$@"
