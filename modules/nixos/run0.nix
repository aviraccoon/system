# run0 authentication through the desktop polkit dialog, without auth caching.
{ ... }:
{
  security.run0.enable = true;

  # The systemd manage-units policy defaults to auth_admin_keep, caching every
  # run0 call and other unit-management checks by wheel users for five
  # minutes; AUTH_ADMIN requires authentication each time.
  security.polkit.extraConfig = ''
    polkit.addRule(function(action, subject) {
      if (action.id == "org.freedesktop.systemd1.manage-units" && subject.isInGroup("wheel")) {
        return polkit.Result.AUTH_ADMIN;
      }
    });
  '';
}
