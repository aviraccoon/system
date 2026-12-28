{
  # NOTE: Some modules use mkOutOfStoreSymlink (e.g., 1Password socket).
  # This requires --impure flag for evaluation, or the symlink target
  # must exist at build time. On a fresh system, run 1Password first.
  description = "nix system flake";

  inputs = {
    # Packages
    nixpkgs.url = "github:nixos/nixpkgs/nixos-26.11";
    nixpkgs-unstable.url = "github:nixos/nixpkgs/nixpkgs-unstable";
    # Systems
    nixos-hardware.url = "github:nixos/nixos-hardware";
    # Apple Silicon hardware stack for pandaemonium. Keep Aurora's own nixpkgs
    # input: its kernel, Mesa and platform packages are built against that pin
    # and served from Aurora's binary cache.
    aurora.url = "github:aurora-silicon/nixos-aurora/channel-testing";
    darwin = {
      # Keep version in sync with nixpkgs
      url = "github:lnl7/nix-darwin/nix-darwin-26.11";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    home-manager = {
      # See https://nix-community.github.io/home-manager/release-notes/rl-2611.html
      url = "github:nix-community/home-manager/release-26.11";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    sops-nix = {
      url = "github:Mic92/sops-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # Android agent skills (upstream repo). flake=false: consumed as a source
    # path only (skills are symlinked to ~/.{pi,claude,opencode}/skills/), not built.
    android-skills = {
      url = "github:android/skills";
      flake = false;
    };
    # Forepaw CLI, built from the repo's own flake at the stable release tag.
    forepaw = {
      url = "github:aviraccoon/forepaw/v0.4.0";
      inputs.nixpkgs.follows = "nixpkgs-unstable";
    };
    # Declarative KDE Plasma settings for Home Manager.
    plasma-manager = {
      url = "github:nix-community/plasma-manager";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.home-manager.follows = "home-manager";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      nixpkgs-unstable,
      darwin,
      home-manager,
      aurora,
      plasma-manager,
      ...
    }@inputs:
    let
      supportedSystems = [
        "aarch64-darwin"
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs supportedSystems;

      # Overlay for Darwin package workarounds
      # Only applied in mkDarwinHost, so no need for isDarwin check
      darwinFixesOverlay = final: prev: {
        # 2026-10-31: libslirp accepts connections for a host port forward with
        # a listen backlog of 1. QEMU's user networking forwards the builder's
        # ssh port through it, so the simultaneous connections nix opens for
        # parallel remote builds overflow the queue and the kernel resets the
        # excess; libssh reports that as `banner exchange: Broken pipe`. 128
        # matches the macOS somaxconn default. Drop this when libslirp stops
        # using 1: --replace-fail fails the build if the line changes.
        libslirp = prev.libslirp.overrideAttrs (old: {
          postPatch = (old.postPatch or "") + ''
            substituteInPlace src/socket.c --replace-fail "listen(s, 1)" "listen(s, 128)"
          '';
        });

        # 2026-12-15: nixpkgs 26.11's default .NET SDKs pull in a VMR
        # source-built runtime that is not cached on aarch64-darwin and
        # roslyn-ls takes it as a build input. Use the binary SDKs for
        # roslyn-ls until the defaults resolve to them.
        roslyn-ls =
          let
            dcp = prev.dotnetCorePackages;
            sdkNames = [
              "sdk_8_0"
              "sdk_9_0"
              "sdk_10_0"
              "sdk_11_0"
            ];
            binarySdks = nixpkgs.lib.genAttrs sdkNames (name: dcp."${name}-bin");
          in
          if nixpkgs.lib.any (name: dcp.${name}.drvPath != binarySdks.${name}.drvPath) sdkNames then
            prev.roslyn-ls.override {
              dotnetCorePackages = dcp // binarySdks;
            }
          else
            throw "roslyn-ls: default .NET SDKs already resolve to their binary variants; delete the roslyn-ls overlay from flake.nix";
      };

      # Unstable packages for when stable is too outdated
      pkgs-unstable-for =
        system:
        import nixpkgs-unstable {
          inherit system;
          config.allowUnfree = true;
          overlays = [
            # 2026-12-15: gnuplot 6.0.6 declares an info output but installs it
            # only inside the withX branch, which is false on Darwin. Fixed
            # upstream in af749a65; once nixpkgs-unstable picks it up the
            # check below throws until the workaround is deleted.
            (final: prev: {
              gnuplot =
                let
                  needsInfoFix =
                    prev.stdenv.hostPlatform.isDarwin
                    && nixpkgs.lib.elem "info" (prev.gnuplot.outputs or [ ])
                    && !(nixpkgs.lib.hasInfix "install-info" (prev.gnuplot.postInstall or ""));
                in
                if needsInfoFix then
                  prev.gnuplot.overrideAttrs (old: {
                    postInstall = (old.postInstall or "") + ''
                      make -C docs install-info
                    '';
                  })
                else if prev.stdenv.hostPlatform.isDarwin then
                  throw "gnuplot: the info output workaround in flake.nix is unnecessary; delete the gnuplot overlay"
                else
                  prev.gnuplot;
            })
          ];
        };

      # Helper to create darwin configurations with common settings
      mkDarwinHost =
        {
          machine,
          system ? "aarch64-darwin",
        }:
        let
          pkgs-unstable = pkgs-unstable-for system;
        in
        darwin.lib.darwinSystem {
          inherit system;
          specialArgs = { inherit inputs self pkgs-unstable; };
          modules = [
            { nixpkgs.overlays = [ darwinFixesOverlay ]; }
            machine
            home-manager.darwinModules.home-manager
            (
              { config, ... }:
              {
                home-manager.useUserPackages = true;
                home-manager.useGlobalPkgs = true;
                home-manager.backupFileExtension = "backup";
                home-manager.extraSpecialArgs = {
                  inherit pkgs-unstable plasma-manager;
                  inherit (config) systemFlakeDir;
                  android-skills = inputs.android-skills;
                  forepawStable = inputs.forepaw.packages.${system}.default;
                };
              }
            )
            inputs.sops-nix.darwinModules.sops
          ];
        };

      # Helper to create NixOS configurations with common settings. Hosts on a
      # different nixpkgs pin (Aurora) pass `nixpkgsInput` and extra modules.
      mkNixosHost =
        {
          machine,
          system ? "aarch64-linux",
          nixpkgsInput ? nixpkgs,
          extraModules ? [ ],
        }:
        let
          pkgs-unstable = pkgs-unstable-for system;
        in
        nixpkgsInput.lib.nixosSystem {
          inherit system;
          specialArgs = { inherit inputs self pkgs-unstable; };
          modules = extraModules ++ [
            machine
            home-manager.nixosModules.home-manager
            (
              { config, ... }:
              {
                home-manager.useUserPackages = true;
                home-manager.useGlobalPkgs = true;
                home-manager.backupFileExtension = "backup";
                home-manager.extraSpecialArgs = {
                  inherit pkgs-unstable plasma-manager;
                  inherit (config) systemFlakeDir;
                  android-skills = inputs.android-skills;
                  forepawStable = inputs.forepaw.packages.${system}.default;
                };
              }
            )
            inputs.sops-nix.nixosModules.sops
          ];
        };

      # Aurora NixOS host: the installer's module stack on Aurora's own pinned
      # nixpkgs and overlays.
      mkAuroraHost =
        {
          machine,
          system ? "aarch64-linux",
        }:
        mkNixosHost {
          inherit machine system;
          nixpkgsInput = aurora.inputs.nixpkgs;
          extraModules = [
            aurora.inputs.apple-silicon.nixosModules.default
            aurora.nixosModules.default
            aurora.nixosModules.image
            aurora.nixosModules.installed
            (
              {
                config,
                ...
              }:
              {
                nixpkgs.overlays = [
                  aurora.inputs.apple-silicon.overlays.default
                  aurora.overlays.default
                ];
                nix.registry.nixpkgs.flake = aurora.inputs.nixpkgs.lib.mkDefault aurora.inputs.nixpkgs;
                aurora.update.flake = "${config.systemFlakeDir}#${config.networking.hostName}";
                # Aurora hosts evaluate on Aurora's pinned nixpkgs, not this flake's;
                # disable Home Manager's release check for that mismatch.
                hm.home.enableNixpkgsReleaseCheck = false;
              }
            )
          ];
        };
    in
    {
      # nix fmt
      formatter = forAllSystems (system: nixpkgs.legacyPackages.${system}.nixfmt);

      darwinConfigurations."procyonid-trailblazer" = mkDarwinHost {
        machine = ./machines/procyonid-trailblazer;
      };

      nixosConfigurations."phantom-tanuki" = mkNixosHost {
        machine = ./machines/phantom-tanuki;
      };

      nixosConfigurations."pandaemonium" = mkAuroraHost {
        machine = ./machines/pandaemonium;
      };
    };
}
