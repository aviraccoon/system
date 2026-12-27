# Cross-platform terminal and CLI tooling shared by every machine
{
  lib,
  pkgs,
  pkgs-unstable,
  ...
}:
let
  isDarwin = pkgs.stdenvNoCC.hostPlatform.isDarwin;

  # GNU tool symlinks (Darwin): expose GNU versions as g-prefixed names alongside
  # BSD defaults at /usr/bin/. On Linux these utilities are already GNU by default.
  # Symlink (not shell wrapper) so there's no fork overhead per invocation.
  gnuTool =
    name: pkg:
    pkgs.runCommand "g${name}" { } ''
      mkdir -p $out/bin
      ln -s ${pkg}/bin/${name} $out/bin/g${name}
    '';
  gnuWrappers = lib.optionals isDarwin [
    (gnuTool "sed" pkgs.gnused)
    (gnuTool "awk" pkgs.gawk)
    (gnuTool "grep" pkgs.gnugrep)
    (gnuTool "find" pkgs.findutils)
    (gnuTool "date" pkgs.coreutils)
  ];

  mkGhWrapper =
    { secretsDir, ghBin }:
    pkgs.writeShellScriptBin "gh" (
      builtins.replaceStrings
        [
          "@SECRETS_DIR@"
          "@GH_BIN@"
        ]
        [
          secretsDir
          ghBin
        ]
        (builtins.readFile ../gh-wrapper.sh)
    );

  gh-wrapper = mkGhWrapper {
    secretsDir = "/run/secrets";
    ghBin = "${pkgs.gh}/bin/gh";
  };

  gh-wrapper-checked = pkgs.runCommand "gh-wrapper-checked" { } ''
    mkdir -p "$out/bin" "$PWD/bin" "$PWD/secrets" "$PWD/empty"
    test_wrapper=${
      mkGhWrapper {
        secretsDir = "$PWD/secrets";
        ghBin = "$PWD/bin/gh";
      }
    }/bin/gh

    cat > "$PWD/bin/gh" <<'EOF'
    #!${pkgs.bash}/bin/bash
    printf '%s\n' "$*" >> "$GH_LOG"
    printf 'token=%s\n' "''${GH_TOKEN:-}"
    EOF
    cat > "$PWD/bin/op" <<'EOF'
    #!${pkgs.bash}/bin/bash
    printf '%s\n' "$*" >> "$OP_LOG"
    [[ "''${FAKE_RC:-0}" == 0 ]] || exit "$FAKE_RC"
    printf '%s\n' "''${FAKE_TOKEN:-op-token}"
    EOF
    chmod +x "$PWD/bin/gh" "$PWD/bin/op"

    # No op and no secrets: plain gh still runs with the original arguments.
    : > "$PWD/args.log"
    PATH="$PWD/empty" GH_LOG="$PWD/args.log" OP_LOG="$PWD/op.log" \
      "$test_wrapper" repo list > "$PWD/out.txt"
    grep -qx 'repo list' "$PWD/args.log"
    grep -qx 'token=' "$PWD/out.txt"

    # op read wins, with an account flag when the account secret exists.
    printf 'op://vault/item/field\n' > "$PWD/secrets/github_op_reference"
    printf 'acct\n' > "$PWD/secrets/github_op_account"
    : > "$PWD/args.log"
    : > "$PWD/op.log"
    PATH="$PWD/bin" GH_LOG="$PWD/args.log" OP_LOG="$PWD/op.log" \
      "$test_wrapper" "a b" c > "$PWD/out.txt"
    grep -qx 'a b c' "$PWD/args.log"
    grep -qx 'token=op-token' "$PWD/out.txt"
    grep -qx 'read op://vault/item/field --account acct' "$PWD/op.log"

    rm -f "$PWD/secrets/github_op_account"
    : > "$PWD/op.log"
    PATH="$PWD/bin" GH_LOG="$PWD/args.log" OP_LOG="$PWD/op.log" \
      "$test_wrapper" x > "$PWD/out.txt"
    grep -qx 'read op://vault/item/field' "$PWD/op.log"
    if grep -q -- '--account' "$PWD/op.log"; then
      echo 'gh-wrapper: account flag passed without an account file' >&2
      exit 1
    fi

    # A failing op read falls back to the sops token.
    printf 'sops-token\n' > "$PWD/secrets/github_access_token"
    FAKE_RC=1 PATH="$PWD/bin" GH_LOG="$PWD/args.log" OP_LOG="$PWD/op.log" \
      "$test_wrapper" x > "$PWD/out.txt"
    grep -qx 'token=sops-token' "$PWD/out.txt"

    # A working op read still beats the sops fallback.
    PATH="$PWD/bin" GH_LOG="$PWD/args.log" OP_LOG="$PWD/op.log" \
      "$test_wrapper" x > "$PWD/out.txt"
    grep -qx 'token=op-token' "$PWD/out.txt"

    # No op token and no sops token leaves GH_TOKEN untouched.
    rm -f "$PWD/secrets/github_access_token"
    FAKE_RC=1 PATH="$PWD/bin" GH_LOG="$PWD/args.log" OP_LOG="$PWD/op.log" \
      "$test_wrapper" x > "$PWD/out.txt"
    grep -qx 'token=' "$PWD/out.txt"

    cp ${gh-wrapper}/bin/gh "$out/bin/gh"
    chmod +x "$out/bin/gh"
  '';
