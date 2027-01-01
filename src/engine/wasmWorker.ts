/// <reference lib="webworker" />

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type WasmExports = {
  memory: WebAssembly.Memory;
  haneoka_buffer_alloc: (len: number) => number;
  haneoka_buffer_free: (ptr: number, len: number) => void;
  haneoka_string_free: (ptr: number) => void;
  haneoka_context_json: (ptr: number) => number;
  haneoka_context_stream_wasm: (ptr: number) => number;
  haneoka_cooperative_clock?: (on: number) => void;
  haneoka_search_floor?: (val: number) => void;
  haneoka_cancel?: () => void;
};

type WebAssemblyWithJspi = typeof WebAssembly & {
  Suspending?: new (fn: (...args: unknown[]) => unknown) => unknown;
  promising?: <T extends (...args: unknown[]) => unknown>(fn: T) => (...args: Parameters<T>) => Promise<ReturnType<T>>;
};

const Wasm = WebAssembly as WebAssemblyWithJspi;

let wasm: WasmExports | null = null;
let wasmModule: WebAssembly.Module | null = null;
let encodedCatalog: Uint8Array | null = null;
let handle = 0;
let cachedCharts: string[] = [];
let chartCacheLimit = 4;
let useJspi = false;
let nextYieldAt = 0;
let activeJobId = 0;
let activeCancelled = false;
const cancelledJobIds = new Set<number>();
let onProgress: ((payload: Record<string, unknown>) => void) | null = null;

const mc = new MessageChannel();
let yieldResolve: (() => void) | null = null;
mc.port1.onmessage = () => {
  const fn = yieldResolve;
  yieldResolve = null;
  fn?.();
};
const microYield = () =>
  new Promise<void>((resolve) => {
    yieldResolve = resolve;
    mc.port2.postMessage(null);
  });

const nowMs = () => performance.timeOrigin + performance.now();

function readCString(ptr: number): string {
  const start = ptr >>> 0;
  const mem = new Uint8Array(wasm!.memory.buffer);
  let end = start;
  while (mem[end]) end++;
  return decoder.decode(mem.subarray(start, end));
}

function progressHook(ptr: number) {
  if (!ptr) {
    if (activeCancelled) {
      wasm?.haneoka_cancel?.();
      return;
    }
    const now = nowMs();
    if (!useJspi || now < nextYieldAt) return;
    nextYieldAt = now + 16;
    return microYield();
  }
  try {
    const obj = JSON.parse(readCString(ptr)) as Record<string, unknown>;
    onProgress?.(obj);
  } catch {
    // ignore malformed snapshot
  }
}

async function instantiateIfNeeded() {
  if (wasm && handle) return;
  if (!wasmModule || !encodedCatalog) throw new Error('worker-not-initialized');
  const hasJspi = Boolean(Wasm.Suspending && Wasm.promising);
  const env: Record<string, unknown> = {
    haneoka_now_ms: nowMs,
    haneoka_progress: hasJspi
      ? new Wasm.Suspending!(progressHook as (...args: unknown[]) => unknown)
      : (p: number) => {
          if (p) {
            try {
              onProgress?.(JSON.parse(readCString(p)) as Record<string, unknown>);
            } catch {
              // ignore
            }
          }
        },
  };
  const instance = await WebAssembly.instantiate(wasmModule, { env } as WebAssembly.Imports);
  wasm = instance.exports as unknown as WasmExports;
  const created = await callWasmJson([
    encoder.encode('{"op":"create","dedicated":true,"data":'),
    encodedCatalog,
    encoder.encode(',"trustedScores":true}'),
  ]);
  handle = Number(created.handle);
  chartCacheLimit = Number(created.chartCacheLimit ?? 4);
  cachedCharts = [];
}

