// Traductor universal de CLIs de agentes (NDJSON stream-json / JSON / texto plano)
// a un flujo normalizado de eventos para renderizar en HTML vía SSE.
// Sin dependencias externas: puro Node estándar.
//
// Eventos normalizados emitidos:
//   { type: "session_id", id }
//   { type: "text_delta", text }
//   { type: "text_final", text }
//   { type: "thinking_delta", text }
//   { type: "tool_call", id, name, input }
//   { type: "tool_result", id, ok, output }
//   { type: "error", message }
const { normEffort } = require("./store");

const EFFORT_TO_EN = { bajo: "low", medio: "medium", alto: "high", max: "max" };

const stripAnsi = (s) =>
  String(s || "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07]*\x07/g, "");

function compactVal(v, max = 320) {
  if (v == null) return "";
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

// Construye los argumentos de cada CLI en modo streaming estructurado + resume de sesión.
function buildChatCommand(cliObj, model, prompt, { effort = "", sessionId = "" } = {}) {
  const m = model && model !== "default" ? model : "";
  const bin = cliObj.bin || cliObj.id;
  const effNorm = normEffort(effort);
  const effEn = effNorm ? EFFORT_TO_EN[effNorm] : "";
  const sid = String(sessionId || "").trim();

  switch (cliObj.id) {
    case "claude":
      return {
        bin,
        args: [
          "-p", prompt,
          "--output-format", "stream-json",
          "--verbose",
          "--include-partial-messages",
          ...(m ? ["--model", m] : []),
          ...(effEn ? ["--effort", effEn] : []),
          ...(sid ? ["--resume", sid] : []),
          "--permission-mode", "bypassPermissions",
        ],
        mode: "ndjson",
      };
    case "agy":
      return {
        bin,
        args: [
          "-p", prompt,
          "--output-format", "stream-json",
          ...(m ? ["--model", require("./runners").resolveModel(cliObj, m, effEn)] : []),
          // agy rechaza --effort si el modelo ya lo trae en el nombre (gemini-4-neon-high…).
          ...(effEn && !/-(?:low|medium|high|xhigh|max)$/i.test(require("./runners").resolveModel(cliObj, m, effEn)) ? ["--effort", effEn] : []),
          ...(sid ? ["--resume", sid] : []),
          "--dangerously-skip-permissions",
        ],
        mode: "ndjson",
      };
    case "grok":
      return {
        bin,
        args: [
          "-p", prompt,
          "--output-format", "stream-json",
          "--include-partial-messages",
          ...(m ? ["-m", m] : []),
          ...(effEn ? ["--effort", effEn] : []),
          ...(sid ? ["-r", sid] : []),
          "--always-approve",
        ],
        mode: "ndjson",
      };
    case "codex":
      return {
        bin,
        args: [
          "exec", "--sandbox", "workspace-write", "--json",
          ...(sid ? ["resume", sid] : []),
          ...(m ? ["-m", m] : []),
          ...(effEn ? ["-c", `model_reasoning_effort="${effEn === "max" ? "high" : effEn}"`] : []),
          prompt,
        ],
        mode: "ndjson",
      };
    case "gemini":
      return {
        bin,
        args: ["-p", prompt, ...(m ? ["-m", m] : []), "-y"],
        mode: "auto",
      };
    case "opencode":
      return {
        bin,
        args: ["run", ...(m ? ["-m", m] : []), prompt],
        mode: "auto",
      };
    default:
      if (Array.isArray(cliObj.argsTemplate)) {
        return {
          bin,
          args: cliObj.argsTemplate
            .map((a) => a.replace(/\{prompt\}/g, prompt).replace(/\{model\}/g, m).replace(/\{effort\}/g, effEn))
            .filter((a) => a !== ""),
          mode: "auto",
        };
      }
      return { bin, args: ["-p", prompt], mode: "auto" };
  }
}

// Crea un parser stateful por turno que convierte chunks stdout en eventos normalizados.
function createStreamTranslator(emit, cli = "") {
  let grokPartial = "";
  let buf = "";
  let sawDelta = false;
  let emittedFinal = false;

  function handleJson(obj) {
    if (!obj || typeof obj !== "object") return;

    // Captura ID de sesión nativa (Claude, Agy, Grok, Codex)
    const sid = obj.session_id || obj.sessionId || obj.conversation_id || obj.conversationId || obj.thread_id || obj.threadId;
    if (typeof sid === "string" && sid.trim()) emit({ type: "session_id", id: sid.trim() });

    const t = String(obj.type || obj.event || "").toLowerCase();

    // AGY repite el texto completo en result después de los fragmentos.
    if (t === "step_update" && obj.step_update) {
      const { step_type, text_delta } = obj.step_update;
      if (step_type === "agent_response" && typeof text_delta === "string" && text_delta) {
        sawDelta = true;
        emit({ type: "text_delta", text: text_delta });
      }
      return;
    }
    if (t === "result" && obj.result?.conversation_id) {
      const { conversation_id, status, response, error } = obj.result;
      emit({ type: "session_id", id: conversation_id });
      if (error || (status && status !== "SUCCESS")) {
        emit({ type: "error", message: error?.message || String(error || response || status) });
      } else if (!sawDelta && !emittedFinal && typeof response === "string" && response) {
        emittedFinal = true;
        emit({ type: "text_final", text: response });
      }
      return;
    }

    // 1. Anthropic / Claude / Grok / Agy stream_event (deltas en vivo)
    if (t === "stream_event" && obj.event) {
      const ev = obj.event;
      if (ev.type === "content_block_delta" && ev.delta) {
        if (ev.delta.type === "text_delta" && ev.delta.text) {
          sawDelta = true;
          emit({ type: "text_delta", text: ev.delta.text });
        } else if (ev.delta.type === "thinking_delta" && ev.delta.thinking) {
          emit({ type: "thinking_delta", text: ev.delta.thinking });
        }
      } else if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
        emit({ type: "tool_call", id: ev.content_block.id || "", name: ev.content_block.name || "tool", input: "" });
      }
      return;
    }

    // 2. Mensajes de asistente con bloques (Claude / Agy / Grok)
    if (t === "assistant" && Array.isArray(obj.message?.content)) {
      let fullText = "";
      for (const blk of obj.message.content) {
        if (!blk) continue;
        if (blk.type === "text" && blk.text) fullText += blk.text;
        else if (blk.type === "thinking" && blk.thinking && !sawDelta) emit({ type: "thinking_delta", text: blk.thinking });
        else if (blk.type === "tool_use") {
          emit({ type: "tool_call", id: blk.id || "", name: blk.name || "tool", input: compactVal(blk.input) });
        }
      }
      // Grok envía fragmentos con marca de tiempo, el mensaje completo y luego result.
      if (cli === "grok" && fullText) {
        sawDelta = true;
        if (obj.timestamp_ms != null) {
          grokPartial += fullText;
        } else {
          if (fullText.startsWith(grokPartial)) fullText = fullText.slice(grokPartial.length);
          grokPartial = "";
        }
        if (fullText) emit({ type: "text_delta", text: fullText });
      } else if (fullText && !sawDelta) emit({ type: "text_delta", text: fullText });
      return;
    }

    // 3. Resultados de herramientas en bloque user (Claude / Agy / Grok)
    if (t === "user" && Array.isArray(obj.message?.content)) {
      for (const blk of obj.message.content) {
        if (blk && blk.type === "tool_result") {
          const out = Array.isArray(blk.content)
            ? blk.content.map((x) => (typeof x === "string" ? x : x?.text || "")).join("\n")
            : compactVal(blk.content, 600);
          emit({ type: "tool_result", id: blk.tool_use_id || "", ok: !blk.is_error, output: compactVal(out, 600) });
        }
      }
      return;
    }

    // 4. Codex JSONL events (item.started / item.completed)
    if ((t === "item.completed" || t === "item.started" || t === "item.updated") && obj.item) {
      const it = obj.item;
      if (it.type === "agent_message" && it.text && t === "item.completed") {
        sawDelta = true;
        emit({ type: "text_delta", text: it.text });
      } else if (it.type === "reasoning" && it.text && t === "item.completed") {
        emit({ type: "thinking_delta", text: it.text });
      } else if (it.type === "command_execution") {
        if (t === "item.started") emit({ type: "tool_call", id: it.id || "", name: "bash", input: compactVal(it.command) });
        if (t === "item.completed") emit({ type: "tool_result", id: it.id || "", ok: (it.exit_code ?? 0) === 0, output: compactVal(it.aggregated_output, 600) });
      }
      return;
    }

    // 5. Eventos planos genéricos (Agy/Grok/custom)
    if (t === "text_delta" || t === "delta" || t === "content_delta") {
      const txt = obj.text || obj.delta || obj.content || "";
      if (typeof txt === "string" && txt) { sawDelta = true; emit({ type: "text_delta", text: txt }); }
      return;
    }
    if (t === "thinking" || t === "thinking_delta" || t === "reasoning") {
      const txt = obj.thinking || obj.text || obj.delta || "";
      if (typeof txt === "string" && txt) emit({ type: "thinking_delta", text: txt });
      return;
    }
    if (t === "tool_call" || t === "tool_use") {
      emit({ type: "tool_call", id: obj.id || "", name: obj.name || obj.tool || "tool", input: compactVal(obj.input || obj.args) });
      return;
    }
    if (t === "tool_result") {
      emit({ type: "tool_result", id: obj.id || obj.tool_use_id || "", ok: obj.ok !== false && !obj.is_error, output: compactVal(obj.output || obj.result, 600) });
      return;
    }

    // 6. Evento final `result`
    if (t === "result") {
      if (obj.is_error && obj.result) emit({ type: "error", message: String(obj.result) });
      else if (typeof obj.result === "string" && obj.result && !sawDelta && !emittedFinal) {
        emittedFinal = true;
        emit({ type: "text_final", text: obj.result });
      }
      return;
    }

    if (t === "error") {
      const msg = obj.error?.message || obj.message || obj.error || "Error del agente";
      emit({ type: "error", message: String(msg) });
      return;
    }
  }

  function processLine(rawLine) {
    const clean = stripAnsi(rawLine).trim();
    if (!clean) return;
    if (clean.startsWith("{") && clean.endsWith("}")) {
      try {
        handleJson(JSON.parse(clean));
        return;
      } catch {}
    }
    // Fallback texto plano (Gemini CLI, OpenCode, scripts simples)
    sawDelta = true;
    emit({ type: "text_delta", text: stripAnsi(rawLine) + "\n" });
  }

  return {
    push(chunk) {
      buf += String(chunk || "");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        processLine(line);
      }
    },
    flush() {
      if (buf.trim()) processLine(buf);
      buf = "";
    },
  };
}

module.exports = {
  buildChatCommand,
  createStreamTranslator,
  stripAnsi,
};
