import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { detectLanguageId, hasRootMarkers } from "./client";
import { getServersForFile } from "./client-mgmt";
import type { DetectedServer } from "./servers";
import {
  configForTsFlavor,
  detectServers,
  findGatedLintersForFile,
  findServerByExtension,
  getTsServerMemory,
  KNOWN_SERVERS,
  readServerOverrides,
  serverDisplayName,
  serversForFile,
} from "./servers";
import { createState } from "./state";

describe("KNOWN_SERVERS", () => {
  test("has typescript-language-server", () => {
    const ts = KNOWN_SERVERS["typescript-language-server"];
    expect(ts).toBeDefined();
    expect(ts.fileTypes).toContain(".ts");
    expect(ts.fileTypes).toContain(".tsx");
    expect(ts.command).toBe("typescript-language-server");
  });

  test("typescript roots at the project file even past a nearer package.json", () => {
    const ts = KNOWN_SERVERS["typescript-language-server"];
    expect(ts.rootStrategy).toBe("markers");
    expect(ts.rootMarkers).toEqual([["tsconfig.json", "jsconfig.json"], "package.json"]);
  });

  test("has rust-analyzer", () => {
    const rs = KNOWN_SERVERS["rust-analyzer"];
    expect(rs).toBeDefined();
    expect(rs.fileTypes).toContain(".rs");
    expect(rs.rootMarkers).toContain("Cargo.toml");
  });

  test("has nixd", () => {
    const nix = KNOWN_SERVERS.nixd;
    expect(nix).toBeDefined();
    expect(nix.fileTypes).toContain(".nix");
    expect(nix.rootMarkers).toContain("flake.nix");
  });

  test("has gopls", () => {
    const go = KNOWN_SERVERS.gopls;
    expect(go).toBeDefined();
    expect(go.fileTypes).toContain(".go");
    expect(go.command).toBe("gopls");
  });

  test("has pyright", () => {
    const py = KNOWN_SERVERS.pyright;
    expect(py).toBeDefined();
    expect(py.fileTypes).toContain(".py");
    expect(py.command).toBe("pyright-langserver");
  });

  test("has slint-lsp", () => {
    const slint = KNOWN_SERVERS["slint-lsp"];
    expect(slint).toBeDefined();
    expect(slint.fileTypes).toContain(".slint");
    expect(slint.command).toBe("slint-lsp");
    expect(slint.args).toEqual([]);
    expect(slint.rootMarkers).toContain("Cargo.toml");
  });
  test("has oxlint, repo-gated and never lazy-starts", () => {
    const ox = KNOWN_SERVERS.oxlint;
    expect(ox).toBeDefined();
    expect(ox.command).toBe("oxlint");
    expect(ox.args).toEqual(["--lsp"]);
    expect(ox.fileTypes).toContain(".ts");
    expect(ox.fileTypes).toContain(".js");
    for (const m of [".oxlintrc.json", ".oxlintrc.jsonc", "oxlint.config.ts", "oxlint.config.mts"]) {
      expect(ox.rootMarkers).toContain(m);
    }
    expect(ox.allowLazy).toBe(false);
  });

  test("has biome, repo-gated via lsp-proxy and never lazy-starts", () => {
    const b = KNOWN_SERVERS.biome;
    expect(b).toBeDefined();
    expect(b.command).toBe("biome");
    expect(b.args).toEqual(["lsp-proxy"]);
    expect(b.fileTypes).toContain(".ts");
    expect(b.fileTypes).toContain(".js");
    expect(b.fileTypes).toContain(".json");
    expect(b.fileTypes).toContain(".jsonc");
    expect(b.rootMarkers).toContain("biome.json");
    expect(b.rootMarkers).toContain("biome.jsonc");
    expect(b.allowLazy).toBe(false);
  });

  test("ungated servers precede gated linters for a shared extension", () => {
    const detected = [
      { name: "fallow", config: KNOWN_SERVERS.fallow, resolvedCommand: "/usr/bin/fallow-lsp" } as const,
      { name: "css", config: KNOWN_SERVERS.css, resolvedCommand: "/usr/bin/css" } as const,
    ];
    expect(serversForFile("a.css", detected).map((s) => s.name)).toEqual(["css", "fallow"]);
  });

  test("has fallow, repo-gated via fallow-lsp and never lazy-starts", () => {
    const f = KNOWN_SERVERS.fallow;
    expect(f).toBeDefined();
    expect(f.command).toBe("fallow-lsp");
    expect(f.displayName).toBe("fallow");
    expect(f.args).toEqual([]);
    const detected = [{ name: "fallow", config: f, resolvedCommand: "/usr/bin/fallow-lsp" }];
    expect(f.fileTypes.length).toBeGreaterThan(0);
    for (const ext of f.fileTypes) {
      expect(serversForFile(`file${ext}`, detected).map((s) => s.name)).toContain("fallow");
      expect(detectLanguageId(`file${ext}`)).not.toBe("plaintext");
    }
    for (const marker of ["fallow.toml", ".fallow.toml", ".fallowrc.json", ".fallowrc.jsonc", "fallow.config.*"]) {
      expect(f.rootMarkers).toContain(marker);
    }
    expect(f.allowLazy).toBe(false);
    expect(f.initOptions).toBeUndefined();
  });

  test("fallow root markers match plain and glob config files", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-fallow-markers-"));
    try {
      for (const marker of KNOWN_SERVERS.fallow.rootMarkers.flat()) {
        const sample = marker.endsWith("*") ? `${marker.slice(0, -1)}ts` : marker;
        for (const entry of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, entry), { recursive: true, force: true });
        fs.writeFileSync(path.join(tmp, "unrelated.ts"), "");
        expect(hasRootMarkers(tmp, KNOWN_SERVERS.fallow.rootMarkers)).toBe(false);
        fs.writeFileSync(path.join(tmp, sample), "");
        expect(hasRootMarkers(tmp, KNOWN_SERVERS.fallow.rootMarkers)).toBe(true);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("leading-star root markers match a suffix", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-star-markers-"));
    try {
      fs.writeFileSync(path.join(tmp, "unrelated.ts"), "");
      expect(hasRootMarkers(tmp, ["*.csproj"])).toBe(false);
      fs.writeFileSync(path.join(tmp, "app.csproj"), "");
      expect(hasRootMarkers(tmp, ["*.csproj"])).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("serversForFile", () => {
  const mockDetected: DetectedServer[] = [
    {
      name: "typescript-language-server",
      config: KNOWN_SERVERS["typescript-language-server"],
      resolvedCommand: "/usr/bin/tsserver",
    },
    { name: "rust-analyzer", config: KNOWN_SERVERS["rust-analyzer"], resolvedCommand: "/usr/bin/rust-analyzer" },
    { name: "nixd", config: KNOWN_SERVERS.nixd, resolvedCommand: "/usr/bin/nixd" },
  ];

  test("matches .ts files to typescript-language-server", () => {
    const result = serversForFile("src/main.ts", mockDetected);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("typescript-language-server");
  });

  test("matches .tsx files", () => {
    const result = serversForFile("components/App.tsx", mockDetected);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("typescript-language-server");
  });

  test("matches .rs files to rust-analyzer", () => {
    const result = serversForFile("src/main.rs", mockDetected);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("rust-analyzer");
  });

  test("matches .nix files to nixd", () => {
    const result = serversForFile("flake.nix", mockDetected);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("nixd");
  });

  test("returns empty for unknown extensions", () => {
    const result = serversForFile("data.csv", mockDetected);
    expect(result).toHaveLength(0);
  });

  test("matches .jsx and .mjs", () => {
    expect(serversForFile("app.jsx", mockDetected)).toHaveLength(1);
    expect(serversForFile("utils.mjs", mockDetected)).toHaveLength(1);
  });
});

describe("getTsServerMemory", () => {
  test("returns at least 4096", () => {
    expect(getTsServerMemory()).toBeGreaterThanOrEqual(4096);
  });

  test("returns roughly 1/8 of system memory", () => {
    const systemMB = Math.floor(os.totalmem() / (1024 * 1024));
    const expected = Math.max(4096, Math.floor(systemMB / 8));
    expect(getTsServerMemory()).toBe(expected);
  });

  test("is used in typescript-language-server config", () => {
    const ts = KNOWN_SERVERS["typescript-language-server"];
    expect(ts.initOptions?.maxTsServerMemory).toBe(getTsServerMemory());
  });
});

describe("findServerByExtension", () => {
  // Uses real PATH so results depend on what's installed,
  // but we can test the matching logic with a cwd that has no local bins.

  test("finds typescript-language-server for .ts files", () => {
    const result = findServerByExtension("src/index.ts", "/tmp");
    // Will be non-null only if typescript-language-server is on PATH
    if (result) {
      expect(result.name).toBe("typescript-language-server");
      expect(result.config.fileTypes).toContain(".ts");
    }
  });

  test("finds nixd for .nix files", () => {
    const result = findServerByExtension("flake.nix", "/tmp");
    if (result) {
      expect(result.name).toBe("nixd");
    }
  });

  test("returns null for unknown extensions", () => {
    const result = findServerByExtension("data.csv", "/tmp");
    expect(result).toBeNull();
  });

  test("prefers an ungated server over a gated linter for lazy detection", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-lazy-order-"));
    const oldPath = process.env.PATH;
    try {
      const bin = path.join(tmp, "bin");
      const project = path.join(tmp, "project");
      fs.mkdirSync(bin);
      fs.mkdirSync(project);
      for (const name of ["vscode-css-language-server", "fallow-lsp"]) {
        fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
      }
      fs.writeFileSync(path.join(project, "fallow.toml"), "");
      const file = path.join(project, "a.css");
      fs.writeFileSync(file, "");
      process.env.PATH = `${bin}:${oldPath ?? ""}`;
      expect(findServerByExtension(file, project)?.name).toBe("css");
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("server ordering across detection paths", () => {
  test("detectServers orders ungated before gated", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-detect-order-"));
    const oldPath = process.env.PATH;
    try {
      const bin = path.join(tmp, "bin");
      const project = path.join(tmp, "project");
      fs.mkdirSync(bin);
      fs.mkdirSync(path.join(project, ".git"), { recursive: true });
      for (const name of ["vscode-css-language-server", "fallow-lsp"]) {
        fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
      }
      fs.writeFileSync(path.join(project, "fallow.toml"), "");
      process.env.PATH = `${bin}:${oldPath ?? ""}`;
      const names = detectServers(project).map((s) => s.name);
      expect(names.filter((name) => name === "css" || name === "fallow")).toEqual(["css", "fallow"]);
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("path overrides keep ungated servers before gated linters", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-override-order-"));
    try {
      fs.mkdirSync(path.join(tmp, ".lsp"));
      fs.writeFileSync(path.join(tmp, ".lsp", "config.json"), JSON.stringify({ paths: { "**/*.sass": "css" } }));
      const state = createState({ notify: () => {}, setStatus: () => {} });
      state.currentCwd = tmp;
      state.detectedServers = [
        { name: "fallow", config: KNOWN_SERVERS.fallow, resolvedCommand: "/usr/bin/fallow-lsp" },
        { name: "css", config: KNOWN_SERVERS.css, resolvedCommand: "/usr/bin/css" },
      ];
      const names = getServersForFile(state, path.join(tmp, "a.sass")).map((s) => s.name);
      expect(names).toEqual(["css", "fallow"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("findGatedLintersForFile", () => {
  test("oxlint fires only when a marker is up-tree from the file", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-gated-"));
    try {
      fs.mkdirSync(path.join(tmp, "src"));
      const file = path.join(tmp, "src", "bad.ts");
      fs.writeFileSync(file, "");
      // no marker anywhere → must not fire
      expect(findGatedLintersForFile(file, tmp)).toHaveLength(0);
      // marker at the tree root → oxlint becomes eligible
      fs.writeFileSync(path.join(tmp, ".oxlintrc.json"), "{}");
      const gated = findGatedLintersForFile(file, tmp);
      if (gated.length > 0) expect(gated[0].name).toBe("oxlint");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
  test("enabled override without a marker also unlocks a gated linter", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-gated-"));
    try {
      fs.writeFileSync(path.join(tmp, "bad.ts"), "");
      fs.mkdirSync(path.join(tmp, ".lsp"));
      fs.writeFileSync(path.join(tmp, ".lsp", "servers.json"), JSON.stringify({ enabled: ["oxlint"] }));
      const gated = findGatedLintersForFile(path.join(tmp, "bad.ts"), tmp);
      if (gated.length > 0) expect(gated[0].name).toBe("oxlint");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
  test("disabled suppresses even with an enabled override", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-gated-"));
    try {
      fs.writeFileSync(path.join(tmp, ".oxlintrc.json"), "{}");
      fs.mkdirSync(path.join(tmp, ".lsp"));
      fs.writeFileSync(path.join(tmp, ".lsp", "servers.json"), JSON.stringify({ disabled: ["oxlint"] }));
      expect(findGatedLintersForFile(path.join(tmp, "bad.ts"), tmp)).toHaveLength(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
describe("readServerOverrides", () => {
  test("parses enabled + disabled; missing file = both empty", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-srv-"));
    try {
      const empty = { enabled: new Set<string>(), disabled: new Set<string>() };
      expect(readServerOverrides(tmp)).toEqual(empty);
      fs.mkdirSync(path.join(tmp, ".lsp"));
      fs.writeFileSync(
        path.join(tmp, ".lsp", "servers.json"),
        JSON.stringify({ enabled: ["oxlint"], disabled: ["nixd", "bashls"], ignored: 1 }),
      );
      expect(readServerOverrides(tmp)).toEqual({
        enabled: new Set(["oxlint"]),
        disabled: new Set(["nixd", "bashls"]),
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("configForTsFlavor", () => {
  const base = KNOWN_SERVERS["typescript-language-server"];

  test("ts7 swaps in the native tsc --lsp command, keeping fileTypes/rootMarkers/initOptions", () => {
    const cfg = configForTsFlavor(base, "ts7");
    expect(cfg.command).toBe("tsc");
    expect(cfg.args).toEqual(["--lsp", "--stdio"]);
    expect(cfg.fileTypes).toBe(base.fileTypes);
    expect(cfg.rootMarkers).toBe(base.rootMarkers);
    expect(cfg.initOptions).toBe(base.initOptions);
  });

  test("ts-classic keeps the typescript-language-server wrapper unchanged", () => {
    const cfg = configForTsFlavor(base, "ts-classic");
    expect(cfg).toBe(base);
  });
});

describe("serverDisplayName", () => {
  test("declared displayName wins; unknown keys pass through", () => {
    expect(serverDisplayName("typescript-language-server")).toBe("ts");
    expect(serverDisplayName("lua-language-server")).toBe("lua-ls");
    expect(serverDisplayName("rust-analyzer")).toBe("rust-analyzer");
    expect(serverDisplayName("anything-else")).toBe("anything-else");
  });

  test("configForTsFlavor preserves displayName", () => {
    const cfg = configForTsFlavor(KNOWN_SERVERS["typescript-language-server"], "ts7");
    expect(cfg.displayName).toBe("ts");
  });
});
