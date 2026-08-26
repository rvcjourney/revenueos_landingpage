// Pulled out of server.js for the same reason as distSnapshot.js — testable
// in isolation, since server.js's app.listen() is an import-time side effect.
import fs from 'node:fs/promises';
import { fileExists } from './distSnapshot.js';

export async function reloadCaddy(caddyAdminUrl, caddyMainConfigPath) {
  const mainConfig = await fs.readFile(caddyMainConfigPath, 'utf8');
  const res = await fetch(`${caddyAdminUrl}/load`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/caddyfile', 'Origin': caddyAdminUrl },
    body: mainConfig,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Caddy reload failed: HTTP ${res.status} ${text}`);
  }
}

// Writes the new per-site snippet and reloads. Caddy's own config load is
// atomic (an invalid new config is rejected and the old one keeps running
// untouched) — but the snippet FILE we just wrote would still be sitting on
// disk, and the next unrelated site's deploy sends the whole merged
// Caddyfile on its own reload, which would pick up and retry this orphaned/
// invalid snippet too. So on a reload failure, restore whatever snippet (or
// lack of one) existed before, keeping the on-disk config set consistent
// with what Caddy is actually running.
export async function writeSiteConfigAndReload(log, snippetPath, configText, caddyAdminUrl, caddyMainConfigPath) {
  const backupPath = `${snippetPath}.bak`;
  const hadPrevious = await fileExists(snippetPath);
  if (hadPrevious) await fs.copyFile(snippetPath, backupPath);

  await fs.writeFile(snippetPath, configText);

  try {
    await reloadCaddy(caddyAdminUrl, caddyMainConfigPath);
  } catch (err) {
    log(`caddy reload failed (${err.message}) — restoring previous config state`);
    if (hadPrevious) {
      await fs.copyFile(backupPath, snippetPath);
    } else {
      await fs.rm(snippetPath, { force: true });
    }
    throw err;
  } finally {
    if (hadPrevious) await fs.rm(backupPath, { force: true }).catch(() => {});
  }
}
