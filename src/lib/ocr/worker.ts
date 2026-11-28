/// <reference lib="webworker" />
import * as ort from 'onnxruntime-web/wasm';
import { detectLines, detectProb, linesFromProb, pageOrientation, readHandwriting, recognizeLine, runOcr, type Tensor } from './pipeline';
import type { WorkerRequest, WorkerResponse } from './types';

declare const self: DedicatedWorkerGlobalScope;

let det: ort.InferenceSession | null = null;
let rec: ort.InferenceSession | null = null;
let ori: ort.InferenceSession | null = null;
let dict: string[] = [];
let initPromise: Promise<void> | null = null;

const post = (msg: WorkerResponse, transfer: Transferable[] = []) => self.postMessage(msg, transfer);

async function fetchWithProgress(url: string, label: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Failed to download ${label} (HTTP ${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    post({ type: 'progress', file: label, loaded, total });
  }
  const out = new Uint8Array(loaded);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

async function init(base: string, helper?: boolean) {
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
  ort.env.wasm.proxy = false;
  const [detBuf, recBuf, oriBuf, dictJson] = await Promise.all([
    fetchWithProgress(base + 'models/det.onnx', 'detector'),
    fetchWithProgress(base + 'models/rec.onnx', 'recognizer'),
    helper ? null : fetchWithProgress(base + 'models/ori.onnx', 'orientation').catch(() => null),
    fetch(base + 'models/rec_dict.json').then((r) => r.json() as Promise<string[]>),
  ]);
  const opts: ort.InferenceSession.SessionOptions = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  det = await ort.InferenceSession.create(detBuf, opts);
  rec = await ort.InferenceSession.create(recBuf, opts);
  if (oriBuf) ori = await ort.InferenceSession.create(oriBuf, opts);
  dict = dictJson;
}

function runner(session: () => ort.InferenceSession) {
  return async (input: Tensor): Promise<Tensor> => {
    const s = session();
    const feeds = { [s.inputNames[0]]: new ort.Tensor('float32', input.data, input.dims) };
    const out = await s.run(feeds);
    const t = out[s.outputNames[0]];
    return { data: t.data as Float32Array, dims: t.dims as number[] };
  };
}

// Model runs are serialized: ONNX Runtime sessions can't run concurrently, and serial order lets
// the main thread re-prioritize between lines.
let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
};

self.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    initPromise ??= init(msg.base, msg.helper);
    try {
      await initPromise;
      post({ type: 'ready', backend: `wasm${ort.env.wasm.numThreads && ort.env.wasm.numThreads > 1 ? ` ×${ort.env.wasm.numThreads}` : ''}` });
    } catch (e) {
      initPromise = null;
      post({ type: 'error', message: String((e as Error)?.message ?? e) });
    }
    return;
  }
  try {
    if (!initPromise) throw new Error('OCR engine not initialized');
    await initPromise;
    if (msg.type === 'run') {
      const { lines, ms } = await serial(() => runOcr(msg.det, msg.src, msg.opts, runner(() => det!), runner(() => rec!), dict));
      post({ type: 'result', id: msg.id, lines, ms });
    } else if (msg.type === 'orient') {
      if (!ori) { post({ type: 'oriented', id: msg.id, rotate: 0, scores: [1, 0, 0, 0] }); return; }
      const r = await serial(() => pageOrientation(msg.crops, runner(() => ori!)));
      post({ type: 'oriented', id: msg.id, ...r });
    } else if (msg.type === 'write') {
      const chars = await serial(() => readHandwriting(msg.src, runner(() => rec!), dict));
      post({ type: 'written', id: msg.id, chars });
    } else if (msg.type === 'detect') {
      const geoms = await serial(() => detectLines(msg.det, msg.width, msg.height, msg.opts, runner(() => det!)));
      post({ type: 'detected', id: msg.id, geoms: geoms.map((g) => ({ quad: g.quad, vertical: g.vertical, score: g.score, mid: g.mid, width: g.width })) });
    } else if (msg.type === 'detProb') {
      const p = await serial(() => detectProb(msg.det, runner(() => det!)));
      const data = new Float32Array(p.data); // a copy we own, so it can be handed over
      post({ type: 'prob', id: msg.id, data, width: p.width, height: p.height }, [data.buffer]);
    } else if (msg.type === 'detPost') {
      const geoms = linesFromProb(msg.prob, msg.pw, msg.ph, msg.width, msg.height, msg.opts);
      post({ type: 'detected', id: msg.id, geoms: geoms.map((g) => ({ quad: g.quad, vertical: g.vertical, score: g.score, mid: g.mid, width: g.width })) });
    } else if (msg.type === 'rec') {
      const line = await serial(() => recognizeLine(msg.src, msg.geom, runner(() => rec!), dict));
      post({ type: 'recognized', id: msg.id, line });
    }
  } catch (e) {
    post({ type: 'error', id: msg.id, message: String((e as Error)?.message ?? e) });
  }
};
