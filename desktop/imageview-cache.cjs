const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

class ImageViewCache {
  constructor(directory) {
    this.directory = directory;
    this.limitGB = 100;
    this.entries = new Map();
    this.pins = new Map();
    this.bytes = 0;
    this.indexTimer = null;
    this.indexDirty = false;
    this.indexFlushPromise = null;
    this.tail = Promise.resolve();
    this.ready = this.initialize();
  }

  indexPath() { return path.join(this.directory, 'index.json'); }

  scheduleIndexSave() {
    this.indexDirty = true;
    if (this.indexTimer) return;
    this.indexTimer = setTimeout(() => {
      this.indexTimer = null;
      void this.flushIndex().catch(() => {});
    }, 120_000);
    if (typeof this.indexTimer.unref === 'function') this.indexTimer.unref();
  }

  flushIndex() {
    if (this.indexTimer) {
      clearTimeout(this.indexTimer);
      this.indexTimer = null;
    }
    if (!this.indexDirty) {
      return this.indexFlushPromise || Promise.resolve();
    }
    if (this.indexFlushPromise) {
      return this.indexFlushPromise.then(() => this.flushIndex());
    }
    this.indexDirty = false;
    const parts = ['{"version":1,"entries":{'];
    let first = true;
    for (const [file, meta] of this.entries) {
      if (!first) parts.push(',');
      first = false;
      parts.push(`"${file}":${JSON.stringify(meta)}`);
    }
    parts.push('}}');
    const json = parts.join('');
    const tmp = `${this.indexPath()}.${crypto.randomUUID()}.tmp`;
    const run = (async () => {
      try {
        await fs.writeFile(tmp, json);
        await fs.rename(tmp, this.indexPath());
      } catch {
        this.indexDirty = true;
      } finally {
        await fs.unlink(tmp).catch(() => {});
      }
    })();
    const promise = run.finally(() => {
      if (this.indexFlushPromise === promise) this.indexFlushPromise = null;
    });
    this.indexFlushPromise = promise;
    return promise;
  }

  async initialize() {
    await fs.mkdir(this.directory, { recursive: true });
    try {
      const settings = JSON.parse(await fs.readFile(path.join(this.directory, 'settings.json'), 'utf8'));
      if (Number.isFinite(settings.limitGB) && settings.limitGB >= 0.1 && settings.limitGB <= 150) this.limitGB = settings.limitGB;
    } catch { /* Default quota on first run. */ }

    const indexed = new Map();
    try {
      const parsed = JSON.parse(await fs.readFile(this.indexPath(), 'utf8'));
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
        for (const [file, meta] of Object.entries(parsed.entries)) {
          if (/^[a-f0-9]{64}\.cache$/.test(file) && meta && Number.isFinite(meta.size) && Number.isFinite(meta.touched)) {
            const taskId = Number.isInteger(meta.taskId) && meta.taskId > 0 ? meta.taskId : null;
            const taskName = typeof meta.taskName === 'string' ? meta.taskName : '';
            indexed.set(file, { size: meta.size, touched: meta.touched, taskId, taskName });
          }
        }
      }
    } catch { /* No index yet; will build from directory scan. */ }

    const files = await fs.readdir(this.directory);
    const missingFromIndex = [];
    let indexChanged = false;
    for (const file of files) {
      if (/^[a-f0-9]{64}\.cache$/.test(file)) {
        const hit = indexed.get(file);
        if (hit) {
          this.entries.set(file, hit);
          this.bytes += hit.size;
        } else {
          missingFromIndex.push(file);
        }
      } else if (/^[a-f0-9]{64}\..+\.tmp$/.test(file)) {
        await fs.unlink(path.join(this.directory, file)).catch(() => {});
      }
    }
    if (this.entries.size !== indexed.size || missingFromIndex.length > 0) {
      indexChanged = true;
    }

