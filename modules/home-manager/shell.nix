# Shell configuration: zsh with powerlevel10k, bash, keybindings, and mise
{
  config,
  lib,
  pkgs,
  systemFlakeDir,
  ...
}:
let
  isDarwin = pkgs.stdenvNoCC.hostPlatform.isDarwin;
  localFlake = config.my.local-flake.enable;
  localFlakeAliases = localFlake && isDarwin;
  nixosFlakeAliases = localFlake && !isDarwin;
  llm = config.my.llm.enable;
  macosDesktop = config.my.desktop.macos.enable;
  miseBin = if isDarwin then "/opt/homebrew/bin/mise" else "${pkgs.mise}/bin/mise";

  # NixOS setuid wrappers (sudo, ping, ...) must resolve before the raw
  # binaries in /run/current-system/sw/bin.
  wrappersPath = lib.optionalString (!isDarwin) "/run/wrappers/bin:";
  zshPath = "${wrappersPath}/etc/profiles/per-user/$USER/bin:/run/current-system/sw/bin:/nix/var/nix/profiles/default/bin:$PATH";

  # Shell command for the local flake on macOS; Terminal.app is used because
  # Homebrew can kill the current terminal during switch
  nixCommand = cmd: ''
    if [[ $TERM_PROGRAM == 'Apple_Terminal' ]]; then
      (cd ${systemFlakeDir} && mise ${cmd})
    else
      echo 'Opening Terminal.app to run ${cmd}...'
      osascript -e 'tell app "Terminal" to do script "cd ${systemFlakeDir} && ${miseBin} ${cmd}"'
    fi
  '';

  # Shell function to check nixpkgs (stable + unstable) and homebrew versions
  # Usage: nixpkgs-check-version <package> [package2] ...
  nixpkgsCheckVersion = lib.optionalString isDarwin ''
    nixpkgs-check-version() {
      for pkg in "$@"; do
        echo "$pkg:"
        echo "  stable:   $(nix eval --json nixpkgs#$pkg --apply 'p:{version=p.version;darwin=builtins.elem "aarch64-darwin" p.meta.platforms;}' 2>/dev/null || echo 'not found')"
        echo "  unstable: $(nix eval --json github:NixOS/nixpkgs/nixpkgs-unstable#$pkg --apply 'p:{version=p.version;darwin=builtins.elem "aarch64-darwin" p.meta.platforms;}' 2>/dev/null || echo 'not found')"
        brew_ver=$(brew info --json=v2 "$pkg" 2>/dev/null | jq -r '.formulae[0].versions.stable // empty')
        echo "  homebrew: ''${brew_ver:-not found}"
        echo "  history:  https://repology.org/project/$pkg/history"
      done
    }
  '';
  # Shared shell profile: aliases and functions available in all contexts
  # (zsh, bash, and non-interactive shells like pi's bash -c)
  mkSharedShellProfile =
    {
      localFlakeAliases,
      llm,
      macosDesktop,
    }:
    let
      aliases = lib.concatStringsSep "\n" (
        lib.optional macosDesktop ''alias vault='cd "$VAULT_PATH"' ''
        ++ lib.optionals localFlakeAliases [
          "alias nix-build='(cd ${systemFlakeDir} && ${miseBin} nix-build)' "
          "alias nix-diff='(cd ${systemFlakeDir} && ${miseBin} nix-diff)' "
        ]
        ++ lib.optional llm "alias claude-fresh='LLM_VANILLA=1 claude' "
      );
    in
    pkgs.writeShellScriptBin "shared-shell-profile" (
      builtins.replaceStrings
        [
          "@ALIASES@"
          "@NIXPKGS_CHECK_VERSION@"
        ]
        [
          aliases
          nixpkgsCheckVersion
        ]
        (builtins.readFile ./shared-shell-profile.sh)
    );

  sharedShellProfile = mkSharedShellProfile {
    inherit localFlakeAliases llm macosDesktop;
  };

  sharedShellProfileChecked = pkgs.runCommand "shared-shell-profile-checked" { } ''
    mkdir -p "$out/bin"
    bashBin=${pkgs.bash}/bin/bash

    off_profile=${
      mkSharedShellProfile {
        localFlakeAliases = false;
        llm = false;
        macosDesktop = false;
      }
    }/bin/shared-shell-profile
    vault_profile=${
      mkSharedShellProfile {
        localFlakeAliases = false;
        llm = false;
        macosDesktop = true;
      }
    }/bin/shared-shell-profile
    flake_profile=${
      mkSharedShellProfile {
        localFlakeAliases = true;
        llm = false;
        macosDesktop = false;
      }
    }/bin/shared-shell-profile
    llm_profile=${
      mkSharedShellProfile {
        localFlakeAliases = false;
        llm = true;
        macosDesktop = false;
      }
    }/bin/shared-shell-profile
    on_profile=${
      mkSharedShellProfile {
        localFlakeAliases = true;
        llm = true;
        macosDesktop = true;
      }
    }/bin/shared-shell-profile
    actual_profile=${sharedShellProfile}/bin/shared-shell-profile

    aliases_of() {
      "$bashBin" --noprofile --norc -c 'set -e; . "$1"; alias' bash "$1"
    }

    expect_alias() {
      profile=$1
      name=$2
      want=$3
      if ! output=$(aliases_of "$profile"); then
        echo "shared-shell-profile: sourcing $profile failed" >&2
        exit 1
      fi
      if printf '%s\n' "$output" | grep -q "^alias $name="; then
        got=1
      else
        got=0
      fi
      if [ "$got" != "$want" ]; then
        echo "shared-shell-profile: alias $name present=$got, expected $want" >&2
        exit 1
      fi
    }

    expect_flags() {
      profile=$1
      vault=$2
      flake=$3
      claude=$4
      expect_alias "$profile" vault "$vault"
      expect_alias "$profile" nix-build "$flake"
      expect_alias "$profile" nix-diff "$flake"
      expect_alias "$profile" claude-fresh "$claude"
    }

    expect_flags "$off_profile" 0 0 0
    expect_flags "$vault_profile" 1 0 0
    expect_flags "$flake_profile" 0 1 0
    expect_flags "$llm_profile" 0 0 1
    expect_flags "$on_profile" 1 1 1
    expect_flags "$actual_profile" \
      ${if macosDesktop then "1" else "0"} \
      ${if localFlakeAliases then "1" else "0"} \
      ${if llm then "1" else "0"}

    # The ripgrep guard is unconditional and refuses -r.
    "$bashBin" --noprofile --norc -c 'set -e; . "$1"; declare -F rg >/dev/null' bash "$off_profile"
    rc=0
    "$bashBin" --noprofile --norc -c '. "$1"; rg -rn foo' bash "$off_profile" >/dev/null || rc=$?
    [ "$rc" -eq 2 ]

    cp ${sharedShellProfile}/bin/shared-shell-profile "$out/bin/shared-shell-profile"
    chmod +x "$out/bin/shared-shell-profile"
  '';

