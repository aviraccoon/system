# MacBook Pro 13" M1 (2020) running Aurora NixOS. macOS stays installed as
# trash-bandit on the same disk.
{ config, lib, ... }:
{
  imports = [
    ../../profiles/personal.nix
    ../../modules/nixos
    ../../modules/nixos/power.nix
    ../../modules/nixos/remote-deploy.nix
    ../../modules/nixos/run0.nix
    ../../modules/nixos/tailscale.nix
    ./kde.nix
    ./machine.nix
  ];

  networking.hostName = "pandaemonium";
  time.timeZone = "Europe/Prague";
  aurora.desktop = lib.mkForce "kde";

  # Server role: stay awake on AC and Battery; lock on lid close until
  # LowBattery and on the power button in every profile.
  desktop.power.defaults = {
    ac = {
      autoSuspendAction = "none";
      lidAction = "lock-screen";
      powerButtonAction = "lock-screen";
    };
    battery = {
      autoSuspendAction = "none";
      lidAction = "lock-screen";
      powerButtonAction = "lock-screen";
    };
    lowBattery.powerButtonAction = "lock-screen";
  };

  # Owner account created by the Aurora installer; the password hash stays
  # outside the store.
  users.users.${config.user.name} = {
    isNormalUser = true;
    extraGroups = [ "wheel" ];
    hashedPasswordFile = "/var/lib/aurora/owner-password.hash";
  };

  aurora.openssh.startAtBoot = true;

  # Home-manager modules
  hm.my.local-flake.enable = true;
  hm.my.dev.enable = true;
  hm.my.kde.enable = true;
  hm.imports = [
    ../../modules/home-manager
  ];
}
