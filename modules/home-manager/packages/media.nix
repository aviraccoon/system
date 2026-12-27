# Media, document and audio tooling
{
  config,
  lib,
  pkgs,
  pkgs-unstable,
  ...
}:
{
  config = lib.mkIf config.my.media.enable {
    home.packages =
      (with pkgs; [
        chromaprint # Audio fingerprinting
        cmus # Terminal music player
        csvlens # CSV viewer TUI
        ffmpeg # Video processing
        flac # FLAC encoder/decoder
        fluidsynth # SoundFont synthesizer
        fontforge # Font editor
        gifsicle # GIF optimizer
        graphviz # DOT diagrams to images
        jpegoptim # JPEG optimizer
        lame # MP3 encoder
        libavif # AVIF encoder/decoder
        libheif # HEIF/HEIC encoder/decoder
        libjxl # JPEG XL encoder/decoder
        libwebp # WebP tools (cwebp, dwebp)
        # lilypond - music notation, build fails on darwin
        mediainfo # Media file metadata
        mermaid-cli # Diagrams as code
        optipng # PNG optimizer
        opus-tools # Opus encoder/decoder
        plantuml # UML diagrams
        pngquant # PNG compressor
        qpdf # PDF manipulation
        svgo # SVG optimizer
        timidity # MIDI player
        woff2 # WOFF2 font converter
      ])
      ++ (with pkgs-unstable; [
        abcmidi # ABC notation to MIDI
        catdoc # Extract text from .doc files
        # csvkit - CSV tools, broken in 25.11 (agate test failure)
        djvulibre # DjVu document tools
        exiftool # Image metadata editor
        furnace # Multi-system chiptune tracker
        imagemagick # Image processing
        oxipng # PNG optimizer (multithreaded)
        pandoc # Markdown to PDF converter
        poppler-utils # PDF CLI tools (pdftotext, pdfinfo, pdftoppm)
        sc-im # Vim-like TUI spreadsheet editor
        typst # Modern typesetting system (Markdown/LaTeX alternative for PDF)
        visidata # TUI spreadsheet/data viewer (xlsx, csv, json, sqlite)
        xlsx2csv # Convert xlsx to csv
        # yt-dlp - in Homebrew (updates frequently, prebuilt bottles)
      ]);
  };
}
