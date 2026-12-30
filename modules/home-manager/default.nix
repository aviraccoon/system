# Home-manager configuration
{
  config,
  lib,
  pkgs,
  ...
}:
let
  isDarwin = pkgs.stdenvNoCC.hostPlatform.isDarwin;

  # Custom macOS packages not in nixpkgs (only evaluated on Darwin)
  applaymidi = if isDarwin then pkgs.callPackage ../../packages/applaymidi.nix { } else null;
  trenchbroom = if isDarwin then pkgs.callPackage ../../packages/trenchbroom.nix { } else null;
  godot-4-8 =
    if isDarwin then
      pkgs.callPackage ../../packages/godot.nix {
        version = "4.8";
        sha256 = "12l6y7v3m279rxszy6sv308zx9xhq1zfqp49zmr5cyf07dkxivnz";
      }
    else
      null;
  vkquake = if isDarwin then pkgs.callPackage ../../packages/vkquake.nix { } else null;

  # Custom macOS .app packages (symlinks are generated automatically)
  customApps = lib.optionals isDarwin (
    lib.optionals config.my.media.enable [ applaymidi ]
    ++ lib.optionals config.my.games.enable [
      trenchbroom
      godot-4-8
      vkquake
    ]
  );

  # Generate home.file entries from each package's $out/Applications/ contents
  customAppLinks = lib.mergeAttrsList (
    map (
      pkg:
      let
        apps = builtins.attrNames (builtins.readDir "${pkg}/Applications");
      in
      lib.listToAttrs (
        map (name: {
          name = "Applications/${name}";
          value = {
            source = "${pkg}/Applications/${name}";
          };
        }) apps
      )
    ) customApps
  );
in
{
  imports = [
    ./features.nix
    ./1password.nix
    ./direnv.nix
    ./fonts.nix
    ./forepaw.nix
    ./git-hooks
    ./git.nix
    ./herdr.nix
    ./iterm2.nix
    ./kde.nix
    ./lazygit.nix
    ./llm-keys.nix
    ./llm.nix
    ./pi.nix
    ./shell.nix
    ./tmux.nix
    ./zed.nix
    ./packages/core.nix
    ./packages/dev.nix
    ./packages/games.nix
    ./packages/media.nix
  ];

  # WARNING: Do not change without reading Home Manager release notes first.
  # This helps avoid breakage when HM introduces backwards incompatible changes.
  # https://nix-community.github.io/home-manager/release-notes.xhtml
  home.stateVersion = "25.11";

  # Package lists: packages/core.nix is always included; dev, media, and games follow features.nix

  # Dotfiles managed by Home Manager (symlinked from Nix store)
  home.file = {
    # npm: disable postinstall/preinstall scripts by default.
    # Prevents malicious or noisy lifecycle scripts from running during `npm install`.
    # Packages that genuinely need their scripts (e.g. Prisma, native modules) should
    # be installed with: npm install --ignore-scripts=false <pkg>
    ".npmrc".text = "ignore-scripts=true\n";
  }
  // lib.optionalAttrs config.my.local-flake.enable {
    # harvest CLI (time tracking; bun-run TS source)
    ".local/bin/harvest".source =
      config.lib.file.mkOutOfStoreSymlink "${config.home.homeDirectory}/system/config/cli/harvest/harvest.ts";

    # session-span CLI (pi session measurement for harvest sizing; bun-run TS source)
    ".local/bin/session-span".source =
      config.lib.file.mkOutOfStoreSymlink "${config.home.homeDirectory}/system/config/cli/session-span/session-span.ts";

    # raccache CLI (offsite backup run, status and controls; bun-run TS source)
    ".local/bin/raccache".source =
      config.lib.file.mkOutOfStoreSymlink "${config.home.homeDirectory}/system/config/cli/raccache/raccache.ts";
  }
  // customAppLinks;

  home.sessionPath = [ "${config.home.homeDirectory}/.local/bin" ];

  # Environment variables for user session
  home.sessionVariables = {
    EDITOR = "nvim";
  }
  // lib.optionalAttrs config.my.desktop.macos.enable {
    # Obsidian vault path (iCloud)
    VAULT_PATH = "${config.home.homeDirectory}/Library/Mobile Documents/iCloud~md~obsidian/Documents/raccoon-life";
  };

  # Enable Home Manager to manage itself
  programs.home-manager.enable = true;
}