async function callWasmJson(
  payload: unknown | Uint8Array[],
  stream = false,
  cooperative = false
): Promise<Record<string, unknown>> {
  const chunks: Uint8Array[] = Array.isArray(payload)
    ? (payload as Uint8Array[])
    : [payload instanceof Uint8Array ? payload : encoder.encode(JSON.stringify(payload))];
  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
  const ptr = wasm!.haneoka_buffer_alloc(totalLen + 1) >>> 0;
  const view = new Uint8Array(wasm!.memory.buffer, ptr, totalLen + 1);
  let offset = 0;
  for (const c of chunks) {
    view.set(c, offset);
    offset += c.length;
  }
  view[totalLen] = 0;

  let outPtr = 0;
  const hasJspi = Boolean(Wasm.Suspending && Wasm.promising);
  useJspi = cooperative && hasJspi && Boolean(wasm!.haneoka_cooperative_clock);
  nextYieldAt = nowMs() + 16;

  try {
    wasm!.haneoka_cooperative_clock?.(useJspi ? 1 : 0);
    const fn = stream ? wasm!.haneoka_context_stream_wasm : wasm!.haneoka_context_json;
    outPtr = hasJspi ? (await Wasm.promising!(fn as (...a: unknown[]) => unknown)(ptr)) as number : fn(ptr);
    const parsed = JSON.parse(readCString(outPtr)) as Record<string, unknown>;
    if (typeof parsed.error === 'string') throw new Error(parsed.error);
    if (Array.isArray(parsed.cachedCharts)) {
      cachedCharts = parsed.cachedCharts.map(String);
    }
    return parsed;
  } catch (err) {
    if (err instanceof WebAssembly.RuntimeError) {
      wasm = null;
      handle = 0;
      cachedCharts = [];
    }
    throw err;
  } finally {
    useJspi = false;
    if (wasm) {
      if (outPtr) wasm.haneoka_string_free(outPtr);
      wasm.haneoka_buffer_free(ptr, totalLen + 1);
    }
  }
}

function buildPayloadWithCharts(
  envelope: Record<string, unknown>,
  chartBytesList: { song: { songId: number; difficulty: number }; bytes: Uint8Array }[]
): Uint8Array[] {
  const head = JSON.stringify(envelope);
  const chunks: Uint8Array[] = [encoder.encode(head.slice(0, -1) + ',"charts":[')];
  const comma = encoder.encode(',');
  chartBytesList.forEach((entry, idx) => {
    if (idx > 0) chunks.push(comma);
    chunks.push(entry.bytes);
  });
  chunks.push(encoder.encode(']}'));
  return chunks;
}

function filterNeededCharts(
  charts: { song: { songId: number; difficulty: number }; bytes: Uint8Array }[]
): { song: { songId: number; difficulty: number }; bytes: Uint8Array }[] {
  const simCache = [...cachedCharts];
  const toSend: { song: { songId: number; difficulty: number }; bytes: Uint8Array }[] = [];
  for (const c of charts) {
    const key = `${c.song.songId}:${c.song.difficulty}`;
    const idx = simCache.indexOf(key);
    if (idx >= 0) {
      simCache.splice(idx, 1);
    } else {
      toSend.push(c);
    }
    simCache.push(key);
    if (simCache.length > chartCacheLimit) simCache.shift();
  }
  return toSend;
}

let queue = Promise.resolve();

