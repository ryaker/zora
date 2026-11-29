/**
 * `zora-agent browser login [url]` — #298.
 *
 * Zora never types passwords (credential_entry is on the never list), so the
 * way Zora gets into a site that needs an account is Rich signing in himself,
 * once, in a visible window on Zora's own profile. The cookies stay in that
 * profile (`~/.zora/browser/profile` by default); his everyday Chrome is never
 * touched, and Zora is signed in to exactly the sites he chose.
 */

import type { Command } from 'commander';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { launchPersistent, resolveBrowserConfig } from '../tools/browser/browser-session.js';
import type { BrowserConfig } from '../types.js';

function readBrowserConfig(configDir: string): BrowserConfig | undefined {
  const file = path.join(configDir, 'config.toml');
  try {
    const raw = parseToml(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    return raw['browser'] as BrowserConfig | undefined;
  } catch {
    return undefined;
  }
}

export function registerBrowserCommands(program: Command, configDir: string): void {
  const browser = program.command('browser').description("Zora's own browser (its profile and sign-ins)");

  browser
    .command('login [url]')
    .description("Open Zora's browser in a window so you can sign in to a site for Zora. Close the window when done.")
    .action(async (url?: string) => {
      const cfg = resolveBrowserConfig(readBrowserConfig(configDir));
      let context;
      try {
        context = await launchPersistent(cfg, false);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
        return;
      }
      const page = context.pages()[0] ?? await context.newPage();
      if (url) {
        const target = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
        await page.goto(target).catch((err: unknown) => console.error(`Could not open ${target}: ${String(err)}`));
      }
      console.log(`Zora's browser is open (profile: ${cfg.profileDir}).`);
      console.log('Sign in to the sites you want Zora to use, then close the window.');
      console.log('Zora will ask you before it posts, sends, buys or changes anything on them.');
      await new Promise<void>((resolve) => context.on('close', () => resolve()));
      console.log('Saved. Zora can use those sign-ins now.');
    });
}
