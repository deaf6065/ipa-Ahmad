const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const yauzl = require('yauzl');

const WORKFLOW_FILE = 'xbuild.yml';
const MAX_WAIT_MS = 70 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractIpa(artifactPath, destination) {
  return new Promise((resolve, reject) => {
    yauzl.open(artifactPath, { lazyEntries: true, autoClose: true }, (error, zip) => {
      if (error) return reject(error);
      let found = false;
      zip.on('error', reject);
      zip.on('end', () => { if (!found) reject(new Error('لم يُنتج البناء ملف IPA.')); });
      zip.on('entry', (entry) => {
        if (found || !/\.ipa$/i.test(entry.fileName)) return zip.readEntry();
        found = true;
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return reject(streamError);
          pipeline(stream, fs.createWriteStream(destination)).then(resolve, reject);
        });
      });
      zip.readEntry();
    });
  });
}

function createConverter({ db, uploadsDir, config, fetchImpl = fetch, pollIntervalMs = 10000 }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversions (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL,
      token TEXT NOT NULL,
      status TEXT NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      run_url TEXT,
      result_file_id TEXT,
      created_at TEXT NOT NULL
    )
  `);
  db.prepare("UPDATE conversions SET status = 'failed', message = 'انقطعت العملية بإعادة تشغيل الخادم.' WHERE status IN ('queued', 'building')").run();

  const enabled = Boolean(config.token && config.publicUrl);
  const api = (url, init = {}) => fetchImpl(url.startsWith('http') ? url : `https://api.github.com/repos/${config.repo}${url}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${config.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ipa-ahmad',
      ...init.headers,
    },
  });

  const update = (id, fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE conversions SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
  };

  async function findRun(id, since) {
    const response = await api(`/actions/workflows/${WORKFLOW_FILE}/runs?event=workflow_dispatch&per_page=30`);
    if (!response.ok) throw new Error('تعذر قراءة حالة البناء من GitHub.');
    const { workflow_runs: runs = [] } = await response.json();
    return runs.find((run) => (run.display_title || run.name || '').includes(`xbuild ${id}`) && new Date(run.created_at) >= since);
  }

  async function run(conversion, file) {
    const { id } = conversion;
    try {
      const since = new Date(Date.now() - 60 * 1000);
      const dispatch = await api(`/actions/workflows/${WORKFLOW_FILE}/dispatches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ref: config.ref,
          inputs: {
            job: id,
            src: `${config.publicUrl}/api/conversions/${id}/source?token=${conversion.token}`,
            name: path.basename(file.original_name, '.zip').replace(/[^\w\u0600-\u06FF -]/g, '').trim() || 'App',
          },
        }),
      });
      if (!dispatch.ok) throw new Error('رفض GitHub بدء البناء. تحقق من الصلاحيات.');

      const deadline = Date.now() + MAX_WAIT_MS;
      let current;
      while (Date.now() < deadline) {
        await sleep(pollIntervalMs);
        current = await findRun(id, since);
        if (!current) continue;
        update(id, { status: 'building', message: current.status === 'completed' ? 'جارٍ تنزيل النتيجة…' : 'جارٍ البناء على macOS…', run_url: current.html_url });
        if (current.status === 'completed') break;
      }
      if (!current || current.status !== 'completed') throw new Error('انتهت مهلة البناء.');
      if (current.conclusion !== 'success') throw new Error('فشل بناء المشروع. راجع سجل البناء في GitHub.');

      const artifacts = await (await api(`/actions/runs/${current.id}/artifacts`)).json();
      const artifact = (artifacts.artifacts || []).find((a) => a.name === 'app');
      if (!artifact) throw new Error('لم يُنتج البناء أي ملف.');
      const download = await api(artifact.archive_download_url);
      if (!download.ok) throw new Error('تعذر تنزيل ملف IPA.');

      const archivePath = path.join(uploadsDir, `${id}.artifact`);
      const resultId = crypto.randomUUID();
      const ipaPath = path.join(uploadsDir, `${resultId}.ipa`);
      try {
        await fsp.writeFile(archivePath, Buffer.from(await download.arrayBuffer()));
        await extractIpa(archivePath, ipaPath);
      } catch (error) {
        await fsp.rm(ipaPath, { force: true });
        throw error;
      } finally {
        await fsp.rm(archivePath, { force: true });
      }
      const { size } = await fsp.stat(ipaPath);
      db.prepare('INSERT INTO files (id, original_name, kind, size, uploaded_at, storage_name) VALUES (?, ?, ?, ?, ?, ?)')
        .run(resultId, `${path.basename(file.original_name, '.zip')}.ipa`, 'ipa', size, new Date().toISOString(), `${resultId}.ipa`);
      update(id, { status: 'done', message: 'اكتمل التحويل.', result_file_id: resultId });
    } catch (error) {
      update(id, { status: 'failed', message: /[\u0600-\u06FF]/.test(error.message) ? error.message : 'فشل التحويل.' });
    } finally {
      update(id, { token: '' });
    }
  }

  return {
    enabled,
    start(file) {
      const conversion = { id: crypto.randomUUID(), token: crypto.randomBytes(24).toString('hex') };
      db.prepare("INSERT INTO conversions (id, file_id, token, status, message, created_at) VALUES (?, ?, ?, 'queued', 'في الانتظار…', ?)")
        .run(conversion.id, file.id, conversion.token, new Date().toISOString());
      run(conversion, file);
      return conversion.id;
    },
    get(id) {
      return db.prepare('SELECT id, file_id AS fileId, status, message, run_url AS runUrl, result_file_id AS resultFileId FROM conversions WHERE id = ?').get(id);
    },
    // يُرجع معرّف الملف إذا كان الرمز صالحاً ومطابقاً لعملية جارية
    sourceFor(id, token) {
      const row = db.prepare('SELECT file_id AS fileId, token FROM conversions WHERE id = ?').get(id);
      if (!row || !row.token || typeof token !== 'string') return null;
      const a = Buffer.from(row.token);
      const b = Buffer.from(token);
      return a.length === b.length && crypto.timingSafeEqual(a, b) ? row.fileId : null;
    },
  };
}

module.exports = { createConverter };
