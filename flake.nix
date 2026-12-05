{
  description = "twitter-annoyances dev tools";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      systems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      # Firefox comes from the system: dev/firefox.mjs runs
      # /Applications/Firefox.app, or $FIREFOX.
      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShellNoCC {
          packages = with pkgs; [
            nodejs_24 # dev/*.mjs, npx for the Playwright MCP servers
            git # 2.54+ for the config-based version-bump hook
            gh
            kubectl # dev/mitmproxy-sync.mjs
          ];
        };
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt);
    };
}