self.onmessage = (ev: MessageEvent) => {
  const msg = ev.data;
  if (msg.op === 'cancel') {
    if (typeof msg.jobId === 'number') {
      cancelledJobIds.add(msg.jobId);
    }
    if (!msg.jobId || msg.jobId === activeJobId) {
      activeCancelled = true;
      if (useJspi) wasm?.haneoka_cancel?.();
    }
    return;
  }

  queue = queue.then(async () => {
    try {
      if (msg.op === 'init') {
        const t0 = performance.now();
        wasmModule = msg.wasmModule as WebAssembly.Module;
        encodedCatalog = msg.encodedCatalog as Uint8Array;
        wasm = null;
        handle = 0;
        cachedCharts = [];
        cancelledJobIds.clear();
        await instantiateIfNeeded();
        const wExports = wasm as WasmExports | null;
        self.postMessage({
          id: msg.id,
          ok: true,
          setupMs: Math.round(performance.now() - t0),
          chartCacheLimit,
          jspi: Boolean(Wasm.Suspending && Wasm.promising && wExports?.haneoka_cooperative_clock),
        });
        return;
      }

      if (cancelledJobIds.delete(msg.id)) {
        self.postMessage({ id: msg.id, ok: false, cancelled: true, error: 'Cancelled' });
        return;
      }

      await instantiateIfNeeded();
      if (cancelledJobIds.delete(msg.id)) {
        self.postMessage({ id: msg.id, ok: false, cancelled: true, error: 'Cancelled' });
        return;
      }

      activeJobId = msg.id;
      activeCancelled = false;

      const charts = (msg.charts ?? []) as { song: { songId: number; difficulty: number }; bytes: Uint8Array }[];
      const needed = filterNeededCharts(charts);

      if (msg.op === 'run') {
        let lastSent = 0;
        onProgress = (u) => {
          if (activeCancelled) return;
          const hits = (u.completedSong as { hits?: unknown[] } | undefined)?.hits ?? (u.hits as unknown[] | undefined);
          if (hits && hits.length) {
            const now = performance.now();
            if (now - lastSent >= 120) {
              lastSent = now;
              self.postMessage({ id: msg.id, type: 'snapshot', hits });
            }
          }
        };
        const t0 = performance.now();
        try {
          const envelope = {
            op: 'run',
            handle,
            request: msg.request,
            reportSearchWork: false,
            exportScores: true,
          };
          const res = await callWasmJson(buildPayloadWithCharts(envelope, needed), true, true);
          if (activeCancelled) {
            self.postMessage({ id: msg.id, ok: false, cancelled: true, error: 'Cancelled' });
          } else {
            self.postMessage({ id: msg.id, ok: true, elapsedMs: performance.now() - t0, res });
          }
        } finally {
          onProgress = null;
          activeJobId = 0;
          activeCancelled = false;
          cancelledJobIds.delete(msg.id);
        }
      } else if (msg.op === 'arenaCandidates') {
        const envelope = {
          op: 'arenaCandidates',
          handle,
          request: msg.request,
          references: msg.references,
        };
        const res = await callWasmJson(buildPayloadWithCharts(envelope, needed), false, false);
        const wasCancelled = activeCancelled || cancelledJobIds.delete(msg.id);
        activeJobId = 0;
        activeCancelled = false;
        if (wasCancelled) {
          self.postMessage({ id: msg.id, ok: false, cancelled: true, error: 'Cancelled' });
        } else {
          self.postMessage({ id: msg.id, ok: true, res: res.candidates });
        }
      } else if (msg.op === 'sectionMetrics') {
        const envelope = {
          op: 'sectionMetrics',
          handle,
          request: msg.request,
        };
        const res = await callWasmJson(buildPayloadWithCharts(envelope, needed), false, false);
        const wasCancelled = activeCancelled || cancelledJobIds.delete(msg.id);
        activeJobId = 0;
        activeCancelled = false;
        if (wasCancelled) {
          self.postMessage({ id: msg.id, ok: false, cancelled: true, error: 'Cancelled' });
        } else {
          self.postMessage({ id: msg.id, ok: true, res: res.metrics });
        }
      } else if (msg.op === 'evaluate') {
        const envelope = {
          op: 'evaluateAll',
          handle,
          request: msg.request,
        };
        const res = await callWasmJson(buildPayloadWithCharts(envelope, needed), false, false);
        const wasCancelled = activeCancelled || cancelledJobIds.delete(msg.id);
        activeJobId = 0;
        activeCancelled = false;
        if (wasCancelled) {
          self.postMessage({ id: msg.id, ok: false, cancelled: true, error: 'Cancelled' });
        } else {
          self.postMessage({ id: msg.id, ok: true, res: res.evaluations });
        }
      }
    } catch (err) {
      const wasCancelled = activeCancelled || cancelledJobIds.delete(msg.id);
      activeJobId = 0;
      activeCancelled = false;
      onProgress = null;
      self.postMessage({
        id: msg.id,
        ok: false,
        cancelled: wasCancelled,
        error: wasCancelled ? 'Cancelled' : err instanceof Error ? err.message : String(err),
      });
    }
  });
};
