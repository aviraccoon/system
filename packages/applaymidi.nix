# APPlayMIDI - macOS MIDI file player
# https://github.com/benwiggy/applaymidi
{
  lib,
  stdenvNoCC,
  fetchurl,
  unzip,
}:

stdenvNoCC.mkDerivation rec {
  pname = "applaymidi";
  version = "1.21";

  src = fetchurl {
    url = "https://github.com/benwiggy/APPlayMIDI/releases/download/v${version}/APPlayMIDI.app.zip";
    sha256 = "0qnbzilnh3ljbndwppckh304hp7h1gg1q6f06ghpz04hw0n032xr";
  };

  nativeBuildInputs = [ unzip ];

  sourceRoot = ".";

  installPhase = ''
    runHook preInstall
    mkdir -p $out/Applications
    cp -r APPlayMIDI.app $out/Applications/
    runHook postInstall
  '';

  meta = with lib; {
    description = "Lightweight macOS MIDI file player";
    homepage = "https://github.com/benwiggy/applaymidi";
    license = licenses.mit;
    platforms = platforms.darwin;
    maintainers = [ ];
  };
}
