#!/usr/bin/env python3
"""Wake word detector for pcmon (openWakeWord models, https://github.com/dscripka/openWakeWord, Apache-2.0).

PcmonVoice (which owns the microphone) pipes raw 16 kHz mono 16-bit audio to stdin. This prints one line
per event on stdout:
    ready                 models loaded
    wake <score>          the wake phrase was heard

It is the openWakeWord streaming pipeline without the package (which pulls in scikit-learn just to import):
audio -> melspectrogram.onnx -> embedding_model.onnx (Google speech_embedding) -> <wake model>.onnx.
Only numpy and onnxruntime are needed. Nothing leaves the Mac.
"""
import argparse
import os
import sys
import time

import numpy as np
import onnxruntime as ort

CHUNK = 1280            # 80 ms at 16 kHz: one step of the pipeline
MEL_CONTEXT = 160 * 3   # extra samples the melspectrogram model needs on the left
MEL_WINDOW = 76         # melspectrogram frames per embedding
EMB_STEP = 8            # new melspectrogram frames per chunk

ap = argparse.ArgumentParser()
ap.add_argument("--models", required=True, help="folder with melspectrogram.onnx and embedding_model.onnx")
ap.add_argument("--model", required=True, help="the wake word model (.onnx)")
ap.add_argument("--threshold", type=float, default=0.5)
ap.add_argument("--cooldown", type=float, default=2.0, help="seconds to ignore after a detection")
ap.add_argument("--debug", action="store_true", help="print scores above 0.1 to stderr")
args = ap.parse_args()


def session(path):
    o = ort.SessionOptions()
    o.intra_op_num_threads = 1
    o.inter_op_num_threads = 1
    return ort.InferenceSession(path, sess_options=o, providers=["CPUExecutionProvider"])


mel = session(os.path.join(args.models, "melspectrogram.onnx"))
emb = session(os.path.join(args.models, "embedding_model.onnx"))
wake = session(args.model)
wake_in = wake.get_inputs()[0]
N_FEATURES = wake_in.shape[1]  # embeddings the wake model looks at (16 = 1.28 s)


def melspec(samples):
    spec = np.squeeze(mel.run(None, {"input": samples.astype(np.float32)[None, :]})[0])
    return spec / 10 + 2  # the transform openWakeWord applies to match Google's TF implementation


def embed(frames):
    return emb.run(None, {"input_1": frames.astype(np.float32)[None, :, :, None]})[0].squeeze()


raw = np.zeros(CHUNK + MEL_CONTEXT, dtype=np.int16)
mels = np.ones((MEL_WINDOW, 32), dtype=np.float32)
# start from embeddings of noise, as openWakeWord does, so the first predictions have full input
noise = np.random.randint(-1000, 1000, 16000 * 2).astype(np.int16)
spec = melspec(noise)
features = np.array([embed(spec[i:i + MEL_WINDOW]) for i in range(0, spec.shape[0] - MEL_WINDOW + 1, EMB_STEP)])
steps = 0
quiet_until = 0.0

print("ready", flush=True)
stdin = sys.stdin.buffer
pending = b""
while True:
    data = stdin.read1(CHUNK * 2) if hasattr(stdin, "read1") else stdin.read(CHUNK * 2)
    if not data:
        break
    pending += data
    while len(pending) >= CHUNK * 2:
        chunk = np.frombuffer(pending[:CHUNK * 2], dtype=np.int16)
        pending = pending[CHUNK * 2:]
        raw = np.concatenate((raw[CHUNK:], chunk))
        mels = np.vstack((mels, melspec(raw)))[-MEL_WINDOW * 2:]
        features = np.vstack((features, embed(mels[-MEL_WINDOW:])))[-N_FEATURES * 4:]
        steps += 1
        if steps < 5 or features.shape[0] < N_FEATURES:
            continue  # openWakeWord ignores the first predictions while the buffers fill
        score = float(np.squeeze(wake.run(None, {wake_in.name: features[-N_FEATURES:][None, :, :].astype(np.float32)})[0]))
        if args.debug and score > 0.1:
            print(f"score {score:.3f}", file=sys.stderr, flush=True)
        now = time.monotonic()
        if score >= args.threshold and now >= quiet_until:
            quiet_until = now + args.cooldown
            print(f"wake {score:.3f}", flush=True)