in
{
  assertions = lib.optional (!isDarwin) {
    assertion = lib.hasInfix "export PATH=\"/run/wrappers/bin:" config.programs.zsh.initContent;
    message = "zsh PATH must put /run/wrappers/bin before /run/current-system/sw/bin so sudo resolves to the setuid wrapper";
  };

  # mise is a Homebrew package on macOS, but NixOS needs it from nixpkgs.
  home.packages = lib.optional (!isDarwin) pkgs.mise;

  # Shared shell profile (sourced by zsh, bash, and pi)
  home.file.".shared-shell-profile.sh".source =
    "${sharedShellProfileChecked}/bin/shared-shell-profile";

  # atuin: shell history in SQLite with fuzzy search
  # Usage: Ctrl+R for interactive search, `atuin search <query>` for CLI
  # Docs: https://docs.atuin.sh/cli/configuration/config/
  programs.atuin = {
    enable = true;
    enableZshIntegration = true;
    enableBashIntegration = true;
    settings = {
      auto_sync = false; # No cloud sync - local only
      update_check = false; # Managed by nix
      style = "compact"; # Less vertical space
      inline_height = 20; # Max rows for inline display
      enter_accept = true; # Execute immediately on Enter
      filter_mode_shell_up_key_binding = "session"; # Up arrow = current session only
      workspaces = true; # Filter by git repo when in one
      # show_help = false; # Uncomment once familiar with keybindings
    };
  };

  # zoxide: smarter cd that learns your habits
  # Usage: z <partial-path> (e.g., "z proj" jumps to ~/dev/project-name)
  programs.zoxide = {
    enable = true;
    enableZshIntegration = true;
    enableBashIntegration = true;
  };

  programs.zsh = {
    enable = true;

    shellAliases =
      lib.optionalAttrs localFlakeAliases {
        nix-switch = nixCommand "nix-switch"; # Build and activate system config
        nix-upgrade = nixCommand "nix-upgrade"; # Update flake inputs and switch
      }
      // lib.optionalAttrs nixosFlakeAliases {
        nix-switch = "sudo nixos-rebuild switch --flake ${systemFlakeDir}#$(uname -n)";
      };

    history = {
      extended = true;
    };

    historySubstringSearch = {
      enable = true;
    };

    initContent = ''
      # p10k instant prompt
      local P10K_INSTANT_PROMPT="${config.xdg.cacheHome}/p10k-instant-prompt-''${(%):-%n}.zsh"
      [[ ! -r "$P10K_INSTANT_PROMPT" ]] || source "$P10K_INSTANT_PROMPT"

      # Preserve macOS UTF-8 handling
      setopt COMBINING_CHARS

      # macOS keybindings for function keys, arrows, etc.
      typeset -g -A key
      key[Home]="''${terminfo[khome]}"
      key[End]="''${terminfo[kend]}"
      key[Delete]="''${terminfo[kdch1]}"
      key[Up]="''${terminfo[kcuu1]}"
      key[Down]="''${terminfo[kcud1]}"
      key[Left]="''${terminfo[kcub1]}"
      key[Right]="''${terminfo[kcuf1]}"
      key[PageUp]="''${terminfo[kpp]}"
      key[PageDown]="''${terminfo[knp]}"

      [[ -n "''${key[Delete]}" ]] && bindkey "''${key[Delete]}" delete-char
      [[ -n "''${key[Home]}" ]] && bindkey "''${key[Home]}" beginning-of-line
      [[ -n "''${key[End]}" ]] && bindkey "''${key[End]}" end-of-line
      [[ -n "''${key[Up]}" ]] && bindkey "''${key[Up]}" up-line-or-search
      [[ -n "''${key[Down]}" ]] && bindkey "''${key[Down]}" down-line-or-search
      [[ -n "''${key[Left]}" ]] && bindkey "''${key[Left]}" backward-char
      [[ -n "''${key[Right]}" ]] && bindkey "''${key[Right]}" forward-char

      # Shared aliases and functions (also available in bash and pi)
      source ~/.shared-shell-profile.sh

      # iTerm2 shell integration (imgcat, it2api, etc.)
      ${lib.optionalString macosDesktop ''
        source ~/.iterm2_shell_integration.zsh
      ''}

      # mise activation
      eval "$(${miseBin} activate zsh)"

      ${lib.optionalString macosDesktop ''
        # OrbStack CLI and completions
        source ~/.orbstack/shell/init.zsh 2>/dev/null || :
      ''}

      # Fix PATH order: NixOS setuid wrappers first, then nix paths before
      # system paths. Must be at end of initContent, after mise and brew which
      # prepend to PATH. See: https://github.com/NixOS/nix/issues/4169
      export PATH="${zshPath}"
    '';

    plugins = [
      {
        name = "powerlevel10k";
        src = pkgs.zsh-powerlevel10k;
        file = "share/zsh-powerlevel10k/powerlevel10k.zsh-theme";
      }
      {
        name = "powerlevel10k-config";
        src = lib.cleanSource ./zsh-plugins/p10k;
        file = "p10k.zsh";
      }
      {
        name = "friday";
        src = lib.cleanSource ./zsh-plugins/friday;
        file = "friday.sh";
      }
    ];
  };

  programs.bash = {
    enable = true;
    initExtra = ''
      # Shared aliases and functions (also available in zsh and pi)
      source ~/.shared-shell-profile.sh

      # mise activation
      eval "$(${miseBin} activate bash)"
    '';
  };
}
