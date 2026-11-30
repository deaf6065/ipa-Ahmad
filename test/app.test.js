const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { createApp, safeZipTarget, DEFAULT_MAX_FILE_SIZE } = require('../backend/app');

let dataDir;
let server;
let baseUrl;
let app;

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entryName, content) {
  const name = Buffer.from(entryName);
  const body = Buffer.from(content);
  const checksum = crc32(body);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(body.length, 22);
  local.writeUInt16LE(name.length, 26);
  const localRecord = Buffer.concat([local, name, body]);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(body.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const centralRecord = Buffer.concat([central, name]);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralRecord.length, 12);
  end.writeUInt32LE(localRecord.length, 16);
  return Buffer.concat([localRecord, centralRecord, end]);
}

async function upload(kind, name, bytes) {
  const form = new FormData();
  form.append('file', new Blob([bytes]), name);
  return fetch(`${baseUrl}/api/uploads/${kind}`, { method: 'POST', body: form });
}

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ipa-ahmad-test-'));
  app = createApp({ dataDir, maxFileSize: 1024 * 1024 });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  app.locals.closeDatabase();
  await fs.rm(dataDir, { recursive: true, force: true });
});

test('only extracts archive entries inside the selected root', () => {
  const root = path.join(os.tmpdir(), 'archive-root');
  assert.equal(safeZipTarget(root, 'Payload/App.app/app'), path.join(root, 'Payload', 'App.app', 'app'));
  assert.throws(() => safeZipTarget(root, '../outside'), /مسار غير آمن/);
  assert.throws(() => safeZipTarget(root, '/outside'), /مسار غير آمن/);
  assert.throws(() => safeZipTarget(root, 'folder\\..\\outside'), /مسار غير آمن/);
});

