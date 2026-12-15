const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { pathToFileURL } = require('node:url');

async function availablePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

test('settings validation and failed schedule saves preserve persisted state', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mafia-server-test-'));
  fs.writeFileSync(path.join(directory, '.discord-prefs.json'), JSON.stringify({ settings: { warnings: ['invalid'] } }));
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const loader = pathToFileURL(require.resolve('tsx')).href;
  const serverFile = path.resolve(__dirname, '..', 'server.ts');
  const child = spawn(process.execPath, ['--import', loader, serverFile], {
    cwd: directory,
    env: { ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), DISCORD_TOKEN: '', DISCORD_VOICE_CHANNEL_ID: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const post = (endpoint, body) => fetch(`${base}${endpoint}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });

  try {
    const deadline = Date.now() + 20000;
    for (;;) {
      try {
        if ((await fetch(`${base}/api/version`)).ok) break;
      } catch (error) {
        if (child.exitCode !== null || Date.now() >= deadline) throw new Error(`Test server failed to start: ${output}`);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }

    const before = await (await fetch(`${base}/api/settings`)).json();
    assert.equal((await (await fetch(`${base}/api/discord/status`)).json()).defaultVoiceChannelConfigured, false);
    assert.deepEqual(before.warnings, [30, 15, 5, 1]);
    for (const warnings of [[1, 1], [0], [-1], [1.5], ['5'], 'invalid']) {
      assert.equal((await post('/api/settings', { warnings })).status, 400);
    }
    assert.deepEqual((await (await fetch(`${base}/api/settings`)).json()).warnings, before.warnings);
    assert.equal((await post('/api/settings', { warnings: [5, 1] })).status, 200);

    const original = await (await fetch(`${base}/api/schedule`)).json();
    const prefs = path.join(directory, '.discord-prefs.json');
    fs.unlinkSync(prefs);
    fs.mkdirSync(prefs);
    const updated = [...original, { id: 'one', name: 'New event', time: '12:00', enabled: true, channelIds: ['channel-one'] }];
    const unassigned = [{ id: 'one', name: 'New event', time: '12:00', enabled: true }];
    assert.equal((await post('/api/schedule', { events: unassigned })).status, 400);
    assert.equal((await post('/api/schedule', { events: updated })).status, 500);
    assert.deepEqual(await (await fetch(`${base}/api/schedule`)).json(), original);
    fs.rmdirSync(prefs);
    assert.equal((await post('/api/schedule', { events: updated })).status, 200);
    const saved = JSON.parse(fs.readFileSync(prefs, 'utf8'));
    assert.deepEqual(saved.schedule, updated);
    assert.deepEqual(saved.settings.warnings, [5, 1]);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a configured default allows events without an assigned channel', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mafia-server-default-test-'));
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--import', pathToFileURL(require.resolve('tsx')).href, path.resolve(__dirname, '..', 'server.ts')], {
    cwd: directory,
    env: { ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), DISCORD_TOKEN: '', DISCORD_VOICE_CHANNEL_ID: 'default-channel' },
    stdio: 'ignore'
  });
  try {
    const deadline = Date.now() + 20000;
    for (;;) {
      try {
        if ((await fetch(`${base}/api/version`)).ok) break;
      } catch (error) {
        if (child.exitCode !== null || Date.now() >= deadline) throw new Error('Test server failed to start');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    const status = await (await fetch(`${base}/api/discord/status`)).json();
    assert.equal(status.defaultVoiceChannelConfigured, true);
    const events = [{ id: 'one', name: 'Default event', time: '12:00', enabled: true }];
    const response = await fetch(`${base}/api/schedule`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events })
    });
    assert.equal(response.status, 200);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
