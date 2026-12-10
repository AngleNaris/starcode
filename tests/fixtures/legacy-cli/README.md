# starcode 0.3.18 CLI fixture

`starcode-0.3.18.tgz` is an offline derived fixture for the black-box V2
compatibility contract. Its package, CLI, state directory and environment
branding have been normalized for Starcode. It is not a claim that this
name/version was published. Source licensing remains inside the archive.

- The pinned SHA-512 is in `legacy-cli-compatibility-contracts.test.ts`.
- The contract preserves the legacy layout/version refusal behavior.

Verify the pinned local fixture rather than replacing it from a registry.

Do not replace this fixture with a root dev dependency alias. npm exposes the
aliased package's `starcode` binary in `node_modules/.bin`, which would make
repository commands run the legacy CLI instead of the current build.
