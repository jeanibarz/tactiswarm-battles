/**
 * WebGPU Vision Commentary Web Worker (zero server cost for self-watched matches).
 *
 * Loads a compact quantized multimodal vision model via Transformers.js (ONNX Runtime Web
 * with WebGPU backend + IndexedDB caching) completely off the UI thread.
 */

let processor = null;
let model = null;
let systemPrompt = "";
let recentLines = [];

async function loadTransformers() {
  // Dynamically load Transformers.js v3/v4 ESM bundle from CDN only when user enables WebGPU mode
  return import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1/dist/transformers.min.js");
}

self.onmessage = async (ev) => {
  const msg = (ev && ev.data) || {};
  if (msg.type === "init") {
    systemPrompt = String(msg.systemPrompt || "");
    recentLines = [];
    const modelId = String(msg.modelId || "onnx-community/SmolVLM2-500M-Video-Instruct");
    try {
      self.postMessage({ type: "status", state: "downloading", modelId });
      const tf = await loadTransformers();
      const { AutoProcessor, AutoModelForVision2Seq, env } = tf;
      env.allowLocalModels = false;
      env.useBrowserCache = true;
      processor = await AutoProcessor.from_pretrained(modelId);
      model = await AutoModelForVision2Seq.from_pretrained(modelId, {
        dtype: "q4",
        device: "webgpu",
        progress_callback: (p) => {
          if (p && typeof p.progress === "number") {
            self.postMessage({ type: "status", state: "downloading", modelId, progress: Math.round(p.progress) });
          }
        },
      });
      self.postMessage({ type: "status", state: "ready", modelId });
    } catch (err) {
      self.postMessage({ type: "error", error: String((err && err.message) || err) });
    }
    return;
  }

  if (msg.type === "frame") {
    if (!model || !processor) {
      self.postMessage({ type: "error", error: "WebGPU model not initialized" });
      return;
    }
    try {
      const tf = await loadTransformers();
      const image = await tf.RawImage.fromURL(msg.imageDataUrl);
      const history = recentLines.slice(-3).join(" / ");
      const userText =
        `${systemPrompt}\nState: ${msg.hint || ""}\n` +
        (history ? `Recent calls (do not repeat): ${history}\n` : "") +
        "Give one crisp tactical call (8-16 words) describing squad positioning, flanks, rotations, or retreats:";

      const messages = [
        {
          role: "user",
          content: [{ type: "image" }, { type: "text", text: userText }],
        },
      ];
      const prompt = processor.apply_chat_template(messages, { add_generation_prompt: true });
      const inputs = await processor(prompt, [image]);
      const outputIds = await model.generate({
        ...inputs,
        max_new_tokens: 36,
        do_sample: false,
      });
      const decoded = processor.batch_decode(
        outputIds.slice(null, [inputs.input_ids.dims[1], null]),
        { skip_special_tokens: true }
      );
      const text = String((decoded && decoded[0]) || "").replace(/\s+/g, " ").trim();
      if (text) {
        recentLines.push(text);
        if (recentLines.length > 6) recentLines.shift();
      }
      self.postMessage({
        type: "commentary",
        text,
        t_start: Number(msg.t_start || 0),
      });
    } catch (err) {
      self.postMessage({ type: "error", error: String((err && err.message) || err) });
    }
  }
};
