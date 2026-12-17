export const CURRENT_STRICT_BUNDLE_MANIFEST_GENERATION = 2 as const;

export const CURRENT_STRICT_BUNDLE_MANIFEST_FILE =
  `manifest.v${CURRENT_STRICT_BUNDLE_MANIFEST_GENERATION}.json` as const;

export const SUCCESSION_CAPABILITY_VERSION = 'v1' as const;
export const SUCCESSION_CAPABILITIES_FILE = `succession-capabilities.${SUCCESSION_CAPABILITY_VERSION}.json` as const;

/**
 * The CLI bundle's file name inside the bundle directory. Extensionless so the bundle directory can
 * sit on PATH and the file answers as the `coral-cli` command itself.
 */
export const CLI_BUNDLE_FILE = 'coral-cli' as const;

/** Windows shells search PATHEXT. Both run the same adjacent Node CLI. */
export const WINDOWS_CLI_LAUNCHER = `${CLI_BUNDLE_FILE}.cmd` as const;

/**
 * A byte-identical copy of {@link CLI_BUNDLE_FILE}. Builds through 0.10.x validate and launch the CLI of a
 * newer bundle under this name; without it they refuse the handoff and re-publish their own store
 * selection over the newer build's. Remove at 0.11.0 — docs/todo/legacy-cli-bundle-name.md.
 */
export const LEGACY_CLI_BUNDLE_FILE = 'coral-cli.cjs' as const;
