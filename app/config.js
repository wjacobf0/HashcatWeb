'use strict';
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

module.exports = {
  // Bind to all interfaces so the LAN can reach it (no auth by design).
  host: process.env.HOST || '0.0.0.0',
  port: parseInt(process.env.PORT || '8899', 10),

  // hashcat binary built from source (Linux frontend is named "hashcat").
  hashcatBin: process.env.HASHCAT_BIN || path.join(ROOT, 'hashcat', 'hashcat'),

  // CRITICAL: the RTX 5080 (Blackwell/sm_120) needs a modern nvrtc. The system
  // CUDA 11.5 toolkit's nvrtc is too old and kernel compilation fails. We inject
  // the cryptocuda conda env's CUDA 12.9 libs so hashcat loads libnvrtc.so.12.
  ldLibraryPath: process.env.HASHCAT_LD_LIBRARY_PATH || [
    '/home/jake/miniconda3/envs/cryptocuda/lib',
    '/home/jake/miniconda3/envs/cryptocuda/targets/x86_64-linux/lib',
  ].join(':'),

  // Per-mode CUDA device pinning: { '<mode>': '<hashcat -d device list>' }.
  // This existed to work around the yescrypt bridge (modes 36100/36200)
  // miscomputing on Blackwell (RTX 5080/sm_120). That was a genuine hashcat bug
  // — NVRTC 12.x miscompiled the kernel for the compute_120 PTX target — and it
  // is now fixed in the source (src/backend.c caps the NVRTC virtual arch at
  // compute_90 on Blackwell and lets the driver JIT to the native SM). Both GPUs
  // now pass the kernel self-test and compute correct digests, so no pinning is
  // needed and the default is empty (use all devices). Set env
  // HASHCAT_MODE_DEVICE_OVERRIDES to a JSON map to re-pin if ever necessary.
  modeDeviceOverrides: (() => {
    try { return JSON.parse(process.env.HASHCAT_MODE_DEVICE_OVERRIDES); }
    catch (_) { return {}; }
  })(),

  paths: {
    data: path.join(ROOT, 'data'),
    jobs: path.join(ROOT, 'data', 'jobs'),
    uploads: path.join(ROOT, 'data', 'uploads'),
    wordlists: path.join(ROOT, 'data', 'wordlists'),
    rules: path.join(ROOT, 'data', 'rules'),
    public: path.join(__dirname, 'public'),
  },
};
