# Architecture

Nix flake for macOS (nix-darwin) and NixOS. Declarative system configuration with Home Manager for user environment.

## Directory Structure

```
flake.nix                 # Entry point: inputs, darwinConfigurations, nixosConfigurations
flake.lock                # Pinned dependency versions
machines/<hostname>/      # Machine-specific config
profiles/                 # Cross-machine profiles (primary user name)
modules/
├── common.nix            # Shared darwin/NixOS settings
├── primaryUser.nix       # User option definitions and hm alias
├── darwin/               # macOS-specific modules
│   ├── default.nix       # Module aggregator
│   ├── core.nix          # Nix settings, sops-nix, zsh
│   ├── brew.nix          # Homebrew: taps, brews, casks, MAS apps
│   └── preferences.nix   # macOS system preferences
├── nixos/                # NixOS system modules
│   ├── default.nix       # Base: common + core only
│   ├── core.nix          # Lix, locale, system packages
│   ├── graphical.nix     # Desktop environments, networking, audio, printing
│   └── spice-clipboard.nix # SPICE clipboard for Wayland VMs
└── home-manager/         # User environment
    ├── default.nix       # Shared base: imports modules, dotfiles, custom app links
    ├── features.nix      # my.*.enable feature flags
    ├── packages/         # Package groups (base and feature-gated)
    ├── shell.nix         # zsh, aliases, prompt
    ├── git.nix           # Git config, signing
    └── ...               # Feature modules (llm, pi, forepaw, fonts, zed)
packages/                 # Custom derivations
```

## Flake Inputs

- `nixpkgs` / `nixpkgs-unstable` - Package sources
- `darwin` - nix-darwin for macOS system config
- `home-manager` - User environment management
- `lix-module` - Lix (Nix fork) for the Nix implementation
- `sops-nix` - Secrets management

## Package Management

Three-tier system:

1. **nixpkgs** (`modules/home-manager/packages/`) - CLI tools, cross-platform; the base group is always included and optional groups follow feature flags.
2. **Homebrew** (`modules/darwin/brew.nix`) - GUI casks, macOS-specific CLIs
3. **Custom packages** (`packages/`) - Software not in nixpkgs or Homebrew

See [homebrew-vs-nixpkgs.md](homebrew-vs-nixpkgs.md) for decision criteria.

## Home-Manager Features

`modules/home-manager/default.nix` imports the shared modules; optional ones guard their config with `config.my.<feature>.enable`. Options live in `modules/home-manager/features.nix` and default off; each machine declares its features with `hm.my.<feature>.enable = true;`.

`modules/nixos/default.nix` is the base for every NixOS host: `common.nix` plus `core.nix`. Machines that need a desktop import `modules/nixos/graphical.nix` and, for VMs, `modules/nixos/spice-clipboard.nix` themselves.

## Adding a New Machine

1. Create `machines/<hostname>/default.nix`
2. Add `darwinConfigurations."<hostname>"` in `flake.nix` using `mkDarwinHost`
3. Set hostname: `sudo scutil --set HostName <hostname>`

## Key Integrations

- **1Password**: SSH agent socket, git commit signing, CLI plugins
- **Homebrew**: Managed by nix-darwin, auto-upgrades on switch
- **Secrets**: sops-nix with age encryption (see [secrets.md](secrets.md))
