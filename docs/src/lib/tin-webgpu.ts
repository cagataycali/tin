// The Tin model on this tab's GPU (WebGPU via WebLLM), for `model: "tin:0.8b"` / `"tin:2b"` in the playground.
// Loaded only when a visitor picks it: WebLLM (~6 MB of JS) is a dynamic import, the weights are fetched once and kept
// in the Cache API for the next visit. Used from the playground worker; works on any page that has WebGPU.

import { webllmFetch, type CompletionEngine } from '../../../src/webllm-local.ts'
// the small build's size is what a first run really fetched (site/live-check.mjs), so every page says the same number
import measured from '../../../site/data/live-demo.json'

const HF = 'https://huggingface.co/cagataydev/'
/** The WebGPU builds: our q4f16_1 weights + WebLLM's prebuilt Qwen3.5 library, both from our Hugging Face repo. */
export const WEB_BUILDS: Record<string, { repo: string; lib: string; mb: number }> = {
  '0.8b': { repo: HF + 'tin-0.8b-q4f16_1-MLC', lib: 'Qwen3.5-0.8B-q4f16_1_cs1k-webgpu.wasm', mb: measured.downloadedMB },
  // 2b: what a first run in headed Chrome fetched from huggingface.co (docs/src/data/model-runs.json)
  '2b': { repo: HF + 'tin-2b-q4f16_1-MLC', lib: 'Qwen3.5-2B-q4f16_1_cs1k-webgpu.wasm', mb: 1087 },
}
/** `tin` alone means tin:2b on the CLI; in a tab the small one is the sensible default. */
export const WEB_DEFAULT = '0.8b'

/** The size a model name asks for: the CLI build ids (cagataydev/tin-2b-v3-4bit) and tin:<size> both work. */
export function webSize(model: string): string {
  const m = /(?:^|[-:/])(0\.8b|2b|4b)(?=[-/\s]|$)/i.exec(model)
  const s = m ? m[1].toLowerCase() : WEB_DEFAULT
  if (!WEB_BUILDS[s]) throw new Error(`tin:${s} is not built for the browser yet; use tin:0.8b or tin:2b`)
  return s
}

/** Why the Tin model can't run here, or undefined when it can. */
export async function webgpuProblem(): Promise<string | undefined> {
  const gpu = (globalThis.navigator as any)?.gpu
  if (!gpu) return 'this browser has no WebGPU (Chrome or Edge 113+, Safari 26+)'
  try {
    const adapter = await gpu.requestAdapter()
    if (!adapter) return 'WebGPU is there but found no usable GPU'
    // the weights are 16-bit: without this feature the load fails after the download
    if (adapter.features && !adapter.features.has('shader-f16')) return 'this GPU lacks 16-bit shaders (WebGPU shader-f16)'
  } catch (e) {
    return 'WebGPU failed to start: ' + String((e as Error)?.message ?? e)
  }
  return undefined
}

export interface WebProgress { size: string; progress: number; text: string; mb: number }

/** One engine per size, created on first use; `onProgress` sees the download and the shader compile. */
export function webEngines(onProgress: (p: WebProgress) => void): (model: string) => Promise<CompletionEngine> {
  const engines = new Map<string, Promise<CompletionEngine>>()
  return (model) => {
    const size = webSize(model)
    let e = engines.get(size)
    if (!e) {
      const b = WEB_BUILDS[size]
      e = import('@mlc-ai/web-llm').then((webllm) =>
        webllm.CreateMLCEngine(`tin-${size}`, {
          appConfig: { model_list: [{ model: b.repo, model_id: `tin-${size}`, model_lib: `${b.repo}/resolve/main/${b.lib}`, overrides: { context_window_size: 8192 } }] },
          initProgressCallback: (r: { progress: number; text: string }) => onProgress({ size, progress: r.progress, text: r.text, mb: b.mb }),
        }) as unknown as Promise<CompletionEngine>,
      )
      e.catch(() => engines.delete(size))
      engines.set(size, e)
    }
    return e
  }
}

/** The `fetch` to give envModels: the `tin` provider's Chat Completions calls are answered on this tab's GPU. */
export const webModelFetch = (onProgress: (p: WebProgress) => void): typeof fetch => webllmFetch(webEngines(onProgress))
