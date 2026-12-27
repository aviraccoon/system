# Forepaw stable package and local-dev wrapper
{
  config,
  lib,
  pkgs,
  forepawStable,
  ...
}:
let
  forepaw-stable = pkgs.runCommand "forepaw-stable-${forepawStable.version}" { } ''
    mkdir -p $out/bin
    ln -s ${forepawStable}/bin/forepaw $out/bin/forepaw-stable
  '';

  forepaw-wrapper-script = pkgs.writeShellApplication {
    name = "forepaw";
    text = builtins.readFile ./forepaw-wrapper.sh;
  };

  forepaw-wrapper =
    pkgs.runCommand "forepaw-wrapper"
      {
        nativeBuildInputs = [ pkgs.makeWrapper ];
      }
      ''
        mkdir -p "$out/bin"
        makeWrapper ${forepaw-wrapper-script}/bin/forepaw "$out/bin/forepaw" \
          --set-default FOREPAW_STABLE ${lib.escapeShellArg "${forepaw-stable}/bin/forepaw-stable"}

        export HOME=$PWD/home
        mkdir -p "$HOME" "$PWD/stubs"
        cat > "$PWD/stubs/stable" <<'EOF'
        #!${pkgs.bash}/bin/bash
        printf 'stable'
        printf '[%s]' "$@"
        echo
        EOF
        cat > "$PWD/stubs/release" <<'EOF'
        #!${pkgs.bash}/bin/bash
        printf 'release'
        printf '[%s]' "$@"
        echo
        EOF
        cat > "$PWD/stubs/debug" <<'EOF'
        #!${pkgs.bash}/bin/bash
        printf 'debug'
        printf '[%s]' "$@"
        echo
        EOF
        cp "$PWD/stubs/stable" "$PWD/stubs/forepaw-stable"
        chmod +x "$PWD/stubs/stable" "$PWD/stubs/forepaw-stable" "$PWD/stubs/release" "$PWD/stubs/debug"

        # With FOREPAW_STABLE unset, fall back to the configured forepaw-stable.
        [ "$(env -u FOREPAW_STABLE "$out/bin/forepaw" --version)" = "$(${lib.escapeShellArg "${forepawStable}/bin/forepaw"} --version)" ]

        # The script itself falls back to forepaw-stable on PATH.
        [ "$(env -u FOREPAW_STABLE PATH="$PWD/stubs:$PATH" ${lib.escapeShellArg "${forepaw-wrapper-script}/bin/forepaw"} x)" = "stable[x]" ]

        # Neither local build exists: fall back to FOREPAW_STABLE/forepaw-stable.
        [ "$(FOREPAW_STABLE="$PWD/stubs/stable" "$out/bin/forepaw" a "b c")" = "stable[a][b c]" ]

        # Release only: run it.
        mkdir -p "$HOME/dev/personal/forepaw/target/release"
        cp "$PWD/stubs/release" "$HOME/dev/personal/forepaw/target/release/forepaw"
        [ "$(FOREPAW_STABLE="$PWD/stubs/stable" "$out/bin/forepaw" x)" = "release[x]" ]

        # Debug beats release.
        mkdir -p "$HOME/dev/personal/forepaw/target/debug"
        cp "$PWD/stubs/debug" "$HOME/dev/personal/forepaw/target/debug/forepaw"
        [ "$(FOREPAW_STABLE="$PWD/stubs/stable" "$out/bin/forepaw" x)" = "debug[x]" ]

        # A non-executable debug build is ignored.
        chmod -x "$HOME/dev/personal/forepaw/target/debug/forepaw"
        [ "$(FOREPAW_STABLE="$PWD/stubs/stable" "$out/bin/forepaw" x)" = "release[x]" ]
      '';
in
{
  config = lib.mkIf config.my.forepaw.enable {
    home.packages = [
      forepaw-stable
      forepaw-wrapper
    ];
  };
}
