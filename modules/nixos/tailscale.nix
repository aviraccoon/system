# Tailscale connectivity: daemon, UDP firewall port and trusted tailnet interface.
{ ... }:
{
  services.tailscale = {
    enable = true;
    openFirewall = true;
  };
  networking.firewall.trustedInterfaces = [ "tailscale0" ];
}
