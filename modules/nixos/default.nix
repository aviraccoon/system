# Shared NixOS base configuration: common identity, nix settings, locale, system packages
# Graphical desktops and SPICE clipboard are opt-in modules imported by machines.
{ ... }:
{
  imports = [
    ../common.nix
    ./core.nix
  ];
}
