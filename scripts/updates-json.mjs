#!/usr/bin/env node
/**
 * Writes the Firefox update manifest for a release. Installed copies find it through
 * browser_specific_settings.gecko.update_url (…/releases/latest/download/updates.json) and install
 * the version it names, from that release's download link.
 *
 * Used by .github/workflows/release.yml. Not part of the add-on: src/ still ships as written.
 *
 * Usage: node scripts/updates-json.mjs <version> <signed .xpi> > updates.json
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const ADDON_ID = 'soundcloud-custom-feed@fabianheck';
const REPO = 'fab0l1n/soundcloud-custom-feed';
const NAME = 'soundcloud-custom-feed';

const [version, xpi] = process.argv.slice(2);
if (!version || !xpi) {
  console.error('Usage: node scripts/updates-json.mjs <version> <signed .xpi>');
  process.exit(1);
}
if (!/^\d+(\.\d+)*$/.test(version)) {
  console.error(`Not a version: ${version}`);
  process.exit(1);
}

const hash = createHash('sha256').update(readFileSync(xpi)).digest('hex');
const manifest = {
  addons: {
    [ADDON_ID]: {
      updates: [
        {
          version,
          // Versioned link, so it always matches the version named here.
          update_link: `https://github.com/${REPO}/releases/download/v${version}/${NAME}-${version}.xpi`,
          update_hash: `sha256:${hash}`,
        },
      ],
    },
  },
};
process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
