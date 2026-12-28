# Pandaemonium KDE hardware input.
{ ... }:
{
  hm.programs.plasma.input = {
    keyboard = {
      model = "applealu_iso";
      layouts = [
        { layout = "us"; }
        {
          layout = "cz";
          variant = "qwerty";
        }
      ];
    };
    touchpads = [
      {
        name = "Apple SPI Trackpad";
        vendorId = "5ac";
        productId = "341";
        naturalScroll = false;
      }
    ];
  };
}
