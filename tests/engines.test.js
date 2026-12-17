'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EngineRegistry } = require('../main/engines/registry');
const { LlamaCppAdapter, OllamaAdapter, LemonadeAdapter, PARAM_SCHEMA, EngineError, createAdapter, stripLegacyFlags, isLoopbackBind } = require('../main/engines/adapters');
const { EngineInstaller } = require('../main/engines/installer');
const { estimateMemory, KV_BITS } = require('../main/models/estimate');
const { fakeExecutable } = require('./helpers/fakebin');
const capabilities = require('../main/engines/capabilities');
const { recommendProfile, agenticCodingPreset, buildAgentSystemPrompt, buildOptimalProfileFromAssessment, buildOptimalProfileFromBenchmark, AGENT_TOOL_DIRECTIVE } = require('../main/profiles');
const { maxContextForMemory, assess } = require('../main/models/estimate');

function tmpdir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bm-eng-' + name + '-'));
}

function makeRegistry(t, opts = {}) {
  const dir = tmpdir(t);
  const reg = new EngineRegistry(dir, console, {
    builtinDir: opts.builtinDir || path.join(__dirname, '..', 'main', 'engines', 'builtin'),
    fetchImpl: opts.fetchImpl,
    osFilter: opts.osFilter ?? false // tests run on any platform
  });
  return { dir, reg };
}

