# Herdr app mods and layout, symlinked to the repo sources; restart Herdr to load edits.
{ config, lib, ... }:
{
  config = lib.mkIf config.my.herdr.enable {
    home.file = {
      ".config/herdr-app/mods/journal".source =
        config.lib.file.mkOutOfStoreSymlink "${config.home.homeDirectory}/system/config/herdr/mods/journal";
      ".config/herdr-app/mods/journal-toggle".source =
        config.lib.file.mkOutOfStoreSymlink "${config.home.homeDirectory}/system/config/herdr/mods/journal-toggle";
      ".config/herdr-app/layouts/junk.json".source =
        config.lib.file.mkOutOfStoreSymlink "${config.home.homeDirectory}/system/config/herdr/layouts/junk.json";
    };
  };
}
