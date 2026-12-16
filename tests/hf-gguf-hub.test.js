'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { buildGguf } = require('./helpers/ggufbuilder');
const { summarize, GGUF_METADATA_VERSION } = require('../main/models/gguf');
const hf = require('../main/models/huggingface');
const { GgufDownloader } = require('../main/models/downloader');
const { ModelLibrary } = require('../main/models/library');
const { ServerController } = require('../main/server/controller');
const { findFreePort } = require('../main/server/ports');

function tmpdir(prefix = 'bm-hf-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { 'content-type': 'application/json' },
    json: async () => data
  };
}

function writeModel(dir, name, extraKv = {}) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, buildGguf({ kv: extraKv }));
  return file;
}

describe('GGUF extended metadata', () => {
  test('extracts chat template, BOS/EOS, tools, reasoning tags and vision', () => {
    const dir = tmpdir();
    const file = path.join(dir, 'vision-model.gguf');
    const template = '<|im_start|>system {{ tools }}<|im_end|><|im_start|>assistant<think>plan</think><tool_call>{"name":"x"}</tool_call>';
    fs.writeFileSync(file, buildGguf({
      kv: {
        'tokenizer.chat_template': ['string', template],
        'tokenizer.ggml.bos_token_id': ['u32', 1],
        'tokenizer.ggml.eos_token_id': ['u32', 2],
        'tokenizer.ggml.eot_token_id': ['u32', 3],
        'tokenizer.ggml.add_bos_token': ['bool', true],
        'general.tags': ['array_str', ['tool-calling', 'reasoning', 'vision']],
        'clip.has_vision_encoder': ['bool', true]
      }
    }));
    const s = summarize(file, fs.statSync(file));
    assert.equal(s.metadataVersion, GGUF_METADATA_VERSION);
    assert.equal(s.chatTemplate, template);
    assert.equal(s.chatTemplateLength, template.length);
    assert.equal(s.bosTokenId, 1);
    assert.equal(s.eosTokenId, 2);
    assert.equal(s.eotTokenId, 3);
    assert.equal(s.addBosToken, true);
    assert.equal(s.supportsTools, true);
    assert.equal(s.toolCallStyle, 'xml');
    assert.ok(s.toolCallMarkers.includes('<tool_call>'));
    assert.ok(s.reasoningTags.some(t => t.name === 'think' && t.open === '<think>'));
    assert.equal(s.supportsThinking, true);
    assert.equal(s.hasVision, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('detects pipe-style thought tags and JSON tool templates', () => {
    const dir = tmpdir();
    const file = path.join(dir, 'reasoner.gguf');
    const template = '{% if tools %}{{ tools | tojson }}{% endif %}<|thought|>think<|/thought|>';
    fs.writeFileSync(file, buildGguf({ kv: { 'tokenizer.chat_template': ['string', template] } }));
    const s = summarize(file, fs.statSync(file));
    assert.ok(s.reasoningTags.some(t => t.name === 'thought'));
    assert.equal(s.supportsTools, true);
    assert.equal(s.toolCallStyle, 'json');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('Hugging Face search and file metadata', () => {
  test('filters GGUF repositories by parameter size and quant', async () => {
    const models = [
      {
        id: 'org/Qwen2.5-VL-7B-Instruct-GGUF', downloads: 100, likes: 4, tags: ['gguf', 'vision'],
        siblings: [
          { rfilename: 'Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf' },
          { rfilename: 'Qwen2.5-VL-7B-Instruct-Q8_0.gguf' },
          { rfilename: 'mmproj-Qwen2.5-VL-f16.gguf' }
        ]
      },
      {
        id: 'org/Llama-3.1-8B-Instruct-GGUF', downloads: 50, likes: 2, tags: ['gguf'],
        siblings: [{ rfilename: 'Llama-3.1-8B-Instruct-Q4_K_M.gguf' }]
      }
    ];
    const fetchImpl = async url => {
      assert.match(url, /\/api\/models\?/);
      return jsonResponse(models);
    };
    const res = await hf.searchModels({ query: 'qwen', parameterSize: '7B', quant: 'Q4_K_M' }, { fetchImpl, baseUrl: 'https://hf.test' });
    assert.equal(res.length, 1);
    assert.equal(res[0].repoId, 'org/Qwen2.5-VL-7B-Instruct-GGUF');
    assert.equal(res[0].mmprojCount, 1);
    assert.equal(res[0].quants.includes('Q4_K_M'), true);
    const modelFile = res[0].files.find(f => !f.isMmproj);
    assert.equal(modelFile.pairedMmprojPath, 'mmproj-Qwen2.5-VL-f16.gguf');
  });

  test('lists tree files with LFS SHA256 and download URLs', async () => {
    const tree = [
      { type: 'file', path: 'Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf', size: 4700000000, lfs: { size: 4700000000, oid: 'a'.repeat(64) } },
      { type: 'file', path: 'mmproj-Qwen2.5-VL-f16.gguf', size: 800000000, lfs: { size: 800000000, oid: 'b'.repeat(64) } },
      { type: 'file', path: 'README.md', size: 10 }
    ];
    const fetchImpl = async url => {
      assert.match(url, /\/tree\/main$/);
      return jsonResponse(tree);
    };
    const files = await hf.listRepoFiles('org/Qwen2.5-VL-7B-Instruct-GGUF', { fetchImpl, baseUrl: 'https://hf.test' });
    assert.equal(files.length, 2);
    const model = files.find(f => !f.isMmproj);
    assert.equal(model.sha256, 'a'.repeat(64));
    assert.match(model.downloadUrl, /\/resolve\/main\/Qwen2\.5-VL-7B-Instruct-Q4_K_M\.gguf$/);
    assert.equal(model.pairedMmprojPath, 'mmproj-Qwen2.5-VL-f16.gguf');
  });

  test('library adds pre-download fit estimates from estimate.js', async () => {
    const dataDir = tmpdir('bm-hf-lib-');
    const tree = [{ type: 'file', path: 'Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf', size: 4700000000, lfs: { size: 4700000000, oid: 'a'.repeat(64) } }];
    const fetchImpl = async () => jsonResponse(tree);
    const lib = new ModelLibrary(dataDir, console, { fetchImpl, hfBaseUrl: 'https://hf.test' });
    const files = await lib.listHuggingFaceFiles('org/repo', { availableBytes: 16e9, contextLength: 8192 });
    assert.equal(files.length, 1);
    assert.ok(files[0].estimate.totalBytes > files[0].sizeBytes);
    assert.equal(files[0].fit.level, 'ok');
    assert.equal(files[0].fit.availableBytes, 16e9);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('mmproj pairing', () => {
  test('auto-pairs a generic projector in the same directory', async () => {
    const dataDir = tmpdir('bm-mmproj-data-');
    const modelsDir = tmpdir('bm-mmproj-models-');
    const modelPath = writeModel(modelsDir, 'Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf');
    const projectorPath = writeModel(modelsDir, 'mmproj-model-f16.gguf');
    const lib = new ModelLibrary(dataDir, console);
    lib.addScanDir(modelsDir);
    await lib.refresh();
    const model = lib.get(modelPath);
    assert.equal(model.mmprojPath, projectorPath);
    assert.equal(model.mmprojAuto, true);
    assert.equal(lib.linkedMmprojFor(modelPath), projectorPath);
    assert.equal(lib.mmprojForModel(modelPath)[0].path, projectorPath);
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(modelsDir, { recursive: true, force: true });
  });

  test('matches named projectors to the right parent and supports explicit links', async () => {
    const dataDir = tmpdir('bm-mmproj-data-');
    const modelsDir = tmpdir('bm-mmproj-models-');
    const qwen = writeModel(modelsDir, 'Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf');
    const llama = writeModel(modelsDir, 'Llama-3.2-Vision-11B-Instruct-Q4_K_M.gguf');
    const qwenProj = writeModel(modelsDir, 'mmproj-Qwen2.5-VL-f16.gguf');
    const llamaProj = writeModel(modelsDir, 'mmproj-Llama-3.2-Vision-f16.gguf');
    const lib = new ModelLibrary(dataDir, console);
    lib.addScanDir(modelsDir);
    await lib.refresh();
    assert.equal(lib.get(qwen).mmprojPath, qwenProj);
    assert.equal(lib.get(llama).mmprojPath, llamaProj);

    lib.linkMmproj(qwen, llamaProj);
    assert.equal(lib.linkedMmprojFor(qwen), llamaProj);
    assert.equal(lib.get(qwen).mmprojAuto, false);
    lib.linkMmproj(qwen, null);
    assert.equal(lib.linkedMmprojFor(qwen), qwenProj);
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(modelsDir, { recursive: true, force: true });
  });

  test('prefers F16 when a repository ships several generic projectors', () => {
    const files = hf.pairMmprojFiles([
      { path: 'Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf', sizeBytes: 4.7e9 },
      { path: 'mmproj-BF16.gguf', sizeBytes: 1.3e9 },
      { path: 'mmproj-F16.gguf', sizeBytes: 1.3e9 },
      { path: 'mmproj-F32.gguf', sizeBytes: 2.7e9 }
    ]);
    assert.equal(files.find(f => !f.isMmproj).pairedMmprojPath, 'mmproj-F16.gguf');
  });

  test('pairMmprojFiles pairs repository paths without filesystem access', () => {
    const files = hf.pairMmprojFiles([
      { path: 'Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf', sizeBytes: 4.7e9 },
      { path: 'mmproj-Qwen2.5-VL-f16.gguf', sizeBytes: 0.8e9 },
      { path: 'Llama-3.2-Vision-11B-Q4_K_M.gguf', sizeBytes: 7e9 },
      { path: 'mmproj-Llama-3.2-Vision-f16.gguf', sizeBytes: 1e9 }
    ]);
    assert.equal(files.find(f => f.fileName.startsWith('Qwen')).pairedMmprojPath, 'mmproj-Qwen2.5-VL-f16.gguf');
    assert.equal(files.find(f => f.fileName.startsWith('Llama')).pairedMmprojPath, 'mmproj-Llama-3.2-Vision-f16.gguf');
  });

  test('controller passes the linked projector automatically unless explicitly set', async () => {
    const dataDir = tmpdir('bm-mmproj-ctl-');
    const captured = [];
    const registry = {
      descriptor: () => ({ id: 'llamacpp-cpu', family: 'llama.cpp', api: 'openai', readyProbe: { type: 'http', path: '/health' } }),
      adapter: () => ({
        executablePath: () => '/definitely/missing/llama-server',
        buildServerArgs: (model, params) => { captured.push({ model, params }); return ['-m', model]; }
      })
    };
    const library = { getProfile: () => null, linkedMmprojFor: () => '/models/mmproj.gguf' };
    const ctl = new ServerController(registry, console, { dataDir, library, readyTimeoutMs: 1000 });
    const port = await findFreePort(19100 + Math.floor(Math.random() * 300), '127.0.0.1');
    await assert.rejects(() => ctl.start({ engineId: 'llamacpp-cpu', modelPath: '/models/model.gguf', port, bind: '127.0.0.1', params: {} }));
    assert.equal(captured[0].params.mmprojPath, '/models/mmproj.gguf');
    const port2 = await findFreePort(19400 + Math.floor(Math.random() * 300), '127.0.0.1');
    await assert.rejects(() => ctl.start({ engineId: 'llamacpp-cpu', modelPath: '/models/model.gguf', port: port2, bind: '127.0.0.1', params: { mmprojPath: '/custom/mmproj.gguf' } }));
    assert.equal(captured[1].params.mmprojPath, '/custom/mmproj.gguf');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('Resumable GGUF downloader', () => {
  test('resumes from .part with Range and verifies SHA256', async () => {
    const dir = tmpdir('bm-dl-');
    const content = Buffer.from('GGUF'.repeat(100));
    const part = path.join(dir, 'model.gguf.part');
    fs.writeFileSync(part, content.subarray(0, 40));
    let range = null;
    const events = [];
    const fetchImpl = async (url, opts) => {
      range = opts.headers.Range;
      return {
        ok: true, status: 206,
        headers: { 'content-range': `bytes 40-${content.length - 1}/${content.length}`, 'content-length': String(content.length - 40) },
        body: content.subarray(40)
      };
    };
    const dl = new GgufDownloader(dir, console, { fetchImpl, progressIntervalMs: 0, onProgress: p => events.push(p) });
    const rec = await dl.download({
      repoId: 'org/repo', path: 'model.gguf', fileName: 'model.gguf',
      url: 'https://hf.test/org/repo/resolve/main/model.gguf',
      destinationDir: dir, sizeBytes: content.length, expectedSha256: sha256(content)
    });
    assert.equal(range, 'bytes=40-');
    assert.equal(rec.status, 'completed');
    assert.equal(rec.verified, true);
    assert.equal(rec.sha256, sha256(content));
    assert.deepEqual(fs.readFileSync(path.join(dir, 'model.gguf')), content);
    assert.equal(fs.existsSync(part), false);
    assert.ok(events.some(e => e.status === 'downloading'));
    assert.ok(events.some(e => e.status === 'completed'));
    assert.equal(dl.list()[0].status, 'completed');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('rejects a checksum mismatch and removes the bad .part', async () => {
    const dir = tmpdir('bm-dl-bad-');
    const content = Buffer.from('not the expected bytes');
    const fetchImpl = async () => ({
      ok: true, status: 200,
      headers: { 'content-length': String(content.length) },
      body: content
    });
    const dl = new GgufDownloader(dir, console, { fetchImpl, progressIntervalMs: 0 });
    const rec = await dl.download({
      repoId: 'org/repo', path: 'model.gguf', fileName: 'model.gguf',
      url: 'https://hf.test/model.gguf', destinationDir: dir,
      sizeBytes: content.length, expectedSha256: '0'.repeat(64)
    });
    assert.equal(rec.status, 'error');
    assert.equal(rec.errorCode, 'checksum-mismatch');
    assert.match(rec.error, /SHA256 checksum mismatch/);
    assert.equal(fs.existsSync(path.join(dir, 'model.gguf')), false);
    assert.equal(fs.existsSync(path.join(dir, 'model.gguf.part')), false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('pauses, persists state, and resumes from the partial file', async () => {
    const dir = tmpdir('bm-dl-pause-');
    const content = Buffer.alloc(200, 7);
    let calls = 0;
    let firstProgressResolve;
    const firstProgress = new Promise(resolve => { firstProgressResolve = resolve; });
    const fetchImpl = async (url, opts) => {
      calls++;
      if (calls === 1) {
        return {
          ok: true, status: 200,
          headers: { 'content-length': String(content.length) },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(content.subarray(0, 40));
              setTimeout(() => {
                try { controller.enqueue(content.subarray(40)); controller.close(); } catch (_) { /* canceled */ }
              }, 500);
            }
          })
        };
      }
      assert.equal(opts.headers.Range, 'bytes=40-');
      return {
        ok: true, status: 206,
        headers: { 'content-range': `bytes 40-${content.length - 1}/${content.length}`, 'content-length': String(content.length - 40) },
        body: content.subarray(40)
      };
    };
    const dl1 = new GgufDownloader(dir, console, {
      fetchImpl, progressIntervalMs: 0,
      onProgress: p => { if (p.status === 'downloading' && p.downloadedBytes >= 40) firstProgressResolve(); }
    });
    const started = dl1.start({
      repoId: 'org/repo', path: 'model.gguf', fileName: 'model.gguf',
      url: 'https://hf.test/model.gguf', destinationDir: dir,
      sizeBytes: content.length, expectedSha256: sha256(content)
    });
    await firstProgress;
    const paused = await dl1.pause(started.id);
    assert.equal(paused.status, 'paused');
    assert.equal(fs.statSync(path.join(dir, 'model.gguf.part')).size, 40);

    const dl2 = new GgufDownloader(dir, console, { fetchImpl, progressIntervalMs: 0 });
    assert.equal(dl2.get(started.id).status, 'paused');
    const resumed = dl2.resume(started.id);
    assert.equal(resumed.status, 'downloading');
    await dl2.wait(started.id);
    const done = dl2.get(started.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.verified, true);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'model.gguf')), content);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
