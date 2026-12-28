# Development toolchains, language servers, linters and formatters
{
  config,
  lib,
  pkgs,
  pkgs-unstable,
  ...
}:
let
  # .NET source SDK lacks an aarch64-linux payload; drop when it builds.
  skipDotnet = pkgs.stdenvNoCC.hostPlatform.isLinux && pkgs.stdenvNoCC.hostPlatform.isAarch64;
in
{
  config = lib.mkIf config.my.dev.enable {
    home.packages =
      lib.optionals (!skipDotnet) (
        with pkgs;
        [
          dotnet-sdk # .NET SDK (C# language server dependency)
          roslyn-ls # C# language server (needs dotnet-sdk to locate)
        ]
      )
      ++ (with pkgs; [
        bash-language-server # Bash/shell language server
        check-jsonschema # JSON schema validator
        devenv # Development environments
        dockerfile-language-server # Dockerfile language server
        entr # Run commands on file changes
        git-absorb # Auto-fixup commits
        go # Go compiler
        gopls # Go language server
        hyperfine # CLI benchmarking
        jdt-language-server # Java language server
        lemminx # XML language server
        lua-language-server # Lua language server
        marksman # Markdown language server
        nixd # Nix language server (full-featured)
        nil # Nix language server
        nodejs # Node.js runtime
        nvd # Nix version diff tool
        powershell-editor-services # PowerShell language server
        pyright # Python language server
        rustup # Rust toolchain manager
        slint-lsp # Slint UI language server
        taplo # TOML language server
        tokei # Code statistics
        tree-sitter # Parser generator / AST tool
        typescript # TypeScript compiler
        typescript-language-server # TypeScript/JS language server
        vhs # Record terminal to GIF
        vscode-langservers-extracted # CSS/SCSS/HTML/JSON language servers
        watchexec # Run commands on file changes
        yaml-language-server # YAML language server
        zls # Zig language server
      ])
      ++ (with pkgs-unstable; [
        act # GitHub Actions local runner
        ast-grep # Structural code search
        biome # JS/TS/JSON linter and formatter
        bun # JavaScript runtime and toolkit
        fswatch # File system watcher
        oxfmt # JavaScript/TypeScript formatter
        oxlint # JavaScript/TypeScript linter
        scc # Code complexity analyzer
        shellcheck # Shell script linter
      ]);
  };
}
