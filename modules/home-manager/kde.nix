# KDE Plasma user configuration.
{
  config,
  lib,
  plasma-manager,
  ...
}:
{
  imports = [ plasma-manager.homeModules.plasma-manager ];

  config = lib.mkIf config.my.kde.enable {
    programs.plasma = {
      enable = true;
      overrideConfig = true;

      # Light/dark global themes follow the day cycle. Leave individual theme,
      # icon and cursor options unset so the switcher owns them.
      configFile."kdeglobals"."KDE".AutomaticLookAndFeel = true;
    };
  };
}
