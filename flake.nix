{
  description = "ghostty-web - Web terminal using Ghostty's VT100 parser via WASM";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs { inherit system; };
        vt = builtins.fromJSON (builtins.readFile ./ghostty-build.json);
        wasm = pkgs.fetchurl {
          url = "https://release.files.ghostty.org/libghostty-vt/${vt.version}/ghostty-vt-${vt.version}-small.wasm";
          sha256 = vt.wasmSha256;
        };
      in {
        devShells.default = pkgs.mkShell {
          buildInputs = [
            pkgs.bun
            pkgs.nodejs_22
            pkgs.git
          ];
        };

        packages.default = pkgs.stdenv.mkDerivation {
          pname = "ghostty-web";
          version = "0.5.0-rc.0"; # x-release-please-version

          src = ./.;

          nativeBuildInputs = [ pkgs.bun pkgs.nodejs_22 pkgs.git ];

          buildPhase = ''
            export HOME=$TMPDIR
            cp ${wasm} ghostty-vt.wasm
            bun install --frozen-lockfile
            bun run build
          '';

          installPhase = ''
            mkdir -p $out
            cp -r dist/* $out/
          '';
        };
      }
    );
}
