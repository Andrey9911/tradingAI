import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Only transport failures and server unavailability activate offline mode.
function unavailable(error) {
  return /fetch failed|network|ECONN|ENOTFOUND|ETIMEDOUT|abort|timeout/i.test(String(error?.message || error))
    || ['502', '503', '504'].includes(String(error?.code));
}

export class LocalSignalStore {
  constructor({ client, filename = path.resolve('data/signal-offline-store.json'), healthTtlMs = 30000 }) {
    this.client = client;
    this.filename = filename;
    this.healthTtlMs = healthTtlMs;
    this.online = true;
    this.checkedAt = 0;
    this.state = null;
    this.tail = Promise.resolve();
  }

  run(action) {
    const pending = this.tail.then(async () => {
      if (!this.state) {
        try { this.state = JSON.parse(await readFile(this.filename, 'utf8')); }
        catch (error) {
          if (error.code !== 'ENOENT') throw error;
          this.state = { rows: [], pending: [] };
        }
      }
      return action();
    });
    this.tail = pending.catch(() => {});
    return pending;
  }

  async save() {
    await mkdir(path.dirname(this.filename), { recursive: true });
    const temporary = `${this.filename}.tmp`;
    await writeFile(temporary, JSON.stringify(this.state), 'utf8');
    await rename(temporary, this.filename);
  }

  async query(request) {
    const { data, error, status } = await request;
    if (error) {
      if (status >= 500) error.code = String(status);
      throw error;
    }
    return data;
  }

  remember(row) {
    if (!row) return;
    const index = this.state.rows.findIndex(item => String(item.channel_id) === String(row.channel_id)
      && String(item.message_id) === String(row.message_id));
    if (index < 0) this.state.rows.push(row);
    else this.state.rows[index] = row;
  }

  async remoteWrite(operation) {
    if (operation.kind === 'update') {
      return this.query(this.client.from('signals').update(operation.patch)
        .eq('channel_id', operation.channelId).eq('message_id', operation.messageId).select('*').single());
    }
    const row = await this.query(this.client.from('signals').upsert(operation.row, {
      onConflict: 'channel_id,message_id', ignoreDuplicates: operation.kind === 'create',
    }).select('*').maybeSingle());
    if (row) return row;
    return this.query(this.client.from('signals').select('*')
      .eq('channel_id', operation.row.channel_id).eq('message_id', operation.row.message_id).single());
  }

  async health() {
    if (Date.now() - this.checkedAt < this.healthTtlMs) return this.online;
    try {
      await this.query(this.client.from('signals').select('id').limit(1));
      while (this.state.pending.length) {
        const row = await this.remoteWrite(this.state.pending[0]);
        this.remember(row);
        this.state.pending.shift();
        await this.save();
      }
      this.online = true;
    } catch (error) {
      if (!unavailable(error)) throw error;
      this.online = false;
    }
    this.checkedAt = Date.now();
    return this.online;
  }

  ensureConnection() { return this.run(() => this.health()); }

  async attempt(action, fallback) {
    await this.health();
    if (this.online) {
      try { return await action(); }
      catch (error) {
        if (!unavailable(error)) throw error;
        this.online = false;
        this.checkedAt = Date.now();
      }
    }
    return fallback();
  }

  write(row, kind) {
    return this.run(() => this.attempt(async () => {
      const saved = await this.remoteWrite({ kind, row });
      this.remember(saved);
      await this.save();
      return saved;
    }, async () => {
      const existing = this.state.rows.find(item => String(item.channel_id) === String(row.channel_id)
        && String(item.message_id) === String(row.message_id));
      if (existing && kind === 'create') return existing;
      const local = { id: randomUUID(), status: 'ANALYZING', created_at: new Date().toISOString(),
        next_check_at: new Date().toISOString(), ...existing, ...row };
      this.state.pending.push({ kind, row: local });
      this.remember(local);
      await this.save();
      return local;
    }));
  }

  waiting() {
    return this.run(() => this.attempt(async () => {
      const rows = await this.query(this.client.from('signals').select('*').eq('status', 'WAITING')
        .order('next_check_at', { ascending: true }));
      // Replace this snapshot, including signals that became terminal elsewhere.
      this.state.rows = this.state.rows.filter(row => row.status !== 'WAITING');
      for (const row of rows || []) this.remember(row);
      await this.save();
      return rows || [];
    }, () => this.state.rows.filter(row => row.status === 'WAITING')));
  }

  existing(channelId) {
    return this.run(() => this.attempt(async () => {
      const rows = await this.query(this.client.from('signals').select('*').eq('channel_id', channelId));
      for (const row of rows || []) this.remember(row);
      await this.save();
      return new Set((rows || []).map(row => String(row.message_id)));
    }, () => new Set(this.state.rows.filter(row => String(row.channel_id) === String(channelId))
      .map(row => String(row.message_id)))));
  }

  update(id, patch) {
    return this.run(async () => {
      const cached = this.state.rows.find(item => item.id === id);
      return this.attempt(async () => {
      const current = cached && this.state.rows.find(item => String(item.channel_id) === String(cached.channel_id)
        && String(item.message_id) === String(cached.message_id));
      const row = await this.query(this.client.from('signals').update(patch).eq('id', current?.id || id).select('*').single());
      this.remember(row);
      await this.save();
      return row;
    }, async () => {
      const row = this.state.rows.find(item => item.id === id);
      if (!row) throw new Error(`No cached signal ${id}; cannot safely queue update`);
      this.state.pending.push({ kind: 'update', channelId: row.channel_id, messageId: row.message_id, patch });
      Object.assign(row, patch);
      await this.save();
      return row;
    });
    });
  }
}
