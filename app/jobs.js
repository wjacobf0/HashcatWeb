'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { EventEmitter } = require('events');
const cfg = require('./config');

const execFileAsync = promisify(execFile);

// GPU cleanup tuning (best-effort; all overridable via env).
const GPU_IDLE_TIMEOUT_MS = parseInt(process.env.HASHCAT_GPU_IDLE_TIMEOUT_MS || '20000', 10);
const GPU_POLL_MS = parseInt(process.env.HASHCAT_GPU_POLL_MS || '500', 10);
const GPU_KILL_ORPHANS = process.env.HASHCAT_GPU_KILL_ORPHANS !== '0';

// Human-readable meaning for hashcat's process exit codes.
const EXIT_MEANING = {
  0: 'cracked (all target hashes recovered)',
  1: 'exhausted (keyspace done, not all cracked)',
  2: 'aborted by user',
  3: 'aborted by checkpoint',
  4: 'aborted by runtime limit',
  '-1': 'error',
  255: 'error',
};

class JobManager extends EventEmitter {
  constructor() {
    super();
    this.jobs = new Map();      // id -> job object
    this.queue = [];            // ids waiting to run
    this.current = null;        // id of running job
    this.child = null;          // running ChildProcess
    this.pumping = false;       // guard so the async pump() can't double-start
    this.loadPersisted();       // rehydrate history from disk on startup
  }

