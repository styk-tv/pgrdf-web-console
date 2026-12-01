// The entry point: read the settings, open the core, listen.

import path from 'node:path';
import { ConfigError, CORE, openCore, readConfig } from '../core/index.ts';
import { createConsoleServer } from './http.ts';
import { readServerSettings, SettingsError } from './settings.ts';

const say = (line: string) => process.stderr.write(`[console] ${line}\n`);

try {
  const config = readConfig(process.env);
  const settings = readServerSettings(process.env, config.posture);
  const core = openCore(config);
  const app = createConsoleServer({
    core,
    uiDir: path.resolve(import.meta.dirname, '..', 'ui'),
    allowedHosts: settings.allowedHosts,
    shapeAutoMaxTriples: settings.shapeAutoMaxTriples,
  });

  app.server.listen(settings.port, settings.host, () => {
    const at = settings.host.includes(':') ? `[${settings.host}]` : settings.host;
    say(`${CORE.name} ${CORE.version} · door ${config.door} · ${config.posture} · http://${at}:${settings.port}/`);
    // Say at once what this door faces. The server stays up either way: the page shows the same.
    void core.identity().then((id) => {
      if (id.outcome !== 'result') return say(`database: ${id.message}`);
      const { engine, role, floor } = id.data;
      say(`database: pgRDF ${engine.version} (${engine.citable ? 'citable' : 'NOT CITABLE'}) · role ${role.connected_as} ${role.verdict}`
        + (floor.met ? '' : ` · the graph list and the glance need pgRDF ${floor.required} and are refused; the tools run`));
    });
  });

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void app.close().then(() => core.close()).finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (e) {
  if (e instanceof ConfigError || e instanceof SettingsError) {
    say(`refusing to start: ${e.message}`);
    process.exit(2);
  }
  throw e;
}