    if (missingFromIndex.length > 0) {
      const BATCH = 64;
      for (let i = 0; i < missingFromIndex.length; i += BATCH) {
        const chunk = missingFromIndex.slice(i, i + BATCH);
        const stats = await Promise.all(
          chunk.map(async (file) => {
            const fullPath = path.join(this.directory, file);
            try {
              const stat = await fs.stat(fullPath);
              let taskId = null;
              let taskName = '';
              let handle;
              try {
                handle = await fs.open(fullPath, 'r');
                const probe = Buffer.alloc(Math.min(2048, stat.size));
                const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
                const sep = probe.subarray(0, bytesRead).indexOf(10);
                if (sep > 0) {
                  const header = JSON.parse(probe.subarray(0, sep).toString('utf8'));
                  if (Number.isInteger(header.taskId) && header.taskId > 0) taskId = header.taskId;
                  if (typeof header.taskName === 'string') taskName = header.taskName;
                }
              } catch { /* Header metadata is optional on legacy entries. */ }
              finally { await handle?.close().catch(() => {}); }
              return { file, stat, taskId, taskName };
            }
            catch { return null; }
          }),
        );
        for (const item of stats) {
          if (!item) continue;
          this.entries.set(item.file, { size: item.stat.size, touched: item.stat.mtimeMs, taskId: item.taskId, taskName: item.taskName });
          this.bytes += item.stat.size;
        }
      }
    }
    if (this.entries.size > 1) {
      this.entries = new Map([...this.entries].sort((a, b) => a[1].touched - b[1].touched));
    }
    if (indexChanged) {
      this.indexDirty = true;
      await this.flushIndex();
    }
    await this.trim();
  }

  exclusive(action) {
    const result = this.tail.then(() => this.ready).then(action);
    this.tail = result.catch(() => {});
    return result;
  }

  filename(key) { return `${crypto.createHash('sha256').update(key).digest('hex')}.cache`; }
  has(key) { return this.entries.has(this.filename(key)); }
  protect(owner, keys) { this.pins.set(owner, new Set(keys.map(key => this.filename(key)))); }
  release(owner) { this.pins.delete(owner); }
  protected(file) { return [...this.pins.values()].some(files => files.has(file)); }

  touchEntry(file, entry, now) {
    entry.touched = now;
    this.entries.delete(file);
    this.entries.set(file, entry);
  }

  async remove(file) {
    const entry = this.entries.get(file);
    if (!entry) return;
    await fs.unlink(path.join(this.directory, file)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    this.bytes -= entry.size;
    this.entries.delete(file);
    this.scheduleIndexSave();
  }

  async trim() {
    if (this.bytes <= this.limitGB * 1024 ** 3) return;
    for (const file of [...this.entries.keys()]) {
      if (this.bytes <= this.limitGB * 1024 ** 3) break;
      if (!this.protected(file)) await this.remove(file);
    }
  }

  async read(key) {
    await this.ready;
    const file = this.filename(key);
    if (!this.entries.has(file)) return null;
    try {
      const buffer = await fs.readFile(path.join(this.directory, file));
      const separator = buffer.indexOf(10);
      if (separator < 0 || separator > 2048) throw new Error('Corrupt cache header');
      const header = JSON.parse(buffer.subarray(0, separator).toString('utf8'));
      if (!header.savedAt || !header.contentType?.startsWith('image/') || separator + 1 >= buffer.length) {
        throw new Error('Expired or corrupt cache');
      }
      const data = buffer.subarray(separator + 1);
      if (crypto.createHash('sha256').update(data).digest('hex') !== header.digest) throw new Error('Corrupt cache image');
      const now = Date.now();
      const entry = this.entries.get(file);
      if (entry) {
        const shouldTouchDisk = now - entry.touched > 3_600_000;
        this.touchEntry(file, entry, now);
        if (shouldTouchDisk) {
          await fs.utimes(path.join(this.directory, file), new Date(now), new Date(now)).catch(() => {});
        }
      }
      return { data, contentType: header.contentType };
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        await this.exclusive(() => this.remove(file));
      }
      return null;
    }
  }

  write(key, value, canWrite = () => true) {
    return this.exclusive(async () => {
      if (!canWrite()) return;
      const taskId = Number.isInteger(value.taskId) && value.taskId > 0 ? value.taskId : null;
      const taskName = typeof value.taskName === 'string' ? value.taskName.slice(0, 200) : '';
      const header = JSON.stringify({
        savedAt: Date.now(),
        contentType: value.contentType,
        digest: crypto.createHash('sha256').update(value.data).digest('hex'),
        ...(taskId !== null ? { taskId } : {}),
        ...(taskName ? { taskName } : {}),
      });
      const buffer = Buffer.concat([Buffer.from(`${header}\n`), value.data]);
      if (buffer.length > this.limitGB * 1024 ** 3) throw new Error('Cache đầy. Tăng giới hạn cache trong Cài đặt để lưu đủ Job.');
      const file = this.filename(key);
      const required = buffer.length - (this.entries.get(file)?.size || 0);
      if (this.bytes + required > this.limitGB * 1024 ** 3) {
        for (const old of [...this.entries.keys()]) {
          if (this.bytes + required <= this.limitGB * 1024 ** 3) break;
          if (old !== file && !this.protected(old)) await this.remove(old);
        }
      }
      if (this.bytes + required > this.limitGB * 1024 ** 3) throw new Error('Cache đầy. Tăng giới hạn cache trong Cài đặt để lưu đủ Job.');
      const temporary = path.join(this.directory, `${file.slice(0, -6)}.${crypto.randomUUID()}.tmp`);
      try {
        await fs.writeFile(temporary, buffer);
        if (!canWrite()) return;
        await fs.rename(temporary, path.join(this.directory, file));
        const previous = this.entries.get(file);
        if (previous) {
          this.bytes -= previous.size;
          this.entries.delete(file);
        }
        this.entries.set(file, { size: buffer.length, touched: Date.now(), taskId, taskName });
        this.bytes += buffer.length;
        this.scheduleIndexSave();
        await this.trim();
      } finally { await fs.unlink(temporary).catch(() => {}); }
    });
  }

  summarize() {
    const byTask = new Map();
    for (const entry of this.entries.values()) {
      const taskId = Number.isInteger(entry.taskId) && entry.taskId > 0 ? entry.taskId : null;
      const existing = byTask.get(taskId);
      if (existing) {
        existing.bytes += entry.size;
        existing.entries += 1;
        if (!existing.taskName && entry.taskName) existing.taskName = entry.taskName;
      } else {
        byTask.set(taskId, {
          taskId,
          taskName: entry.taskName || '',
          bytes: entry.size,
          entries: 1,
        });
      }
    }
    const tasks = [...byTask.values()].sort(
      (a, b) => b.bytes - a.bytes || (a.taskId ?? Number.MAX_SAFE_INTEGER) - (b.taskId ?? Number.MAX_SAFE_INTEGER),
    );
    return { bytes: this.bytes, entries: this.entries.size, limitGB: this.limitGB, tasks };
  }

  manage(request) {
    return this.exclusive(async () => {
      if (request.action === 'clear') {
        for (const file of [...this.entries.keys()]) await this.remove(file);
        await this.flushIndex();
      } else if (request.action === 'clear-task') {
        const targetTaskId = Number.isInteger(request.taskId) && request.taskId > 0 ? request.taskId : null;
        for (const [file, entry] of [...this.entries.entries()]) {
          const entryTaskId = Number.isInteger(entry.taskId) && entry.taskId > 0 ? entry.taskId : null;
          if (entryTaskId === targetTaskId) {
            await this.remove(file);
          }
        }
        await this.flushIndex();
      } else if (request.action === 'configure') {
        if (!Number.isFinite(request.limitGB) || request.limitGB < 0.1 || request.limitGB > 150) throw new Error('Cache phải từ 0.1 đến 150 GB.');
        this.limitGB = request.limitGB;
        const temporary = path.join(this.directory, 'settings.json.tmp');
        await fs.writeFile(temporary, JSON.stringify({ limitGB: this.limitGB }));
        await fs.rename(temporary, path.join(this.directory, 'settings.json'));
        await this.trim();
        await this.flushIndex();
      } else if (request.action !== 'info') throw new Error('Thao tác cache không hợp lệ.');
      return this.summarize();
    });
  }
}

module.exports = { ImageViewCache };