test('defaults to a 5 GiB upload limit', async () => {
  assert.equal(DEFAULT_MAX_FILE_SIZE, 5 * 1024 * 1024 * 1024);

  const defaultDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ipa-ahmad-default-test-'));
  const defaultApp = createApp({ dataDir: defaultDataDir });
  const defaultServer = defaultApp.listen(0);
  try {
    await new Promise((resolve) => defaultServer.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${defaultServer.address().port}/api/config`);
    assert.deepEqual(await response.json(), { maxFileSize: 5 * 1024 * 1024 * 1024, conversionEnabled: false });
  } finally {
    await new Promise((resolve) => defaultServer.close(resolve));
    defaultApp.locals.closeDatabase();
    await fs.rm(defaultDataDir, { recursive: true, force: true });
  }
});

test('uploads a ZIP, lists metadata, and extracts it when inspected', async () => {
  const archive = makeZip('Payload/App.app/Info.plist', '<plist/>');
  const response = await upload('zip', 'sample.zip', archive);
  assert.equal(response.status, 201);
  const uploaded = await response.json();
  assert.equal(uploaded.file.kind, 'zip');
  assert.equal(uploaded.file.name, 'sample.zip');

  const listing = await fetch(`${baseUrl}/api/files`).then((result) => result.json());
  assert.equal(listing.files.length, 1);
  assert.equal(listing.files[0].id, uploaded.file.id);
  assert.equal(listing.files[0].size, archive.length);

  const inspected = await fetch(`${baseUrl}/api/files/${uploaded.file.id}/inspect`, { method: 'POST' });
  assert.equal(inspected.status, 200);
  const report = await inspected.json();
  assert.equal(report.report.fileCount, 1);
  assert.deepEqual(report.report.topLevel, ['Payload']);
  assert.equal(
    await fs.readFile(path.join(dataDir, 'extracted', uploaded.file.id, 'Payload/App.app/Info.plist'), 'utf8'),
    '<plist/>'
  );
});

test('accepts and extracts IPA files contained inside a ZIP archive', async () => {
  const archive = makeZip('Payload/App.ipa', 'ipa payload');
  const response = await upload('zip', 'xcode-project.zip', archive);
  assert.equal(response.status, 201);
  const { file } = await response.json();
  const inspected = await fetch(`${baseUrl}/api/files/${file.id}/inspect`, { method: 'POST' });
  assert.equal(inspected.status, 200);
  const { report } = await inspected.json();
  assert.equal(report.entryCount, 1);
  assert.equal(
    await fs.readFile(path.join(dataDir, 'extracted', file.id, 'Payload/App.ipa'), 'utf8'),
    'ipa payload'
  );
});

test('rejects an extension mismatch and a non-archive upload', async () => {
  const mismatch = await upload('ipa', 'not-ipa.zip', makeZip('file.txt', 'content'));
  assert.equal(mismatch.status, 400);

  const invalid = await upload('zip', 'broken.zip', Buffer.from('not a zip'));
  assert.equal(invalid.status, 400);
  const malformed = await upload('zip', 'malformed.zip', Buffer.from('PK\x03\x04not a complete archive'));
  assert.equal(malformed.status, 400);
  const oversized = await upload('zip', 'large.zip', Buffer.alloc(1024 * 1024 + 1));
  assert.equal(oversized.status, 413);
  const listing = await fetch(`${baseUrl}/api/files`).then((result) => result.json());
  assert.equal(listing.files.length, 2);
});

test('rejects ZIP path traversal and does not write outside the extraction directory', async () => {
  const archive = makeZip('../escaped.txt', 'must not escape');
  const response = await upload('zip', 'unsafe.zip', archive);
  assert.equal(response.status, 201);
  const uploaded = await response.json();
  const inspected = await fetch(`${baseUrl}/api/files/${uploaded.file.id}/inspect`, { method: 'POST' });
  assert.equal(inspected.status, 400);
  await assert.rejects(fs.access(path.join(dataDir, 'escaped.txt')));
});

test('refuses to inspect a non-ZIP item', async () => {
  const response = await upload('ipa', 'app.ipa', makeZip('Payload/App', 'app'));
  assert.equal(response.status, 201);
  const uploaded = await response.json();
  const inspected = await fetch(`${baseUrl}/api/files/${uploaded.file.id}/inspect`, { method: 'POST' });
  assert.equal(inspected.status, 400);
});

test('rejects non-UUID inspection identifiers', async () => {
  const inspected = await fetch(`${baseUrl}/api/files/../../etc/passwd/inspect`, { method: 'POST' });
  assert.notEqual(inspected.status, 200);
});

test('converts a ZIP to a real IPA through the GitHub builder', async () => {
  const convDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ipa-ahmad-conv-test-'));
  const artifact = makeZip('app.ipa', 'IPA-BYTES');
  const calls = [];
  let polls = 0;
  const fetchImpl = async (url, init = {}) => {
    calls.push(url);
    const json = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (url.endsWith('/dispatches')) {
      const { inputs } = JSON.parse(init.body);
      fetchImpl.inputs = inputs;
      return new Response(null, { status: 204 });
    }
    if (url.includes('/workflows/xbuild.yml/runs')) {
      polls += 1;
      return json({ workflow_runs: [{
        id: 7, display_title: `xbuild ${fetchImpl.inputs.job}`, created_at: new Date().toISOString(),
        status: polls < 2 ? 'in_progress' : 'completed', conclusion: 'success', html_url: 'https://github.com/run/7',
      }] });
    }
    if (url.endsWith('/runs/7/artifacts')) return json({ artifacts: [{ name: 'app', archive_download_url: 'https://api.github.com/artifact.zip' }] });
    if (url.endsWith('/artifact.zip')) return new Response(artifact, { status: 200 });
    throw new Error(`unexpected ${url}`);
  };
  const convApp = createApp({
    dataDir: convDir, fetchImpl, pollIntervalMs: 5, githubToken: 't', publicUrl: 'https://example.test/',
  });
  const convServer = convApp.listen(0);
  await new Promise((resolve) => convServer.once('listening', resolve));
  const base = `http://127.0.0.1:${convServer.address().port}`;
  try {
    const form = new FormData();
    form.append('file', new Blob([makeZip('App.swift', '@main')]), 'MyApp.zip');
    const { file } = await fetch(`${base}/api/uploads/zip`, { method: 'POST', body: form }).then((r) => r.json());

    const started = await fetch(`${base}/api/files/${file.id}/convert`, { method: 'POST' });
    assert.equal(started.status, 202);
    const { conversion } = await started.json();

    const src = new URL(fetchImpl.inputs.src);
    assert.equal(src.origin, 'https://example.test');
    assert.equal((await fetch(`${base}${src.pathname}?token=wrong`)).status, 404);
    assert.equal((await fetch(`${base}${src.pathname}${src.search}`)).status, 200);

    let state;
    for (let i = 0; i < 200 && state?.status !== 'done'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      ({ conversion: state } = await fetch(`${base}/api/conversions/${conversion.id}`).then((r) => r.json()));
      assert.notEqual(state.status, 'failed', state.message);
    }
    assert.equal(state.status, 'done');
    const { files } = await fetch(`${base}/api/files`).then((r) => r.json());
    const ipa = files.find((f) => f.id === state.resultFileId);
    assert.equal(ipa.kind, 'ipa');
    assert.equal(ipa.name, 'MyApp.ipa');
    assert.equal(await fs.readFile(path.join(convDir, 'uploads', `${ipa.id}.ipa`), 'utf8'), 'IPA-BYTES');
    assert.equal((await fetch(`${base}${src.pathname}${src.search}`)).status, 404);
  } finally {
    await new Promise((resolve) => convServer.close(resolve));
    convApp.locals.closeDatabase();
    await fs.rm(convDir, { recursive: true, force: true });
  }
});

test('refuses to convert when the builder is not configured', async () => {
  const { file } = await upload('zip', 'x.zip', makeZip('a', 'b')).then((r) => r.json());
  const response = await fetch(`${baseUrl}/api/files/${file.id}/convert`, { method: 'POST' });
  assert.equal(response.status, 503);
});