describe('Engine registry', () => {
  test('loads five builtin descriptors on win32-capable filter', () => {
    const { dir, reg } = makeRegistry('load');
    const ids = reg.descriptors().map(d => d.id);
    assert.ok(ids.includes('llamacpp-cpu'));
    assert.ok(ids.includes('llamacpp-vulkan'));
    assert.ok(ids.includes('llamacpp-sycl'));
    assert.ok(ids.includes('ollama'));
    assert.ok(ids.includes('lemonade'));
    assert.equal(new Set(ids).size, ids.length, 'no duplicate ids');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('version registration, multiple versions, activation and rollback', () => {
    const { dir, reg } = makeRegistry('ver');
    reg.registerVersion('llamacpp-vulkan', 'b12300', '/fake/dir/a');
    reg.registerVersion('llamacpp-vulkan', 'b12400', '/fake/dir/b');
    const st = reg.state('llamacpp-vulkan');
    assert.equal(st.versions.length, 2);
    assert.equal(st.activeTag, 'b12400'); // newest installed is active
    // rollback to the older one
    reg.setActiveVersion('llamacpp-vulkan', 'b12300');
    assert.equal(reg.state('llamacpp-vulkan').activeTag, 'b12300');
    assert.equal(reg.activeVersionDir('llamacpp-vulkan'), '/fake/dir/a');
    // rollback target missing → error
    assert.throws(() => reg.setActiveVersion('llamacpp-vulkan', 'b99999'), /not installed/);
    // re-register same tag updates in place
    reg.registerVersion('llamacpp-vulkan', 'b12300', '/fake/dir/a2');
    assert.equal(reg.state('llamacpp-vulkan').versions.length, 2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('unknown engine raises a clear error', () => {
    const { dir, reg } = makeRegistry('unknown');
    assert.throws(() => reg.descriptor('nope-engine'), /Unknown engine/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('status(): uninstalled engine reported as not-installed with helpful error', async () => {
    const { dir, reg } = makeRegistry('status');
    const status = await reg.status();
    const cpu = status.find(s => s.id === 'llamacpp-cpu');
    assert.equal(cpu.installed, false);
    assert.equal(cpu.status, 'not-installed');
    assert.ok(cpu.error && /Install it|not found/i.test(cpu.error), 'has guidance text');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('status(): customPath registration marks installed', async () => {
    const { dir, reg } = makeRegistry('custom');
    reg.setCustomPath('ollama', process.execPath); // node binary as a stand-in "ollama"
    const status = await reg.status();
    const ol = status.find(s => s.id === 'ollama');
    assert.equal(ol.installed, true);
    assert.equal(ol.customPath, process.execPath);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('llama.cpp adapter argument mapping', () => {
  const d = { id: 'llamacpp-cpu', family: 'llama.cpp', serverBinary: 'llama-server', versionProbe: { args: ['--version'], regex: 'version:\\s*(\\d+)\\s*\\((\\w+)\\)' } };
  const a = new LlamaCppAdapter(d, { activeVersionDir: '/engines/dir' });

  test('context length is passed EXACTLY — never silently reduced', () => {
    const args = a.buildServerArgs('/m/model.gguf', { contextLength: 47777 }, { port: 8081, bind: '127.0.0.1' });
    const i = args.indexOf('--ctx-size');
    assert.notEqual(i, -1, '--ctx-size present');
    assert.equal(args[i + 1], '47777', 'exact context value passes through');
  });

  test('all core parameters map to the correct flags', () => {
    const params = {
      contextLength: 16384, threads: 6, threadsBatch: 8, gpuLayers: 12,
      batchSize: 1024, parallelSlots: 2, kvCacheType: 'q8_0',
      useMmap: false, flashAttention: true, thinkingMode: 'on', cpuMoeLayers: 10,
      extraArgs: '--verbose-prompt'
    };
    const args = a.buildServerArgs('/m/x.gguf', params, { port: 9000, bind: '0.0.0.0' });
    const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
    assert.equal(get('--ctx-size'), '16384');
    assert.equal(get('--threads'), '6');
    assert.equal(get('--threads-batch'), '8');
    assert.equal(get('--n-gpu-layers'), '12');
    assert.equal(get('--batch-size'), '1024');
    assert.equal(get('--parallel'), '2');
    assert.equal(get('-ctk'), 'q8_0');
    assert.equal(get('-ctv'), 'q8_0');
    assert.equal(get('--host'), '0.0.0.0');
    assert.equal(get('--port'), '9000');
    assert.equal(get('--load-mode'), 'none');
    assert.ok(args.includes('-fa') && get('-fa') === 'on');
    assert.deepEqual(args.slice(args.indexOf('--reasoning-format'), args.indexOf('--reasoning-format') + 2), ['--reasoning-format', 'deepseek']);
    assert.equal(get('--n-cpu-moe'), '10');
    assert.ok(args.includes('--verbose-prompt'));
    // Non-loopback + tool calling enabled gets an auto-generated API key.
    assert.match(get('--api-key'), /^bm-[0-9a-f]{48}$/);
    assert.equal(params.apiKey, get('--api-key'), 'generated key is exposed on the server params');
    assert.ok(!args.includes('--allow-unauthenticated-tools'));
  });

  test('kv f16 default emits no cache-type or flash-attention flags', () => {
    const args = a.buildServerArgs('/m/x.gguf', { contextLength: 4096, kvCacheType: 'f16' }, { port: 1, bind: '127.0.0.1' });
    assert.ok(!args.includes('-ctk'));
    assert.ok(!args.includes('-ctv'));
    assert.ok(!args.includes('-fa'));
    assert.ok(!args.includes('--cache-type-k'));
  });

  test('multi-slot, unified KV, cache reuse and slot save flags map to llama-server CLI', () => {
    const args = a.buildServerArgs('/m/x.gguf', {
      contextLength: 8192, parallelSlots: 3, kvUnified: true, cacheReuse: 256,
      slotSaveEnabled: true, slotSavePath: '/tmp/slot cache'
    }, { port: 1, bind: '127.0.0.1' });
    const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
    assert.equal(get('--parallel'), '3');
    assert.ok(args.includes('--kv-unified'));
    assert.equal(get('--cache-reuse'), '256');
    assert.equal(get('--slot-save-path'), '/tmp/slot cache');
  });

  test('cache reuse and slot save stay off when not configured', () => {
    const args = a.buildServerArgs('/m/x.gguf', { contextLength: 4096, cacheReuse: 0, slotSavePath: '' }, { port: 1, bind: '127.0.0.1' });
    assert.ok(!args.includes('--kv-unified'));
    assert.ok(!args.includes('--cache-reuse'));
    assert.ok(!args.includes('--slot-save-path'));
  });

  test('new slot flags honor an explicit false probe and work with older probes', () => {
    const d2 = { id: 'llamacpp-cpu', family: 'llama.cpp', serverBinary: 'llama-server' };
    const explicitFalse = { probed: true, helpFlags: { parallelSlots: true, kvUnified: false, cacheReuse: false, slotSavePath: false } };
    const blocked = new LlamaCppAdapter(d2, {}, explicitFalse).buildServerArgs('/m/x.gguf', {
      contextLength: 4096, parallelSlots: 2, kvUnified: true, cacheReuse: 256, slotSavePath: '/tmp/slots'
    }, { port: 1, bind: '127.0.0.1' });
    assert.ok(blocked.includes('--parallel'));
    assert.ok(!blocked.includes('--kv-unified'), 'explicit false suppresses unified KV');
    assert.ok(!blocked.includes('--cache-reuse'), 'explicit false suppresses cache reuse');
    assert.ok(!blocked.includes('--slot-save-path'), 'explicit false suppresses slot save path');

    const olderProbe = { probed: true, helpFlags: { parallelSlots: true } };
    const allowed = new LlamaCppAdapter(d2, {}, olderProbe).buildServerArgs('/m/x.gguf', {
      contextLength: 4096, parallelSlots: 2, kvUnified: true, cacheReuse: 256, slotSavePath: '/tmp/slots'
    }, { port: 1, bind: '127.0.0.1' });
    assert.ok(allowed.includes('--kv-unified'));
    assert.ok(allowed.includes('--cache-reuse'));
    assert.ok(allowed.includes('--slot-save-path'));
  });

  test('request overrides map sampling params', () => {
    const ov = a.buildRequestOverrides({ temperature: 0.7, topP: 0.9, topK: 60, repeatPenalty: 1.15, maxTokens: 512 });
    assert.deepEqual(ov, { temperature: 0.7, top_p: 0.9, top_k: 60, repeat_penalty: 1.15, max_tokens: 512 });
  });

  test('version output parsing from real llama-server format', () => {
    const out = 'ggml_cuda_init: found 0 CUDA devices\nversion: 5132 (8f3c21d)\nbuilt with MSVC';
    assert.deepEqual(LlamaCppAdapter.parseVersionOutput(out, 'version:\\s*(\\d+)\\s*\\((\\w+)\\)'), { build: '5132', commit: '8f3c21d', label: 'b5132 (8f3c21d)' });
    assert.equal(LlamaCppAdapter.parseVersionOutput('garbage', 'version:\\s*(\\d+)'), null);
  });

  test('executable missing → EngineError with guidance, not a crash', () => {
    const a2 = new LlamaCppAdapter(d, { activeVersionDir: null, customPath: null });
    assert.throws(() => a2.executablePath(), e => e instanceof EngineError && e.code === 'binary-missing');
    const a3 = new LlamaCppAdapter(d, { customPath: '/definitely/not/here/llama-server.exe' });
    assert.throws(() => a3.executablePath(), /Configured executable not found/);
  });
});

describe('llama.cpp v1.0 KV, MoE, flag hygiene and network auth', () => {
  const d = { id: 'llamacpp-cpu', family: 'llama.cpp', serverBinary: 'llama-server' };
  const a = new LlamaCppAdapter(d, {});

  test('FP8 KV emits short -ctk/-ctv flags and enables flash attention automatically', () => {
    const args = a.buildServerArgs('/m/x.gguf', { contextLength: 4096, kvCacheType: 'f8_e4m3' }, { port: 1, bind: '127.0.0.1' });
    const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
    assert.equal(get('-ctk'), 'f8_e4m3');
    assert.equal(get('-ctv'), 'f8_e4m3');
    assert.equal(get('-fa'), 'auto');
    assert.ok(!args.includes('--ctk'), 'never emit --ctk');
    assert.ok(!args.includes('--cache-type-k') && !args.includes('--cache-type-v'), 'short flags only');
  });

  test('quantized KV uses -fa on when flash attention is requested and -fa auto otherwise', () => {
    const on = a.buildServerArgs('/m/x.gguf', { contextLength: 4096, kvCacheType: 'q8_0', flashAttention: true }, { port: 1, bind: '127.0.0.1' });
    assert.equal(on[on.indexOf('-fa') + 1], 'on');
    assert.equal(on[on.indexOf('-ctk') + 1], 'q8_0');
    assert.equal(on[on.indexOf('-ctv') + 1], 'q8_0');
    const auto = a.buildServerArgs('/m/x.gguf', { contextLength: 4096, kvCacheType: 'q4_0', flashAttention: false }, { port: 1, bind: '127.0.0.1' });
    assert.equal(auto[auto.indexOf('-fa') + 1], 'auto');
  });

  test('FP8 KV-cache estimate uses 8 bits/element and saves 50% vs f16', () => {
    const model = {
      sizeBytes: 8 * 1024 ** 3, quant: 'Q4_K_M', nLayers: 32,
      nEmbd: 4096, nHead: 32, nHeadKv: 8, keyLength: 128, valueLength: 128,
      ctxTrain: 131072, isMoE: false, expertCount: 0
    };
    const f16 = estimateMemory(model, { contextLength: 4096, kvCacheType: 'f16' });
    const fp8 = estimateMemory(model, { contextLength: 4096, kvCacheType: 'f8_e4m3' });
    assert.equal(KV_BITS.f8_e4m3, 8);
    assert.equal(fp8.kvPerTokenBytes, 2048); // 8 KV heads × 256 dims × 1 byte
    assert.equal(fp8.kvBytes, 32 * 4096 * 2048);
    assert.equal(fp8.kvCacheType, 'f8_e4m3');
    assert.equal(fp8.kvSavingsBytes, f16.kvBytes - fp8.kvBytes);
    assert.equal(fp8.kvSavingsPct, 50);
    assert.ok(fp8.totalBytes < f16.totalBytes);
  });

  test('PARAM_SCHEMA and optimal profiles include f8_e4m3 and MoE expert-cache controls', () => {
    const kv = PARAM_SCHEMA.find(p => p.id === 'kvCacheType');
    assert.deepEqual(kv.options, ['f16', 'f8_e4m3', 'q8_0', 'q4_0']);
    const ids = PARAM_SCHEMA.map(p => p.id);
    for (const id of ['cpuMoe', 'moeCacheMib', 'moeCacheCpuShare']) assert.ok(ids.includes(id), `schema includes ${id}`);
    const profile = buildOptimalProfileFromAssessment({
      model: { ctxTrain: 32768, mtimeMs: 1 },
      assessment: { status: 'likely-compatible' },
      requested: { engineId: 'llamacpp-cuda12', params: { contextLength: 8192, kvCacheType: 'f8_e4m3', flashAttention: true } },
      engine: { id: 'llamacpp-cuda12', activeTag: 'b1', acceleration: 'gpu-cuda' }
    });
    assert.equal(profile.kvCacheType, 'f8_e4m3');
  });

  test('removed v1.0 legacy flags and --allow-unauthenticated-tools are stripped everywhere', () => {
    const legacy = new LlamaCppAdapter(d, {
      customDefaultFlags: '--defrag-thold 0.1 -dt 0.2 --no-mmap --mlock --keep-default --allow-unauthenticated-tools'
    });
    const args = legacy.buildServerArgs('/m/My Model.gguf', {
      contextLength: 4096,
      useMmap: false,
      extraArgs: '--defrag-thold "0.5" --defrag-thold=0.7 --mmap --direct-io 1 --unrelated value --allow-unauthenticated-tools'
    }, { port: 1, bind: '127.0.0.1' });
    assert.ok(!args.some(x => /defrag|allow-unauthenticated/i.test(x)));
    assert.ok(!args.includes('-dt') && !args.includes('0.1') && !args.includes('0.2') && !args.includes('0.5') && !args.includes('0.7'));
    assert.ok(!args.includes('--no-mmap') && !args.includes('--mmap') && !args.includes('--mlock') && !args.includes('--direct-io'));
    assert.equal(args[args.indexOf('--load-mode') + 1], 'none');
    assert.ok(args.includes('--keep-default'));
    assert.ok(args.includes('--unrelated') && args.includes('value'));
    assert.deepEqual(stripLegacyFlags(['--defrag-thold', '0.1', '--x']), ['--x']);
  });

  test('MoE host-memory expert cache flags emit and stay capability-gated', () => {
    const args = a.buildServerArgs('/m/x.gguf', {
      contextLength: 4096, cpuMoe: true, moeCacheMib: 4096, moeCacheCpuShare: 0.25
    }, { port: 1, bind: '127.0.0.1' });
    assert.ok(args.includes('-cmoe'));
    assert.equal(args[args.indexOf('--moe-cache-mib') + 1], '4096');
    assert.equal(args[args.indexOf('--moe-cache-cpu-share') + 1], '0.25');
    const legacyLayers = a.buildServerArgs('/m/x.gguf', { contextLength: 4096, cpuMoeLayers: 8 }, { port: 1, bind: '127.0.0.1' });
    assert.equal(legacyLayers[legacyLayers.indexOf('--n-cpu-moe') + 1], '8');

    const supported = new LlamaCppAdapter(d, {}, { probed: true, helpFlags: { cpuMoe: true, moeCacheMib: true, moeCacheCpuShare: true } });
    const yes = supported.buildServerArgs('/m/x.gguf', { contextLength: 4096, cpuMoe: true, moeCacheMib: 2048, moeCacheCpuShare: 0.5 }, { port: 1, bind: '127.0.0.1' });
    assert.ok(yes.includes('-cmoe') && yes.includes('--moe-cache-mib') && yes.includes('--moe-cache-cpu-share'));
    const unsupported = new LlamaCppAdapter(d, {}, { probed: true, helpFlags: { cpuMoe: false, moeCacheMib: false, moeCacheCpuShare: false } });
    const no = unsupported.buildServerArgs('/m/x.gguf', { contextLength: 4096, cpuMoe: true, moeCacheMib: 2048, moeCacheCpuShare: 0.5 }, { port: 1, bind: '127.0.0.1' });
    assert.ok(!no.includes('-cmoe') && !no.includes('--moe-cache-mib') && !no.includes('--moe-cache-cpu-share'));
  });

  test('recommended MoE profile sets host expert cache only when supported', () => {
    const model = { ctxTrain: 32768, isMoE: true };
    const caps = { helpFlags: { cpuMoeLayers: true, cpuMoe: true, moeCacheMib: true, moeCacheCpuShare: true, flashAttention: true } };
    const p = recommendProfile('moe', { model, capabilities: caps, logicalCores: 12 });
    assert.equal(p.params.cpuMoeLayers, 12);
    assert.equal(p.params.moeCacheMib, 4096);
    assert.equal(p.params.moeCacheCpuShare, 0.25);
    assert.ok(p.notes.some(n => /\-\-moe-cache-mib/.test(n)));
    const oldCaps = recommendProfile('moe', { model, capabilities: { helpFlags: { cpuMoeLayers: true } }, logicalCores: 12 });
    assert.ok(!('moeCacheMib' in oldCaps.params));
    assert.ok(!('moeCacheCpuShare' in oldCaps.params));
    const allCpu = recommendProfile('moe', {
      model,
      capabilities: { helpFlags: { cpuMoeLayers: false, cpuMoe: true, moeCacheMib: false, moeCacheCpuShare: false } },
      logicalCores: 12
    });
    assert.equal(allCpu.params.cpuMoe, true);
    assert.ok(!('cpuMoeLayers' in allCpu.params));
  });

  test('non-loopback host with tool calling auto-generates --api-key and never allows unauthenticated tools', () => {
    const params = { contextLength: 4096, extraArgs: '--allow-unauthenticated-tools' };
    const args = a.buildServerArgs('/m/x.gguf', params, { port: 1, bind: '0.0.0.0' });
    const i = args.indexOf('--api-key');
    assert.ok(i >= 0, '--api-key present');
    const key = args[i + 1];
    assert.match(key, /^bm-[0-9a-f]{48}$/);
    assert.equal(params.apiKey, key, 'generated key exposed on server params');
    assert.ok(!args.includes('--allow-unauthenticated-tools'));
    for (const host of ['192.168.1.20', '100.64.0.7', 'tailscale-host']) {
      const p = { contextLength: 4096 };
      const lan = a.buildServerArgs('/m/x.gguf', p, { port: 1, bind: host });
      assert.ok(lan.includes('--api-key'), `${host} is non-loopback`);
    }
  });

  test('loopback and tools-disabled hosts stay unauthenticated; explicit apiKey is reused', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]']) {
      const params = { contextLength: 4096 };
      const args = a.buildServerArgs('/m/x.gguf', params, { port: 1, bind: host });
      assert.ok(!args.includes('--api-key'), `${host} stays unauthenticated`);
      assert.equal(params.apiKey, undefined);
    }
    const offParams = { contextLength: 4096, toolCalling: false };
    const off = a.buildServerArgs('/m/x.gguf', offParams, { port: 1, bind: '192.168.1.5' });
    assert.ok(!off.includes('--api-key'), 'tools disabled does not need a key');
    const mcpParams = { contextLength: 4096, toolCalling: false, mcpEnabled: true };
    const mcp = a.buildServerArgs('/m/x.gguf', mcpParams, { port: 1, bind: '192.168.1.5' });
    assert.ok(mcp.includes('--api-key'), 'MCP enabled on non-loopback still gets a key');
    const explicit = { contextLength: 4096, apiKey: 'my-secret' };
    const args = a.buildServerArgs('/m/x.gguf', explicit, { port: 1, bind: '0.0.0.0' });
    assert.equal(args[args.indexOf('--api-key') + 1], 'my-secret');
    assert.equal(isLoopbackBind('127.0.0.1'), true);
    assert.equal(isLoopbackBind('0.0.0.0'), false);
    assert.equal(isLoopbackBind('100.64.0.1'), false);
  });
});

describe('Tool-calling flags and Agent Mode prompt', () => {
  const d = { id: 'llamacpp-cpu', family: 'llama.cpp', serverBinary: 'llama-server' };
  const caps = (jinja) => ({ probed: true, helpFlags: { jinja }, devices: [] });

  test('llama-server gets --jinja by default when the binary supports it', () => {
    const a = new LlamaCppAdapter(d, {}, caps(true));
    const args = a.buildServerArgs('/m/x.gguf', { contextLength: 4096 }, { port: 1, bind: '127.0.0.1' });
    assert.ok(args.includes('--jinja'), 'default tool calling enables the Jinja template path');
  });

  test('toolCalling:true keeps --jinja; toolCalling:false omits it', () => {
    const a = new LlamaCppAdapter(d, {}, caps(true));
    const on = a.buildServerArgs('/m/x.gguf', { contextLength: 4096, toolCalling: true }, { port: 1, bind: '127.0.0.1' });
    assert.ok(on.includes('--jinja'));
    const off = a.buildServerArgs('/m/x.gguf', { contextLength: 4096, toolCalling: false }, { port: 1, bind: '127.0.0.1' });
    assert.ok(!off.includes('--jinja'), 'explicitly disabled tool calling does not force Jinja');
  });

  test('--jinja is gated by probed capability', () => {
    const a = new LlamaCppAdapter(d, {}, caps(false));
    const args = a.buildServerArgs('/m/x.gguf', { contextLength: 4096, toolCalling: true }, { port: 1, bind: '127.0.0.1' });
    assert.ok(!args.includes('--jinja'), 'unsupported flag is never sent');
  });

  test('recommended profiles serialize toolCalling for supported backends', () => {
    const on = recommendProfile('cpu-performance', {
      model: { ctxTrain: 8192 },
      capabilities: { helpFlags: { jinja: true } },
      logicalCores: 8
    });
    assert.equal(on.params.toolCalling, true);
    const off = recommendProfile('cpu-performance', {
      model: { ctxTrain: 8192 },
      capabilities: { helpFlags: { jinja: false } },
      logicalCores: 8
    });
    assert.equal(off.params.toolCalling, false, 'probed binary without --jinja disables tool calling');
  });

  test('capability summary exposes tool calling', () => {
    const on = capabilities.summarize({ family: 'llama.cpp' }, caps(true));
    assert.equal(on.toolCalling, true);
    assert.equal(on.chatTemplate, 'jinja');
    const off = capabilities.summarize({ family: 'llama.cpp' }, caps(false));
    assert.equal(off.toolCalling, false);
    assert.equal(capabilities.summarize({ family: 'llama.cpp' }, { probed: false }).toolCalling, null);
    assert.equal(capabilities.summarize({ family: 'ollama' }, null).toolCalling, true);
  });

  test('Agent Mode strips speculative-decoding flags from custom defaults and extra args', () => {
    const a = new LlamaCppAdapter(d, {
      customDefaultFlags: '--spec-default --draft-model /tmp/draft.gguf --draft-max 8 --keep-default'
    }, caps(true));
    const args = a.buildServerArgs('/m/x.gguf', {
      contextLength: 4096,
      toolCalling: true,
      extraArgs: '--draft-min 1 --draft-p-min=0.7 --spec-type ngram -md /tmp/draft2.gguf --unrelated value'
    }, { port: 1, bind: '127.0.0.1' });
    assert.ok(args.includes('--jinja'), 'tool calling keeps --jinja');
    assert.ok(!args.some(x => /^--(?:spec|draft)/i.test(x) || x === '-md' || x.startsWith('-md=')), 'no speculative flags remain');
    assert.ok(!args.includes('/tmp/draft.gguf'), 'draft model path is removed with its flag');
    assert.ok(!args.includes('/tmp/draft2.gguf'), '-md value is removed with its flag');
    assert.ok(!args.includes('ngram'), 'spec-type value is removed with its flag');
    assert.ok(args.includes('--keep-default'), 'unrelated custom default is preserved');
    assert.ok(args.includes('--unrelated') && args.includes('value'), 'unrelated extra args are preserved');
  });

  test('speculative flags stay only when toolCalling is explicitly false', () => {
    const a = new LlamaCppAdapter(d, {
      customDefaultFlags: '--spec-default --draft-model /tmp/draft.gguf --keep-default'
    }, caps(true));
    const args = a.buildServerArgs('/m/x.gguf', {
      contextLength: 4096,
      toolCalling: false,
      extraArgs: '--draft-max 8 --unrelated'
    }, { port: 1, bind: '127.0.0.1' });
    assert.ok(!args.includes('--jinja'));
    assert.ok(args.includes('--spec-default'));
    assert.ok(args.includes('--draft-model') && args.includes('/tmp/draft.gguf'));
    assert.ok(args.includes('--draft-max') && args.includes('8'));
    assert.ok(args.includes('--keep-default'));
    assert.ok(args.includes('--unrelated'));
  });

  test('quoted extra args keep spaces and speculative flags with quoted paths are removed', () => {
    const a = new LlamaCppAdapter(d, {}, caps(true));
    const args = a.buildServerArgs('/m/My Model.gguf', {
      contextLength: 4096,
      extraArgs: '--chat-template "/tmp/my template.jinja" --draft-model "/tmp/draft model.gguf" --spec-default --keep value'
    }, { port: 1, bind: '127.0.0.1' });
    assert.ok(args.includes('/m/My Model.gguf'), 'model path with spaces stays one argument');
    assert.ok(args.includes('/tmp/my template.jinja'), 'quoted extra arg keeps its space');
    assert.ok(!args.includes('"--chat-template"') && !args.includes('"my'));
    assert.ok(!args.some(x => /^--(?:spec|draft)/i.test(x)), 'speculative flags are removed');
    assert.ok(!args.includes('/tmp/draft model.gguf'), 'quoted draft path is removed with its flag');
    assert.ok(args.includes('--keep') && args.includes('value'), 'unrelated extra args remain');
  });

  test('Agentic Coding preset enforces context, temperature and tool calling and serializes to llama-server flags', () => {
    const preset = agenticCodingPreset({
      model: { ctxTrain: 40960 },
      capabilities: { helpFlags: { jinja: true } },
      logicalCores: 8
    });
    assert.equal(preset.id, 'agentic-coding');
    assert.equal(preset.label, 'Agentic Coding');
    assert.equal(preset.requiresExplicitApply, true);
    assert.ok(preset.params.contextLength >= 16384);
    assert.equal(preset.params.temperature, 0.15);
    assert.equal(preset.params.toolCalling, true);
    const a = new LlamaCppAdapter(d, {}, caps(true));
    const args = a.buildServerArgs('/m/x.gguf', preset.params, { port: 1, bind: '127.0.0.1' });
    const ctxIdx = args.indexOf('--ctx-size');
    assert.ok(args.includes('--jinja'));
    assert.ok(ctxIdx >= 0 && Number(args[ctxIdx + 1]) >= 16384);
  });

  test('Agentic Coding preset still requests 16k+ for a short-training model and explains the tradeoff', () => {
    const preset = agenticCodingPreset({ model: { ctxTrain: 8192 } });
    assert.equal(preset.params.contextLength, 16384);
    assert.ok(preset.notes.some(n => /below 16384/i.test(n)));
    const viaGoal = recommendProfile('agentic-coding', { model: { ctxTrain: 40960 } });
    assert.equal(viaGoal.id, 'agentic-coding');
    assert.ok(viaGoal.params.contextLength >= 16384);
  });

  test('Agentic Coding preset defaults prefix cache reuse to 256 and max-throughput pairs slots with unified KV when supported', () => {
    const preset = agenticCodingPreset({ model: { ctxTrain: 40960 }, capabilities: { helpFlags: { jinja: true, cacheReuse: true } }, logicalCores: 8 });
    assert.equal(preset.params.cacheReuse, 256);
    assert.ok(preset.notes.some(n => /cache-reuse 256/i.test(n)));
    const max = recommendProfile('max-throughput', {
      model: { ctxTrain: 32768 }, hardware: { logicalCores: 12 },
      capabilities: { helpFlags: { parallelSlots: true, kvUnified: true } }, logicalCores: 12
    });
    assert.ok(max.params.parallelSlots > 1);
    assert.equal(max.params.kvUnified, true);
    assert.ok(max.notes.some(n => /--kv-unified/.test(n)));
  });

  test('Agent Mode prompt is generated dynamically from the live tools with no hardcoded server or phantom names', () => {
    const prompt = buildAgentSystemPrompt([
      { type: 'function', function: { name: 'read_file', description: 'Read a workspace file' } },
      { name: 'write_file', description: 'Write a workspace file' }
    ], 'You are a local assistant.');
    assert.match(prompt, /You are a local assistant\./);
    assert.match(prompt, /read_file: Read a workspace file/);
    assert.match(prompt, /write_file: Write a workspace file/);
    assert.equal(prompt.includes('ide_write_file'), false);
    assert.equal(prompt.includes('tim-mcp-bridge'), false);
    assert.equal(AGENT_TOOL_DIRECTIVE.includes('ide_write_file'), false);
    const listed = [...prompt.matchAll(/^- ([A-Za-z0-9_-]+)/gm)].map(m => m[1]);
    assert.deepEqual(listed, ['read_file', 'write_file']);
    const empty = buildAgentSystemPrompt([], '');
    assert.match(empty, /Available tools: none\./);
    assert.match(empty, /no tools are registered/);
    assert.equal(empty.includes('tim-mcp-bridge'), false);
  });
});

describe('Speculative decoding draft pairing and LoRA flags', () => {
  const d = { id: 'llamacpp-cpu', family: 'llama.cpp', serverBinary: 'llama-server' };
  const a = new LlamaCppAdapter(d, {}, { probed: true, helpFlags: { jinja: true }, devices: [] });

  test('toolCalling:false emits -md draft path and --draft-max', () => {
    const args = a.buildServerArgs('/m/base.gguf', {
      contextLength: 4096,
      toolCalling: false,
      draftModelId: '/m/draft model.gguf',
      draftMax: 8
    }, { port: 1, bind: '127.0.0.1' });
    const md = args.indexOf('-md');
    assert.ok(md >= 0, '-md is present');
    assert.equal(args[md + 1], '/m/draft model.gguf', 'draft path stays one argument');
    const dm = args.indexOf('--draft-max');
    assert.ok(dm >= 0);
    assert.equal(args[dm + 1], '8');
  });

  test('draft pairing is suppressed while tool calling or Agent Mode is active', () => {
    const defaultOn = a.buildServerArgs('/m/base.gguf', {
      contextLength: 4096,
      draftModelId: '/m/draft.gguf',
      draftMax: 8
    }, { port: 1, bind: '127.0.0.1' });
    assert.ok(!defaultOn.includes('-md'), 'default tool calling suppresses draft decoding');
    assert.ok(!defaultOn.includes('--draft-max'));
    assert.ok(!defaultOn.includes('/m/draft.gguf'));
    const agentOn = a.buildServerArgs('/m/base.gguf', {
      contextLength: 4096,
      toolCalling: false,
      agentMode: true,
      draftModelId: '/m/draft.gguf',
      draftMax: 8
    }, { port: 1, bind: '127.0.0.1' });
    assert.ok(!agentOn.includes('-md'), 'Agent Mode suppresses draft decoding');
    assert.ok(!agentOn.includes('/m/draft.gguf'));
  });

  test('LoRA adapters emit --lora or --lora-scaled with clamped scales', () => {
    const args = a.buildServerArgs('/m/base.gguf', {
      contextLength: 4096,
      toolCalling: false,
      loras: [
        { path: '/m/adapter A.gguf', scale: 1 },
        { path: '/m/b.gguf', scale: 0.5 },
        { path: '/m/c.gguf', scale: 3 },
        '/m/d.gguf',
        { path: '', scale: 0.5 }
      ]
    }, { port: 1, bind: '127.0.0.1' });
    const flags = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--lora' || args[i] === '--lora-scaled') flags.push([args[i], args[i + 1]]);
    }
    assert.deepEqual(flags, [
      ['--lora', '/m/adapter A.gguf'],
      ['--lora-scaled', '/m/b.gguf:0.5'],
      ['--lora-scaled', '/m/c.gguf:2'],
      ['--lora', '/m/d.gguf']
    ]);
  });

  test('profile builders preserve normalized draft and LoRA fields', () => {
    const profile = buildOptimalProfileFromBenchmark({
      model: { ctxTrain: 8192 },
      run: {
        engineId: 'llamacpp-cpu',
        params: {
          contextLength: 4096,
          draftModelId: '/m/draft.gguf',
          draftMax: '16',
          loras: [{ path: '/m/a.gguf', scale: 0.5 }, { path: '/m/b.gguf', scale: 5 }]
        },
        summary: { okReps: 1, tg128: 10 }
      }
    });
    assert.equal(profile.draftModelId, '/m/draft.gguf');
    assert.equal(profile.draftMax, 16);
    assert.deepEqual(profile.loras, [
      { path: '/m/a.gguf', scale: 0.5 },
      { path: '/m/b.gguf', scale: 2 }
    ]);
  });
});

describe('Ollama adapter', () => {
  const d = { id: 'ollama', family: 'ollama', versionProbe: { args: ['--version'], regex: 'ollama version is\\s+(\\S+)' } };
  test('num_ctx passes exact context; thinking flag maps to request body', () => {
    const a = new OllamaAdapter(d, {});
    const ov = a.buildRequestOverrides({ contextLength: 33333, temperature: 0.5, maxTokens: 128 }, 'llama3', 'on');
    assert.equal(ov.options.num_ctx, 33333);
    assert.equal(ov.options.temperature, 0.5);
    assert.equal(ov.options.num_predict, 128);
    assert.equal(ov.think, true);
  });

  test('thinkingMode off sends EXPLICIT think:false (models that think by default)', () => {
    const a = new OllamaAdapter(d, {});
    const off = a.buildRequestOverrides({ contextLength: 8192 }, 'llama3', 'off');
    assert.equal(off.think, false, 'disabling thinking must request think:false, not omit it');
    const auto = a.buildRequestOverrides({ contextLength: 8192 }, 'llama3', 'auto');
    assert.equal('think' in auto, false, 'auto leaves the engine default untouched');
  });
  test('listModels reads /api/tags (ollama registry shape)', async () => {
    const a = new OllamaAdapter(d, {});
    const fake = async () => ({
      ok: true,
      json: async () => ({ models: [{ name: 'qwen3:8b', size: 5e9, details: { quantization_level: 'Q4_K_M', family: 'qwen2', parameter_size: '8.2B' } }] })
    });
    const models = await a.listModels('http://x', fake);
    assert.equal(models[0].id, 'qwen3:8b');
    assert.equal(models[0].quant, 'Q4_K_M');
  });
  test('version parsing', () => {
    assert.deepEqual(OllamaAdapter.parseVersionOutput('ollama version is 0.40.17', 'ollama version is\\s+(\\S+)'), { build: '0.40.17', commit: null, label: '0.40.17' });
  });
});

describe('Lemonade adapter', () => {
  const d = { id: 'lemonade', family: 'lemonade', versionProbe: { args: ['-v'], regex: '([0-9]+\\.[0-9]+\\.[0-9]+)' } };
  test('lemond server args with port (no legacy serve subcommand)', () => {
    const a = new LemonadeAdapter(d, {});
    const args = a.buildServerArgs(null, {}, { port: 8000, bind: '127.0.0.1' });
    assert.equal(args.includes('serve'), false);
    assert.deepEqual(args.slice(0, 2), ['--port', '8000']);
  });
  test('legacy lemonade-server binary keeps the serve subcommand', () => {
    const a = new LemonadeAdapter(d, { customPath: '/tmp/lemonade-server' });
    const args = a.buildServerArgs(null, {}, { port: 8000, bind: '127.0.0.1' });
    assert.equal(args[0], 'serve');
    assert.ok(args.includes('--port') && args.includes('8000'));
  });
  test('launch mode follows the binary executablePath selects, not PATH fallback', () => {
    const dir = tmpdir('lemonade-resolve');
    const active = path.join(dir, 'active');
    const pathDir = path.join(dir, 'path');
    fs.mkdirSync(active);
    fs.mkdirSync(pathDir);
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const activeLemond = path.join(active, 'lemond' + suffix);
    const pathLegacy = path.join(pathDir, 'lemonade-server' + suffix);
    fs.writeFileSync(activeLemond, 'x');
    fs.writeFileSync(pathLegacy, 'x');
    if (process.platform !== 'win32') {
      fs.chmodSync(activeLemond, 0o755);
      fs.chmodSync(pathLegacy, 0o755);
    }
    const oldPath = process.env.PATH;
    process.env.PATH = pathDir;
    try {
      const a = new LemonadeAdapter({ ...d, serverBinary: 'lemond' }, { activeVersionDir: active });
      assert.equal(a.executablePath(), activeLemond);
      const args = a.buildServerArgs(null, {}, { port: 8000, bind: '127.0.0.1' });
      assert.deepEqual(args.slice(0, 2), ['--port', '8000']);
      assert.equal(args.includes('serve'), false);
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test('listModels handles array and wrapped shapes', async () => {
    const a = new LemonadeAdapter(d, {});
    const models = await a.listModels('http://x', async () => ({
      ok: true, json: async () => ({ data: [{ id: 'Llama-3.2-1B-Instruct-Hybrid' }] })
    }));
    assert.equal(models[0].id, 'Llama-3.2-1B-Instruct-Hybrid');
  });
});

describe('Param schema', () => {
  test('covers all required user-configurable parameters', () => {
    const ids = PARAM_SCHEMA.map(p => p.id);
    for (const required of ['contextLength', 'threads', 'gpuLayers', 'batchSize', 'parallelSlots', 'kvUnified', 'cacheReuse', 'slotSaveEnabled', 'slotSavePath', 'temperature', 'topP', 'topK', 'repeatPenalty', 'maxTokens', 'kvCacheType', 'useMmap', 'flashAttention', 'thinkingMode', 'toolCalling']) {
      assert.ok(ids.includes(required), `schema includes ${required}`);
    }
  });
});

describe('Multi-slot KV memory accounting', () => {
  const model = {
    sizeBytes: 1_000_000_000, quant: 'Q4_K_M', nLayers: 32,
    nEmbd: 4096, nHead: 32, nHeadKv: 8, keyLength: 128, valueLength: 128,
    ctxTrain: 131072, isMoE: false
  };

  test('unified KV shares one pool across parallel slots while per-slot scales by slot count', () => {
    const base = estimateMemory(model, { contextLength: 4096, kvCacheType: 'f16' });
    const perSlotEst = estimateMemory(model, { contextLength: 4096, kvCacheType: 'f16', parallelSlots: 2, kvUnified: false });
    const unifiedEst = estimateMemory(model, { contextLength: 4096, kvCacheType: 'f16', parallelSlots: 2, kvUnified: true });
    assert.equal(perSlotEst.kvAllocationBytes, base.kvBytes * 2);
    assert.equal(perSlotEst.kvAllocationMode, 'per-slot');
    assert.equal(perSlotEst.totalBytes, base.weightsBytes + base.kvBytes * 2 + base.computeBufBytes);
    assert.equal(unifiedEst.kvAllocationBytes, base.kvBytes);
    assert.equal(unifiedEst.kvAllocationMode, 'unified');
    assert.equal(unifiedEst.totalBytes, base.totalBytes);

    const avail = { freeBytes: 24e9, totalBytes: 44e9 };
    const perSlotVerdict = assess(model, base, avail, 4096, 2, { kvCacheType: 'f16', kvUnified: false });
    const unifiedVerdict = assess(model, base, avail, 4096, 2, { kvCacheType: 'f16', kvUnified: true });
    assert.equal(perSlotVerdict.kvAllocationBytes, base.kvBytes * 2);
    assert.equal(perSlotVerdict.kvAllocationMode, 'per-slot');
    assert.equal(unifiedVerdict.kvAllocationBytes, base.kvBytes);
    assert.equal(unifiedVerdict.kvAllocationMode, 'unified');
    assert.ok(unifiedVerdict.need < perSlotVerdict.need);

    const budget = base.weightsBytes + base.computeBufBytes + base.kvBytes * 2;
    const perSlotCeiling = maxContextForMemory(model, budget, { kvCacheType: 'f16', parallelSlots: 2, kvUnified: false });
    const unifiedCeiling = maxContextForMemory(model, budget, { kvCacheType: 'f16', parallelSlots: 2, kvUnified: true });
    assert.equal(perSlotCeiling, 4096);
    assert.ok(unifiedCeiling > perSlotCeiling, 'unified pool fits more context in the same memory');
  });
});

describe('Engine installer (mock network)', () => {
  function makeFakeZip() {
    // Build a real zip the installer can Expand-Archive / unzip.
    // Include both platform spellings: staged-binary validation expects the
    // name matching the host platform (llama-server on POSIX, .exe on Windows).
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-zip-'));
    const exe = path.join(tmp, 'llama-server.exe');
    fs.writeFileSync(exe, fakeExecutable({ platform: 'win32' }));
    fs.writeFileSync(path.join(tmp, 'llama-server'), fakeExecutable({ platform: 'linux' }));
    const zip = path.join(tmp, 'fake.zip');
    const { spawnSync, execSync } = require('child_process');
    if (process.platform === 'win32') {
      const r = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `Compress-Archive -LiteralPath @('${exe.replace(/'/g, "''")}','${path.join(tmp, 'llama-server').replace(/'/g, "''")}') -DestinationPath '${zip.replace(/'/g, "''")}' -Force`
      ], { windowsHide: true, encoding: 'utf8', timeout: 60000 });
      if (r.status !== 0) throw new Error(`Compress-Archive failed: ${r.stderr || r.stdout || r.status}`);
    } else {
      try {
        execSync(`cd ${JSON.stringify(tmp)} && zip -q fake.zip llama-server.exe llama-server`);
      } catch (_) {
        execSync(`python3 - <<'PY'\nimport zipfile\nz=zipfile.ZipFile(${JSON.stringify(zip)},'w')\nz.write(${JSON.stringify(path.join(tmp,'llama-server.exe'))},'llama-server.exe')\nz.write(${JSON.stringify(path.join(tmp,'llama-server'))},'llama-server')\nz.close()\nPY`);
      }
    }
    return { zip, tmp };
  }

  test('resolveTag via stable pointer, install→register→uninstall roundtrip', async () => {
    const { zip, tmp: zipTmp } = makeFakeZip();
    const { dir, reg } = makeRegistry('inst');
    // Override builtin dir: use our own minimal descriptor so the installer has real templates.
    const descDir = path.join(dir, 'desc');
    fs.mkdirSync(descDir);
    const descriptor = {
      id: 'llamacpp-vulkan', family: 'llama.cpp', displayName: 'Vulkan', acceleration: 'gpu-vulkan',
      os: [process.platform], serverBinary: 'llama-server', api: 'openai',
      install: {
        type: 'github-release-zip',
        repo: 'ggml-org/llama.cpp',
        assetTemplate: 'llama-{tag}-bin-win-vulkan-x64.zip',
        checksumTemplate: 'http://local/SHA256SUMS-{tag}.txt',
        stableTagPointer: 'http://local/nightly-tag.txt'
      },
      versionProbe: { type: 'cli', args: ['--version'], regex: 'version:\\s*(\\d+)' },
      readyProbe: { type: 'http', path: '/health' }, defaultPort: 8082, defaultBind: '127.0.0.1'
    };
    fs.writeFileSync(path.join(descDir, 'test-vulkan.json'), JSON.stringify(descriptor));

    let tagFetches = 0;
    const crypto = require('crypto');
    const zipDigest = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
    const fetchImpl = async (url, init = {}) => {
      if (url.includes('SHA256SUMS-')) {
        const tag = (url.match(/SHA256SUMS-(.*)\.txt/) || [])[1] || 'b12359';
        return { ok: true, status: 200, text: async () => `${zipDigest}  llama-${tag}-bin-win-vulkan-x64.zip\n` };
      }
      if (init && (init.method === 'HEAD' || init.method === 'head')) return { ok: true, status: 200 };
      if (url.includes('nightly-tag.txt')) {
        tagFetches++;
        return { ok: true, text: async () => 'b12359\n' };
      }
      if (url.endsWith('llama-b12359-bin-win-vulkan-x64.zip')) {
        const data = fs.readFileSync(zip);
        return {
          ok: true, status: 200,
          headers: new Map([['content-length', String(data.length)]]),
          body: (() => {
            const { Readable } = require('stream');
            return Readable.toWeb(Readable.from(data));
          })()
        };
      }
      throw new Error('unexpected url ' + url);
    };
    const reg2 = new EngineRegistry(dir, console, { builtinDir: descDir, fetchImpl });
    const installer = new EngineInstaller(reg2, console, { fetchImpl });

    const resolved = await installer.resolveTag(descriptor, null);
    assert.equal(resolved.tag, 'b12359', 'stable pointer tag resolved');
    assert.equal(resolved.via, 'stable-pointer');
    assert.equal(tagFetches, 1);

    const res = await installer.install('llamacpp-vulkan', {});
    assert.equal(res.tag, 'b12359');
    const exePath = path.join(res.dir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server.exe');
    assert.ok(fs.existsSync(exePath), 'extracted binary exists');
    const st = reg2.state('llamacpp-vulkan');
    assert.equal(st.activeTag, 'b12359');
    assert.equal(st.versions.length, 1);

    // install again → alreadyInstalled no-op
    const res2 = await installer.install('llamacpp-vulkan', {});
    assert.equal(res2.alreadyInstalled, true);
    assert.equal(reg2.state('llamacpp-vulkan').versions.length, 1);

    // uninstall refuses paths outside engines dir
    reg2.registerVersion('llamacpp-vulkan', 'evil', '/etc', { activate: false });
    assert.throws(() => installer.uninstall('llamacpp-vulkan', 'evil'), /Refusing to remove/);
    // uninstall real version works
    installer.uninstall('llamacpp-vulkan', 'b12359');
    assert.equal(reg2.state('llamacpp-vulkan').versions.length, 1);
    assert.ok(!fs.existsSync(res.dir), 'removed from disk');

    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(zipTmp, { recursive: true, force: true });
  });

  test('explicit tag wins over stable pointer', async () => {
    const { dir, reg } = makeRegistry('tag2');
    const descriptor = {
      id: 'llamacpp-cpu', family: 'llama.cpp', os: [process.platform], install: {
        type: 'github-release-zip', repo: 'ggml-org/llama.cpp',
        assetTemplate: 'llama-{tag}-bin-win-cpu-x64.zip',
        stableTagPointer: 'http://local/nightly-tag.txt'
      }
    };
    const descDir = path.join(dir, 'desc');
    fs.mkdirSync(descDir);
    fs.writeFileSync(path.join(descDir, 'cpu.json'), JSON.stringify(descriptor));
    const reg2 = new EngineRegistry(dir, console, { builtinDir: descDir });
    const installer = new EngineInstaller(reg2, console, { fetchImpl: async () => { throw new Error('network should not be needed'); } });
    const resolved = await installer.resolveTag(descriptor, 'b11000');
    assert.equal(resolved.tag, 'b11000');
    assert.equal(resolved.via, 'explicit');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('adapter factory rejects unknown family', () => {
    assert.throws(() => createAdapter({ family: 'magic-engine' }, {}), /Unknown engine family/);
  });
});
