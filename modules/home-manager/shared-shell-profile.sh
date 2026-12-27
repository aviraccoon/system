# Shared shell profile: aliases and functions available in zsh, bash and
# non-interactive shells (such as pi's bash -c). Rendered by Nix;
# @...@ placeholders are replaced at build time.
# shellcheck shell=bash
@ALIASES@

rg() {
  for _rg_a in "$@"; do
    if [[ "$_rg_a" =~ ^\-r[a-z] ]]; then
      printf '%s\n' "ripgrep guard: '-r' is --replace. '$_rg_a' silently rewrites matches to a literal char." \
        "  use rg -n (recursive+numbers), -R (follow symlinks), --replace=TEXT" \
        "  not run; refusing."
      return 2
    fi
  done
  command rg "$@"
}

@NIXPKGS_CHECK_VERSION@
