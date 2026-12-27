# Game engines and libraries, Quake data and mapping tools
{
  config,
  lib,
  pkgs,
  ...
}:
let
  isDarwin = pkgs.stdenvNoCC.hostPlatform.isDarwin;
  librequake = pkgs.callPackage ../../../packages/librequake.nix { };
in
{
  config = lib.mkIf config.my.games.enable {
    home.packages =
      (with pkgs; [
        assimp # 3D model importer
        glfw # OpenGL windowing
        love # LÖVE 2D game framework
        openal # 3D audio library
        raylib # Game programming library
        SDL2 # Game dev library
        # sfml - multimedia library, no darwin (miniaudio dep)
        # sfxr - retro sound effect generator, no darwin (miniaudio dep)
        # quakespasm - nixpkgs SDL2 is sdl2-compat (SDL3 shim), doesn't work. Using vkQuake .app instead.
      ])
      ++ lib.optionals isDarwin [
        (pkgs.callPackage ../../../packages/ericw-tools.nix { }) # Quake map compiling (qbsp, vis, light)
      ];

    # QuakeSpasm game data
    home.file.".quakespasm/id1".source = "${librequake}/share/quake/id1";

    # Create writable directories needed by managed tools
    home.activation.createQuakeSpasmDirs = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      mkdir -p "$HOME/.quakespasm/custom/maps"
    '';
  };
}
