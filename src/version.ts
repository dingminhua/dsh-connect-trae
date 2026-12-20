/**
 * The plugin build version, shared by the Host and Client halves.
 *
 * The Client bundle can hot-reload from disk while the Host process keeps the
 * module it loaded at startup. In that state the card may show a new
 * `lastCatalog` while conversations still use the old in-memory catalog. The
 * usage document carries this Host-side constant so the Client can detect the
 * split and tell the user to restart instead of silently disagreeing (#131).
 *
 * `tests/version.spec.ts` pins this value to package.json.
 */
export const PLUGIN_VERSION = '4.19.25'
