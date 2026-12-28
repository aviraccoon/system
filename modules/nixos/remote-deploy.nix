# Remote deployment access: trusted Nix user and SSH deploy key.
{ config, ... }:
{
  nix.settings.trusted-users = [ config.user.name ];

  users.users.${config.user.name}.openssh.authorizedKeys.keys = [
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILeICDvqKcsiX7LH08C5biV5cenFsbAOm49dbNP74tUs nixos-vm-deploy"
  ];
}
