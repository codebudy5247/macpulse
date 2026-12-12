"""Local Kokoro voice server for Jarvis (pcmon). Speaks the same small HTTP protocol as the gateway voice API:

  GET  /v1/status        -> {"services": {"voice": {"ok": true, "engine": "kokoro", "model_state": "ready" | "idle"}}}
  POST /v1/audio/speech  {"input": "...", "voice": "bm_george", "speed": 1.0}
                         -> streamed WAV (24 kHz, 16-bit mono), sentence by sentence as each is ready

  POST /v1/warm         -> loads the model and touches it, so the next reply starts quickly

All synthesis runs on the main thread: in a fresh thread the first synthesis takes ~1 s longer (per-thread setup),
and the HTTP server starts a thread per request. Listens on 127.0.0.1 only. The model (~300 MB in memory with int8) loads on the first request and is freed after
--idle-minutes without one (0 keeps it loaded); /v1/status reports "idle" meanwhile, and Jarvis warms it when woken.
Run by launchd (com.pcmon.kokoro); set up with `pcmon kokoro setup`.
"""
import argparse
import gc
import json
import queue
import re
import struct
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

ap = argparse.ArgumentParser()
ap.add_argument("--model", required=True)
ap.add_argument("--voices", required=True)
ap.add_argument("--port", type=int, default=8880)
ap.add_argument("--voice", default="bm_george")
ap.add_argument("--idle-minutes", type=float, default=15)
args = ap.parse_args()

SR = 24000
jobs = queue.Queue()  # (fn, reply queue): run one at a time on the main thread
state = {"k": None, "last": time.time(), "voices": None}


def on_main(fn):
    """Run fn() on the main (synthesis) thread and wait for its result; exceptions are re-raised here."""
    out = queue.Queue(1)
    jobs.put((fn, out))
    ok, val = out.get()
    if not ok:
        raise val
    return val


def log(msg):
    print(time.strftime("%Y-%m-%dT%H:%M:%S"), msg, flush=True)


def model():
    if state["k"] is None:
        from kokoro_onnx import Kokoro
        t = time.time()
        import onnxruntime as ort
        # plain CPU: onnxruntime would otherwise pick CoreML, which runs this model about half as fast on an M1
        sess = ort.InferenceSession(args.model, providers=["CPUExecutionProvider"])
        state["k"] = Kokoro.from_session(sess, args.voices)
        state["voices"] = set(state["k"].get_voices())
        state["k"].create("Hi.", voice=args.voice, lang="en-gb" if args.voice[:1] == "b" else "en-us")  # the first run is slow: do it now
        log(f"model loaded in {time.time() - t:.1f}s")
    state["last"] = time.time()
    return state["k"]


def main_loop():
    while True:
        try:
            fn, out = jobs.get(timeout=30)
        except queue.Empty:
            if args.idle_minutes > 0 and state["k"] is not None and time.time() - state["last"] > args.idle_minutes * 60:
                state["k"] = None
                gc.collect()
                log("model unloaded (idle)")
            continue
        try:
            out.put((True, fn()))
        except BaseException as e:
            out.put((False, e))


def sentences(text):
    """Sentences, with a long first one cut at a comma, so the first sound comes sooner."""
    parts = [p.strip() for p in re.split(r"(?<=[.!?;:])\s+|\n+", text) if p.strip()]
    if parts and len(parts[0]) > 60:
        m = re.search(r",\s", parts[0][20:])
        if m:
            cut = 20 + m.end()
            parts[0:1] = [parts[0][:cut].strip(), parts[0][cut:].strip()]
    return parts


def wav_header():
    # sizes unknown while streaming: 0xFFFFFFFF, as streaming players expect
    return b"RIFF" + struct.pack("<I", 0xFFFFFFFF) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, SR, SR * 2, 2, 16) + b"data" + struct.pack("<I", 0xFFFFFFFF)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def send_json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.split("?")[0] != "/v1/status":
            return self.send_json(404, {"error": {"message": "not found"}})
        self.send_json(200, {"services": {"voice": {"ok": True, "engine": "kokoro", "model_state": "ready" if state["k"] is not None else "idle"}}})

    def do_POST(self):
        if self.path.split("?")[0] == "/v1/warm":
            # Jarvis was woken: get the model loaded and back in memory (macOS pages an idle one out) before the reply
            on_main(lambda: model().create("Hi.", voice=args.voice, lang="en-gb" if args.voice[:1] == "b" else "en-us"))
            return self.send_json(200, {"ok": True})
        if self.path.split("?")[0] != "/v1/audio/speech":
            return self.send_json(404, {"error": {"message": "not found"}})
        try:
            req = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        except Exception:
            return self.send_json(400, {"error": {"message": "bad JSON"}})
        text = str(req.get("input") or "").strip()
        speed = min(2.0, max(0.5, float(req.get("speed") or 1.0)))
        if not text:
            return self.send_json(400, {"error": {"message": "no input"}})
        t0 = time.time()
        if True:
            try:
                on_main(model)
            except Exception as e:
                log(f"model failed to load: {e}")
                return self.send_json(500, {"error": {"code": "engine_error", "message": str(e)}})
            voice = req.get("voice") or args.voice
            if voice not in state["voices"]:
                voice = args.voice
            lang = "en-gb" if voice[:1] == "b" else "en-us"
            self.send_response(200)
            self.send_header("content-type", "audio/wav")
            self.send_header("x-sample-rate", str(SR))
            self.send_header("transfer-encoding", "chunked")
            self.end_headers()

            def chunk(b):
                self.wfile.write(f"{len(b):X}\r\n".encode() + b + b"\r\n")
                self.wfile.flush()

            first, secs = None, 0.0
            try:
                chunk(wav_header())
                for s in sentences(text):
                    audio, sr = on_main(lambda s=s: model().create(s, voice=voice, speed=speed, lang=lang))
                    pcm = (np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes()
                    chunk(pcm)
                    secs += len(audio) / sr
                    if first is None:
                        first = time.time() - t0
                    state["last"] = time.time()
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
                log(f"{voice}: {secs:.1f}s of audio, first sound after {first:.2f}s, done in {time.time() - t0:.2f}s")
            except (BrokenPipeError, ConnectionResetError):
                log("client went away (stopped)")
            except Exception as e:
                log(f"synthesis failed: {e}")
                self.close_connection = True


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    log(f"Kokoro voice server on 127.0.0.1:{args.port} (voice {args.voice}, unload after {args.idle_minutes:g} idle min)")
    try:
        main_loop()
    except KeyboardInterrupt:
        sys.exit(0)