  // Rebuild the in-memory job map from each job's persisted meta.json. Without
  // this, a restart drops the entire visible history (the data is still on disk)
  // and leaves "orphan" job dirs the UI can neither show nor delete — delete()
  // only knows jobs in this.jobs. We load meta back in, wire up the fields
  // delete()/publicView() rely on (notably `dir`), and downgrade any job that
  // was running/queued when the process died, since it isn't actually alive.
  loadPersisted() {
    let entries;
    try { entries = fs.readdirSync(cfg.paths.jobs, { withFileTypes: true }); }
    catch (_) { return; } // jobs dir not created yet: nothing to load
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const id = ent.name;
      const dir = path.join(cfg.paths.jobs, id);
      let meta;
      try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); }
      catch (_) { continue; } // no/corrupt meta: leave the dir untouched, skip
      let state = meta.state;
      let exitMeaning = meta.exitMeaning || null;
      if (state === 'running' || state === 'queued') {
        exitMeaning = `interrupted (server restarted while job was ${state})`;
        state = 'error';
      }
      // Migrate jobs persisted before the "partial" state existed: an exhausted
      // run that still recovered at least one hash is a partial success, not a
      // total failure.
      if (state === 'exhausted' && (meta.crackedCount || 0) > 0) {
        state = 'partial';
        let total = 0;
        try { total = fs.readFileSync(path.join(dir, 'target.hash'), 'utf8').split('\n').filter(l => l.trim()).length; } catch (_) {}
        const of = total ? `${meta.crackedCount}/${total}` : String(meta.crackedCount);
        exitMeaning = `partially cracked (${of} recovered; keyspace exhausted for the rest)`;
      }
      this.jobs.set(id, {
        id,
        name: meta.name || `job-${id}`,
        dir,
        hashFile: path.join(dir, 'target.hash'),
        mode: meta.mode,
        attack: meta.attack,
        wordlist: null, rules: null, mask: null, workload: '3',
        state,
        createdAt: meta.createdAt || 0,
        startedAt: meta.startedAt || null,
        finishedAt: meta.finishedAt || null,
        exitCode: meta.exitCode ?? null,
        exitMeaning,
        errorDetail: meta.errorDetail || null,
        status: meta.status || null,
        crackedCount: meta.crackedCount || 0,
        log: [], // per-run stdout is not persisted; starts empty after reload
      });
    }
  }

  list() {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(j => this.publicView(j));
  }

  get(id) {
    const j = this.jobs.get(id);
    return j ? this.publicView(j) : null;
  }

  publicView(j) {
    return {
      id: j.id, name: j.name, state: j.state,
      mode: j.mode, attack: j.attack,
      createdAt: j.createdAt, startedAt: j.startedAt, finishedAt: j.finishedAt,
      exitCode: j.exitCode, exitMeaning: j.exitMeaning,
      errorDetail: j.errorDetail || null,  // human-readable hashcat error (on failure)
      status: j.status,            // latest parsed status-json object
      crackedCount: j.crackedCount,
      queuePosition: this.queue.indexOf(j.id) >= 0 ? this.queue.indexOf(j.id) + 1 : null,
    };
  }

  // spec: { name, mode, attack, hashes, wordlist, rules, mask, workload }
  create(spec) {
    const id = crypto.randomBytes(6).toString('hex');
    const dir = path.join(cfg.paths.jobs, id);
    fs.mkdirSync(dir, { recursive: true });

    const hashFile = path.join(dir, 'target.hash');
    fs.writeFileSync(hashFile, String(spec.hashes || '').replace(/\r\n/g, '\n').trim() + '\n');

    const job = {
      id,
      name: spec.name || `job-${id}`,
      dir,
      hashFile,
      mode: String(spec.mode),
      attack: String(spec.attack),
      wordlist: spec.wordlist || null,
      rules: spec.rules || null,
      mask: spec.mask || null,
      workload: spec.workload || '3',
      state: 'queued',
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      exitMeaning: null,
      status: null,
      crackedCount: 0,
      log: [],
    };
    this.jobs.set(id, job);
    this.persist(job);
    this.queue.push(id);
    this.emit('update', id);
    this.pump();
    return this.publicView(job);
  }

  buildArgs(job) {
    const args = [
      '-m', job.mode,
      '-a', job.attack,
      '--status', '--status-json', '--status-timer=2',
      '--potfile-path', path.join(job.dir, 'potfile'),
      '--outfile', path.join(job.dir, 'cracked.txt'),
      '--outfile-format', '3', // hash[:salt]:plain
      '--session', job.id,
      '--restore-file-path', path.join(job.dir, 'restore'),
      '-w', job.workload,
      job.hashFile,
    ];
    if (job.attack === '0') {
      args.push(job.wordlist ? path.join(cfg.paths.wordlists, job.wordlist) : '');
      if (job.rules) { args.push('-r', path.join(cfg.paths.rules, job.rules)); }
    } else if (job.attack === '3') {
      args.push(job.mask || '?a?a?a?a?a?a?a?a');
    }
    // Pin modes with a known-broken kernel on some GPU to a good device.
    const devOverride = cfg.modeDeviceOverrides && cfg.modeDeviceOverrides[job.mode];
    if (devOverride) args.push('-d', String(devOverride));
    return args.filter(a => a !== '');
  }

  async pump() {
    // pumping guards against re-entry while we await pre-run GPU cleanup;
    // this.current guards against starting a second job over a running one.
    if (this.pumping || this.current || this.queue.length === 0) return;
    this.pumping = true;

    // Skip past any queued ids that were cancelled/removed while waiting.
    let job = null;
    while (this.queue.length) {
      const j = this.jobs.get(this.queue.shift());
      if (j && j.state === 'queued') { job = j; break; }
    }
    if (!job) { this.pumping = false; return; }

    this.current = job.id;
    job.state = 'running';
    job.startedAt = Date.now();
    this.emit('update', job.id);

    let child;
    try {
      // Before each run: make sure no prior/orphaned hashcat still holds the
      // GPU, or its pinned device memory makes this run fail autotune.
      await this.gpuCleanup('pre-run', job);

      const args = this.buildArgs(job);
      job.log.push(`$ hashcat ${args.join(' ')}`);

      child = spawn(cfg.hashcatBin, args, {
        cwd: job.dir,
        env: { ...process.env, LD_LIBRARY_PATH: cfg.ldLibraryPath },
      });
    } catch (err) {
      this.pumping = false;
      this.finish(job, null, `launch error: ${err.message}`);
      return;
    }
    this.child = child;
    this.pumping = false;

    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        this.handleLine(job, line);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    child.on('error', (err) => {
      job.log.push(`[spawn error] ${err.message}`);
      this.finish(job, null, `spawn error: ${err.message}`);
    });
    child.on('close', (code) => {
      this.finish(job, code, null);
    });
  }

  handleLine(job, line) {
    if (!line) return;
    if (line.startsWith('{')) {
      try {
        const status = JSON.parse(line);
        job.status = status;
        if (typeof status.recovered_hashes !== 'undefined') {
          const rec = Array.isArray(status.recovered_hashes) ? status.recovered_hashes[0] : status.recovered_hashes;
          job.crackedCount = rec || job.crackedCount;
        }
        this.emit('update', job.id);
        return;
      } catch (_) { /* not a status object, fall through to log */ }
    }
    job.log.push(line);
    if (job.log.length > 500) job.log.splice(0, job.log.length - 500);
  }

  finish(job, code, errMsg) {
    job.exitCode = code;
    job.finishedAt = Date.now();
    // Count what was actually recovered *before* deciding the final state. A run
    // that exhausts the keyspace returns exit code 1 even if it cracked some of
    // the targets along the way; labelling that "exhausted" reads as a total
    // failure, so when there's at least one hit we mark it "partial" instead.
    job.crackedCount = this.readCracked(job).length;

    if (errMsg) {
      job.state = 'error';
      job.exitMeaning = errMsg;
    } else if (code === 0) {
      job.state = 'cracked';
      job.exitMeaning = EXIT_MEANING['0'];
    } else if (code === 1) {
      if (job.crackedCount > 0) {
        job.state = 'partial';
        const total = this.countTargetHashes(job);
        const of = total ? `${job.crackedCount}/${total}` : String(job.crackedCount);
        job.exitMeaning = `partially cracked (${of} recovered; keyspace exhausted for the rest)`;
      } else {
        job.state = 'exhausted';
        job.exitMeaning = EXIT_MEANING['1'];
      }
    } else if (code === 2 || code === 3 || code === 4) {
      job.state = 'stopped';
      job.exitMeaning = EXIT_MEANING[String(code)];
    } else {
      job.state = 'error';
      job.exitMeaning = EXIT_MEANING[String(code)] || `exit ${code}`;
    }
    // On failure, pull the meaningful hashcat lines out of the log so the UI can
    // show *why* it failed (wrong mode, malformed hash, self-test, etc.) instead
    // of just "error / exit 255".
    if (job.state === 'error') {
      job.errorDetail = errMsg || this.extractError(job);
    }
    this.persist(job);
    if (this.current === job.id) { this.current = null; this.child = null; }
    this.emit('update', job.id);
    // After each run: release/verify the GPU is clear before the next job
    // starts (or before the box goes idle), then pump the queue.
    this.gpuCleanup('post-run', job).finally(() => this.pump());
  }

  // ---- GPU hygiene -------------------------------------------------------
  // hashcat frees its CUDA/OpenCL context on a clean exit, but a crashed or
  // force-killed run — or a server restart that orphaned a previous hashcat —
  // can leave device memory pinned. That later surfaces as CL_OUT_OF_RESOURCES
  // or "kernel autotune failure (-5)" on the next job. Around every run we reap
  // our own child if it lingers, then wait for the NVIDIA driver to report no
  // hashcat compute apps left on the GPU (killing orphans unless disabled).
  async gpuCleanup(phase, job) {
    try {
      await this.reapChild();
      await this.waitForGpuIdle(job, phase);
    } catch (err) {
      if (job) job.log.push(`[gpu-cleanup ${phase}] ${err.message}`);
    }
  }

  // Make sure the currently-tracked child is fully dead before we probe the GPU.
  reapChild() {
    return new Promise((resolve) => {
      const child = this.child;
      if (!child || child.exitCode !== null || child.signalCode) return resolve();
      let settled = false;
      const done = () => { if (!settled) { settled = true; clearTimeout(t); resolve(); } };
      child.once('exit', done);
      try { child.kill('SIGTERM'); } catch (_) {}
      const t = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (_) {}
        done();
      }, 3000);
    });
  }

  // Poll nvidia-smi until no foreign hashcat process is using the GPU (or we
  // time out). Best-effort: if nvidia-smi is unavailable we don't block runs.
  async waitForGpuIdle(job, phase) {
    const start = Date.now();
    for (;;) {
      let apps;
      try {
        const { stdout } = await execFileAsync('nvidia-smi',
          ['--query-compute-apps=pid,process_name', '--format=csv,noheader,nounits'],
          { timeout: 5000 });
        apps = stdout.split('\n').map(s => s.trim()).filter(Boolean).map((line) => {
          const i = line.indexOf(',');
          return { pid: parseInt(line.slice(0, i), 10), name: line.slice(i + 1).trim() };
        });
      } catch (_) {
        // No nvidia-smi / no NVIDIA driver present: nothing to verify here.
        return;
      }

      const livePid = this.child ? this.child.pid : -1;
      // Loose /hashcat/ match: nvidia-smi can truncate long process paths.
      const stragglers = apps.filter(a => /hashcat/i.test(a.name) && a.pid !== livePid && a.pid > 0);
      if (stragglers.length === 0) return; // GPU is clear of foreign hashcat procs

      if (GPU_KILL_ORPHANS) {
        for (const a of stragglers) {
          if (job) job.log.push(`[gpu-cleanup ${phase}] killing orphaned hashcat pid ${a.pid}`);
          try { process.kill(a.pid, 'SIGKILL'); } catch (_) {}
        }
      }

      if (Date.now() - start > GPU_IDLE_TIMEOUT_MS) {
        if (job) job.log.push(`[gpu-cleanup ${phase}] gave up waiting for a clear GPU after ${GPU_IDLE_TIMEOUT_MS}ms`);
        return; // best-effort; proceed rather than hang the queue forever
      }
      await new Promise(r => setTimeout(r, GPU_POLL_MS));
    }
  }

  // Distil the hashcat output down to the lines that explain a failure.
  extractError(job) {
    const log = (job.log || []).filter(l => l && !l.startsWith('$ hashcat') && !l.startsWith('{'));
    const keyRe = /(error|exception|not (loaded|found|supported|allowed)|no hashes|failed|cannot|unable|invalid|unsupported|separator unmatched|token length|self-test|abort|out of memory|CL_|CUDA_ERROR)/i;
    // hashcat prints "please be patient" progress with carriage returns, which
    // arrive glued onto the front of the real message; trim to the error phrase.
    const clean = (l) => l
      .replace(/^.*?(Hash parsing error|Token length|Separator unmatched|No hashes|Self-test|CL_[A-Z_]+|CUDA_ERROR[A-Z_]*|Not enough|Insufficient)/i, '$1')
      .replace(/\s*Please be patient\.\.\.\s*/gi, ' ')
      .trim();
    const hits = [];
    for (const l of log) {
      if (keyRe.test(l)) hits.push(clean(l));
    }
    const pick = (hits.length ? hits : log.map(clean)).filter(Boolean).slice(-8);
    return pick.join('\n').slice(0, 4000) || null;
  }

  readCracked(job) {
    // The potfile is the canonical, version-stable "hash:plain" store.
    const f = path.join(job.dir, 'potfile');
    try {
      return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
    } catch (_) { return []; }
  }

  // How many target hashes this job was given (non-blank lines in target.hash).
  // Used to render "N/M recovered" for a partially-cracked run.
  countTargetHashes(job) {
    try {
      return fs.readFileSync(job.hashFile, 'utf8').split('\n').filter(l => l.trim()).length;
    } catch (_) { return 0; }
  }

  stop(id) {
    const job = this.jobs.get(id);
    if (!job) return false;
    if (this.current === id && this.child) {
      // hashcat handles SIGINT as a clean checkpoint quit.
      this.child.kill('SIGINT');
      return true;
    }
    // Not running yet: drop from queue.
    const qi = this.queue.indexOf(id);
    if (qi >= 0) {
      this.queue.splice(qi, 1);
      job.state = 'stopped';
      job.exitMeaning = 'cancelled before start';
      job.finishedAt = Date.now();
      this.persist(job);
      this.emit('update', id);
      return true;
    }
    return false;
  }

  delete(id) {
    const job = this.jobs.get(id);
    if (!job) return { ok: false, error: 'not found' };
    if (this.current === id) return { ok: false, error: 'job is running — stop it first' };
    const qi = this.queue.indexOf(id);
    if (qi >= 0) this.queue.splice(qi, 1);
    this.jobs.delete(id);
    try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch (_) {}
    this.emit('remove', id);
    return { ok: true };
  }

  persist(job) {
    try {
      fs.writeFileSync(path.join(job.dir, 'meta.json'),
        JSON.stringify(this.publicView(job), null, 2));
    } catch (_) {}
  }
}

module.exports = new JobManager();
