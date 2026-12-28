# KDE PowerDevil power profiles and logind lid policy.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.desktop.power;

  actionValues = {
    none = 0;
    sleep = 1;
    hibernate = 2;
    shutdown = 8;
    prompt-logout = 16;
    lock-screen = 32;
    turn-off-screen = 64;
    toggle-screen = 128;
  };
  autoSuspendActionType = lib.types.enum [
    "none"
    "sleep"
    "hibernate"
    "shutdown"
  ];
  lidActionType = lib.types.enum [
    "none"
    "sleep"
    "hibernate"
    "shutdown"
    "lock-screen"
    "turn-off-screen"
  ];
  powerButtonActionType = lib.types.enum (builtins.attrNames actionValues);

  mkProfileType =
    defaults:
    lib.types.submodule {
      options = {
        autoSuspendAction = lib.mkOption {
          type = autoSuspendActionType;
          default = defaults.autoSuspendAction;
          description = "Action taken after the idle timeout.";
        };
        autoSuspendTimeoutSec = lib.mkOption {
          type = lib.types.ints.positive;
          default = defaults.autoSuspendTimeoutSec;
          description = "Idle seconds before the auto-suspend action.";
        };
        lidAction = lib.mkOption {
          type = lidActionType;
          default = defaults.lidAction;
          description = "Action taken when the lid closes.";
        };
        powerButtonAction = lib.mkOption {
          type = powerButtonActionType;
          default = defaults.powerButtonAction;
          description = "Action taken when the power button is pressed.";
        };
      };
    };

  profiles = {
    AC = cfg.defaults.ac;
    Battery = cfg.defaults.battery;
    LowBattery = cfg.defaults.lowBattery;
  };

  valueOf = action: toString actionValues.${action};
  profileEntry = name: profile: ''
    [${name}][SuspendAndShutdown]
    AutoSuspendAction=${valueOf profile.autoSuspendAction}
    AutoSuspendIdleTimeoutSec=${toString profile.autoSuspendTimeoutSec}
    LidAction=${valueOf profile.lidAction}
    PowerButtonAction=${valueOf profile.powerButtonAction}
  '';

  powerdevilrc = pkgs.writeText "powerdevilrc" (
    lib.concatStrings (
      map (name: profileEntry name profiles.${name}) [
        "AC"
        "Battery"
        "LowBattery"
      ]
    )
    + ''
      [BatteryManagement]
      BatteryLowLevel=${toString cfg.batteryLowLevel}
      BatteryCriticalLevel=${toString cfg.batteryCriticalLevel}
      BatteryCriticalAction=${valueOf cfg.batteryCriticalAction}

      [LowBattery][Display]
      UseProfileSpecificDisplayBrightness=true
      DisplayBrightness=${toString cfg.defaults.lowBatteryDisplayBrightness}
    ''
  );

  # Logind mirrors the sleep, hibernate, shutdown and lock-screen actions.
  # Prompt-logout, turn-off-screen and toggle-screen have no logind equivalent
  # and fall back to ignore; PowerDevil handles them in Plasma.
  logindAction =
    action:
    {
      none = "ignore";
      sleep = "suspend";
      hibernate = "hibernate";
      shutdown = "poweroff";
      lock-screen = "lock";
    }
    .${action} or "ignore";
in
{
  options.desktop.power = {
    defaults = {
      ac = lib.mkOption {
        type = mkProfileType {
          autoSuspendAction = "sleep";
          autoSuspendTimeoutSec = 900;
          lidAction = "sleep";
          powerButtonAction = "sleep";
        };
        default = { };
        description = "Settings for the AC profile.";
      };
      battery = lib.mkOption {
        type = mkProfileType {
          autoSuspendAction = "sleep";
          autoSuspendTimeoutSec = 300;
          lidAction = "sleep";
          powerButtonAction = "sleep";
        };
        default = { };
        description = "Settings for the Battery profile.";
      };
      lowBattery = lib.mkOption {
        type = mkProfileType {
          autoSuspendAction = "sleep";
          autoSuspendTimeoutSec = 300;
          lidAction = "sleep";
          powerButtonAction = "sleep";
        };
        default = { };
        description = "Settings for the LowBattery profile.";
      };
      lowBatteryDisplayBrightness = lib.mkOption {
        type = lib.types.ints.between 0 100;
        default = 60;
        description = "Panel brightness percentage on the LowBattery profile.";
      };
    };

    batteryLowLevel = lib.mkOption {
      type = lib.types.ints.between 0 100;
      default = 10;
      description = "Battery percentage at which the LowBattery profile starts.";
    };

    batteryCriticalLevel = lib.mkOption {
      type = lib.types.ints.between 0 100;
      default = 5;
      description = "Battery percentage at which the critical battery action runs.";
    };

    batteryCriticalAction = lib.mkOption {
      type = autoSuspendActionType;
      default = "sleep";
      description = "Action taken at the critical battery level.";
    };

    batteryChargeLimit = lib.mkOption {
      type = lib.types.nullOr (lib.types.ints.between 0 100);
      default = 80;
      description = "Maximum charge percentage for Apple Silicon macsmc-battery; null disables the rule.";
    };
  };

  config = lib.mkMerge [
    {
      environment.etc."xdg/powerdevilrc".source = powerdevilrc;

      services.logind.settings.Login = {
        HandleLidSwitch = logindAction cfg.defaults.battery.lidAction;
        HandleLidSwitchExternalPower = logindAction cfg.defaults.ac.lidAction;
        HandleLidSwitchDocked = logindAction cfg.defaults.ac.lidAction;
        HandlePowerKey = logindAction cfg.defaults.ac.powerButtonAction;
      };
    }

    (lib.mkIf (cfg.batteryChargeLimit != null) {
      services.udev.extraRules = ''
        SUBSYSTEM=="power_supply", KERNEL=="macsmc-battery", ATTR{charge_control_end_threshold}="${toString cfg.batteryChargeLimit}"
      '';
    })
  ];
}
