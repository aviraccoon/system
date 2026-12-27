# 1Password integration: SSH agent, CLI completions, plugin aliases, and SSH config
# Adapted from https://github.com/kclejeune/system
{
  config,
  lib,
  pkgs,
  ...
}:
let
  home = config.home.homeDirectory;
  darwinSockPath = "${home}/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock";
  sockPath = "${home}/.1password/agent.sock";
  isDarwin = pkgs.stdenvNoCC.hostPlatform.isDarwin;
  onePassword = config.my._1password.enable;
  macosDesktop = config.my.desktop.macos.enable;
  aliases = {
    cachix = "op plugin run -- cachix";
    # brew = "op plugin run -- brew";
  };
in
{
  home.sessionVariables = lib.mkMerge [
    { LC_CTYPE = "en_US.UTF-8"; }
    (lib.mkIf onePassword {
      SSH_AUTH_SOCK = sockPath;
      OP_PLUGIN_ALIASES_SOURCED = 1;
    })
  ];

  home.file.sock = lib.mkIf (onePassword && isDarwin) {
    source = config.lib.file.mkOutOfStoreSymlink darwinSockPath;
    target = ".1password/agent.sock";
  };
  home.activation.createSshControlMasterDir = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    mkdir -p "$HOME/.ssh/cm"
    chmod 700 "$HOME/.ssh/cm"
  '';
  programs.bash = {
    initExtra = lib.mkIf (onePassword && isDarwin) ''
      if command -v op >/dev/null; then
        source <(op completion bash)
      fi
    '';
    shellAliases = lib.mkIf onePassword aliases;
  };
  programs.fish = {
    interactiveShellInit = lib.mkIf (onePassword && isDarwin) ''
      op completion fish | source
    '';
    shellAliases = lib.mkIf onePassword aliases;
  };
  programs.zsh = {
    initContent = lib.mkIf (onePassword && isDarwin) ''
      if command -v op >/dev/null; then
        eval "$(op completion zsh)"; compdef _op op
      fi
    '';
    shellAliases = lib.mkIf onePassword aliases;
  };
  programs.ssh = {
    enable = true;
    enableDefaultConfig = false;
    includes =
      lib.optionals macosDesktop [
        # Added by OrbStack: 'orb' SSH host for Linux machines
        # This only works if it's at the top of ssh_config (before any Host blocks).
        "~/.orbstack/ssh/config"
      ]
      ++ lib.optionals onePassword [
        # 1Password configs
        "~/.ssh/1Password/config"
      ];
    settings = {
      # Default settings for all hosts
      "*" = {
        ControlMaster = "auto";
        ControlPersist = "10m";
        ControlPath = "~/.ssh/cm/%C";
      };
      "raccpat-public" = {
        HostName = "176.9.147.244";
      };
    };
  };
}