in
{
  home.packages =
    (with pkgs; [
      age # Encryption tool
      aria2 # Multi-connection downloader (faster than curl for large files)
      bat # Cat with syntax highlighting
      binwalk # Firmware analysis
      curl # HTTP client
      dasel # Query JSON, YAML, TOML, XML
      delta # Git diff viewer
      difftastic # Structural diff (syntax-aware)
      dive # Docker image layer explorer
      doggo # Modern dig replacement
      duf # Disk usage (better df)
      dust # Disk usage (better du)
      eza # Modern ls replacement
      fd # Modern find replacement
      fx # Interactive JSON viewer
      fzf # Fuzzy finder
      glow # Markdown viewer
      gnupg # GPG encryption
      google-cloud-sdk # GCloud CLI
      gron # Make JSON greppable
      grpcurl # curl for gRPC
      gum # TUI components for scripts
      hexyl # Hex viewer
      htmlq # jq for HTML
      jo # JSON object creator (complement to jq)
      jless # Interactive JSON viewer
      miller # CSV/JSON swiss-army knife
      mkcert # Certificate generator
      mosh # Mobile shell
      nixfmt # Official Nix formatter
      p7zip # 7z archive support
      pigz # Parallel gzip
      procs # Modern ps replacement
      rsync # File transfer
      sd # Modern sed replacement
      sops # Secrets management
      speedtest-cli # Internet speed test
      tealdeer # Tldr pages (simplified man)
      tig # Git TUI (history, blame)
      tmux # Terminal multiplexer
      wget # Downloader
      xh # HTTP client (httpie in Rust)
      yq-go # YAML processor (jq for YAML)
      zstd # Fast compression
    ])
    ++ (with pkgs-unstable; [
      btop # Process viewer (prettier htop)
      coreutils # GNU core utilities
      fastfetch # System info
      gh-wrapper-checked # GitHub CLI (wraps op read with sops fallback)
      htop # Process viewer
      jq # JSON processor
      just # Command runner (Makefile alternative)
      lynx # Text-based web browser
      mtr # Network diagnostic tool
      ncdu # Disk usage analyzer
      neovim # Vim fork
      nmap # Network scanner
      pv # Pipe viewer
      rclone # Remote storage
      ripgrep # Search tool
      tirith # Pre-execution command security (homograph URLs, pipe-to-shell, exfil, known-bad packages)
      tree # Directory tree viewer
      watch # Execute a command periodically
      yazi # Terminal file manager
      yubikey-manager # YubiKey manager
    ])
    ++ gnuWrappers;
}
