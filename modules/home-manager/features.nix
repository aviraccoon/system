# Feature flags for the shared home-manager modules.
# All default off; each machine enables the features it includes.
{ lib, ... }:
{
  options.my = {
    _1password.enable = lib.mkEnableOption "1Password integration (SSH agent, CLI aliases, SSH config include; completions and git signing on macOS)";
    desktop.macos.enable = lib.mkEnableOption "macOS desktop integration (OrbStack, iTerm2, iCloud vault path)";
    local-flake.enable = lib.mkEnableOption "local flake integration (~/system CLI symlinks; flake aliases on macOS)";
    llm.enable = lib.mkEnableOption "LLM agent configuration (Claude Code, OpenCode, pi, llm-key)";
    forepaw.enable = lib.mkEnableOption "Forepaw desktop automation CLI and local-dev wrapper";
    zed.enable = lib.mkEnableOption "Zed editor settings";
    herdr.enable = lib.mkEnableOption "Herdr app mods and layout";
    kde.enable = lib.mkEnableOption "KDE Plasma configuration (automatic light/dark theme)";
    fonts.enable = lib.mkEnableOption "Nerd Fonts for terminal emulators and editors";
    dev.enable = lib.mkEnableOption "development toolchains, language servers, linters and formatters";
    media.enable = lib.mkEnableOption "media, document and audio tooling";
    games.enable = lib.mkEnableOption "game engines and libraries, Quake data and mapping tools";
  };
}
